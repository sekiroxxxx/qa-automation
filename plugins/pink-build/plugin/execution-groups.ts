import { createHash } from "node:crypto";
import type {
  AutomationTask,
  CaseDefinition,
  TaskPreview,
  TaskRequest,
  Verification,
} from "@qa/automation-contracts";
import type { BuildStepCase } from "../executor/build-steps-contract.js";
import type { CatalogDocument, InputValues } from "../executor/case-contract.js";
import type { ConfigurationStepCaseResult } from "../executor/configuration-steps.js";
import { hiddenCondition } from "../executor/configuration-step-values.js";
import { compileFieldCollection } from "../executor/field-collection.js";
import { assertSupportedValues } from "../executor/field-capabilities.js";
import { validateNativeDocument } from "../executor/native-case-contract.js";
import type { CaseProgress } from "../executor/run-progress.js";
import type { ExecutionPreview } from "./internal/execution.js";

type Status = AutomationTask["items"][number]["status"];
type Checks = AutomationTask["items"][number]["checks"];
type Member = NonNullable<TaskRequest["collection"]["groups"]>[number]["members"][number];
type Group = NonNullable<TaskRequest["collection"]["groups"]>[number];
type TargetUnit = { caseId: string; platform: string; group?: Group };

// Every group expands to all selected platforms. Restore between user
// groups, never between scheduler batches within the final group.
function needsRestoration(request: TaskRequest, groupId?: string) {
  return request.target.mode === "configuration" ||
    (groupId !== undefined && groupId !== request.collection.groups?.at(-1)?.groupId);
}

function units(request: TaskRequest, platforms: string[]): TargetUnit[] {
  if (!request.collection.groups)
    return platforms.map((platform) => ({ caseId: "collection." + platform, platform }));
  return request.collection.groups.flatMap((group, index) =>
    platforms.map((platform) => ({
      caseId: `execution-group.${index + 1}.${platform}`,
      platform,
      group,
    })),
  );
}

function itemIdentity(unit: TargetUnit, member: Member, definition?: CaseDefinition) {
  const { group, platform } = unit;
  const flatId = member.instanceId + "." + platform;
  const key = JSON.stringify([group?.groupId, member.instanceId, platform]);
  return {
    id: !group && flatId.length <= 200 ? flatId : "member." + createHash("sha256").update(key).digest("hex"),
    ...(group && { groupId: group.groupId }),
    platformId: platform,
    instanceId: member.instanceId,
    title: (definition?.title ?? member.caseId) + " · " + platform,
  };
}

const fieldKey = (id: string) => id.slice("field.".length);

export function compileExecutionGroups(
  request: TaskRequest,
  platforms: string[],
  definitions: Map<string, CaseDefinition>,
  targets: CatalogDocument["targets"],
  mode: "build" | "configuration",
) {
  const memberReasons = new Map<string, string>();
  const cases = units(request, platforms).map((unit): BuildStepCase => {
    const { caseId, platform } = unit;
    const group = unit.group!;
    const values: InputValues = {};
    const seen = new Map<string, Member>();
    const errors = new Map<Member, string>();
    const reasons: string[] = [];
    if (!group.members.length) reasons.push("组合没有成员");
    if (group.scopeId !== undefined) reasons.push("PinK 构建当前只支持字段组合，未声明该组合范围");

    for (const member of group.members) {
      const definition = definitions.get(member.caseId);
      const key = fieldKey(member.caseId);
      let reason: string | undefined;
      if (!definition) reason = "基础字段用例不存在";
      else if (member.caseRevision !== undefined && member.caseRevision !== definition.revision)
        reason = "用例修订已变化，请根据新版用例重新确认";
      else if (definition.platforms && !definition.platforms.includes(platform))
        reason = "字段不适用于所选平台";
      else if (
        !Object.hasOwn(member.parameters, "value") ||
        Object.keys(member.parameters).length !== 1
      )
        reason = "基础字段用例需要且只接受声明的测试值参数";
      else if (seen.has(key)) {
        reason = "同一个执行组不能重复设置字段：" + key;
        errors.set(seen.get(key)!, reason);
      } else {
        const value = member.parameters.value as InputValues[string];
        try {
          assertSupportedValues({ [key]: value }, "parameters", targets);
          values[key] = value;
          seen.set(key, member);
        } catch (error) {
          reason = error instanceof Error ? error.message : String(error);
        }
      }
      if (reason) errors.set(member, reason);
    }
    for (const [member, reason] of errors) {
      const definition = definitions.get(member.caseId);
      memberReasons.set(itemIdentity(unit, member).id, reason);
      reasons.push((definition?.title ?? member.caseId) + "：" + reason);
    }

    if (!reasons.length) {
      try {
        const [compiled] = compileFieldCollection({
          title: group.title,
          revision: request.collection.revision,
          platform,
          mode,
          values,
          targets,
          restoreAfterBuild: needsRestoration(request, group.groupId),
        }).cases;
        const nativeCase = { ...compiled, caseId, executionGroupId: group.groupId };
        // A malformed or contradictory combination must become this group's diagnostic,
        // without losing the previews of other selected groups.
        for (const [field, member] of seen) {
          const condition = hiddenCondition(field);
          if (!condition || values[condition.field] !== condition.value) continue;
          const observedBeforeHiding = nativeCase.steps.some(
            (step) =>
              step.op === "assert" &&
              step.check === "hidden" &&
              step.field === field &&
              !!step.observed,
          );
          if (observedBeforeHiding) continue;
          const reason = "组合中的 " + condition.field + " 取值使此字段隐藏，无法完成设置与回读";
          memberReasons.set(itemIdentity(unit, member).id, reason);
          reasons.push((definitions.get(member.caseId)?.title ?? field) + "：" + reason);
        }
        if (!reasons.length) {
          validateNativeDocument({
            kind: "pink-configuration-steps",
            schemaVersion: 2,
            targets,
            cases: [nativeCase],
          });
          return nativeCase;
        }
      } catch (error) {
        reasons.push(error instanceof Error ? error.message : String(error));
      }
    }
    return {
      caseId,
      executionGroupId: group.groupId,
      platform,
      title: group.title,
      group: "collection",
      precondition: {
        status: "blocked",
        gaps: reasons.map((reason) => ({ kind: "selection", reason })),
      },
      steps: [],
      finally: [],
    };
  });
  return { cases, memberReasons };
}

// Field observations deliberately omit private values. Freeze the comparison
// the executor must perform and report its boolean verdict, never the input.
function verificationFor(request: TaskRequest, restore: boolean): Verification {
  const checks: Verification["checks"] = [
    { id: "readback", title: "配置回读", required: true, expected: true },
  ];
  if (request.target.mode === "build")
    checks.push(
      { id: "task-submission", title: "入队参数", required: true, expected: true },
      { id: "task-terminal", title: "终态参数", required: true, expected: true },
      { id: "native-build", title: "原生构建", required: true, expected: "success" },
      { id: "success-card", title: "本次构建成功卡片", required: true, expected: true },
    );
  if (restore)
    checks.push({ id: "restore", title: "配置恢复", required: true, expected: "passed" });
  return request.target.mode === "build" ? { checks, uncovered: ["构建产物内容"] } : { checks };
}

export function previewExecutionGroups(
  request: TaskRequest,
  platforms: string[],
  definitions: Map<string, CaseDefinition>,
  native: Pick<ExecutionPreview, "canStart" | "cases">,
  memberReasons: Map<string, string>,
) {
  const byCase = new Map(native.cases.map((item) => [item.caseId, item]));
  const targets = units(request, platforms);
  const groups: NonNullable<TaskPreview["groups"]> = (request.collection.groups ?? []).map((group) => {
    const selections = targets.filter((unit) => unit.group === group);
    const rows = selections.map((unit) => byCase.get(unit.caseId));
    const status = rows.some((row) => row?.status === "blocked")
      ? "blocked"
      : rows.every((row) => row?.status === "ready")
        ? "ready"
        : rows.every((row) => row?.status === "not-applicable")
          ? "not-applicable"
          : rows.some((row) => row?.status === "not-applicable")
            ? "blocked"
            : "pending";
    const reasons = selections.flatMap((unit) => {
      const row = byCase.get(unit.caseId);
      return row?.gaps?.map((gap) => `${unit.platform}：${gap.reason}`) ?? [];
    });
    return {
      groupId: group.groupId,
      title: group.title,
      status,
      ...(reasons.length ? { reason: reasons.join("；") } : {}),
      plannedSubmissions:
        status === "ready"
          ? rows.reduce(
              (count, row) =>
                count + (row?.operations.filter((op) => op === "build.submit").length ?? 0),
              0,
            )
          : status === "pending"
            ? null
            : 0,
    };
  });
  const byGroup = new Map(groups.map((group) => [group.groupId, group]));
  const expectedItems: NonNullable<TaskPreview["expectedItems"]> = [];
  const items: TaskPreview["items"] = targets.flatMap((unit) =>
    (unit.group?.members ?? request.collection.cases).map((member) => {
      const definition = definitions.get(member.caseId);
      const item = itemIdentity(unit, member, definition);
      const group = unit.group && byGroup.get(unit.group.groupId);
      const row = byCase.get(unit.caseId);
      if (!group || group.status === "ready") {
        // The native plan may explicitly request cleanup even on a final build.
        const restore = needsRestoration(request, item.groupId) || row?.operations.includes("restore") === true;
        expectedItems.push({ ...item, verification: verificationFor(request, restore) });
      }
      const reason =
        memberReasons.get(item.id) ||
        row?.gaps?.map((gap) => gap.reason).join("；") ||
        (group?.status !== "ready" ? group?.reason : undefined);
      return {
        ...item,
        status: group && group.status !== "ready" ? group.status :
          definition?.platforms && !definition.platforms.includes(unit.platform)
            ? "not-applicable" : (row?.status ?? "pending"),
        ...(reason ? { reason } : {}),
      };
    }),
  );
  const canStart = native.canStart && groups.every((group) => group.status === "ready");
  return {
    groups,
    items,
    canStart,
    expectedItems,
    selectedCount: request.collection.groups?.reduce(
      (count, group) => count + group.members.length,
      0,
    ) ?? request.collection.cases.length,
    resolvedCount: items.length,
    plannedSubmissions: !groups.length
      ? native.cases.reduce((n, row) => n + row.operations.filter((op) => op === "build.submit").length, 0)
      : groups.some((group) => group.plannedSubmissions === null)
      ? null
      : groups.reduce((count, group) => count + (group.plannedSubmissions ?? 0), 0),
  };
}

function memberChecks(raw: ConfigurationStepCaseResult | undefined, field: string): Checks {
  const checks: Checks = [];
  for (const step of raw?.steps ?? []) {
    const output = step.output;
    if (step.operation === "assert" && output && typeof output === "object" && "card" in output) {
      const task = raw?.tasks?.[0];
      const matched = task?.collected && task.taskId && task.state === "success" &&
        "taskId" in output && output.taskId === task.taskId &&
        "state" in output && output.state === task.state;
      const passed = matched && output.card === "passed" && step.outcome === "passed";
      const failed = matched && output.card === "failed" && step.outcome === "failed";
      checks.push({
        id: "success-card", title: "本次构建成功卡片", expected: true,
        status: passed ? "passed" : failed ? "failed" : "unknown",
        actual: passed ? true : failed ? false : undefined,
        reason: failed ? step.error?.reason : undefined,
      });
    }
    if (Array.isArray(step.output)) {
      for (const row of step.output) {
        if (row?.field === field && row.phase === "readback" && typeof row.passed === "boolean")
          checks.push({
            id: "readback",
            title: "配置回读",
            status: row.passed ? "passed" : "failed",
            expected: true,
            actual: row.passed,
          });
      }
    }
    for (const receipt of step.taskParameterChecks ?? []) {
      if (receipt.field === field)
        checks.push({
          id: "task-" + receipt.phase,
          title: receipt.phase === "submission" ? "入队参数" : "终态参数",
          status: receipt.passed ? "passed" : "failed",
          expected: true,
          actual: receipt.passed,
        });
    }
    if (step.field === field && step.error) {
      checks.push({
        id: step.stepId,
        title: "字段操作",
        status: step.outcome,
        reason: step.error.reason,
      });
    }
  }
  if (raw?.restoration && raw.restoration !== "not-required")
    checks.push({
      id: "restore", title: "配置恢复", expected: "passed", actual: raw.restoration,
      status: raw.restoration === "passed" ? "passed" : raw.restoration === "failed" ? "failed" : "unknown",
    });
  for (const task of raw?.tasks ?? []) {
    if (!task.taskId || !task.collected) continue;
    checks.push({
      id: "native-build", title: "原生构建", expected: "success", actual: task.state,
      status: task.state === "success" ? "passed" : "failed",
    });
  }
  return checks;
}

function groupStatus(statuses: Status[]): Status {
  for (const status of [
    "running",
    "stopped",
    "failed",
    "blocked",
    "unknown",
    "pending",
    "skipped",
  ] as const)
    if (statuses.includes(status)) return status;
  return statuses.includes("passed") ? "passed" : "not-applicable";
}

export function projectExecutionGroups(
  request: TaskRequest,
  preview: Pick<TaskPreview, "expectedItems">,
  definitions: Map<string, CaseDefinition>,
  progress: readonly Pick<CaseProgress, "caseId" | "platform" | "status" | "failure" | "tasks" | "evidence">[],
  rawResults: readonly ConfigurationStepCaseResult[],
  pending: Status,
) {
  const targets = units(request, request.target.platforms as string[]);
  const byCase = new Map(progress.map((row) => [row.caseId, row]));
  const rawByCase = new Map(rawResults.map((row) => [row.caseId, row]));
  const expected = new Map(preview.expectedItems?.map((item) => [item.id, item]));
  const nativeIds = progress.flatMap((row) => row.tasks.map((task) => task.taskId));
  const unique =
    rawByCase.size === rawResults.length && byCase.size === progress.length &&
    rawByCase.size <= targets.length && byCase.size <= targets.length &&
    expected.size === preview.expectedItems?.length && new Set(nativeIds).size === nativeIds.length;
  const items: AutomationTask["items"] = targets.flatMap((unit) => {
    const row = byCase.get(unit.caseId);
    const raw = rawByCase.get(unit.caseId);
    const tasks = row?.tasks ?? [];
    const samePlatform = unique && raw?.platform === unit.platform && row?.platform === unit.platform;
    const verifiedUnit = samePlatform &&
      (request.target.mode === "build"
        ? tasks.length === 1 && raw.tasks?.length === 1 && tasks[0].collected &&
          tasks[0].taskId === raw.tasks[0].taskId && tasks[0].state === "success"
        : !tasks.length && !raw.tasks?.length);
    return (unit.group?.members ?? request.collection.cases).map((member) => {
      const definition = definitions.get(member.caseId);
      const item = itemIdentity(unit, member, definition);
      const plan = expected.get(item.id);
      const identity = { ...item, caseId: member.caseId, target: unit.platform };
      if (definition?.platforms && !definition.platforms.includes(unit.platform))
        return { ...identity, status: "not-applicable" as const, checks: [], nativeTasks: [], evidence: [] };
      const checks = memberChecks(raw, fieldKey(member.caseId));
      const nativeStatus = row?.status ?? pending;
      const failed = checks.find((check) => {
        if (check.status !== "failed" && check.status !== "blocked") return false;
        if (check.id !== "success-card") return true;
        return verifiedUnit && checks.filter((entry) => entry.id === check.id).length === 1;
      });
      const planned = plan?.platformId === item.platformId &&
        plan.instanceId === item.instanceId && plan.groupId === item.groupId;
      // Follow the frozen plan, including older builds that required restoration
      // on every group. Unconfirmed cleanup is never an intentional keep.
      const restore = plan?.verification?.checks.some((c) => c.required && c.id === "restore");
      const verified = verifiedUnit && planned &&
        raw.restoration === (restore ? "passed" : "not-required") &&
        plan.verification?.checks.every((check) => {
          if (!check.required) return true;
          const results = checks.filter((result) => result.id === check.id);
          return results.length === 1 && results[0].status === "passed" && results[0].actual === check.expected;
        });
      // The platform failed before any field ran. This is not a field verdict.
      const first = raw?.steps?.[0];
      const openFailed = planned && samePlatform && nativeStatus === "failed" &&
        raw.lifecycle === "finished" && raw.outcome === "failed" && !tasks.length && !raw.tasks?.length &&
        first?.operation === "config.open" && first.trigger === "sequence" &&
        first.outcome === "failed" && first.error?.code === "context" &&
        row.failure?.code === "context" && row.failure.reason === first.error.reason &&
        first.output && typeof first.output === "object" &&
        "stoppedPlatform" in first.output && first.output.stoppedPlatform === unit.platform &&
        "homeVerified" in first.output && first.output.homeVerified === true &&
        raw.steps.slice(1).every((step) => step.outcome === "skipped" && !step.startedAt);
      const status = openFailed ? "failed" : failed?.status ??
        (nativeStatus === "passed" || nativeStatus === "failed"
          ? verified ? "passed" : "unknown"
          : nativeStatus);
      return {
        ...identity,
        status,
        reason:
          failed?.reason ??
          (status === "passed" ? undefined : row?.failure?.reason) ??
          (status === "unknown" ? "缺少该字段的执行或核验凭据" : undefined),
        checks: openFailed ? [] : checks,
        nativeTasks: unit.group ? [] : tasks.map((task) => ({
          id: task.taskId, platformId: unit.platform, state: task.state || "未上报", progress: task.progress,
        })),
        evidence: unit.group ? [] : (row?.evidence ?? []).map((e) => ({
          title: e.stepId, path: e.screenshot || e.scene, error: e.unavailable,
        })),
      };
    });
  });
  const groups: NonNullable<AutomationTask["groups"]> = (request.collection.groups ?? []).map((group) => {
    const selections = targets.filter((unit) => unit.group === group);
    const rows = selections.map((unit) => byCase.get(unit.caseId));
    const members = items.filter((item) => item.groupId === group.groupId);
    const checks: Checks = selections.flatMap((unit) => {
      const raw = rawByCase.get(unit.caseId);
      const row = byCase.get(unit.caseId);
      if (!row || ["pending", "running"].includes(row.status)) return [];
      return [
        {
          id: unit.caseId,
          title: unit.platform + " · 执行结果",
          status: row.status,
          reason: row.failure?.reason,
        },
        ...(raw?.restoration && raw.restoration !== "not-required"
          ? [
              {
                id: unit.caseId + ".restoration",
                title: unit.platform + " · 恢复",
                status:
                  raw.restoration === "passed"
                    ? ("passed" as const)
                    : raw.restoration === "failed"
                      ? ("failed" as const)
                      : ("unknown" as const),
              },
            ]
          : []),
      ];
    });
    return {
      groupId: group.groupId,
      title: group.title,
      status: groupStatus([
        ...rows.map((row) => row?.status ?? pending),
        ...members.map((item) => item.status),
      ]),
      reason: rows.find((row) => row?.failure)?.failure?.reason,
      checks,
      nativeTasks: rows.flatMap((row) =>
        (row?.tasks ?? []).map((task) => ({
          id: task.taskId,
          platformId: row?.platform,
          state: task.state || "未上报",
          progress: task.progress,
        }))),
      evidence: rows
        .flatMap((row) => row?.evidence ?? [])
        .map((item) => ({
          title: item.stepId,
          path: item.screenshot || item.scene,
          error: item.unavailable,
        })),
    };
  });
  return { groups, items };
}
