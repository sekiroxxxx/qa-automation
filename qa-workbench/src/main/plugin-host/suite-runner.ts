import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { type TaskPreview } from "@qa/automation-contracts";
import {
  bindingProblem,
  previewInputSchema,
  suiteInputSchema,
  suiteStepError,
  suiteRequest,
  type SuiteInput,
} from "../../domain/automation/suite.js";
import {
  repeatRefusalPrefix,
  suiteConfirmationSchema,
  suiteRefusal,
  type SuitePlan,
  type SuiteRun,
  type SuiteProgress,
  type SuiteStepPlan,
} from "../../shared/suite.js";
import { Serial } from "../files.js";
import { digest, startRef } from "./start-ledger.js";
import type { PluginHost } from "./index.js";
import {
  SuiteNotPublished,
  SuiteRecords,
  checkStep,
  repeatBlockedReason,
  report,
} from "./suite-record.js";

type Live = {
  run: SuiteRun;
  done?: Promise<void>;
  stopCurrent?: () => Promise<string | undefined>;
};
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const now = () => new Date().toISOString();

// PinK reports the actual executable and project on handoff. Normalize once
// before generating any child plan, never rewrite an accepted target.
async function bindEnvironment(env: SuiteInput["environment"]) {
  // Resolve the bundle root only. Both selection forms must pass the
  // in-bundle executable to the plugin's Info.plist and symlink checks.
  const bundle =
    process.platform === "darwin" &&
    /^(.*\.app)(?:\/Contents\/MacOS\/([^/]+))?$/i.exec(resolve(env.executable));
  if (bundle && bundle[2] && bundle[2] !== "PinK")
    throw Error("请选择 PinK 应用包或包内的 PinK 主程序");
  const executable = bundle
    ? join(await realpath(bundle[1]), "Contents", "MacOS", "PinK")
    : await realpath(env.executable);
  if (!(await stat(executable)).isFile())
    throw Error("请选择 PinK 主程序或 Mac 应用包");
  const projectPath = await realpath(env.projectPath);
  if (!(await stat(projectPath)).isDirectory())
    throw Error("请选择 PinK 测试工程目录");
  return { ...env, executable, projectPath };
}

// One owner per desktop host. Only admission, dispatch boundaries and stop
// are serialized. Never wait for a plugin receipt while holding this queue.
export class SuiteRunner {
  private records: SuiteRecords;
  private queue = new Serial();
  private planning = new Serial();
  private drafts = new Map<string, { inputRev: number; plan?: SuitePlan }>();
  private refused = new Map<string, string>();
  private live?: Live;
  private failedWrite?: SuiteRun;
  private closing = false;
  private preparing = 0;
  constructor(
    private host: PluginHost,
    root: string,
  ) {
    this.records = new SuiteRecords(root);
  }
  get busy() {
    return !!this.live || this.preparing > 0;
  }
  private async discard(steps: SuiteStepPlan[]) {
    for (const { preview } of steps)
      await this.host.discardSuitePreview(preview.pluginId, preview.id);
  }
  private async repeatBlock({ repeatOf, requestId }: SuiteInput) {
    if (!repeatOf) return;
    if (repeatOf === requestId) return "复验需要新的请求号";
    return repeatBlockedReason(await this.records.read(repeatOf));
  }
  async preview(raw: unknown) {
    this.host.ready();
    const { draftId, inputRev } = suiteInputSchema
      .pick({ draftId: true, inputRev: true })
      .strip()
      .parse(raw);
    const previous = this.drafts.get(draftId);
    if (previous && previous.inputRev > inputRev) throw Error("草稿已过期");
    const ticket: { inputRev: number; plan?: SuitePlan } = { inputRev };
    if (previous?.plan)
      this.refused.set(
        digest(previous.plan.confirmation),
        suiteRefusal.superseded,
      );
    this.drafts.set(draftId, ticket);
    const snapshot = structuredClone(raw);
    this.preparing++;
    try {
      return await this.planning.run(async () => {
        if (this.closing) throw Error("宿主已经关闭");
        if (previous?.plan) await this.discard(previous.plan.steps);
        const input = previewInputSchema.parse(snapshot);
        const { requestId } = input;
        const blocked = await this.repeatBlock(input);
        if (blocked) throw Error(blocked);
        // Normalize only environments actually used by this plan. Complete
        // overrides do not depend on a default project still being installed.
        const overrides = input.stepEnvironments;
        let defaultBound = false;
        for (const [i, step] of input.suite.steps.entries()) {
          const id = step.stepId;
          try {
            if (overrides && Object.hasOwn(overrides, id))
              overrides[id] = await bindEnvironment(overrides[id]);
            else if (!defaultBound) {
              input.environment = await bindEnvironment(input.environment);
              defaultBound = true;
            }
          } catch (error) {
            throw suiteStepError(i, step, error);
          }
        }
        const problem = bindingProblem(input);
        if (problem) throw Error(problem);
        const catalog = this.host.catalog();
        const steps: SuiteStepPlan[] = [];
        try {
          const planId = randomUUID();
          for (const [index, step] of input.suite.steps.entries()) {
            try {
              const plugin = this.host.suitePlugin(step.collection.pluginId);
              const request = suiteRequest(input, step, plugin, randomUUID());
              const context = {
                draftId: planId + "." + step.stepId,
                inputRev,
                ...(step.source && { origin: { stable: step.source } }),
              };
              const { hostId, ...preview }: TaskPreview & { hostId?: string } =
                await this.host.preview(plugin.id, request, context, this);
              steps.push({
                request,
                context,
                preview,
                source: catalog.sources[plugin.id],
                pluginVersion: plugin.version,
              });
              if (
                hostId !== catalog.hostId ||
                (preview.canStart &&
                  (!preview.expectedItems?.length ||
                    preview.plannedSubmissions == null ||
                    step.materialIds?.some(
                      (id) => !preview.materials?.some((m) => m.id === id),
                    )))
              )
                throw Error("预览范围、提交次数或材料不完整");
            } catch (error) {
              throw suiteStepError(index, step, error);
            }
          }
          const confirmation = {
            requestId,
            hostId: catalog.hostId,
            planId,
            draftId,
            inputRev,
            digest: digest({ input, steps }),
          };
          const plan = {
            input,
            confirmation,
            steps,
            canStart: steps.every((s) => s.preview.canStart),
          };
          if (this.drafts.get(draftId) !== ticket || this.closing)
            throw Error("整轮草稿已更新");
          if (plan.canStart) ticket.plan = plan;
          else {
            this.refused.set(digest(confirmation), suiteRefusal.notReady);
            await this.discard(steps);
          }
          return structuredClone(plan);
        } catch (error) {
          await this.discard(steps);
          throw error;
        }
      });
    } finally {
      this.preparing--;
    }
  }
  async start(raw: unknown) {
    const confirmation = suiteConfirmationSchema.parse(raw);
    const runId = confirmation.requestId;
    return this.queue.run(async () => {
      const previous = await this.records.read(runId).catch((e) => {
        if (e.code !== "ENOENT") throw e;
      });
      if (previous) {
        if (digest(previous.plan.confirmation) !== digest(confirmation))
          throw Error("启动编号已用于另一份计划");
        return { runId };
      }
      const key = digest(confirmation);
      const refused = this.refused.get(key);
      if (refused) throw Error(refused);
      const ticket = this.drafts.get(confirmation.draftId);
      const plan = ticket?.plan;
      if (!ticket || !plan?.canStart || key !== digest(plan.confirmation))
        throw Error("整轮确认已失效，请核对当前计划");
      // Only an exact, unused ticket can be definitively refused. Consume it
      // before awaiting the original run. A missing ticket or missing file
      // alone cannot prove that a start was not accepted.
      delete ticket.plan;
      const refuse = async (reason: string): Promise<never> => {
        this.refused.set(key, reason);
        // An executor cache cleanup error cannot revive a revoked ticket.
        await this.discard(plan.steps).catch((cause) => {
          throw Error(reason, { cause });
        });
        throw Error(reason);
      };
      if (this.closing || this.live) return refuse(suiteRefusal.busy);
      const blocked = await this.repeatBlock(plan.input).catch(
        () => "无法读取原轮记录，请先核对原请求",
      );
      if (blocked) return refuse(repeatRefusalPrefix + blocked);
      if (this.drafts.get(confirmation.draftId) !== ticket)
        return refuse(suiteRefusal.superseded);
      try {
        this.host.ready();
      } catch {
        return refuse(suiteRefusal.unavailable);
      }
      try {
        this.host.checkStorage(plan.steps.map((step) => step.preview.pluginId));
      } catch {
        return refuse(suiteRefusal.unpublished);
      }
      const run: SuiteRun = {
        plan,
        startedAt: now(),
        stopRequested: false,
        steps: plan.input.suite.steps.map(({ stepId }) => ({
          stepId,
          state: "waiting",
        })),
      };
      this.preparing++;
      try {
        await this.records.save(run, true);
      } catch (error) {
        if (error instanceof SuiteNotPublished && error.runId === runId)
          return refuse(suiteRefusal.unpublished);
        await this.discard(plan.steps);
        throw error;
      } finally {
        this.preparing--;
      }
      const live: Live = { run };
      this.live = live;
      live.done = this.execute(live)
        .catch((error) => {
          // A failing volume cannot become evidence of completion.
          run.error = "整轮终报写入失败，请核对原任务：" + message(error);
          this.failedWrite = run;
        })
        .finally(() => {
          this.live = undefined;
        });
      return { runId };
    });
  }
  async stop(runId: string, hostId: string) {
    const live = this.live;
    if (
      !live ||
      live.run.plan.input.requestId !== runId ||
      hostId !== this.host.hostId ||
      live.run.finishedAt
    )
      throw Error("当前宿主无权停止这轮任务");
    // Stop the admitted task now. Only the durable write belongs in the queue.
    live.run.stopRequested = true;
    const delivery = live.stopCurrent?.();
    await this.queue.run(() => this.records.save(live.run));
    const issue = await (delivery ?? live.stopCurrent?.());
    if (issue) throw Error(issue);
  }
  list() {
    return this.records.list();
  }
  history() {
    return this.records.history();
  }
  async assertCanRestart() {
    if (this.failedWrite) throw Error("整轮终报未保存，请先核对原请求");
    // Only this host can lose live handoff state. Don't grant authority to
    // historical reports or treat missing artifacts as pending operations.
    await this.records.history((run) => {
      if (
        !run.finishedAt ||
        (run.plan.confirmation.hostId === this.host.hostId &&
          run.steps.some(
            ({ taskRef, handoff }) =>
              taskRef &&
              (!handoff?.released ||
                handoff.pending ||
                handoff.restoration === "unknown"),
          ))
      )
        throw Error("请先核对原请求并确认现场收尾：" + run.plan.input.requestId);
    });
  }
  async detail(id: string) {
    const run =
      this.failedWrite?.plan.input.requestId === id
        ? structuredClone(this.failedWrite)
        : await this.records.read(id);
    return report(this.host, run, this.live?.run.plan.input.requestId === id);
  }
  private async execute(live: Live) {
    const { run } = live;
    const { plan } = run;
    let hold: string | undefined;
    try {
      for (const [i, row] of run.steps.entries()) {
        if (run.stopRequested || this.closing) break;
        if (hold) {
          row.state = "blocked";
          row.reason = hold;
          continue;
        }
        const selection = plan.input.suite.steps[i];
        const missing = selection.requires?.find(
          (id) =>
            run.steps.find((s) => s.stepId === id)?.originalOutcome !==
            "passed",
        );
        if (missing) {
          row.state = "skipped";
          row.reason = "前置步骤未通过：" + missing;
          continue;
        }
        if (selection.followStepId) {
          const prev = run.steps[i - 1];
          const checked = await checkStep(
            this.host,
            plan.steps[i - 1],
            prev,
            false,
          );
          if (!checked.safe || !prev.taskRef || !checked.handoff?.instance) {
            row.state = "blocked";
            row.reason = hold = "前一步未取得可信的现场交接";
            continue;
          }
          row.continuation = {
            fromStepId: prev.stepId,
            fromTaskId: prev.taskRef.taskId,
            instance: checked.handoff.instance,
          };
        }
        const step = plan.steps[i];
        try {
          await this.host.confirmSuiteSource(
            step.preview.pluginId,
            step.source.entry,
          );
        } catch (error) {
          row.state = "blocked";
          row.reason = message(error);
          continue;
        }
        const dispatch = await this.queue.run(async () => {
          if (run.stopRequested || this.closing) return false;
          row.state = "dispatching";
          await this.records.save(run);
          return true;
        });
        if (!dispatch || run.stopRequested || this.closing) {
          row.state = "waiting";
          break;
        }
        try {
          const safe = await this.perform(live, step, row);
          if (!safe) hold = row.stepId + " 未确认可安全继续使用该现场";
        } catch (error) {
          row.state = "unknown";
          row.reason = message(error);
          hold = "前一步执行或受理待核对，禁止重发";
        }
        await this.queue.run(() => this.records.save(run));
      }
    } catch (error) {
      run.error = message(error);
    } finally {
      for (const row of run.steps)
        if (row.state === "waiting") {
          row.state = "not-run";
          row.reason = run.error || "已停止后续派发";
        }
      try {
        await this.discard(plan.steps);
      } catch (error) {
        run.error = message(error);
      }
      await this.queue.run(async () => {
        run.finishedAt = now();
        await this.records.save(run);
      });
    }
  }
  private async perform(live: Live, step: SuiteStepPlan, row: SuiteProgress) {
    const { preview, context } = step;
    const { pluginId, requestId, chainId } = preview;
    const control = { hostId: this.host.hostId, requestId };
    const { draftId, inputRev } = context;
    let taskId: string;
    try {
      const task = await this.host.start(
        pluginId,
        preview.id,
        { ...control, draftId, inputRev, chainId },
        this,
        structuredClone(row.continuation),
      );
      taskId = task.id;
    } catch (error) {
      const original = await this.host.resolveStart(startRef(preview));
      if (original.status !== "accepted") {
        row.state = original.status === "not-accepted" ? "blocked" : "unknown";
        row.reason = message(error) + "；" + original.reason;
        return false;
      }
      taskId = original.taskId;
    }
    const ref = { pluginId, taskId };
    row.taskRef = ref;
    row.state = "running";
    // The original acknowledgement (including resolveStart) supplies the
    // only task ID we may stop. Share one delivery even during shutdown.
    let stopping: Promise<string | undefined> | undefined;
    live.stopCurrent = () =>
      (stopping ??= this.host.stop(ref, control, this).then(
        () => undefined,
        (error) => {
          row.reason = "停止请求未确认：" + message(error);
          return row.reason;
        },
      ));
    try {
      if (live.run.stopRequested) void live.stopCurrent();
      await this.queue
        .run(() => this.records.save(live.run))
        .catch((error) => {
          live.run.error = "任务引用保存失败：" + message(error);
          live.run.stopRequested = true;
          void live.stopCurrent?.();
        });
      for (;;) {
        const detail = await this.host.detail(ref);
        if (!detail.host?.canControl) break;
        await delay(200);
      }
    } finally {
      delete live.stopCurrent;
      await stopping;
    }
    const checked = await checkStep(this.host, step, row, false);
    row.state = checked.verified ? "finished" : "unknown";
    row.handoff = checked.handoff;
    row.originalOutcome = checked.originalOutcome;
    row.recordDigest = checked.recordDigest;
    if (
      checked.verified &&
      checked.task?.outcome === "stopped" &&
      checked.handoff?.released &&
      !checked.handoff.pending &&
      checked.handoff.restoration !== "unknown"
    )
      row.reason = "已停止并确认收尾，不接续后续步骤";
    else if (!checked.safe)
      row.reason =
        [
          row.reason,
          ...checked.issues,
          checked.handoff?.reason,
          ...(checked.task?.errors ?? []),
        ]
          .filter(Boolean)
          .join("；") || "无法确认现场收尾";
    return checked.safe;
  }
  async shutdown() {
    this.closing = true;
    const active = await this.queue.run(async () => {
      if (this.live && !this.live.run.finishedAt) {
        this.live.run.stopRequested = true;
        void this.live.stopCurrent?.();
        await this.records.save(this.live.run).catch((error) => {
          this.live!.run.error = "停止意图写入失败：" + message(error);
        });
      }
      return this.live;
    });
    await active?.done;
  }
}
