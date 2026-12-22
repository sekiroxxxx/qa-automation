import {
  parseStartResolution,
  startRefSchema,
  type AutomationTask,
  type DraftScope,
  type StartRef,
  type StartResolution,
  type TaskPreview,
  type TaskRef,
  type TaskRequest,
} from "@qa/automation-contracts";
import type { DesktopBridge, PreviewContext } from "../../../shared/bridge";
import { TaskObserver } from "./taskObserver";
import { checkedDetail } from "./taskStatus";

export type PreviewScope = DraftScope & Pick<PreviewContext, "origin">;
type Permit = {
  scope: PreviewScope;
  ref: StartRef;
  hostId?: string;
  collectionId: string;
  plan?: TaskPreview;
};
export type StartNotice = {
  ref: StartRef;
  reason: string;
  task?: TaskRef;
  rejected?: boolean;
};
type StartBridge = Pick<
  DesktopBridge,
  | "previewTask"
  | "startTask"
  | "invalidateDraft"
  | "resolveStart"
  | "listPendingStarts"
  | "taskDetail"
>;
const draftKey = (plugin: string, scope: DraftScope) =>
  JSON.stringify([plugin, scope.chainId, scope.draftId]);
const startKey = (r: StartRef) =>
  [r.pluginId, r.chainId, r.requestId, r.previewId].join(":");
const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));
const stale = () => new Error("本次预览已失效，请重新预览。");
const pendingKey = "qa.pending-starts.v1";

// The host owns the confirmed inputs. Only references (never grants or
// executable requests) survive a reload of this renderer.
export class TaskStarts {
  private readonly current = new Map<string, Permit>();
  private readonly locks = new Map<string, Promise<void>>();
  private readonly listeners = new Set<() => void>();
  private readonly checking = new Map<
    string,
    Promise<AutomationTask | undefined>
  >();
  private readonly pending = new Map<string, StartRef>();
  private notes: StartNotice[] = [];
  private readonly linked = new Set<string>();
  private readonly sending = new Set<string>();
  private epoch = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;
  private onRecovered?: (resolution: StartResolution) => void;
  private attempt = 0;
  constructor(
    private readonly bridge: () => StartBridge,
    private readonly observe: (task: AutomationTask, local: boolean) => void,
    private readonly storage?: () => Pick<Storage, "getItem" | "setItem">,
  ) {}
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  snapshot = () => this.notes;
  private notify(ref: StartRef, note?: Omit<StartNotice, "ref">) {
    this.notes = this.notes.filter((n) => startKey(n.ref) !== startKey(ref));
    if (note) this.notes.push({ ...note, ref });
    this.listeners.forEach((fn) => fn());
  }
  private save(ref: StartRef, keep: boolean) {
    if (keep) this.pending.set(startKey(ref), ref);
    else this.pending.delete(startKey(ref));
    try {
      this.storage?.().setItem(
        pendingKey,
        JSON.stringify([...this.pending.values()]),
      );
    } catch {
      /* The host enumerates durable intents independently. */
    }
  }
  dismiss = (ref: StartRef) => {
    if (!this.pending.has(startKey(ref))) this.notify(ref);
  };
  mount(onRecovered?: (resolution: StartResolution) => void) {
    this.onRecovered = onRecovered;
    this.running = true;
    this.attempt = 0;
    try {
      const saved = startRefSchema
        .array()
        .safeParse(JSON.parse(this.storage?.().getItem(pendingKey) ?? "[]"));
      for (const ref of saved.data ?? []) this.pending.set(startKey(ref), ref);
    } catch {
      /* Storage is not required for host recovery. */
    }
    void this.recover();
    return () => {
      this.running = false;
      this.onRecovered = undefined;
      ++this.epoch;
      clearTimeout(this.timer);
      this.current.clear();
      this.locks.clear();
      this.checking.clear();
      this.linked.clear();
      this.sending.clear();
      this.notes = [];
      this.listeners.forEach((fn) => fn());
    };
  }
  private schedule() {
    if (!this.running) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(
      () => void this.recover(),
      Math.min(30000, 1500 * 2 ** Math.min(this.attempt++, 5)),
    );
  }
  private async recover() {
    const epoch = this.epoch;
    let unavailable = false;
    try {
      const refs = await this.bridge().listPendingStarts?.();
      if (epoch !== this.epoch) return;
      for (const ref of refs ?? []) {
        const key = startKey(ref);
        if (!this.linked.has(key) && !this.sending.has(key))
          this.pending.set(key, startRefSchema.parse(ref));
      }
    } catch {
      unavailable = true;
    }
    if (epoch !== this.epoch) return;
    await Promise.all(
      [...this.pending.values()]
        .filter((ref) => !this.sending.has(startKey(ref)))
        .map((ref) => this.check(ref)),
    );
    if (epoch === this.epoch && (unavailable || this.pending.size))
      this.schedule();
  }
  check = (ref: StartRef): Promise<AutomationTask | undefined> => {
    const id = startKey(ref);
    const existing = this.checking.get(id);
    if (existing) return existing;
    const epoch = this.epoch;
    const lookup = async () => {
      const bridge = this.bridge();
      try {
        if (!bridge.resolveStart)
          throw new Error("当前宿主不支持核对启动回执。");
        const resolution = parseStartResolution(
          ref,
          await bridge.resolveStart(ref),
        );
        if (epoch !== this.epoch) return;
        if (resolution.status === "not-accepted") {
          this.save(ref, false);
          this.notify(ref, { reason: resolution.reason, rejected: true });
          this.onRecovered?.(resolution);
          return;
        }
        if (resolution.status === "unknown") throw new Error(resolution.reason);
        const taskRef = { pluginId: ref.pluginId, taskId: resolution.taskId };
        const detail = checkedDetail(
          taskRef,
          await bridge.taskDetail(taskRef),
          ref.requestId,
        );
        if (epoch !== this.epoch) return;
        if (
          detail.task.chainId !== ref.chainId ||
          detail.host?.source === "import" ||
          (detail.host?.origin &&
            detail.host.origin.previewId !== ref.previewId)
        )
          throw new Error("找不到本地受理的对应任务。");
        this.observe(detail.task, false);
        this.linked.add(id);
        this.save(ref, false);
        this.notify(ref, { reason: detail.task.title, task: taskRef });
        // A synchronous recovery returns to the original start caller, which
        // still owns post-start draft edits. Later recovery has no such caller.
        if (!this.sending.has(id)) this.onRecovered?.(resolution);
        return detail.task;
      } catch (e) {
        if (epoch === this.epoch) {
          this.save(ref, true);
          this.notify(ref, { reason: reason(e) });
          this.schedule();
        }
      }
    };
    const request = lookup().finally(() => {
      if (epoch === this.epoch) this.checking.delete(id);
    });
    this.checking.set(id, request);
    return request;
  };

  async preview(pluginId: string, request: TaskRequest, scope?: PreviewScope) {
    const actual = scope ?? {
      draftId: request.collection.id,
      chainId: request.chainId,
      inputRev: 0,
    };
    if (
      actual.chainId !== request.chainId ||
      request.collection.pluginId !== pluginId ||
      request.collection.chainId !== request.chainId
    )
      throw stale();
    const key = draftKey(pluginId, actual);
    if ((this.current.get(key)?.scope.inputRev ?? 0) > actual.inputRev)
      throw stale();
    const permit: Permit = {
      scope: structuredClone(actual),
      collectionId: request.collection.id,
      ref: {
        pluginId,
        chainId: request.chainId,
        requestId: request.requestId,
        previewId: "",
      },
    };
    this.current.set(key, permit);
    const snapshot = structuredClone(request);
    await this.locks.get(key);
    if (this.current.get(key) !== permit) throw stale();
    const { draftId, inputRev, origin } = permit.scope;
    const plan = await this.bridge().previewTask(pluginId, snapshot, {
      draftId,
      inputRev,
      ...(origin && { origin }),
    });
    if (
      this.current.get(key) !== permit ||
      plan.pluginId !== pluginId ||
      plan.chainId !== snapshot.chainId ||
      plan.requestId !== snapshot.requestId
    )
      throw stale();
    permit.ref.previewId = plan.id;
    permit.hostId = plan.hostId;
    if (plan.canStart) permit.plan = plan;
    return plan;
  }

  async invalidate(pluginId: string, scope: DraftScope) {
    const key = draftKey(pluginId, scope);
    const old = this.current.get(key);
    if ((!old && !scope.origin?.targets) || (old && old.scope.inputRev > scope.inputRev)) return;
    this.current.delete(key);
    await this.locks.get(key);
    if (this.current.has(key)) return;
    const { chainId, draftId, inputRev } = scope;
    await this.bridge().invalidateDraft?.(pluginId, {
      chainId,
      draftId,
      inputRev,
      ...(scope.origin?.targets && { origin: { targets: scope.origin.targets } }),
    });
  }

  async start(
    pluginId: string,
    plan: TaskPreview,
    beforeDispatch?: () => Promise<void>,
  ) {
    const pending = [...this.current.entries()].find(
      ([, p]) => p.plan === plan,
    );
    if (!pending || !plan.canStart) throw stale();
    const [key, { ref, scope, hostId, collectionId }] = pending;
    if (
      pluginId !== ref.pluginId ||
      plan.id !== ref.previewId ||
      plan.requestId !== ref.requestId ||
      plan.chainId !== ref.chainId ||
      plan.pluginId !== pluginId
    )
      throw stale();
    // Consume synchronously. Queue later edits behind the original confirmation
    // even if the grant-consumption write is still awaiting IndexedDB.
    this.current.delete(key);
    const epoch = this.epoch;
    const dispatch = async () => {
      await beforeDispatch?.();
      if (epoch !== this.epoch) throw stale();
      this.sending.add(startKey(ref));
      this.save(ref, true);
      try {
        const task = await this.bridge().startTask(
          pluginId,
          ref.previewId,
          hostId
            ? {
                hostId,
                chainId: ref.chainId,
                draftId: scope.draftId,
                inputRev: scope.inputRev,
                requestId: ref.requestId,
              }
            : undefined,
        );
        if (epoch !== this.epoch) throw stale();
        if (
          task.requestId !== ref.requestId ||
          task.pluginId !== pluginId ||
          task.chainId !== ref.chainId ||
          task.collectionId !== collectionId
        )
          throw new Error("受理回报与确认计划不一致。");
        this.observe(task, true);
        this.linked.add(startKey(ref));
        this.save(ref, false);
        this.notify(ref);
        return task;
      } catch (error) {
        if (epoch !== this.epoch) throw error;
        const found = await this.check(ref);
        if (found) {
          this.dismiss(ref);
          return found;
        }
        const note = this.notes.find((n) => startKey(n.ref) === startKey(ref));
        throw new Error(
          note?.rejected
            ? note.reason
            : reason(error) + "。启动待核对，未重新派发。",
        );
      } finally {
        this.sending.delete(startKey(ref));
      }
    };
    const confirmation = Promise.resolve().then(dispatch);
    this.locks.set(
      key,
      confirmation.then(
        () => {},
        () => {},
      ),
    );
    try {
      return await confirmation;
    } finally {
      if (epoch === this.epoch) this.locks.delete(key);
    }
  }
}

export const taskObserver = new TaskObserver(() => window.qa);
export const taskStarts = new TaskStarts(
  () => window.qa,
  (task, local) => taskObserver.track(task, local),
  () => window.sessionStorage,
);
export const previewTask = taskStarts.preview.bind(taskStarts);
export const startTask = taskStarts.start.bind(taskStarts);
export const invalidatePreview = taskStarts.invalidate.bind(taskStarts);
