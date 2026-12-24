import {
  collectionMembers,
  type CaseDefinition,
  type CaseTargets,
  type Collection,
  type CollectionMember,
  type PluginDescriptor,
} from "@qa/automation-contracts";
import { creatorRetryPrefix } from "../../../domain/automation/buildReplay";
import { promoteBuildTarget } from "../../../domain/automation/buildTargets";
import type { BuildDraft } from "../../../domain/automation/buildDraft";
export {
  buildDraftSchema,
  type BuildDraft,
} from "../../../domain/automation/buildDraft";
import type { SavedCollection } from "../../../domain/automation/collections";
import {
  caseTargetRows,
  targetFingerprint,
  type TargetCaseDraft,
} from "../../../domain/automation/targetDrafts";
import {
  defaultCreatorSettings as initialSettings,
  freshMaterialTarget,
  clearAgcApprovals,
  updateAutomaticMaterials,
} from "../../../domain/automation/automaticBuild";
export {
  defaultCreatorSettings,
  freshMaterialTarget,
  type CreatorSettings,
} from "../../../domain/automation/automaticBuild";

export type BuildChain = PluginDescriptor["chains"][number];
export type BuildTarget = Record<string, unknown>;
export { sameCreatorTarget } from "../../../domain/automation/buildTargets";
export const isCreatorBuild = (pluginId: string, chainId: string) =>
  pluginId === "creator-build" && chainId === "build";
export const isBuildStudio = (pluginId: string, chainId: string) =>
  chainId === "build" && ["creator-build", "pink-build"].includes(pluginId);
export const newTestChains = (plugin: PluginDescriptor) =>
  plugin.chains.filter(
    (chain) => !(plugin.id === "creator-build" && chain.id === "connect"),
  );
export const legacyRoundKey = (pluginId: string, chainId: string) =>
  "build-round:" + pluginId + ":" + chainId;
export const roundKey = (pluginId: string, chainId: string) =>
  legacyRoundKey(pluginId, chainId) +
  (isCreatorBuild(pluginId, chainId) ? ":v2" : "");
export { creatorRetryPrefix };
export function buildRoundStorageKey(
  pluginId: string,
  chainId: string,
  roundId: string,
) {
  const key = roundKey(pluginId, chainId);
  return isCreatorBuild(pluginId, chainId) &&
    roundId.startsWith(creatorRetryPrefix)
    ? key + ":" + roundId
    : key;
}
export type BuildOrigins = NonNullable<BuildDraft["origins"]>;
export type BuildUnit = {
  id: string;
  title: string;
  members: CollectionMember[];
  scopeId?: string;
};
export const scopeOf = (d: CaseDefinition | undefined) =>
  d?.groupScopes?.length === 1 ? d.groupScopes[0].id : undefined;

export function studioUnits(
  collection: Collection,
  definitions: CaseDefinition[],
): BuildUnit[] {
  if (collection.groups)
    return collection.groups.map((g) => ({
      id: g.groupId,
      title: g.title,
      scopeId: g.scopeId,
      members: g.members,
    }));
  if (!collection.cases.length) return [];
  if (collection.pluginId === "pink-build")
    return [{ id: "fields", title: "本轮字段", members: collection.cases }];
  return collection.cases.map((m) => {
    const d = definitions.find((d) => d.id === m.caseId);
    return {
      id: m.instanceId,
      title: d?.title ?? m.caseId,
      scopeId: scopeOf(d),
      members: [m],
    };
  });
}
export function asGroups(
  collection: Collection,
  definitions: CaseDefinition[],
): NonNullable<Collection["groups"]> {
  return (
    collection.groups ??
    studioUnits(collection, definitions).map((u) => ({
      groupId: u.id,
      title: u.title,
      ...(u.scopeId && { scopeId: u.scopeId }),
      members: u.members,
    }))
  );
}
export function selectedCollection(draft: BuildDraft) {
  const c = draft.collection,
    excluded = new Set(draft.excluded);
  if (c.groups)
    return { ...c, groups: c.groups.filter((g) => !excluded.has(g.groupId)) };
  return {
    ...c,
    cases:
      c.pluginId === "pink-build" && excluded.has("fields")
        ? []
        : c.cases.filter((m) => !excluded.has(m.instanceId)),
  };
}
export function collectionOrigins(
  collection: Collection,
  label: string,
): BuildOrigins {
  return Object.fromEntries(
    collectionMembers(collection).map((m) => [
      m.instanceId,
      { label, parameters: m.parameters },
    ]),
  );
}
// An appended saved collection keeps its own target rows and catalogs; colliding
// local identities get new IDs without changing where the definitions came from.
function appendTargetSelections(
  draft: BuildDraft,
  saved: SavedCollection,
  descriptor: CaseTargets,
): BuildDraft {
  const rows: BuildTarget[] = [],
    targetDrafts: TargetCaseDraft[] = [];
  const groups: NonNullable<Collection["groups"]> = [];
  const origins: BuildOrigins = { ...draft.origins };
  const groupIds = new Set<string>(),
    instanceIds = new Set<string>(),
    targetIds = new Set<string>();
  function add(
    value: Pick<
      BuildDraft,
      "target" | "collection" | "targetDrafts" | "definitions"
    >,
    incoming: boolean,
  ) {
    const scoped = Array.isArray(value.target[descriptor.itemsKey]);
    const legacyId = crypto.randomUUID();
    const sourceRows = scoped
      ? caseTargetRows(value.target, descriptor)
      : [{ ...value.target, [descriptor.itemIdKey]: legacyId }];
    const mapped = new Map<string, string>();
    for (const row of sourceRows) {
      const original = row[descriptor.itemIdKey] as string;
      const id = targetIds.has(original) ? crypto.randomUUID() : original;
      targetIds.add(id);
      mapped.set(original, id);
      const next = {
        ...(incoming ? freshMaterialTarget(row) : row),
        [descriptor.itemIdKey]: id,
      };
      rows.push(next);
      const bucket = value.targetDrafts?.find(
        (b) => b.targetItemId === original,
      );
      if (bucket && !incoming) {
        targetDrafts.push(bucket);
        continue;
      }
      if (bucket) {
        const wasPrepared =
          bucket.preparedFingerprint ===
          targetFingerprint(row, value.collection.pluginId);
        const wasCurrent =
          bucket.attempt?.fingerprint ===
          targetFingerprint(row, value.collection.pluginId);
        targetDrafts.push({
          ...bucket,
          targetItemId: id,
          preparedFingerprint: wasPrepared
            ? targetFingerprint(next, value.collection.pluginId)
            : undefined,
          attempt:
            wasCurrent && bucket.attempt?.status
              ? {
                  ...bucket.attempt,
                  fingerprint: targetFingerprint(
                    next,
                    value.collection.pluginId,
                  ),
                }
              : undefined,
        });
      } else {
        targetDrafts.push({
          targetItemId: id,
          definitions: value.definitions ?? [],
        });
      }
    }
    for (const original of asGroups(
      value.collection,
      value.definitions ?? [],
    )) {
      const targetItemId = mapped.get(original.targetItemId ?? legacyId);
      if (!targetItemId) throw new Error("保存的组合缺少对应目标项");
      const groupId = groupIds.has(original.groupId)
        ? crypto.randomUUID()
        : original.groupId;
      groupIds.add(groupId);
      const members = original.members.map((m) => {
        const instanceId = instanceIds.has(m.instanceId)
          ? crypto.randomUUID()
          : m.instanceId;
        instanceIds.add(instanceId);
        if (incoming)
          origins[instanceId] = {
            label: saved.collection.title,
            parameters: m.parameters,
          };
        return { ...m, instanceId };
      });
      groups.push({ ...original, groupId, targetItemId, members });
    }
  }
  if (hasBuildContent(draft)) add(draft, false);
  add(saved, true);
  return {
    ...draft,
    collection: { ...draft.collection, cases: [], groups },
    caseTargets: descriptor,
    target: { [descriptor.itemsKey]: rows },
    ...(draft.choices && {
      choices: Object.fromEntries(
        rows.map((row, index) => {
          const id = String(row[descriptor.itemIdKey]);
          return [
            id,
            draft.choices?.[id] ?? { checked: index === 0, source: "config" },
          ];
        }),
      ),
    }),
    targetDrafts,
    definitions: [],
    origins,
  };
}
export function hasBuildContent(draft: BuildDraft) {
  const rows = draft.caseTargets && draft.target[draft.caseTargets.itemsKey];
  return !!(
    draft.collection.groups?.length ||
    draft.collection.cases.length ||
    draft.stable ||
    Object.values(draft.choices ?? {}).some((c) => c.binding) ||
    draft.targetDrafts?.length ||
    (Array.isArray(rows) && rows.length)
  );
}
function mergeBuildSelection(
  draft: BuildDraft,
  saved: SavedCollection,
  append: boolean,
  dynamic: boolean,
  currentDefinitions: CaseDefinition[],
): BuildDraft {
  const incoming = structuredClone(saved.collection),
    base = draft.collection;
  if (incoming.chainId !== base.chainId || incoming.pluginId !== base.pluginId)
    throw new Error("请选择当前链路的集合");
  if (!append && isCreatorBuild(base.pluginId, base.chainId)) {
    draft = {
      ...clearAgcApprovals(draft),
      draftId: crypto.randomUUID(),
      singleItem: undefined,
      stable: undefined,
      choices: undefined,
    };
  }
  if (append && incoming.revision !== base.revision)
    throw new Error("集合来源修订不同，请先在集合编辑中核对");
  if (append && (draft.caseTargets || saved.caseTargets)) {
    const descriptor = saved.caseTargets ?? draft.caseTargets!;
    if (
      draft.caseTargets &&
      (draft.caseTargets.itemsKey !== descriptor.itemsKey ||
        draft.caseTargets.itemIdKey !== descriptor.itemIdKey)
    )
      throw new Error("集合的目标描述不同，无法追加");
    if (draft.singleItem && !draft.caseTargets)
      draft = promoteBuildTarget(draft, descriptor);
    const next = appendTargetSelections(draft, saved, descriptor);
    return isCreatorBuild(base.pluginId, base.chainId)
      ? updateAutomaticMaterials(draft, next)
      : next;
  }
  if (!append && saved.caseTargets)
    return {
      ...clearAgcApprovals(draft),
      target: freshMaterialTarget(structuredClone(saved.target)),
      caseTargets: saved.caseTargets,
      targetDrafts: structuredClone(saved.targetDrafts ?? []),
      collection: incoming,
      definitions: [],
      origins: collectionOrigins(incoming, saved.collection.title),
      excluded: [],
    };
  const existing = append ? collectionMembers(base) : [];
  const used = collectionMembers(incoming);
  const definitions = dynamic
    ? append
      ? [...(draft.definitions ?? [])]
      : []
    : currentDefinitions;
  if (dynamic) {
    for (const m of used) {
      if (
        !saved.definitions.some(
          (d) => d.id === m.caseId && d.revision === m.caseRevision,
        )
      )
        throw new Error("保存版缺少选中成员的定义快照，请核对集合");
    }
    for (const definition of saved.definitions) {
      const at = definitions.findIndex((d) => d.id === definition.id);
      if (at < 0) {
        definitions.push(definition);
        continue;
      }
      if (definitions[at].revision === definition.revision) continue;
      if (!used.some((m) => m.caseId === definition.id)) continue;
      if (existing.some((m) => m.caseId === definition.id))
        throw new Error("同一用例的修订不同，无法追加。可另起一轮使用保存版。");
      definitions[at] = definition;
    }
  }
  const origins = append ? { ...draft.origins } : {};
  let collection = incoming;
  if (append && (existing.length || base.groups?.length)) {
    const groups = asGroups(base, currentDefinitions),
      added = asGroups(
        incoming,
        dynamic ? saved.definitions : currentDefinitions,
      );
    const groupIds = new Set(groups.map((g) => g.groupId)),
      memberIds = new Set(existing.map((m) => m.instanceId));
    for (const group of added) {
      if (groupIds.has(group.groupId)) group.groupId = crypto.randomUUID();
      groupIds.add(group.groupId);
      group.members = group.members.map((m) => {
        const member = memberIds.has(m.instanceId)
          ? { ...m, instanceId: crypto.randomUUID() }
          : m;
        memberIds.add(member.instanceId);
        return member;
      });
      Object.assign(
        origins,
        collectionOrigins(
          { ...incoming, cases: [], groups: [group] },
          saved.collection.title,
        ),
      );
    }
    collection = { ...base, cases: [], groups: [...groups, ...added] };
  } else
    Object.assign(
      origins,
      collectionOrigins(collection, saved.collection.title),
    );
  return {
    ...draft,
    ...(draft.caseTargets &&
      !append && {
        creatorSettings: clearAgcApprovals(draft).creatorSettings,
        caseTargets: undefined,
        targetDrafts: undefined,
        target: freshMaterialTarget(structuredClone(saved.target)),
      }),
    collection,
    origins,
    excluded: append ? draft.excluded : [],
    ...(dynamic && { definitions }),
  };
}

export function loadBuildSelection(
  draft: BuildDraft,
  saved: SavedCollection,
  append: boolean,
  dynamic: boolean,
  definitions: CaseDefinition[],
): BuildDraft {
  if (saved.stable) throw new Error("请从稳定用例库应用指定修订。");
  const next = mergeBuildSelection(draft, saved, append, dynamic, definitions);
  if (!isCreatorBuild(next.collection.pluginId, next.collection.chainId))
    return next;
  return {
    ...next,
    creatorSettings: {
      ...initialSettings,
      ...next.creatorSettings,
      previewScope: "selected-groups",
    },
  };
}

export function pathName(value: unknown) {
  return typeof value === "string"
    ? (value.split(/[\\/]/).filter(Boolean).at(-1) ?? value)
    : "";
}
export function metaFor(d: CaseDefinition) {
  const ctx = d.source?.context;
  return ctx
    ? [ctx.creatorVersion, ctx.projectPath]
        .filter((x) => typeof x === "string" && x)
        .join(" · ")
    : "";
}
