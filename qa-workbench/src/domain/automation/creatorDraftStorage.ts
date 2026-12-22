import { z } from "zod";
import {
  buildDraftSchema,
  draftIdentity,
  type PreparationUse,
  type BuildDraft,
} from "./buildDraft.js";
import {
  automaticVersionSchema,
  clearAgcApprovals,
  creatorSettingsSchema,
  defaultCreatorSettings,
} from "./automaticBuild.js";

// Physical keys are private to this generation. Old installations can still
// read their own draft, but cannot parse and overwrite the new one.
export const creatorDraftPrefix = "creator-workspace:v3:";
const oldRound = "build-round:creator-build:build";
const main = oldRound + ":v2";
const library = "automation:creator-build:build";
const replay = main + ":creator-retry-";
const automatic = oldRound + ":automatic";
const autoRound = creatorSettingsSchema.extend({
  id: z.string().min(1),
  dashboardPath: z.string().min(1),
  versionItems: z.array(automaticVersionSchema).min(1),
});
const autoSource = z.object({
  activeRoundKey: z.string(),
  rounds: z.record(z.string(), z.unknown()),
});

export type StoredDraft = {
  revision: number;
  value: unknown;
  source?: { key: string; revision: number };
  owner?: string;
  detached?: PreparationUse[];
};

const content = (key: string) =>
  key === main ||
  key.startsWith(replay) ||
  key === library ||
  key.startsWith(library + ":");

// The usage record is stored with the replacement draft, even if it is a
// tombstone. No session handle, action permission or PID is persisted here.
export function detachedOnReplace(
  key: string,
  before: unknown,
  after: unknown,
) {
  if (
    !content(key) ||
    !before ||
    typeof before !== "object" ||
    !("preparationUses" in before)
  )
    return [];
  const previous = buildDraftSchema.safeParse(before).data;
  if (!previous?.preparationUses?.length) return [];
  const next = buildDraftSchema.safeParse(after).data;
  if (next && draftIdentity(previous) === draftIdentity(next)) return [];
  const retained = new Set(next?.preparationUses?.map((use) => use.requestId));
  return previous.preparationUses
    .filter((use) => !retained.has(use.requestId))
    .map((use) => ({
      ...use,
      releaseId: use.releaseId ?? crypto.randomUUID(),
    }));
}

export function draftStorageKey(key: string) {
  return content(key) ||
    (key.startsWith("view:") &&
      (key.includes(":" + main) ||
        key.includes(":" + library) ||
        key.startsWith("view:execution-group:creator-build:build:")))
    ? creatorDraftPrefix + key
    : key;
}

function checkDraft(value: unknown, key: string): BuildDraft {
  const draft = buildDraftSchema.parse(value);
  const { collection, target, caseTargets } = draft;
  if (collection.pluginId !== "creator-build" || collection.chainId !== "build")
    throw new Error("草稿来源与 Creator 构建不一致");
  if (
    key.startsWith(library + ":") &&
    key.slice(library.length + 1) !== collection.id
  )
    throw new Error("集合编号与草稿位置不一致");
  if (key.startsWith(replay) && key !== main + ":" + collection.id)
    throw new Error("复跑草稿编号不一致");
  const items = target[caseTargets?.itemsKey ?? "versionItems"];
  if (draft.choices) {
    const keys = Array.isArray(items)
      ? items.map((row) => row?.[caseTargets?.itemIdKey ?? "versionItemId"])
      : ["single"];
    if (
      draft.stable ||
      draft.creatorSettings?.previewScope !== "selected-groups" ||
      Object.keys(draft.choices).length !== keys.length ||
      keys.some(
        (id) =>
          !Object.hasOwn(draft.choices!, id) ||
          Object.keys(draft.choices![id].binding?.changes ?? {}).some(
            (k) => k !== id,
          ),
      )
    )
      throw new Error("版本来源与原草稿不一致，请核对。");
  }
  if (items !== undefined) {
    if (!Array.isArray(items) || !items.length)
      throw new Error("版本队列为空或格式不正确");
    const ids = new Set<string>();
    for (const item of items) {
      const id = item?.[caseTargets?.itemIdKey ?? "versionItemId"];
      if (typeof id !== "string" || !id || ids.has(id))
        throw new Error("版本项编号缺失或重复");
      ids.add(id);
    }
    const prepared = draft.targetDrafts?.map((row) => row.targetItemId) ?? [];
    if (
      new Set(prepared).size !== prepared.length ||
      prepared.some((id) => !ids.has(id)) ||
      collection.groups?.some(
        (group) => group.targetItemId && !ids.has(group.targetItemId),
      )
    )
      throw new Error("已有目录或配置无法对应原版本项");
  }
  return draft;
}

function migrateDraft(value: unknown, key: string) {
  const draft = clearAgcApprovals(checkDraft(value, key));
  // Creation journals before draftId used the collection ID as their owner.
  draft.draftId ??= draft.collection.id;
  if (
    !draft.singleItem &&
    draft.target.launchMode === "direct" &&
    !Array.isArray(draft.target.versionItems)
  ) {
    // Keep "single" selections and view keys until promotion to an actual
    // version queue. promoteBuildTarget transfers them to this same item.
    draft.singleItem = { targetItemId: crypto.randomUUID() };
  }
  return draft;
}

function legacyQueue(value: unknown, retry: boolean): BuildDraft {
  const source = autoRound.parse(value);
  const id = retry ? "creator-retry-" + source.id : source.id;
  if (
    source.versionItems.some(
      (row) => row.dashboardPath !== source.dashboardPath,
    )
  )
    throw new Error("旧队列包含不同的 Dashboard");
  return {
    draftId: source.id,
    target: {
      launchMode: "dashboard",
      dashboardPath: source.dashboardPath,
      versionItems: source.versionItems.map((row) => ({
        ...row,
        platformIds: [],
      })),
    },
    collection: {
      id,
      title: "Builder 平台构建",
      pluginId: "creator-build",
      chainId: "build",
      revision: "1",
      cases: [],
    },
    caseTargets: { itemsKey: "versionItems", itemIdKey: "versionItemId" },
    creatorSettings: { ...creatorSettingsSchema.parse(source), retry },
  };
}

// The caller reads and publishes these rows in one read-write transaction.
// Even a cleared row (value == null) takes precedence over all legacy copies.
export function loadDraftRows(
  rows: ReadonlyMap<string, StoredDraft>,
  owner: string,
  publish: (physicalKey: string, row: StoredDraft) => void,
) {
  const current = new Map<string, StoredDraft>();
  const invalid = new Map<string, Error>();
  const isolate = (key: string, cause: unknown) => {
    invalid.set(key, cause instanceof Error ? cause : new Error(String(cause)));
  };
  for (const [raw, row] of rows) {
    if (raw === oldRound || raw === automatic || draftStorageKey(raw) !== raw)
      continue;
    const key = raw.startsWith(creatorDraftPrefix)
      ? raw.slice(creatorDraftPrefix.length)
      : raw;
    if (raw !== draftStorageKey(key)) continue;
    if (content(key)) {
      try {
        if (
          !Number.isSafeInteger(row?.revision) ||
          row.revision < 0 ||
          !("value" in row)
        )
          throw new Error("草稿记录损坏");
        if (row.detached) {
          const uses = buildDraftSchema.shape.preparationUses.parse(
            row.detached,
          );
          if (!uses || uses.some((use) => !use.releaseId))
            throw new Error("待核对的取例引用不完整");
          if (new Set(uses.map((use) => use.releaseId)).size !== uses.length)
            throw new Error("解除操作编号重复");
        }
        if (row.value != null) {
          const draft = checkDraft(row.value, key);
          current.set(key, {
            ...row,
            value: row.owner === owner ? row.value : clearAgcApprovals(draft),
          });
          continue;
        }
      } catch (error) {
        isolate(key, error);
        continue;
      }
    }
    current.set(key, row);
  }
  const imported = new Map<string, StoredDraft>();
  function copy(key: string, from: string, convert?: () => BuildDraft) {
    if (current.has(key) || invalid.has(key)) return;
    const row = rows.get(from);
    if (!row) return;
    try {
      if (
        !Number.isSafeInteger(row.revision) ||
        row.revision < 0 ||
        !("value" in row)
      )
        throw new Error("旧草稿记录损坏");
      const value =
        row.value == null
          ? null
          : content(key)
            ? migrateDraft(convert ? convert() : row.value, key)
            : row.value;
      const fresh = {
        revision: 1,
        value,
        owner,
        source: { key: from, revision: row.revision },
      };
      imported.set(key, fresh);
      current.set(key, fresh);
    } catch (error) {
      isolate(key, error);
    }
  }
  for (const key of rows.keys()) {
    if (draftStorageKey(key) !== key) copy(key, key);
  }
  if (!current.has(main) && !invalid.has(main)) {
    const source = rows.get(automatic)?.value;
    if (source != null) {
      try {
        const { activeRoundKey, rounds } = autoSource.parse(source);
        const active = rounds[activeRoundKey];
        if (activeRoundKey.startsWith("retry:")) {
          const retry = legacyQueue(active, true);
          copy(main + ":" + retry.collection.id, automatic, () => retry);
          const previous = rounds[String(retry.target.dashboardPath)];
          if (previous)
            copy(main, automatic, () => legacyQueue(previous, false));
        } else if (active)
          copy(main, automatic, () => legacyQueue(active, false));
      } catch (error) {
        isolate(main, error);
      }
    }
    copy(main, oldRound, () => {
      const prior = checkDraft(rows.get(oldRound)?.value, main);
      return {
        ...prior,
        creatorSettings: prior.creatorSettings ?? defaultCreatorSettings,
      };
    });
  }
  for (const [key, row] of imported) publish(draftStorageKey(key), row);
  return { current, invalid };
}
