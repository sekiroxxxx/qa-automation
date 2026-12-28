import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  automaticPlanSchema,
  collectionMembers,
  caseTargetIds,
  queueDescriptorSchema,
  executionVerificationSchema,
  verificationSchema,
  type CaseTargets,
  type AutomationTask,
  type ExpectedItem,
  type Verification,
  type TaskPreview,
  type TaskRequest,
} from "@qa/automation-contracts";

import {
  validateAutomaticPlan,
  discoveredScope,
} from "./automatic-accounting.js";

function observationChecks(plan?: Verification) {
  return !!plan && plan.checks.every((check) =>
    check.id !== "native-build" && (!check.required || check.expected != null));
}

const expectationSchema = z.object({
  id: z.string(),
  title: z.string(),
  targetItemId: z.string().optional(),
  platformId: z.string().optional(),
  groupId: z.string().optional(),
  instanceId: z.string().optional(),
  caseId: z.string().optional(),
  verification: executionVerificationSchema.optional(),
  itemVerification: z.literal(true).optional(),
  disposition: z.enum(["blocked", "not-applicable"]).optional(),
}).refine(
  (item) => item.itemVerification
    ? !item.platformId && !item.groupId && !item.targetItemId && observationChecks(item.verification)
    : item.platformId || !item.verification || verificationSchema.safeParse(item.verification).success,
  "单目标验证缺少原生构建检查",
);
const scopeSchema = z.object({
  legacy: z.boolean(),
  caseTargets: queueDescriptorSchema.optional(),
  target: z.record(z.string(), z.unknown()).optional(),
  requestDigest: z.string().optional(),
  automaticPlan: automaticPlanSchema.optional(),
  items: z.array(expectationSchema),
  groups: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      memberIds: z.array(z.string()),
      scopeId: z.string().optional(),
      targetItemId: z.string().optional(),
      platformId: z.string().optional(),
      verification: verificationSchema.optional(),
    }),
  ),
});
export type ConfirmedScope = z.infer<typeof scopeSchema>;
export const receiptSchema = z.object({
  pluginId: z.string(),
  pluginVersion: z.string(),
  chainId: z.string(),
  collectionId: z.string(),
  taskId: z.string(),
  requestId: z.string(),
  previewId: z.string(),
  scope: scopeSchema,
});
export type ScopeReceipt = z.infer<typeof receiptSchema>;

function requestDigest(request: TaskRequest) {
  const canonical = JSON.stringify(request, (_key, value) => {
    if (!value || typeof value !== "object" || Array.isArray(value))
      return value;
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, value[key]]),
    );
  });
  return createHash("sha256").update(canonical).digest("hex");
}
export function hasFinalReport(task: AutomationTask) {
  return (
    task.lifecycle === "finished" ||
    Boolean(task.caseTargets && task.lifecycle === "unknown" && task.finishedAt)
  );
}
function groupsInPlanOrder(request: TaskRequest, descriptor?: CaseTargets) {
  if (!request.targetDefinitions) return request.collection.groups;
  if (!descriptor) throw new Error("链路未声明多目标用例能力");
  const ids = caseTargetIds(request.target, descriptor);
  const groups = request.collection.groups ?? [];
  if (
    request.targetDefinitions.some((t) => !ids.includes(t.targetItemId)) ||
    groups.some((g) => !g.targetItemId || !ids.includes(g.targetItemId))
  )
    throw new Error("组合或定义不属于所选目标项");
  return ids.flatMap((id) => groups.filter((g) => g.targetItemId === id));
}

// A platform plan expands each selected instance once per platform. The
// execution id is opaque and must never be split to recover its owner.
function validatePlatformPlan(request: TaskRequest, preview: TaskPreview) {
  const { mode, platforms } = request.target;
  if ((mode !== "configuration" && mode !== "build") ||
      !Array.isArray(platforms) || !platforms.length ||
      platforms.some((id) => typeof id !== "string" || !id) ||
      new Set(platforms).size !== platforms.length)
    throw new Error("按平台验证需要明确的执行模式和唯一的平台清单");
  const members = collectionMembers(request.collection);
  const groups = request.collection.groups;
  const owners = new Map(groups?.flatMap((g) =>
    g.members.map((m) => [m.instanceId, g.groupId] as const)));
  const count = members.length * platforms.length;
  const items = new Map(preview.items.map((row) => [row.id, row]));
  const expected = preview.expectedItems;
  if (!count || preview.selectedCount !== members.length || preview.resolvedCount !== count ||
      expected?.length !== count || preview.items.length !== count || items.size !== count ||
      (!groups && preview.groups?.length) || preview.groups?.some((g) => g.verification))
    throw new Error("按平台展开的执行清单数量或分组不一致");
  const remaining = new Map(members.map((m) => [m.instanceId, new Set(platforms)]));
  const submissions = new Set<string>();
  for (const item of expected) {
    const { instanceId, groupId, platformId, verification } = item;
    const row = items.get(item.id);
    if (!instanceId || !platformId || !remaining.get(instanceId)?.delete(platformId) ||
        groupId !== owners.get(instanceId) || item.targetItemId !== undefined ||
        !row || row.instanceId !== instanceId || row.groupId !== groupId ||
        row.platformId !== platformId || row.targetItemId !== undefined || row.verification ||
        row.status === "pending" || (groups && row.status !== "ready"))
      throw new Error("执行项重复或与成员、组合、平台的归属不一致：" + item.id);
    const native = verification?.checks.find((check) => check.id === "native-build");
    if (!verification || (mode === "build" ? !native?.required : !!native))
      throw new Error("执行项缺少与执行模式一致的验证清单：" + item.id);
    if (mode === "build" && row.status === "ready")
      submissions.add(JSON.stringify([groupId, platformId]));
  }
  if (preview.plannedSubmissions !== submissions.size ||
      preview.groups?.some((g) => g.plannedSubmissions !== (mode === "build" ? platforms.length : 0)))
    throw new Error("预计提交次数与平台及执行模式不一致");
}

/** Unexpanded observations bind one check list to each instance. */
function validateObservationPlan(request: TaskRequest, preview: TaskPreview) {
  const selected = new Set(request.collection.cases.map((row) => row.instanceId));
  const matches = (row: ExpectedItem) =>
    selected.has(row.id) && row.instanceId === row.id &&
    !row.platformId && !row.targetItemId && !row.groupId;
  const expected = preview.expectedItems;
  if (!preview.itemVerification || !selected.size || request.collection.groups ||
      request.targetDefinitions || preview.automaticPlan || preview.groups ||
      preview.plannedSubmissions !== 0 || preview.selectedCount !== selected.size ||
      preview.resolvedCount !== selected.size || preview.items.length !== selected.size ||
      new Set(preview.items.map((row) => row.id)).size !== selected.size ||
      preview.items.some((row) => !matches(row) || row.verification || row.status !== "ready") ||
      expected?.length !== selected.size || new Set(expected.map((row) => row.id)).size !== selected.size ||
      expected.some((row) => !matches(row) || !observationChecks(row.verification)))
    throw new Error("单项观察必须逐一确认实例与独立预期，且不得提交构建");
}

export function validateGroupPlan(
  request: TaskRequest,
  preview: TaskPreview,
  descriptor?: CaseTargets,
  supportsGroupVerification = false,
  supportsPlatformVerification?: boolean,
  supportsItemVerification?: boolean,
) {
  // Live loading requires the capability. Offline reads use the frozen marker.
  if (supportsItemVerification || preview.itemVerification) {
    if (supportsItemVerification === false || descriptor || supportsGroupVerification ||
        supportsPlatformVerification || request.target.buildMode === "automatic")
      throw new Error("链路不支持独立的单项观察");
    if (preview.canStart) validateObservationPlan(request, preview);
    else if (supportsItemVerification === undefined)
      throw new Error("归档中没有可开始的单项观察计划");
    return;
  }
  if (request.target.buildMode === "automatic") {
    if (preview.canStart && supportsGroupVerification && !preview.automaticPlan?.requiresGroupVerification)
      throw new Error("自动预览未确认发现后每组必须提供验证清单");
    return validateAutomaticPlan(request, preview, descriptor);
  }
  if (preview.automaticPlan) throw new Error("手工构建预览混入自动规则");
  const groups = groupsInPlanOrder(request, descriptor);
  if (!preview.canStart) return;
  const expected = preview.expectedItems;
  if (expected && new Set(expected.map((i) => i.id)).size !== expected.length)
    throw new Error("预期执行项清单编号重复");
  // An offline archive uses the frozen expansion. A live chain must opt in.
  if (supportsPlatformVerification || preview.items.some((item) => item.platformId) ||
      expected?.some((item) => item.platformId || item.verification)) {
    if (supportsPlatformVerification === false || supportsGroupVerification || descriptor || request.targetDefinitions)
      throw new Error("链路未声明独立的按平台验证能力");
    validatePlatformPlan(request, preview);
    if (!groups) return;
  }
  if (!groups) {
    if (preview.groups?.some((group) => group.verification))
      throw new Error("验证清单缺少对应的执行组合");
    if (supportsGroupVerification || preview.items.some((item) => item.verification)) {
      const selected = new Set(request.collection.cases.map((item) => item.instanceId));
      const matches = (item: ExpectedItem) =>
        selected.has(item.id) && item.groupId === undefined &&
        item.targetItemId === undefined &&
        (item.instanceId === undefined || item.instanceId === item.id);
      if (
        !selected.size || preview.groups?.length ||
        preview.resolvedCount !== selected.size ||
        preview.items.length !== selected.size ||
        new Set(preview.items.map((item) => item.id)).size !== selected.size ||
        preview.items.some((item) => item.status !== "ready" || !item.verification || !matches(item))
      )
        throw new Error("可启动的单目标预览必须为每个所选用例提供唯一的验证清单");
      if (expected && (expected.length !== selected.size || !expected.every(matches)))
        throw new Error("单目标验证清单与预期执行项不一致");
    }
    return;
  }
  if (
    request.targetDefinitions &&
    descriptor &&
    caseTargetIds(request.target, descriptor).some(
      (id) => !groups.some((g) => g.targetItemId === id),
    )
  )
    throw new Error("可启动的预览遗漏已选目标项");
  const targetForGroup = new Map(
    groups.map((g) => [g.groupId, g.targetItemId]),
  );
  const summaries = preview.groups ?? [];
  const byId = new Map(
    groups.map((g) => [g.groupId, new Set(g.members.map((m) => m.instanceId))]),
  );
  if (
    !groups.length ||
    summaries.length !== groups.length ||
    summaries.some(
      (g, i) =>
        g.groupId !== groups[i].groupId ||
        g.targetItemId !== groups[i].targetItemId ||
        g.status !== "ready" ||
        (g.title !== undefined && g.title !== groups[i].title),
    )
  )
    throw new Error("可启动的预览必须按选择顺序确认每个执行组合");
  if (supportsGroupVerification) {
    const missing = summaries.find((group) => !group.verification);
    if (missing) throw new Error("可启动的组合缺少验证清单：" + missing.groupId);
  }
  if (!expected) throw new Error("分组预览缺少唯一的预期执行项清单");
  const planned = new Set<string>();
  for (const item of expected) {
    if (
      !item.groupId ||
      !item.instanceId ||
      item.targetItemId !== targetForGroup.get(item.groupId) ||
      !byId.get(item.groupId)?.has(item.instanceId)
    )
      throw new Error("预期执行项与所选组合、成员归属不一致");
    planned.add(item.instanceId);
  }
  for (const g of groups)
    if (!g.members.length || g.members.some((m) => !planned.has(m.instanceId)))
      throw new Error("可启动的预览漏掉已选组合成员：" + g.title);
  const expectedById = new Map(expected.map((i) => [i.id, i]));
  const expectedIds = new Set(expectedById.keys());
  for (const row of preview.items) {
    const ref = expectedById.get(row.id);
    if (
      request.targetDefinitions &&
      ref &&
      (ref.targetItemId !== row.targetItemId ||
        ref.groupId !== row.groupId ||
        ref.instanceId !== row.instanceId)
    )
      throw new Error("预览明细与预期执行项归属不一致");
    if (
      row.groupId !== undefined &&
      (!byId.has(row.groupId) ||
        row.targetItemId !== targetForGroup.get(row.groupId) ||
        (row.instanceId !== undefined &&
          !byId.get(row.groupId)!.has(row.instanceId)))
    )
      throw new Error("预览分项的组合或成员归属不一致：" + row.id);
    if (
      row.status !== "ready" &&
      (row.groupId !== undefined ||
        planned.has(row.instanceId ?? row.id) ||
        expectedIds.has(row.id))
    )
      throw new Error("可启动的预览包含尚未就绪的必需项：" + row.title);
  }
}

// A verified, ungrouped selection has one execution per instance. Unlike
// legacy previews, its item identities are binding even without expectedItems.
export function expectedExecutions(
  preview: TaskPreview,
): ExpectedItem[] | undefined {
  if (preview.groups?.length || !preview.items.some((item) => item.verification))
    return preview.expectedItems;
  return preview.items.map(({ id, title, verification }) => ({
    id, title, instanceId: id, verification,
  }));
}

export function confirmedScope(
  request: TaskRequest,
  preview: TaskPreview,
  isTargetQueue: boolean,
  descriptor?: CaseTargets,
): ConfirmedScope | undefined {
  if (!preview.canStart) return;
  if (
    request.target.buildMode === "automatic" &&
    preview.automaticPlan &&
    descriptor
  )
    return {
      legacy: false,
      caseTargets: descriptor,
      target: structuredClone(request.target),
      requestDigest: requestDigest(request),
      automaticPlan: structuredClone(preview.automaticPlan),
      items: [],
      groups: [],
    };
  const members = collectionMembers(request.collection);
  const byId = new Map(members.map((m) => [m.instanceId, m]));
  const groups = (groupsInPlanOrder(request, descriptor) ?? []).map((g, index) => ({
    id: g.groupId,
    title: g.title,
    memberIds: g.members.map((m) => m.instanceId),
    scopeId: g.scopeId,
    targetItemId: g.targetItemId,
    verification: structuredClone(preview.groups?.[index]?.verification),
  }));
  const executions = expectedExecutions(preview);
  if (executions !== undefined) {
    const expanded = executions.some((item) => item.platformId);
    const dispositions = new Map(preview.items.flatMap(({ platformId, id, status }) =>
      platformId && (status === "blocked" || status === "not-applicable") ? [[id, status] as const] : []));
    return {
      legacy: false,
      ...((request.targetDefinitions || expanded || preview.itemVerification) && {
        caseTargets: descriptor,
        requestDigest: requestDigest(request),
        target: structuredClone(request.target),
      }),
      groups,
      items: executions.map((item) => ({
        id: item.id,
        title: item.title ?? item.id,
        targetItemId: item.targetItemId,
        platformId: item.platformId,
        disposition: dispositions.get(item.id),
        groupId: item.groupId,
        instanceId: item.instanceId,
        caseId: item.instanceId ? byId.get(item.instanceId)?.caseId : undefined,
        verification: structuredClone(item.verification),
        itemVerification: preview.itemVerification,
      })),
    };
  }
  // Pre-manifest archives can only be reconciled when the preview unambiguously
  // enumerated the selected instances. Deferred expansion and count-only plans
  // do not promise a result per selected case.
  if (
    isTargetQueue ||
    !members.length ||
    preview.resolvedCount !== members.length ||
    preview.items.length !== members.length ||
    new Set(preview.items.map((i) => i.id)).size !== members.length ||
    !preview.items.every((i) => i.status === "ready" && byId.has(i.id))
  )
    return;
  return {
    legacy: true,
    groups,
    items: preview.items.map((i) => ({
      id: i.id,
      title: i.title,
      instanceId: i.id,
      caseId: byId.get(i.id)!.caseId,
    })),
  };
}

/** Order matters for QA's groups and chosen members, not for receipt arrival. */
export function sameConfirmedScope(
  a: ConfirmedScope,
  b: ConfirmedScope | undefined,
) {
  if (
    !b ||
    a.legacy !== b.legacy ||
    a.requestDigest !== b.requestDigest ||
    !isDeepStrictEqual(a.automaticPlan, b.automaticPlan) ||
    !isDeepStrictEqual(a.caseTargets, b.caseTargets) ||
    !isDeepStrictEqual(a.target, b.target) ||
    a.groups.length !== b.groups.length ||
    a.items.length !== b.items.length
  )
    return false;
  const actual = new Map(b.items.map((i) => [i.id, i]));
  return (
    a.groups.every((g, i) => {
      const other = b.groups[i];
      return (
        g.id === other.id &&
        g.title === other.title &&
        g.scopeId === other.scopeId &&
        g.targetItemId === other.targetItemId &&
        isDeepStrictEqual(g.verification, other.verification) &&
        g.memberIds.length === other.memberIds.length &&
        g.memberIds.every((id, j) => id === other.memberIds[j])
      );
    }) &&
    actual.size === a.items.length &&
    a.items.every((i) => {
      const other = actual.get(i.id);
      return (
        other &&
        i.groupId === other.groupId &&
        i.targetItemId === other.targetItemId &&
        i.platformId === other.platformId &&
        i.disposition === other.disposition &&
        i.instanceId === other.instanceId &&
        i.itemVerification === other.itemVerification &&
        isDeepStrictEqual(i.verification, other.verification) &&
        i.caseId === other.caseId
      );
    })
  );
}

function terminal(status: string) {
  return status !== "pending" && status !== "running";
}

/** During execution, only validate rows already reported. Missing rows may still arrive. */
function accountLiveOwnership(
  task: AutomationTask,
  scope?: ConfirmedScope,
): AutomationTask {
  if (!scope?.target) return task;
  const expected = new Map(scope.items.map((i) => [i.id, i]));
  const groups = new Map(scope.groups.map((g) => [g.id, g]));
  const errors: string[] = [];
  const seenItems = new Set<string>(),
    seenGroups = new Set<string>();
  for (const group of task.groups ?? []) {
    if (
      !groups.has(group.groupId) ||
      groups.get(group.groupId)?.targetItemId !== group.targetItemId ||
      (scope.automaticPlan &&
        groups.get(group.groupId)?.platformId !== group.platformId) ||
      seenGroups.has(group.groupId)
    )
      errors.push("进度组合归属不一致或重复：" + group.groupId);
    seenGroups.add(group.groupId);
  }
  for (const item of task.items) {
    const ref = expected.get(item.id);
    if (
      !ref ||
      ref.groupId !== item.groupId ||
      (ref.platformId !== undefined && ref.platformId !== item.platformId) ||
      ref.targetItemId !== item.targetItemId ||
      ref.instanceId !== item.instanceId ||
      ref.caseId !== item.caseId ||
      seenItems.has(item.id)
    )
      errors.push("进度执行项归属不一致或重复：" + item.id);
    seenItems.add(item.id);
  }
  return errors.length
    ? { ...task, errors: [...task.errors, ...errors] }
    : task;
}

// Platform executions freeze comparison verdicts. Other manifests may describe
// an expectation in words, so their business values stay executor-owned.
function verificationIssues(
  label: string,
  verification: Verification,
  results: AutomationTask["items"][number]["checks"] = [],
  nativeTasks: AutomationTask["items"][number]["nativeTasks"] = [],
  compareVerdicts = false,
) {
  const issues: string[] = [];
  for (const check of verification.checks) {
    if (!check.required) continue;
    const matches = results.filter((result) => result.id === check.id);
    let reason;
    if (!matches.length) reason = "缺少结果";
    else if (matches.length > 1) reason = "结果重复";
    else if (
      check.expected !== undefined &&
      !isDeepStrictEqual(check.expected, matches[0].expected)
    )
      reason = "预期与确认清单不一致";
    else if (matches[0].status !== "passed") reason = "未通过";
    else if (matches[0].actual == null) reason = "缺少实测值";
    else if (check.id === "native-build") {
      const state = matches[0].actual;
      if (!nativeTasks.length || nativeTasks.some((task) => !task.id.trim()))
        reason = "缺少原生任务回报";
      else if (
        new Set(nativeTasks.map((task) => task.id)).size !== nativeTasks.length
      )
        reason = "原生任务回报重复";
      else if (
        (state !== "success" && state !== "passed") ||
        (check.expected !== undefined && state !== check.expected) ||
        nativeTasks.some((task) => task.state !== state)
      )
        reason = "原生任务状态与通过结论不一致";
      else continue;
    } else if (compareVerdicts && check.expected !== undefined &&
               !isDeepStrictEqual(matches[0].actual, check.expected))
      reason = "实测结论与确认的预期不一致";
    else continue;
    issues.push(`${label}必需检查「${check.title}」${reason}（${check.id}）`);
  }
  return issues;
}

/** Project a display verdict from the frozen scope; the backend record stays intact. */
export function accountResults(
  task: AutomationTask,
  scope?: ConfirmedScope,
  issue?: string,
  final = hasFinalReport(task),
): AutomationTask {
  const problems = issue ? [issue] : [];
  const affected = new Set<string>();
  const affectedItems = new Set<string>();
  if (scope?.automaticPlan) {
    scope = discoveredScope(task, scope, problems, final);
    if (scope.automaticPlan?.requiresGroupVerification) {
      for (const group of scope.groups) {
        if (group.verification) continue;
        affected.add(group.id);
        problems.push("发现的组合缺少验证清单：" + group.id);
      }
    }
  }
  if (!final) {
    const live = accountLiveOwnership(task, scope);
    return problems.length
      ? { ...live, errors: [...live.errors, ...problems] }
      : live;
  }
  if (scope) {
    const expanded = !scope.automaticPlan && scope.items.some((item) => item.platformId);
    if (scope.items.some((item) => item.itemVerification) &&
        (task.caseTargets || task.targetQueue || task.groups?.length ||
          !isDeepStrictEqual(task.requestedTarget, scope.target)))
      problems.push("单项观察回报与确认目标不一致");
    const groupResults = new Map(task.groups?.map((row) => [row.groupId, row]));
    const nativeOwners = new Map<string, string>();
    const submissions = new Map<string, string>();
    if (expanded) {
      if (task.caseTargets || task.targetQueue || !isDeepStrictEqual(task.requestedTarget, scope.target))
        problems.push("执行模式或平台与确认计划不一致");
      if (task.outcome === "passed" && !scope.items.some((item) => !item.disposition))
        problems.push("没有可执行的平台项却报告整轮通过");
      for (const group of task.groups ?? []) {
        if (group.platformId !== undefined ||
            group.nativeTasks?.some((native) => scope.target?.mode !== "build" ||
              !scope.items.some((item) => item.groupId === group.groupId && item.platformId === native.platformId))) {
          affected.add(group.groupId);
          problems.push("组合回报了未确认的平台或原生任务：" + group.groupId);
        }
      }
    }
    if (scope.caseTargets && scope.target) {
      if (
        !isDeepStrictEqual(task.caseTargets, scope.caseTargets) ||
        !isDeepStrictEqual(task.requestedTarget, scope.target)
      )
        problems.push("回报的目标范围与确认计划不一致");
      try {
        const planned = caseTargetIds(scope.target, scope.caseTargets);
        const actual = caseTargetIds(
          task.actualTarget ?? {},
          scope.caseTargets,
        );
        if (
          actual.length !== planned.length ||
          actual.some((id) => !planned.includes(id))
        )
          problems.push("目标项回报缺失或超出确认范围");
      } catch {
        problems.push("缺少唯一的目标项回报");
      }
      for (const row of [...(task.groups ?? []), ...task.items]) {
        if (!row.targetItemId || !row.groupId) continue;
        for (const native of row.nativeTasks ?? []) {
          const key = JSON.stringify([row.targetItemId, native.id]);
          const owner = nativeOwners.get(key);
          if (owner && owner !== row.groupId) {
            affected.add(owner);
            affected.add(row.groupId);
            problems.push("同一目标项的原生任务重复归入不同组：" + native.id);
          }
          nativeOwners.set(key, row.groupId);
        }
      }
    }
    const groupTitles = new Map(scope.groups.map((g) => [g.id, g.title]));
    for (const [index, group] of scope.groups.entries()) {
      const rows = (task.groups ?? []).filter((g) => g.groupId === group.id);
      if (rows.length !== 1 || !terminal(rows[0].status)) {
        affected.add(group.id);
        problems.push(
          "组合「" + group.title + "」缺少唯一终态结果（" + group.id + "）",
        );
      } else if (
        rows[0].title !== group.title ||
        rows[0].targetItemId !== group.targetItemId ||
        (scope.automaticPlan && rows[0].platformId !== group.platformId) ||
        (!scope.caseTargets && task.groups?.[index]?.groupId !== group.id)
      ) {
        affected.add(group.id);
        problems.push(
          "组合「" +
            group.title +
            "」结果的名称或顺序与确认计划不一致（" +
            group.id +
            "）",
        );
      } else if (
        (group.verification || expanded) &&
        (rows[0].status === "passed" || task.outcome === "passed")
      ) {
        const row = rows[0];
        if (
          row.status !== "passed" ||
          task.items.some(
            (item) => item.groupId === group.id && item.status !== "passed",
          )
        ) {
          affected.add(group.id);
          problems.push("组合「" + group.title + "」与成员或整轮的通过结论不一致");
        }
        if (!group.verification) continue;
        const issues = verificationIssues(
          `组合「${group.title}」（${group.id}）`,
          group.verification,
          row.checks,
          row.nativeTasks,
        );
        if (issues.length) {
          affected.add(group.id);
          problems.push(...issues);
        }
      }
    }
    const expectedIds = new Set(scope.items.map((i) => i.id));
    if (!scope.legacy)
      for (const group of task.groups ?? []) {
        if (!groupTitles.has(group.groupId)) {
          affected.add(group.groupId);
          problems.push(
            "回报了未在确认清单中的组合：" +
              group.title +
              "（" +
              group.groupId +
              "）",
          );
        }
      }
    const byItem = new Map<string, AutomationTask["items"]>();
    const byInstance = new Map<string, AutomationTask["items"]>();
    for (const row of task.items) {
      if (!scope.legacy && !expectedIds.has(row.id)) {
        if (row.groupId) affected.add(row.groupId);
        problems.push(
          "回报了未在确认清单中的执行项：" + row.title + "（" + row.id + "）",
        );
      }
      const same = byItem.get(row.id) ?? [];
      same.push(row);
      byItem.set(row.id, same);
      if (row.instanceId) {
        const sameInstance = byInstance.get(row.instanceId) ?? [];
        sameInstance.push(row);
        byInstance.set(row.instanceId, sameInstance);
      }
    }
    // Older plugins sometimes assigned unrelated result IDs without recording
    // member identity. Those archives do not establish a one-to-one mapping.
    const identitiesUsable =
      !scope.legacy ||
      !task.items.length ||
      scope.items.some((i) => byItem.has(i.id) || byInstance.has(i.id));
    if (identitiesUsable)
      for (const item of scope.items) {
        const rows =
          byItem.get(item.id) ??
          (scope.legacy ? byInstance.get(item.id) : undefined) ??
          [];
        const row = rows[0];
        if (
          rows.length === 1 &&
          terminal(row.status) &&
          row.targetItemId === item.targetItemId &&
          (item.platformId === undefined || row.platformId === item.platformId) &&
          (!expanded || (row.target === item.platformId && !row.targetItemId)) &&
          ((item.groupId === undefined && !item.verification) || row.groupId === item.groupId) &&
          (item.instanceId === undefined ||
            row.instanceId === item.instanceId ||
            (scope.legacy &&
              row.instanceId === undefined &&
              row.id === item.id)) &&
          (item.caseId === undefined || row.caseId === item.caseId)
        ) {
          if (expanded && item.disposition) {
            if (row.status !== item.disposition || row.nativeTasks.length ||
                (item.disposition === "blocked" && task.outcome === "passed")) {
              affectedItems.add(item.id);
              problems.push("执行项与预检结论不一致：" + item.id);
            }
            continue;
          }
          if (item.itemVerification && item.verification) {
            const label = `执行项「${item.title}」（${item.id}）`;
            const complete = row.status === "passed" || row.status === "failed";
            const plan = item.verification.checks;
            const results = new Map(row.checks.map((c) => [c.id, c]));
            const before = problems.length;
            if (row.platformId || row.nativeTasks.length || results.size !== row.checks.length ||
                row.checks.some((c) => !plan.some((p) => p.id === c.id)))
              problems.push(label + "检查重复或混入未确认的检查、平台或原生任务");
            let failed = false;
            for (const check of plan) {
              const c = results.get(check.id);
              if (!c && !check.required) continue;
              if (!c || !isDeepStrictEqual(c.expected, check.expected)) {
                problems.push(label + "缺少检查或预期不一致：" + check.id);
                continue;
              }
              if (!complete && (c.status === "skipped" || c.status === "unknown")) continue;
              const matches = isDeepStrictEqual(c.actual, check.expected);
              if (c.actual == null || c.status !== (matches ? "passed" : "failed"))
                problems.push(label + "缺少实测值或判定不一致：" + check.id);
              if (check.required && !matches) failed = true;
            }
            if ((complete && (row.status === "failed") !== failed) ||
                (task.outcome === "passed" && row.status !== "passed") ||
                (scope.items.length === 1 && task.outcome !== row.status))
              problems.push(label + "逐项结论与终态不一致");
            if (before !== problems.length || issue) affectedItems.add(item.id);
            continue;
          }
          if (item.verification && (row.status === "passed" || task.outcome === "passed")) {
            const label = `执行项「${item.title}」（${item.id}）`;
            // A group owns one native submission per platform. Flat fields
            // share the same platform task and must report the same identity.
            const native = expanded && item.groupId
              ? groupResults.get(item.groupId)?.nativeTasks?.filter((t) => t.platformId === item.platformId) ?? []
              : row.nativeTasks;
            const issues = verificationIssues(
              label,
              item.verification,
              row.checks,
              native,
              expanded,
            );
            if (expanded) {
              const building = scope.target?.mode === "build";
              if ((!building && row.checks.some((check) => check.id === "native-build")) ||
                  (item.groupId && row.nativeTasks.length) || native.length !== (building ? 1 : 0) ||
                  native.some((t) => t.platformId !== item.platformId)) {
                issues.push(label + "原生任务数量或平台归属不一致");
              } else if (building) {
                const key = JSON.stringify([item.groupId, item.platformId]);
                const id = native[0].id;
                if ((nativeOwners.has(id) && nativeOwners.get(id) !== key) ||
                    (submissions.has(key) && submissions.get(key) !== id))
                  issues.push(label + "同一平台执行单元与原生任务未一一对应");
                nativeOwners.set(id, key);
                submissions.set(key, id);
              }
            }
            if (row.status !== "passed") issues.push(label + "未通过却报告整轮通过");
            if (issues.length) {
              affectedItems.add(item.id);
              if (item.groupId) affected.add(item.groupId);
              problems.push(...issues);
            }
          }
          continue;
        }
        if (item.verification) affectedItems.add(item.id);
        if (item.groupId) affected.add(item.groupId);
        const context = item.groupId
          ? "组合「" + (groupTitles.get(item.groupId) ?? item.groupId) + "」 · "
          : "";
        const problem = !rows.length
          ? "缺少结果"
          : rows.length > 1
            ? "存在重复结果"
            : !terminal(row.status)
              ? "缺少终态结果"
              : "结果归属不一致";
        problems.push(context + item.title + "（" + item.id + "）" + problem);
      }
  }
  if (!problems.length) return task;
  return {
    ...task,
    phase: { id: "incomplete-results", label: "结果不完整" },
    outcome: task.outcome === "passed" ? "unknown" : task.outcome,
    errors: [...task.errors, ...problems],
    ...(affectedItems.size && {
      items: task.items.map((row) =>
        affectedItems.has(row.id) && row.status === "passed"
          ? { ...row, status: "unknown" as const, reason: "结果不完整" }
          : row,
      ),
    }),
    ...(task.groups && {
      groups: task.groups.map((g) =>
        affected.has(g.groupId) && g.status === "passed"
          ? { ...g, status: "unknown" as const, reason: "结果不完整" }
          : g,
      ),
    }),
  };
}
