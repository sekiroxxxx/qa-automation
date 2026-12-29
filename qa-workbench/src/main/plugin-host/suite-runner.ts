import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { type TaskPreview } from "@qa/automation-contracts";
import {
  suiteInputSchema,
  suiteRequest,
  type SuiteInput,
} from "../../domain/automation/suite.js";
import {
  suiteConfirmationSchema,
  type SuitePlan,
  type SuiteRun,
  type SuiteProgress,
  type SuiteStepPlan,
} from "../../shared/suite.js";
import { Serial } from "../files.js";
import { digest, startRef } from "./start-ledger.js";
import type { PluginHost } from "./index.js";
import { SuiteRecords, checkStep, report } from "./suite-record.js";
import { confirmSource } from "./source.js";

type Live = { run: SuiteRun; done?: Promise<void>; stopSent?: boolean };
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const now = () => new Date().toISOString();

// One owner per desktop host. Only admission, dispatch boundaries and stop
// are serialized. Never wait for a plugin receipt while holding this queue.
export class SuiteRunner {
  private records: SuiteRecords;
  private queue = new Serial();
  private planning = new Serial();
  private drafts = new Map<string, { inputRev: number; plan?: SuitePlan }>();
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
  private async checkRepeat({ repeatOf, requestId }: SuiteInput) {
    if (!repeatOf) return;
    if (repeatOf === requestId) throw Error("复验需要新的请求号");
    // Authorize a new run from the persisted settlement, never a later
    // projection. A missing artifact is not itself a pending submission.
    const original = await this.records.read(repeatOf);
    if (
      !original.finishedAt ||
      original.error ||
      original.steps.some(
        (s) =>
          ["dispatching", "running", "unknown", "waiting"].includes(s.state) ||
          (s.taskRef &&
            (!s.recordDigest ||
              !s.handoff?.released ||
              s.handoff.pending ||
              s.handoff.restoration === "unknown")),
      )
    )
      throw Error("原轮仍在执行或受理、收尾待核对，禁止复验重发");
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
    this.drafts.set(draftId, ticket);
    const snapshot = structuredClone(raw);
    this.preparing++;
    try {
      return await this.planning.run(async () => {
        if (this.closing) throw Error("宿主已经关闭");
        if (previous?.plan) await this.discard(previous.plan.steps);
        const input = suiteInputSchema.parse(snapshot);
        const { requestId } = input;
        await this.checkRepeat(input);
        const catalog = this.host.catalog();
        const steps: SuiteStepPlan[] = [];
        try {
          const planId = randomUUID();
          for (const step of input.suite.steps) {
            const plugin = catalog.plugins.find(
              (p) => p.id === step.collection.pluginId,
            );
            if (!plugin)
              throw Error("未加载执行器：" + step.collection.pluginId);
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
              throw Error(step.stepId + " 预览范围、提交次数或材料不完整");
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
          else await this.discard(steps);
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
      this.host.ready();
      if (this.closing || this.live) throw Error("宿主正在收尾或已有整轮测试");
      const ticket = this.drafts.get(confirmation.draftId);
      const plan = ticket?.plan;
      if (
        !ticket ||
        !plan?.canStart ||
        digest(confirmation) !== digest(plan.confirmation)
      )
        throw Error("整轮确认已失效，请核对当前计划");
      await this.checkRepeat(plan.input);
      this.host.ready();
      if (this.drafts.get(confirmation.draftId) !== ticket)
        throw Error("整轮草稿已更新");
      const run: SuiteRun = {
        plan,
        startedAt: now(),
        stopRequested: false,
        steps: plan.input.suite.steps.map(({ stepId }) => ({
          stepId,
          state: "waiting",
        })),
      };
      delete ticket.plan;
      this.preparing++;
      try {
        await this.records.save(run, true);
      } catch (error) {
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
    await this.queue.run(async () => {
      const live = this.live;
      if (
        !live ||
        live.run.plan.input.requestId !== runId ||
        hostId !== this.host.hostId ||
        live.run.finishedAt
      )
        throw Error("当前宿主无权停止这轮任务");
      live.run.stopRequested = true;
      await this.records.save(live.run);
    });
  }
  list() {
    return this.records.list();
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
          await confirmSource(step.source.entry);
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
        if (!dispatch) break;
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
    row.taskRef = { pluginId, taskId };
    row.state = "running";
    await this.queue
      .run(() => this.records.save(live.run))
      .catch((error) => {
        live.run.error = "任务引用保存失败：" + message(error);
        live.run.stopRequested = true;
      });
    for (;;) {
      if (live.run.stopRequested && !live.stopSent) {
        live.stopSent = true;
        try {
          await this.host.stop(row.taskRef, control, this);
        } catch (error) {
          row.reason = "停止请求未确认：" + message(error);
        }
      }
      const detail = await this.host.detail(row.taskRef);
      if (!detail.host?.canControl) break;
      await delay(200);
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
        await this.records.save(this.live.run).catch((error) => {
          this.live!.run.error = "停止意图写入失败：" + message(error);
        });
      }
      return this.live;
    });
    await active?.done;
  }
}
