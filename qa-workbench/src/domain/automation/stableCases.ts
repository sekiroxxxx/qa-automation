import {
  stableOriginSchema,
  type StableOrigin,
} from "../../shared/automationHost.js";
import type { BuildDraft } from "./buildDraft.js";
import { z } from "zod";
import {
  collectionSchema,
  collectionMembers,
  type CaseDefinition,
  type Collection,
  type ExecutionGroup,
  type CaseTargets,
  type TargetDefinitions,
} from "@qa/automation-contracts";
import { savedCollectionSchema, type SavedCollection } from "./collections.js";
import { caseTargetRows, targetFingerprint } from "./targetDrafts.js";

type Target = Record<string, unknown>;
type Business = Pick<Collection, "pluginId" | "chainId">;
const creatorBuild = { pluginId: "creator-build", chainId: "build" };
type StableScope = Business & {
  revision: string;
  staticCases?: CaseDefinition[];
};
export type StableCase = SavedCollection & {
  stable: NonNullable<SavedCollection["stable"]>;
};
function belongsTo(
  entry: SavedCollection,
  scope: Business,
): entry is StableCase {
  return (
    !!entry.stable &&
    entry.collection.pluginId === scope.pluginId &&
    entry.collection.chainId === scope.chainId
  );
}

// Creator bindings and routes must never accept a different product's snapshot.
export function isStableCase(entry: SavedCollection): entry is StableCase {
  return belongsTo(entry, creatorBuild);
}

export function matchesStableRevision(entry: StableCase, origin: StableOrigin) {
  return (
    entry.collection.id === origin.collectionId &&
    entry.stable.familyId === origin.familyId &&
    entry.stable.revision === origin.revision
  );
}

// A replay snapshot may outlive the saved revision it was based on.
export function stableRevisions(
  saved: SavedCollection[],
  current?: SavedCollection,
  scope: Business = creatorBuild,
) {
  const entries = saved.filter((s) => belongsTo(s, scope));
  if (
    current &&
    belongsTo(current, scope) &&
    !entries.some((s) => s.collection.id === current.collection.id)
  )
    entries.push(current);
  return entries.sort((a, b) => b.stable.revision - a.stable.revision);
}

function familyKey(entry: SavedCollection) {
  const { pluginId, chainId } = entry.collection;
  return JSON.stringify([pluginId, chainId, entry.stable?.familyId]);
}

export function latestStableCases(revisions: StableCase[]) {
  const latest = new Map<string, StableCase>();
  for (const entry of revisions) {
    const key = familyKey(entry);
    const previous = latest.get(key);
    if (!previous || previous.stable.revision < entry.stable.revision)
      latest.set(key, entry);
  }
  return [...latest.values()];
}

export function withoutStableFamily(
  saved: SavedCollection[],
  entry: StableCase,
) {
  const key = familyKey(entry);
  return saved.filter((s) => familyKey(s) !== key);
}

export const stableBindingSchema = z.object({
  snapshot: savedCollectionSchema.refine(isStableCase),
  replaySource: stableOriginSchema.optional(),
  changes: z.record(
    z.string(),
    z.object({ collection: collectionSchema, excluded: z.array(z.string()) }),
  ),
});
export type StableBinding = z.infer<typeof stableBindingSchema>;
export const singleSlot = "single";
export type CaseSource = {
  collection: Collection;
  scope?: StableScope;
  definitions?: CaseDefinition[];
  targetDefinitions?: TargetDefinitions[];
  target: Target;
  descriptor?: CaseTargets;
  source: string;
  taskId?: string;
  failed?: string[];
  current?: string;
  excluded?: string[];
  base?: SavedCollection;
  sources?: Record<string, StableOrigin>;
  originalGroups?: Map<string, string>;
};

export function asCaseGroups(
  c: Collection,
  defs: CaseDefinition[],
): ExecutionGroup[] {
  return (
    c.groups ??
    c.cases.map((m) => {
      const d = defs.find((x) => x.id === m.caseId);
      return {
        groupId: m.instanceId,
        title: d?.title || m.caseId,
        scopeId: d?.groupScopes?.[0]?.id,
        members: [m],
      };
    })
  );
}
export function sourceRows(
  source: CaseSource,
  pluginName = source.collection.pluginId,
) {
  const rows =
    source.descriptor &&
    Array.isArray(source.target[source.descriptor.itemsKey])
      ? caseTargetRows(source.target, source.descriptor)
      : [source.target];
  return rows.map((target, index) => {
    const id = source.descriptor
      ? String(target[source.descriptor.itemIdKey] ?? "") || undefined
      : undefined;
    const definitions =
      source.scope?.staticCases ??
      (id
        ? source.targetDefinitions?.find((v) => v.targetItemId === id)
            ?.definitions
        : source.definitions) ??
      [];
    return {
      id,
      definitions,
      target,
      title: target.version
        ? (id ? index + 1 + ". " : "") + pluginName + " " + target.version
        : "当前用例",
      groups: asCaseGroups(source.collection, definitions).filter(
        (g) => g.targetItemId === id,
      ),
    };
  });
}

// The executor verifies the original definition digest. Origin context can be
// reduced to the platform identity and version. Never carry launch credentials.
function portableDefinition(d: CaseDefinition) {
  const def = structuredClone(d);
  if (def.source) {
    const { platform, creatorVersion } = def.source.context;
    def.source.context = { platform, creatorVersion };
  }
  return def;
}
export function selectedDefinitions(
  collection: Collection,
  definitions: CaseDefinition[],
) {
  const picked = new Map<string, CaseDefinition>();
  for (const m of collectionMembers(collection)) {
    const d = definitions.find(
      (d) => d.id === m.caseId && d.revision === m.caseRevision,
    );
    if (!d || !m.caseRevision)
      throw new Error("缺少用例定义或修订不对应，请重新读取来源平台。");
    if (picked.has(d.id) && picked.get(d.id)?.revision !== d.revision)
      throw new Error(
        "同一平台包含不同修订，请分别保存，避免覆盖原有的字段定义。",
      );
    picked.set(d.id, d);
  }
  return [...picked.values()];
}

// Only Creator build accepts prepared snapshots. Static definitions must come
// from the caller's installed chain, never from the file being imported.
function checkScope(collection: Collection, scope: StableScope) {
  if (
    collection.pluginId !== scope.pluginId ||
    collection.chainId !== scope.chainId
  )
    throw new Error("请选择当前业务和链路的稳定用例。");
  if (collection.revision !== scope.revision)
    throw new Error("稳定用例与当前链路修订不一致，请核对来源。");
  if (scope.pluginId === creatorBuild.pluginId) {
    if (scope.chainId !== creatorBuild.chainId || scope.staticCases)
      throw new Error("Creator 构建须使用对应版本的动态用例定义。");
  } else if (!scope.staticCases) throw new Error("缺少匹配的用例目录。");
}

export function selectStableCase(entry: SavedCollection, scope: StableScope) {
  if (!belongsTo(entry, scope)) throw new Error("请选择当前业务的稳定用例。");
  checkScope(entry.collection, scope);
  const definitions = selectedDefinitions(
    entry.collection,
    scope.staticCases ?? entry.definitions,
  );
  return structuredClone({ ...entry, definitions });
}

export function saveStableCase(
  source: CaseSource,
  ids: ReadonlySet<string>,
  title: string,
  pluginName: string,
  previous?: StableCase,
): StableCase {
  if (!title.trim() || !ids.size)
    throw new Error("请填写名称并选择至少一个组合。");
  const scope = source.scope ?? {
    ...creatorBuild,
    revision: source.collection.revision,
  };
  checkScope(source.collection, scope);
  if (previous) {
    checkScope(previous.collection, scope);
    if (source.base?.stable) {
      checkScope(source.base.collection, scope);
      if (familyKey(source.base) !== familyKey(previous))
        throw new Error("来源与要保存的稳定用例修订不匹配。");
    }
  }
  const groups: ExecutionGroup[] = [],
    used = new Map<string, CaseDefinition>(),
    versions = new Set<string>();
  const groupSources: NonNullable<StableCase["stable"]["groupSources"]> = [];
  for (const row of sourceRows(source, pluginName)) {
    for (const g of row.groups) {
      if (!ids.has(g.groupId)) continue;
      if (
        !g.members.length ||
        g.members.some((m) => !Object.keys(m.parameters).length)
      )
        throw new Error(
          "组合「" + g.title + "」缺少选值，请指定字段或选择沿用工程配置。",
        );
      const members = g.members.map((m) => ({
        ...structuredClone(m),
        instanceId: crypto.randomUUID(),
      }));
      if (source.scope?.staticCases) {
        for (const m of members)
          m.caseRevision ??= row.definitions.find(
            (d) => d.id === m.caseId,
          )?.revision;
      } else if (
        members.some((m) =>
          Object.hasOwn(m.parameters, "packages.huawei-agc.serviceConfigPath"),
        )
      )
        throw new Error("请移除组合中的旧 AGC 文件路径，改用本轮材料。");
      const defs = selectedDefinitions(
        { ...source.collection, cases: members, groups: undefined },
        row.definitions,
      );
      for (const d of defs) {
        const other = used.get(d.id);
        if (other && other.revision !== d.revision)
          throw new Error("「" + d.title + "」有不同的字段修订，请分开保存。");
        used.set(d.id, d);
      }
      if (typeof row.target.version === "string")
        versions.add(row.target.version);
      groupSources.push({
        groupId: g.groupId,
        targetItemId: g.targetItemId,
        stable: source.sources?.[row.id ?? singleSlot],
        sourceGroupId: source.originalGroups?.get(g.groupId),
      });
      groups.push({
        groupId: crypto.randomUUID(),
        title: g.title,
        scopeId: g.scopeId ?? defs[0]?.groupScopes?.[0]?.id,
        members,
      });
    }
  }
  if (groups.length !== ids.size)
    throw new Error("所选组合和来源不匹配，请重新打开。");
  // Splitting a flat field selection into groups can change the submission count.
  const flat = source.scope?.staticCases && !source.collection.groups;
  const collection = collectionSchema.parse({
    ...source.collection,
    id: crypto.randomUUID(),
    title: title.trim(),
    cases: flat ? groups.flatMap((g) => g.members) : [],
    groups: flat ? undefined : groups,
  });
  return {
    collection,
    definitions: [...used.values()].map(portableDefinition),
    target: {},
    pluginName,
    stable: {
      familyId: previous?.stable.familyId ?? crypto.randomUUID(),
      revision: (previous?.stable.revision ?? 0) + 1,
      source: source.source,
      ...(previous && {
        parentRevision:
          source.base?.stable?.revision ?? previous.stable.revision,
      }),
      taskId: source.taskId,
      versions: [...versions],
      groupSources,
    },
  };
}

// Library imports and local copies are independent families, never an
// additional revision of a local entry with coincident IDs.
export function copyStableCase(
  value: SavedCollection,
  scope: StableScope,
  saved: SavedCollection[],
  pluginName: string,
  action: "复制" | "文件导入",
) {
  const { collection, definitions, stable } = selectStableCase(value, scope);
  const names = new Set(
    saved.filter((s) => belongsTo(s, scope)).map((s) => s.collection.title),
  );
  let title = collection.title;
  for (let n = 1; names.has(title); n++)
    title = collection.title + " · 副本 " + n;
  const copy = saveStableCase(
    {
      collection,
      scope,
      definitions,
      target: {},
      source: action + " · " + collection.title + " · 修订 " + stable.revision,
      sources: {
        [singleSlot]: {
          collectionId: collection.id,
          title: collection.title,
          familyId: stable.familyId,
          revision: stable.revision,
        },
      },
    },
    new Set(asCaseGroups(collection, definitions).map((g) => g.groupId)),
    title,
    pluginName,
  );
  copy.stable.versions = stable.versions?.slice();
  return copy;
}

export function stableVersion(binding: StableBinding, id = singleSlot) {
  return (
    binding.changes[id] ?? {
      collection: binding.snapshot.collection,
      excluded: [],
    }
  );
}
export function stableSelection(binding: StableBinding, id?: string) {
  const { collection, excluded } = stableVersion(binding, id);
  return {
    ...collection,
    groups:
      collection.groups?.filter((g) => !excluded.includes(g.groupId)) ?? [],
  };
}
// Reuse the public grouped contract. Only job-local identities are allocated
// here. Keep the reverse link for "adjust" even for identical group names.
export function stablePreview(
  binding: StableBinding,
  target: Target,
  descriptor?: CaseTargets,
  allocate: () => string = () => crypto.randomUUID(),
): {
  collection: Collection;
  definitions?: CaseDefinition[];
  targetDefinitions?: TargetDefinitions[];
  originalGroups: Map<string, string>;
  originalMembers: Map<string, string>;
} {
  const source = binding.snapshot;
  const multi =
    descriptor && Array.isArray(target[descriptor.itemsKey])
      ? descriptor
      : undefined;
  const rows = multi ? caseTargetRows(target, multi) : [target];
  const groups: ExecutionGroup[] = [],
    targetDefinitions: TargetDefinitions[] = [];
  const originalGroups = new Map<string, string>();
  const originalMembers = new Map<string, string>();
  if (!rows.length) throw new Error("请先选择本轮版本。");
  for (const row of rows) {
    const id = multi ? String(row[multi.itemIdKey]) : undefined;
    const label = "Creator " + String(row.version ?? "");
    if (!row.version || !row.creatorPath || !row.projectPath)
      throw new Error(label + " 请先选择工程或立即新建工程，再预览稳定用例。");
    const scope = stableSelection(binding, id);
    if (!scope.groups.length || scope.groups.some((g) => !g.members.length))
      throw new Error(label + " 请选择有效的执行组合。");
    const definitions = selectedDefinitions(scope, source.definitions);
    if (id) targetDefinitions.push({ targetItemId: id, definitions });
    for (const g of scope.groups) {
      const groupId = allocate();
      originalGroups.set(groupId, g.groupId);
      groups.push({
        ...g,
        groupId,
        ...(id && { targetItemId: id }),
        members: g.members.map((m) => {
          const instanceId = allocate();
          originalMembers.set(instanceId, m.instanceId);
          return { ...m, instanceId };
        }),
      });
    }
  }
  const collection = { ...source.collection, groups };
  return {
    collection,
    originalGroups,
    originalMembers,
    ...(multi
      ? { targetDefinitions }
      : { definitions: selectedDefinitions(collection, source.definitions) }),
  };
}

export function expansionNotice(
  rows: ReturnType<typeof sourceRows>,
  selection: string[],
  count = rows.length,
) {
  const ids = new Set(selection);
  const n = rows.filter((row) =>
    row.groups.some((g) => ids.has(g.groupId)),
  ).length;
  if (!ids.size) return "请选择要保存的组合。";
  const total = ids.size * count;
  return (
    (n > 1 ? "跨版组合将作为通用配置。" : "") +
    "每版 " +
    ids.size +
    " 组，应用到 " +
    count +
    " 版将展开为 " +
    total +
    " 组。" +
    (n > 1 ? "保留原版本分配请从原报告整轮重跑。" : "")
  );
}

export function editStableVersion(
  binding: StableBinding,
  id: string,
  collection: Collection,
  excluded: string[],
) {
  const changes = { ...binding.changes };
  if (
    !excluded.length &&
    targetFingerprint(collection) ===
      targetFingerprint(binding.snapshot.collection)
  )
    delete changes[id];
  else changes[id] = { collection, excluded };
  return { ...binding, changes };
}

// While editing, each version of a stable snapshot may use the same group
// IDs. The picker must address each occurrence separately.
export function editorSource(
  draft: BuildDraft,
  descriptor: CaseTargets,
  current: string,
  binding?: StableBinding,
): CaseSource {
  const targetDefinitions: TargetDefinitions[] = [];
  const groups: ExecutionGroup[] = [];
  const excluded: string[] = [];
  for (const row of caseTargetRows(draft.target, descriptor)) {
    const id = String(row[descriptor.itemIdKey]);
    const selection = binding ? stableVersion(binding, id) : draft;
    const definitions =
      binding?.snapshot.definitions ??
      draft.targetDrafts?.find((b) => b.targetItemId === id)?.definitions ??
      [];
    targetDefinitions.push({ targetItemId: id, definitions });
    for (const group of selection.collection.groups ?? []) {
      if (!binding && group.targetItemId !== id) continue;
      const groupId = binding ? crypto.randomUUID() : group.groupId;
      groups.push({ ...group, targetItemId: id, groupId });
      if (selection.excluded?.includes(group.groupId)) excluded.push(groupId);
    }
  }
  return {
    target: draft.target,
    descriptor,
    current,
    excluded,
    targetDefinitions,
    collection: {
      ...(binding?.snapshot.collection ?? draft.collection),
      cases: [],
      groups,
    },
    source: "本轮编辑",
  };
}
