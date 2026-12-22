import type {
  CaseTargets,
  Diagnostic,
  ExecutionGroup,
  TargetDefinitions,
  Collection,
  CaseDefinition,
} from "@qa/automation-contracts";
import type { StableOrigin, TaskOrigin } from "../../shared/automationHost.js";
import type { BuildDraft } from "./buildDraft.js";
import {
  asCaseGroups,
  singleSlot,
  stableVersion,
  type CaseSource,
} from "./stableCases.js";
import {
  caseTargetRows,
  currentCatalog,
  targetFingerprint,
} from "./targetDrafts.js";

type Choices = NonNullable<BuildDraft["choices"]>;
export type VersionChoice = Choices[string];
export function promoteChoice(
  choice: VersionChoice | undefined,
  id: string,
): Choices {
  if (!choice) return {};
  const binding = choice.binding;
  if (!binding) return { [id]: choice };
  const adjusted = binding.changes[singleSlot];
  return {
    [id]: {
      ...choice,
      binding: { ...binding, changes: adjusted ? { [id]: adjusted } : {} },
    },
  };
}

// Preserve V3's selection of every existing row, even rows without groups.
// Never apply that fallback to a missing key in an already converted draft.
export function explicitWorkspace(
  draft: BuildDraft,
  descriptor: CaseTargets,
): BuildDraft {
  if (draft.choices) return draft;
  const ids = Array.isArray(draft.target[descriptor.itemsKey])
    ? caseTargetRows(draft.target, descriptor).map((row) =>
        String(row[descriptor.itemIdKey]),
      )
    : [singleSlot];
  const binding = draft.stable;
  const choices: Choices = {};
  for (const id of ids) {
    const change = binding?.changes[id];
    choices[id] = {
      checked: true,
      source:
        draft.creatorSettings?.previewScope === "stable" ? "stable" : "config",
      binding: binding && {
        snapshot: binding.snapshot,
        changes: change ? { [id]: change } : {},
      },
    };
  }
  return {
    ...draft,
    stable: undefined,
    choices,
    creatorSettings: {
      projectRoot: "",
      defaultTemplate: "hello-world",
      ...draft.creatorSettings,
      previewScope: "selected-groups",
    },
  };
}

export function stableOrigin(
  choice?: VersionChoice,
  id = singleSlot,
): StableOrigin | undefined {
  const binding = choice?.source === "stable" && choice.binding;
  if (!binding) return;
  const { collection, stable } = binding.snapshot;
  return {
    familyId: stable.familyId,
    revision: stable.revision,
    parentRevision: stable.parentRevision,
    collectionId: binding.replaySource?.collectionId ?? collection.id,
    title: collection.title,
    adjusted: !!binding.replaySource?.adjusted || !!binding.changes[id],
  };
}
export function sourceLabel(stable?: StableOrigin) {
  return stable
    ? "稳定用例 · " +
        (stable.title ? stable.title + " · " : "") +
        "修订 " +
        stable.revision +
        (stable.adjusted ? " · 已调整" : "")
    : "配置用例";
}
export function recordedSources(
  origin?: Pick<TaskOrigin, "targets" | "stable">,
  multi = false,
) {
  const sources: Record<string, StableOrigin> = {};
  for (const t of origin?.targets ?? []) {
    const stable = t.stable ?? origin?.stable;
    if (stable) sources[multi ? t.targetItemId : singleSlot] = stable;
  }
  if (!multi && origin?.stable) sources[singleSlot] ??= origin.stable;
  return sources;
}

export function versionScope(
  draft: BuildDraft,
  descriptor: CaseTargets,
  id: string,
) {
  const choice = draft.choices?.[id];
  const multi = Array.isArray(draft.target[descriptor.itemsKey]);
  const bucket = multi
    ? draft.targetDrafts?.find((b) => b.targetItemId === id)
    : draft.singleItem && {
        ...draft.singleItem,
        definitions: draft.definitions ?? [],
      };
  const binding = choice?.source === "stable" ? choice.binding : undefined;
  const edit = binding && stableVersion(binding, id);
  const definitions =
    binding?.snapshot.definitions ??
    (choice?.source === "stable"
      ? []
      : multi
        ? (bucket?.definitions ?? [])
        : (draft.definitions ?? []));
  const groups =
    choice?.source === "stable"
      ? (edit?.collection.groups ?? [])
      : asCaseGroups(draft.collection, definitions).filter(
          (g) => g.targetItemId === (multi ? id : undefined),
        );
  const excluded = new Set(edit?.excluded ?? draft.excluded);
  return {
    choice,
    bucket,
    binding,
    definitions,
    groups,
    excluded,
    selected: groups.filter((g) => !excluded.has(g.groupId)),
  };
}

// Allocate separate identities for repeated snapshots. Only the original IDs
// are used to navigate back to an editor. Run identities are never recycled.
export function expandWorkspace(
  draft: BuildDraft,
  descriptor: CaseTargets,
  allocate: () => string,
  editor = false,
) {
  const multi = Array.isArray(draft.target[descriptor.itemsKey]);
  const rows = multi
    ? caseTargetRows(draft.target, descriptor)
    : [draft.target];
  if (
    multi &&
    (draft.collection.cases.length ||
      draft.collection.groups?.some(
        (g) => !rows.some((r) => r[descriptor.itemIdKey] === g.targetItemId),
      ))
  )
    throw new Error("存在未关联版本的组合，请核对原草稿。");
  const groups: ExecutionGroup[] = [],
    targetDefinitions: TargetDefinitions[] = [],
    problems: Diagnostic[] = [],
    excluded: string[] = [];
  const originalGroups = new Map<string, string>(),
    originalMembers = new Map<string, string>();
  const sources: Record<string, StableOrigin> = {};
  let definitions: CaseDefinition[] = [];
  const included = rows.filter((row) => {
    const id = multi ? String(row[descriptor.itemIdKey]) : singleSlot;
    const {
      choice,
      bucket,
      binding,
      definitions: catalog,
      groups: all,
      selected,
      excluded: off,
    } = versionScope(draft, descriptor, id);
    if (!choice) throw new Error("版本选择记录不完整，请核对草稿。");
    if (!editor && !choice.checked) return false;
    const targetItemId = multi ? id : undefined;
    const stable = stableOrigin(choice, id);
    if (stable) sources[id] = stable;
    const list = editor ? all : selected;
    let defs = catalog;
    let reason = "";
    if (!row.creatorPath || !row.version || !row.projectPath)
      reason = "请先选择实际工程或立即新建工程。";
    else if (choice.source === "stable") {
      if (!binding) reason = "请选择稳定用例及修订。";
      else if (
        binding.snapshot.collection.revision !== draft.collection.revision
      )
        reason = "稳定用例与本轮链路修订不匹配。";
    } else if (!editor) {
      try {
        if (bucket || multi)
          defs = currentCatalog(
            bucket,
            targetFingerprint(
              multi
                ? row
                : {
                    ...row,
                    platformIds: [],
                    [descriptor.itemIdKey]: bucket?.targetItemId,
                  },
              draft.collection.pluginId,
            ),
            "Creator " + row.version,
          );
        else if (!defs.length) reason = "尚未获取用例。";
      } catch {
        reason =
          bucket?.attempt?.status === "failed"
            ? bucket.attempt.diagnostics?.some(
                (d) => d.code === "CREATOR_PREPARATION_STOPPED",
              )
              ? "已停止获取用例。"
              : "本版取例失败，请重新获取用例。"
            : bucket?.attempt && !bucket.attempt.status
              ? "取例未完成，请核对取例进度。"
              : "请先获取当前工程的用例。";
        defs = [];
      }
    }
    if (!list.length)
      problems.push({
        status: "blocked",
        code: "TARGET_WITHOUT_GROUPS",
        targetItemId,
        reason: reason || "此版本未选择组合。",
      });
    for (const g of list) {
      let groupId = g.groupId;
      let members = g.members;
      if (binding) {
        groupId = allocate();
        originalGroups.set(groupId, g.groupId);
        members = g.members.map((m) => {
          const instanceId = allocate();
          originalMembers.set(instanceId, m.instanceId);
          return { ...m, instanceId };
        });
      }
      groups.push({ ...g, groupId, targetItemId, members });
      if (off.has(g.groupId) || !choice.checked) excluded.push(groupId);
      if (reason || !members.length)
        problems.push({
          status: "blocked",
          code: "VERSION_INPUT",
          targetItemId,
          groupId,
          reason: reason || "组合没有有效成员。",
        });
    }
    if (!editor)
      defs = defs.filter((d) =>
        list.some((g) =>
          g.members.some(
            (m) => m.caseId === d.id && m.caseRevision === d.revision,
          ),
        ),
      );
    if (!editor && new Set(defs.map((d) => d.id)).size !== defs.length)
      throw new Error("所选平台包含重复修订，请核对。");
    if (multi) targetDefinitions.push({ targetItemId: id, definitions: defs });
    else definitions = defs;
    return true;
  });
  if (!included.length) throw new Error("请勾选至少一个版本。");
  const collection: Collection = { ...draft.collection, cases: [], groups };
  const target = multi
    ? { ...draft.target, [descriptor.itemsKey]: included }
    : { ...draft.target, platformIds: [] };
  return {
    collection,
    target,
    ...(multi ? { targetDefinitions } : { definitions }),
    originalGroups,
    originalMembers,
    sources,
    problems,
    excluded,
  };
}
export function workspaceSource(
  draft: BuildDraft,
  descriptor: CaseTargets,
  current?: string,
): CaseSource {
  return {
    ...expandWorkspace(draft, descriptor, () => crypto.randomUUID(), true),
    current,
    descriptor,
    source: "工作区编辑",
  };
}
