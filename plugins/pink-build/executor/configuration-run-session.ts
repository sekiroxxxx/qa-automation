import type { Browser } from "playwright-core";
import type { Builder } from "./builder.js";
import type { ExecutionContext } from "./configuration-context.js";
import { configurationErrorDetail } from "./configuration-diagnostics.js";
import { ExecutionStop } from "./execution-stop.js";
import type { ConfigurationStepCaseResult } from "./configuration-steps.js";

// A passed intermediate restore says nothing about the project after the
// last build. Omit the run-wide assertion when a write was left in place.
export function restorationSummary(cases: readonly ConfigurationStepCaseResult[]) {
  if (cases.some((c) => c.restoration === "failed" || c.restoration === "unsafe")) return false;
  if (cases.some((c) => c.restoration !== "passed" && c.steps.some((s) => s.writeAttempted)))
    return undefined;
  return cases.some((c) => c.restoration === "passed") ? true : undefined;
}

/** Handoff depends on effects, not whether the assertions passed. */
export function stepsSettled(result: {
  cases: ConfigurationStepCaseResult[];
  buildAttempted?: boolean;
  buildSubmitted: boolean;
  taskMayStillBeRunning?: boolean;
}) {
  if (result.taskMayStillBeRunning) return false;
  const attempts = result.cases.flatMap((c) => c.tasks?.filter((t) => t.attempted) ?? []);
  if ((result.buildAttempted || result.buildSubmitted) && !attempts.length) return false;
  if (attempts.some((task) => !task.taskId || !task.collected)) return false;
  return result.cases.every((c) => {
    if (c.restoration === "failed" || c.restoration === "unsafe") return false;
    if (["submission", "task"].includes(c.stopReason?.code ?? "") ||
        c.steps.some((s) => s.error?.code === "submission" || s.error?.code === "task")) return false;
    if (c.restoration === "passed") return true;
    // A failed input may already have reached PinK, even if it never returned "changed".
    const writes = c.steps.filter((s) => s.writeAttempted);
    if (!writes.length) return true;
    // Without a recovery contract a later assertion may fail after confirmed
    // writes. The verified close or collection must follow the last write.
    if (c.restoration !== "not-required" || c.lifecycle !== "finished" ||
        writes.some((step) => step.outcome !== "passed")) return false;
    return c.steps.slice(c.steps.indexOf(writes.at(-1)!) + 1).some((step) =>
      (step.operation === "config.close" && step.outcome === "passed") ||
      (step.operation === "build.submit" && c.tasks?.some((t) =>
        t.reference === step.stepId && t.attempted && t.collected)),
    );
  });
}

export interface RunCleanup {
  resource: string;
  outcome: "passed" | "failed";
  code?: string;
  reason?: string;
  diagnostic?: ReturnType<typeof configurationErrorDetail>;
}

/** Owns the existing UI run's resources; case operations still own their page cleanup. */
export class ConfigurationRunSession {
  readonly stop: ExecutionStop;
  readonly workSignal: AbortSignal;
  readonly cleanupSignal: AbortSignal;
  readonly cleanup: RunCleanup[] = [];
  private readonly lifetime = new AbortController();
  private readonly ownsStop: boolean;
  private browser?: Pick<Browser, "close">;
  private context?: Pick<ExecutionContext, "invalidate">;
  private taskObserver?: { stop(): Promise<void> };
  private readonly builders = new Map<Pick<Builder, "close">, string>();
  private readonly subscriptions: Array<() => void> = [];
  private finalization?: Promise<void>;

  constructor(stop?: ExecutionStop) {
    this.ownsStop = !stop;
    this.stop = stop ?? new ExecutionStop().listen();
    this.cleanupSignal = this.lifetime.signal;
    this.workSignal = AbortSignal.any([this.cleanupSignal, this.stop.signal]);
  }

  ownBrowser(browser: Pick<Browser, "close">) {
    this.browser = browser;
  }
  ownContext(context: Pick<ExecutionContext, "invalidate">) {
    this.context = context;
  }
  ownBuilder(key: string, builder: Pick<Builder, "close">) {
    this.builders.set(builder, key);
  }
  ownTaskObserver(observer: { stop(): Promise<void> }) {
    this.taskObserver = observer;
  }
  subscribe(listener: () => void) {
    this.subscriptions.push(this.stop.subscribe(listener));
  }

  finish(finalize: (cleanup: readonly RunCleanup[]) => Promise<void>): Promise<void> {
    if (this.finalization) return this.finalization;
    this.finalization = Promise.resolve().then(async () => {
      const release = async (resource: string, action: () => void | Promise<void>) => {
        try {
          await action();
          this.cleanup.push({ resource, outcome: "passed" });
        } catch (error) {
          const diagnostic = configurationErrorDetail(error);
          const unresolved = resource === "browser-connection" &&
            (error as { code?: string } | null)?.code === "PINK_USAGE_UNRESOLVED";
          this.cleanup.push({
            resource: unresolved ? "pink-usage" : resource,
            ...(unresolved ? { code: "PINK_USAGE_UNRESOLVED" } : {}),
            outcome: "failed",
            reason: diagnostic.chain[0]?.message ?? "资源释放失败，不能计收尾通过",
            diagnostic,
          });
        }
      };
      try {
        if (this.taskObserver) await release("task-observer", () => this.taskObserver!.stop());
        if (this.context) await release("execution-context", () => this.context!.invalidate());
        for (const [builder, key] of this.builders)
          await release(`builder-probe:${key}`, () => builder.close());
        if (this.browser) await release("browser-connection", () => this.browser!.close());
        for (const unsubscribe of this.subscriptions.splice(0)) unsubscribe();
        await finalize(this.cleanup);
      } finally {
        for (const unsubscribe of this.subscriptions.splice(0)) unsubscribe();
        if (this.ownsStop) this.stop.dispose();
        this.lifetime.abort();
      }
    });
    return this.finalization;
  }
}
