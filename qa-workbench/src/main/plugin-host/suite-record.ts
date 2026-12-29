import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { TaskRef } from "@qa/automation-contracts";
import { samePath } from "../../shared/platformPaths.js";
import {
  suiteRunSchema,
  type SuiteRun,
  type SuiteStepPlan,
  type SuiteReport,
  type SuiteProgress,
} from "../../shared/suite.js";
import { atomicWrite, json, publishImmutable, readJson } from "../files.js";
import { digest, startRef } from "./start-ledger.js";
import type { PluginHost } from "./index.js";

export class SuiteNotPublished extends Error {
  constructor(
    readonly runId: string,
    cause: unknown,
  ) {
    super("整轮初始记录未发布", { cause });
  }
}

// The request UUID is known before dispatch. A lost acknowledgement never
// requires a fresh request. Only the creating host writes subsequent states.
export class SuiteRecords {
  constructor(private root: string) {}
  private path(id: string) {
    return join(this.root, z.uuid().parse(id) + ".json");
  }
  async save(run: SuiteRun, first = false) {
    const { requestId } = run.plan.input;
    const file = this.path(requestId);
    const content = json({ run, checksum: digest(run) });
    if (!first) return atomicWrite(file, content);
    await publishImmutable(
      file,
      content,
      (cause) => new SuiteNotPublished(requestId, cause),
    );
  }
  async read(id: string) {
    const { run, checksum } = z
      .object({ run: suiteRunSchema, checksum: z.string() })
      .parse(await readJson(this.path(id)));
    const { input, steps, confirmation } = run.plan;
    if (
      input.requestId !== id ||
      confirmation.requestId !== id ||
      steps.length !== input.suite.steps.length ||
      steps.length !== run.steps.length ||
      steps.some(
        (step, i) =>
          step.request.suite?.runId !== id ||
          step.request.suite.stepId !== input.suite.steps[i].stepId ||
          step.request.suite.stepId !== run.steps[i].stepId,
      ) ||
      digest({ input, steps }) !== confirmation.digest ||
      digest(run) !== checksum
    )
      throw Error("整轮记录身份或校验不一致");
    return run;
  }
  async list() {
    const entries = await readdir(this.root).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const rows = [];
    for (const file of entries) {
      if (!file.endsWith(".json")) continue;
      const run = await this.read(file.slice(0, -5));
      const {
        startedAt,
        finishedAt,
        stopRequested,
        plan: { input },
      } = run;
      rows.push({
        runId: input.requestId,
        title: input.suite.title,
        startedAt,
        finishedAt,
        stopRequested,
      });
    }
    return rows.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }
}

// Use only the original settlement. Recovered receipts can explain a result
// without authorizing another run. Later evidence loss is not a pending start.
export function repeatBlockedReason(run: SuiteRun): string | undefined {
  if (!run.finishedAt) return "原轮尚无终报，请先核对原请求";
  if (run.error) return "原轮记录异常，收尾待核对";
  for (const [i, step] of run.steps.entries()) {
    if (["dispatching", "running", "unknown", "waiting"].includes(step.state))
      return `原轮第 ${i + 1} 步的受理或执行记录仍待核对，不能复验重发`;
    if (
      step.taskRef &&
      (!step.recordDigest ||
        !step.handoff?.released ||
        step.handoff.pending ||
        step.handoff.restoration === "unknown")
    )
      return `原轮第 ${i + 1} 步的终报或现场收尾待核对，不能复验重发`;
  }
}

type Step = SuiteReport["steps"][number];

async function inspect(
  host: PluginHost,
  plan: SuiteStepPlan,
  row: Step,
  ref: TaskRef,
) {
  const detail = await host.detail(ref);
  const { task, record } = detail;
  row.task = task;
  row.artifacts = record?.artifacts;
  row.directory = host.runDirectory(ref);
  if (detail.host?.canControl && !record?.task.finishedAt) return;
  const { request, preview } = plan;
  const origin = detail.host?.origin;
  const issues = row.issues;
  if (
    !record ||
    !detail.host?.archiveVerified ||
    !origin ||
    !origin.pluginSource ||
    digest(origin.pluginSource) !== digest(plan.source) ||
    origin.pluginVersion !== plan.pluginVersion ||
    digest(startRef(record.preview)) !== digest(startRef(preview)) ||
    digest(record.request) !== digest(request) ||
    digest(record.preview) !== digest(preview) ||
    digest(record.cases) !== digest(request.definitions) ||
    task.lifecycle !== "finished" ||
    !task.finishedAt
  ) {
    issues.push(
      "未取得与确认来源、定义和计划一致的完整终报",
      ...(detail.host?.issues ?? []),
    );
    return;
  }
  const fingerprint = digest(record);
  if (row.recordDigest && row.recordDigest !== fingerprint)
    issues.push("步骤终报与本轮首次归档不符");
  // Check the persisted settlement before filling any gaps from a later read.
  const original =
    row.recordDigest === fingerprint &&
    row.originalOutcome === record.task.outcome &&
    row.handoff &&
    digest([row.handoff]) === digest([task.handoff]);
  row.recordDigest ??= fingerprint;
  row.originalOutcome ??= record.task.outcome;
  let resultId: string | undefined;
  const required = record.artifacts.filter((a) => a.required);
  if (!required.length) issues.push("缺少必要原始证据");
  for (const file of required) {
    if (
      !file.path ||
      file.error ||
      !file.sha256 ||
      record.artifacts.filter(
        (other) => other.id === file.id || other.path === file.path,
      ).length !== 1
    ) {
      issues.push("必要文件缺失、重复或未提供摘要：" + file.id);
      continue;
    }
    try {
      const bytes = await host.verifySuiteFile(ref, file.path, file.sha256);
      if (file.kind === "result") {
        const raw = JSON.parse(bytes.toString("utf8"));
        if (
          digest([raw.suite]) !==
            digest([{ ...request.suite, taskId: task.id }]) ||
          digest([raw.continuation]) !== digest([row.continuation]) ||
          digest([raw.handoff]) !== digest([task.handoff])
        )
          issues.push("原始结果与本轮步骤、前序引用或收尾不一致");
        else if (
          original &&
          record.artifacts.filter((a) => a.kind === "result").length === 1
        )
          resultId = file.id;
      }
    } catch (error) {
      issues.push(String(error));
    }
  }
  for (const item of preview.expectedItems ?? []) {
    const result = task.items.find((r) => r.id === item.id);
    if (!result || !["passed", "failed"].includes(result.status)) {
      const planned = preview.items.find((r) => r.id === item.id);
      if (
        ["passed", "failed"].includes(task.outcome) &&
        planned?.status === "ready"
      )
        issues.push(item.id + " 未报告明确的执行项结论");
      continue;
    }
    for (const expected of item.verification?.checks ?? []) {
      if (!expected.required) continue;
      const values = result.checks.filter((v) => v.id === expected.id);
      if (
        values.length !== 1 ||
        values[0].actual == null ||
        !["passed", "failed"].includes(values[0].status) ||
        digest([values[0].expected]) !== digest([expected.expected])
      )
        issues.push(item.id + " 缺少有效必检结果：" + expected.id);
    }
  }
  const handoff = task.handoff,
    actual = handoff?.instance;
  row.handoff = handoff;
  if (!handoff) issues.push("未声明现场收尾状态");
  if (!actual && ["passed", "failed"].includes(task.outcome))
    issues.push("缺少实际实例身份");
  const instanceMismatch =
    actual &&
    (!samePath(actual.executable, String(request.target.executable)) ||
      !samePath(actual.projectPath, String(request.target.projectPath)) ||
      actual.port !== request.target.port ||
      (row.continuation &&
        digest(actual) !== digest(row.continuation.instance)));
  if (instanceMismatch) issues.push("实际安装、工程或实例不符合交接条件");
  row.verified = !issues.length;
  row.safe = !!(
    row.verified &&
    actual &&
    handoff &&
    !handoff.pending &&
    handoff.released &&
    handoff.restoration !== "unknown" &&
    ["passed", "failed"].includes(task.outcome)
  );
  if (actual && !instanceMismatch) return resultId;
}

// Read-only reconstruction. Reconciliation may find an original receipt but
// never restores control or dispatches a missing step.
export async function checkStep(
  host: PluginHost,
  plan: SuiteStepPlan,
  state: SuiteProgress,
  recover: boolean,
): Promise<Step> {
  const row: Step = { ...state, issues: [], verified: false, safe: false };
  if (
    recover &&
    !row.taskRef &&
    ["dispatching", "unknown"].includes(row.state)
  ) {
    const result = await host.resolveStart(startRef(plan.preview));
    if (result.status === "accepted")
      row.taskRef = { pluginId: result.pluginId, taskId: result.taskId };
    else {
      row.reason = result.reason;
      row.state = result.status === "unknown" ? "unknown" : "blocked";
    }
  }
  if (row.taskRef) {
    try {
      const resultId = await inspect(host, plan, row, row.taskRef);
      if (recover && state.taskRef && resultId)
        row.verifiedResultArtifactId = resultId;
    } catch (error) {
      row.issues.push(String(error));
    }
    if (recover && row.state !== "finished")
      row.state = row.verified ? "finished" : "unknown";
  }
  return row;
}

export async function report(
  host: PluginHost,
  run: SuiteRun,
  live: boolean,
): Promise<SuiteReport> {
  const { plan } = run;
  const blocked = repeatBlockedReason(run);
  const steps: Step[] = [];
  for (const [i, state] of run.steps.entries()) {
    const row = await checkStep(host, plan.steps[i], state, !live);
    if (!live && row.state === "waiting") {
      row.reason = "当前宿主不持有本轮，尚无该步骤的派发记录";
    }
    steps.push(row);
  }
  const failed = steps.some((s) => s.originalOutcome === "failed");
  const passed =
    !!run.finishedAt &&
    !run.error &&
    steps.every(
      (s) => s.state === "finished" && s.safe && s.task?.outcome === "passed",
    );
  const unknown =
    !run.finishedAt ||
    run.error ||
    steps.some(
      (s) =>
        s.state === "unknown" ||
        s.issues.length ||
        s.handoff?.pending ||
        s.handoff?.restoration === "unknown" ||
        s.handoff?.released === false ||
        (s.task && ["unknown", "pending", "running"].includes(s.task.outcome)),
    );
  const outcome =
    live && !run.finishedAt
      ? "running"
      : failed
        ? "failed"
        : unknown
          ? "unknown"
          : run.stopRequested
            ? "stopped"
            : passed
              ? "passed"
              : "blocked";
  return {
    ...run,
    steps,
    runId: plan.input.requestId,
    hostId: host.hostId,
    canStop: live && !run.finishedAt && !run.stopRequested,
    canRepeat: !blocked,
    ...(blocked && { repeatBlockedReason: blocked }),
    outcome,
  };
}
