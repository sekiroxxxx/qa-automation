import {
  collectionMembers,
  type CaseTargets,
  type Collection,
  type TaskRequest,
  type TaskPreview,
  type CaseDefinition,
  type Diagnostic,
  type ParameterSchema,
} from "@qa/automation-contracts";
import type { PreviewContext } from "../../shared/automationHost.js";
import {
  automaticBuildTarget,
  automaticVersions,
  projectIdentity,
  defaultCreatorSettings,
  type CreatorSettings,
} from "./automaticBuild.js";
import { expandWorkspace } from "./versionChoices.js";
import { draftIdentity, type BuildDraft } from "./buildDraft.js";
import { singleBucket } from "./buildTargets.js";
import {
  caseTargetRows,
  currentCatalog,
  targetDefinitionsForPreview,
  targetFingerprint,
} from "./targetDrafts.js";
import { selectedDefinitions, stablePreview } from "./stableCases.js";

export type CreatorMode = NonNullable<CreatorSettings["previewScope"]>;
type FieldRule = ParameterSchema & {
  builderRequired?: boolean;
  allowEmpty?: boolean;
  maxLength?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  multipleOf?: number;
};
export function fieldIssue(
  field: FieldRule,
  value: unknown,
): string | undefined {
  if (field.enum && !field.enum.some((choice) => Object.is(value, choice)))
    return "请选择当前版本支持的候选值";
  if (Object.hasOwn(field, "const") && !Object.is(field.const, value))
    return "取值不符合固定值";
  if (field.type === "string") {
    if (typeof value !== "string") return "请填写文本";
    if (!value.trim() && (field.builderRequired || field.allowEmpty === false))
      return "此字段不能为空";
    const size = Array.from(value).length;
    if (field.minLength !== undefined && size < field.minLength)
      return "至少输入 " + field.minLength + " 个字符";
    if (field.maxLength !== undefined && size > field.maxLength)
      return "最多输入 " + field.maxLength + " 个字符";
    if (field.pattern) {
      try {
        if (!new RegExp(field.pattern, "u").test(value))
          return field.description || "格式不符合执行器规则 " + field.pattern;
      } catch {
        return "执行器提供的格式规则无效，请重新获取用例";
      }
    }
  }
  if (field.type === "boolean" && typeof value !== "boolean")
    return "请选择开或关";
  if (field.type === "number" || field.type === "integer") {
    if (typeof value !== "number" || !Number.isFinite(value))
      return "请输入数字";
    if (field.type === "integer" && !Number.isInteger(value))
      return "请输入整数";
    if (field.minimum !== undefined && value < field.minimum)
      return "不能小于 " + field.minimum;
    if (field.maximum !== undefined && value > field.maximum)
      return "不能大于 " + field.maximum;
    if (
      typeof field.exclusiveMinimum === "number" &&
      value <= field.exclusiveMinimum
    )
      return "必须大于 " + field.exclusiveMinimum;
    if (
      typeof field.exclusiveMaximum === "number" &&
      value >= field.exclusiveMaximum
    )
      return "必须小于 " + field.exclusiveMaximum;
  }
}

export function selectionIssues(
  collection: Collection,
  definitions: CaseDefinition[],
  targetItemId?: string,
): Diagnostic[] {
  const issues: Diagnostic[] = [];
  const groups =
    collection.groups ??
    collection.cases.map((m) => ({
      members: [m],
      groupId: undefined,
      scopeId: undefined,
      targetItemId: undefined,
    }));
  for (const group of groups) {
    if (group.targetItemId !== targetItemId) continue;
    const fields = new Map<string, unknown>();
    const follows = group.members.some(
      (m) => m.parameters.useCurrentConfiguration === true,
    );
    for (const member of group.members) {
      const definition = definitions.find(
        (d) => d.id === member.caseId && d.revision === member.caseRevision,
      );
      const issue = (reason: string, fieldId?: string) =>
        issues.push({
          reason,
          fieldId,
          code: "INPUT_INVALID",
          status: "blocked",
          targetItemId,
          groupId: group.groupId,
          instanceId: member.instanceId,
          platformId: group.scopeId,
        });
      if (!definition) {
        issue("缺少匹配的用例修订");
        continue;
      }
      const params = member.parameters;
      if (!Object.keys(params).length) issue("请指定字段或沿用目标工程配置");
      if (
        follows &&
        (params.useCurrentConfiguration !== true ||
          Object.keys(params).length !== 1)
      )
        issue("同一组不能同时指定字段和沿用工程配置");
      if (!follows)
        for (const key of definition.parameters.required ?? []) {
          if (!Object.hasOwn(params, key)) issue("请选入必填字段", key);
        }
      for (const [key, value] of Object.entries(params)) {
        const schema = definition.parameters.properties?.[key];
        if (!schema) {
          issue("当前定义没有此字段", key);
          continue;
        }
        const error = fieldIssue(schema, value);
        if (error) issue(error, key);
        if (fields.has(key) && !Object.is(fields.get(key), value))
          issue("同组成员的字段取值冲突", key);
        fields.set(key, value);
      }
    }
  }
  return issues;
}

function resolveInput(
  draft: BuildDraft,
  descriptor: CaseTargets | undefined,
  mode: CreatorMode,
  allocate: () => string,
) {
  const { target, collection } = draft;
  const multi =
    descriptor && Array.isArray(target[descriptor.itemsKey])
      ? descriptor
      : undefined;
  const rows = multi ? caseTargetRows(target, multi) : [target];
  const groupIds = new Map<string, string>(),
    memberIds = new Map<string, string>();
  if (mode === "all-platforms") {
    const versions = multi && automaticVersions(rows);
    if (
      !versions?.length ||
      versions.some((row) => row.dashboardPath !== versions[0].dashboardPath)
    )
      throw new Error("全部平台需要同一 Dashboard 下的版本队列。");
    const { groups, ...base } = collection;
    const settings = draft.creatorSettings ?? defaultCreatorSettings;
    if (versions.some((v) => !v.projectPath) && !settings.projectRoot.trim())
      throw new Error("请指定新建工程根目录。");
    return {
      target: automaticBuildTarget(settings, versions),
      collection: { ...base, cases: [], title: "Dashboard 自动构建" },
      originalGroups: groupIds,
      originalMembers: memberIds,
    };
  }
  const buildTarget = multi ? target : { ...target, platformIds: [] };
  if (mode === "stable") {
    if (!draft.stable) throw new Error("请选择本轮使用的稳定用例修订。");
    return {
      target: buildTarget,
      ...stablePreview(draft.stable, buildTarget, multi, allocate),
    };
  }
  const excluded = new Set(draft.excluded);
  const scope: Collection = collection.groups
    ? {
        ...collection,
        groups: collection.groups.filter((g) => !excluded.has(g.groupId)),
      }
    : {
        ...collection,
        cases: collection.cases.filter((m) => !excluded.has(m.instanceId)),
      };
  if (!collectionMembers(scope).length) throw new Error("请选择至少一个组合。");
  const base = {
    target: buildTarget,
    collection: scope,
    originalGroups: groupIds,
    originalMembers: memberIds,
  };
  if (multi) {
    const groups = scope.groups ?? [];
    scope.groups = rows.flatMap((row) => {
      const chosen = groups.filter(
        (g) => g.targetItemId === row[multi.itemIdKey],
      );
      if (chosen.some((g) => !g.members.length))
        throw new Error("请为 Creator " + row.version + " 选择有效组合。");
      return chosen;
    });
    if (scope.groups.length !== groups.length)
      throw new Error("存在未关联版本项的组合，请重新核对。");
    return {
      ...base,
      targetDefinitions: targetDefinitionsForPreview(
        { ...draft, collection: scope },
        multi,
        true,
      ),
    };
  }
  const bucket = singleBucket(draft);
  const defs =
    bucket && descriptor
      ? currentCatalog(
          bucket,
          targetFingerprint(
            { ...buildTarget, [descriptor.itemIdKey]: bucket.targetItemId },
            collection.pluginId,
          ),
          "Creator " + target.version,
        )
      : (draft.definitions ?? []);
  // Missing revisions are diagnosed per member before a request can be sent.
  const members = collectionMembers(scope);
  const matched = defs.filter((d) =>
    members.some((m) => m.caseId === d.id && m.caseRevision === d.revision),
  );
  return {
    ...base,
    definitions: members.every((m) =>
      matched.some((d) => d.id === m.caseId && d.revision === m.caseRevision),
    )
      ? selectedDefinitions(scope, defs)
      : matched,
  };
}

export function effectiveInput(
  draft: BuildDraft,
  descriptor: CaseTargets | undefined,
  mode: CreatorMode,
  allocate: () => string = () => crypto.randomUUID(),
) {
  if (draft.choices && (!descriptor || mode !== "selected-groups"))
    throw new Error("当前逐版选择只能按显式组合预览。");
  const workspace =
    descriptor && draft.choices
      ? expandWorkspace(draft, descriptor, allocate)
      : undefined;
  const resolved = workspace ?? resolveInput(draft, descriptor, mode, allocate);
  const { originalGroups, originalMembers, target, collection } = resolved;
  const request: TaskRequest = {
    target,
    collection,
    ...("targetDefinitions" in resolved && resolved.targetDefinitions
      ? { targetDefinitions: resolved.targetDefinitions }
      : "definitions" in resolved
        ? { definitions: resolved.definitions }
        : {}),
    chainId: collection.chainId,
    title: collection.title,
    requestId: allocate(),
  };
  const issues = request.targetDefinitions
    ? request.targetDefinitions.flatMap((d) =>
        selectionIssues(request.collection, d.definitions, d.targetItemId),
      )
    : selectionIssues(request.collection, request.definitions ?? []);
  if (mode === "selected-groups") {
    if (workspace) issues.unshift(...workspace.problems);
    if (!workspace && descriptor && request.targetDefinitions) {
      for (const row of caseTargetRows(request.target, descriptor)) {
        const targetItemId = String(row[descriptor.itemIdKey]);
        if (
          !request.collection.groups?.some(
            (g) => g.targetItemId === targetItemId,
          )
        )
          issues.push({
            code: "TARGET_WITHOUT_GROUPS",
            status: "blocked",
            targetItemId,
            reason: "此版本未选择组合，可返回选择或仅预览其他就绪组合。",
          });
      }
    }
    for (const group of request.collection.groups ?? []) {
      const bucket = group.targetItemId
        ? draft.targetDrafts?.find((b) => b.targetItemId === group.targetItemId)
        : draft.singleItem;
      if (!workspace && bucket?.attempt?.status === "failed") {
        for (const issue of issues.filter((d) => d.groupId === group.groupId))
          issue.reason =
            "本版取例失败，原组合已保留。请重新取例或仅预览其他就绪组合。";
      }
      if (!bucket?.toolsChanged) continue;
      for (const m of group.members) {
        const fieldId = Object.keys(m.parameters).find((k) =>
          k.endsWith(".apiLevel"),
        );
        if (fieldId)
          issues.push({
            code: "TOOLS_CHANGED",
            status: "blocked",
            targetItemId: group.targetItemId,
            groupId: group.groupId,
            instanceId: m.instanceId,
            fieldId,
            reason: "工具配置已变更，请重新获取此版本的候选值。",
          });
      }
    }
  }
  const sources = Object.values(workspace?.sources ?? {});
  const shared = sources[0];
  const stable =
    mode === "stable"
      ? draft.stable?.snapshot.stable
      : shared &&
          sources.length === (request.targetDefinitions?.length ?? 1) &&
          sources.every(
            (s) =>
              s.familyId === shared.familyId && s.revision === shared.revision,
          )
        ? shared
        : undefined;
  const targets =
    descriptor && Array.isArray(request.target[descriptor.itemsKey])
      ? caseTargetRows(request.target, descriptor).map((row) =>
          String(row[descriptor.itemIdKey]),
        )
      : draft.singleItem
        ? [draft.singleItem.targetItemId]
        : [];
  const origin: PreviewContext["origin"] = {
    ...(stable && {
      stable: {
        familyId: stable.familyId,
        revision: stable.revision,
        parentRevision: stable.parentRevision,
      },
    }),
    targets: targets.map((targetItemId) => ({
      targetItemId,
      bindingRev: draft.bindingRevisions?.[targetItemId] ?? 0,
      ...(workspace?.sources[
        request.targetDefinitions ? targetItemId : "single"
      ] && {
        stable:
          workspace.sources[
            request.targetDefinitions ? targetItemId : "single"
          ],
      }),
    })),
    members:
      request.collection.groups?.flatMap((g) =>
        g.members.map((m) => ({
          targetItemId: g.targetItemId,
          groupId: g.groupId,
          instanceId: m.instanceId,
          sourceGroupId: originalGroups.get(g.groupId) ?? g.groupId,
          sourceInstanceId: originalMembers.get(m.instanceId) ?? m.instanceId,
        })),
      ) ??
      request.collection.cases.map((m) => ({
        instanceId: m.instanceId,
        sourceInstanceId: m.instanceId,
      })),
  };
  return { request, origin, issues, originalGroups, originalMembers };
}

// A subset gets its own preview and permit. Never edit the stored selection or
// treat an unverified group as executable on the original permit.
export function subsetForPreview(
  input: ReturnType<typeof effectiveInput>,
  plan: TaskPreview,
  descriptor?: CaseTargets,
) {
  const { request, origin, issues } = input;
  const groups = request.collection.groups;
  if (
    plan.canStart ||
    !groups?.length ||
    request.target.buildMode === "automatic"
  )
    return;
  const blocked = issues.length
    ? issues
    : (plan.diagnostics?.filter((d) => d.status === "blocked") ?? []);
  const emptyTargets = new Set(
    issues
      .filter(
        (d) =>
          d.code === "TARGET_WITHOUT_GROUPS" &&
          d.targetItemId &&
          !groups.some((g) => g.targetItemId === d.targetItemId),
      )
      .map((d) => d.targetItemId),
  );
  if (
    blocked.some((d) =>
      !d.groupId
        ? !emptyTargets.has(d.targetItemId)
        : !groups.some(
            (g) => g.groupId === d.groupId && g.targetItemId === d.targetItemId,
          ),
    )
  )
    return;
  if (
    !issues.length &&
    (plan.groups?.length !== groups.length ||
      groups.some((g, i) => {
        const verdict = plan.groups?.[i];
        return (
          !verdict ||
          verdict.groupId !== g.groupId ||
          verdict.targetItemId !== g.targetItemId ||
          !["blocked", "ready"].includes(verdict.status)
        );
      }))
  )
    return;
  const keep = groups.filter(
    (g, i) =>
      !blocked.some((d) => d.groupId === g.groupId) &&
      (issues.length || plan.groups?.[i].status === "ready"),
  );
  if (!keep.length || (keep.length === groups.length && !emptyTargets.size))
    return;
  const selected = new Set(keep.map((g) => g.targetItemId));
  const ids = new Set(keep.map((g) => g.groupId));
  const collection = { ...request.collection, groups: keep };
  const next: TaskRequest = {
    ...request,
    collection,
    requestId: crypto.randomUUID(),
  };
  const omitted = groups
    .filter((g) => !ids.has(g.groupId))
    .map((g) => {
      const target =
        descriptor &&
        request.targetDefinitions &&
        caseTargetRows(request.target, descriptor).find(
          (row) => row[descriptor.itemIdKey] === g.targetItemId,
        );
      return (
        (target &&
        groups.some((other) => other !== g && other.title === g.title)
          ? "Creator " + target.version + " · "
          : "") + g.title
      );
    });
  if (request.targetDefinitions && descriptor) {
    const allRows = caseTargetRows(request.target, descriptor);
    for (const row of allRows) {
      const id = String(row[descriptor.itemIdKey]);
      if (emptyTargets.has(id)) {
        const problem = issues.find(
          (d) => d.targetItemId === id && d.code === "TARGET_WITHOUT_GROUPS",
        );
        omitted.push(
          "Creator " +
            row.version +
            "（" +
            (problem?.reason ?? "未选择组合") +
            "）",
        );
      }
    }
    const rows = allRows.filter((row) =>
      selected.has(String(row[descriptor.itemIdKey])),
    );
    next.target = { ...request.target, [descriptor.itemsKey]: rows };
    next.targetDefinitions = request.targetDefinitions
      .filter((t) => selected.has(t.targetItemId))
      .map((t) => ({
        ...t,
        definitions: selectedDefinitions(
          {
            ...collection,
            groups: keep.filter((g) => g.targetItemId === t.targetItemId),
          },
          t.definitions,
        ),
      }));
  } else if (request.definitions)
    next.definitions = selectedDefinitions(collection, request.definitions);
  else return;
  return {
    omitted,
    input: {
      ...input,
      request: next,
      issues: [],
      origin: {
        ...origin,
        targets: request.targetDefinitions
          ? origin.targets?.filter((t) => selected.has(t.targetItemId))
          : origin.targets,
        members: origin.members?.filter((m) => m.groupId && ids.has(m.groupId)),
      },
    },
  };
}

// Use deterministic placeholders only for comparison. A real preview gets one
// allocation of independent execution IDs and its reverse lookup.
export function effectiveFingerprint(
  draft: BuildDraft,
  descriptor: CaseTargets | undefined,
  mode: CreatorMode,
) {
  let n = 0;
  const { request, origin } = effectiveInput(
    draft,
    descriptor,
    mode,
    () => "slot-" + ++n,
  );
  return targetFingerprint({
    draftId: draftIdentity(draft),
    mode,
    request,
    origin,
  });
}

// Compare the selected scope only. Position, diagnostics and unselected
// catalogs are not executable input. Changes while input is invalid cannot
// resurrect a previously permitted preview.
export function creatorMode(
  draft: BuildDraft,
  automatic: boolean,
): CreatorMode {
  if (draft.choices) return "selected-groups";
  const choice = draft.creatorSettings?.previewScope;
  if (choice === "stable" || choice === "selected-groups") return choice;
  const rows =
    automatic && Array.isArray(draft.target.versionItems)
      ? automaticVersions(draft.target.versionItems)
      : undefined;
  return rows?.length &&
    rows.every((r) => r.dashboardPath === rows[0].dashboardPath)
    ? "all-platforms"
    : "selected-groups";
}
function effectiveKey(
  draft: BuildDraft,
  descriptor: CaseTargets,
  automatic: boolean,
) {
  try {
    return effectiveFingerprint(
      draft,
      descriptor,
      creatorMode(draft, automatic),
    );
  } catch {
    return undefined;
  }
}
function bindings(draft: BuildDraft, descriptor: CaseTargets) {
  const items = draft.target[descriptor.itemsKey];
  const rows = Array.isArray(items)
    ? items
    : draft.singleItem
      ? [
          {
            ...draft.target,
            [descriptor.itemIdKey]: draft.singleItem.targetItemId,
          },
        ]
      : [];
  return new Map<string, string>(
    rows.map((row) => [
      row[descriptor.itemIdKey],
      projectIdentity(row, draft.creatorSettings ?? defaultCreatorSettings),
    ]),
  );
}
export function advanceDraft(
  previous: BuildDraft,
  next: BuildDraft,
  descriptor: CaseTargets,
  automatic: boolean,
): BuildDraft {
  if (previous === next || next.collection.pluginId !== "creator-build")
    return next;
  if (
    !next.singleItem &&
    next.target.launchMode === "direct" &&
    !Array.isArray(next.target[descriptor.itemsKey]) &&
    !next.definitions?.length
  )
    next = { ...next, singleItem: { targetItemId: crypto.randomUUID() } };
  const replaced = draftIdentity(previous) !== draftIdentity(next);
  const before = bindings(previous, descriptor);
  const revisions = Object.fromEntries(
    [...bindings(next, descriptor)].map(([id, binding]) => [
      id,
      (previous.bindingRevisions?.[id] ?? 0) +
        (before.has(id) && before.get(id) !== binding ? 1 : 0),
    ]),
  );
  const uses = next.preparationUses ?? previous.preparationUses;
  const updated: BuildDraft = {
    ...next,
    bindingRevisions: replaced ? {} : revisions,
  };
  if (uses?.length)
    updated.preparationUses = uses.flatMap((use) => {
      if (use.releaseId) return [use];
      if (
        !replaced &&
        use.draftId === draftIdentity(next) &&
        revisions[use.targetItemId] === use.bindingRev
      )
        return [use];
      return use.managementOnly
        ? []
        : [{ ...use, releaseId: crypto.randomUUID() }];
    });
  if (replaced)
    return {
      ...updated,
      inputRev: 0,
      preparationUses: undefined,
      toolReadbacks: undefined,
    };
  const oldKey = effectiveKey(previous, descriptor, automatic);
  const newKey = effectiveKey(updated, descriptor, automatic);
  return {
    ...updated,
    inputRev:
      (previous.inputRev ?? 0) +
      (oldKey === newKey && newKey !== undefined ? 0 : 1),
  };
}
