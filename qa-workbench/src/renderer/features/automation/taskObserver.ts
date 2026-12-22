import type {
  AutomationTask,
  TaskRef,
  TaskActionRequest,
} from "@qa/automation-contracts";
import type { DesktopBridge, HostTaskDetail } from "../../../shared/bridge";
import {
  checkedDetail,
  executing,
  keyOf,
  refOf,
  reportFacts,
  sameRun,
} from "./taskStatus";

type Listener = () => void;
type Timer = ReturnType<typeof setTimeout>;
type Action = NonNullable<HostTaskDetail["actions"]>[number];
type ReadBridge = Pick<
  DesktopBridge,
  | "taskDetail"
  | "stopTask"
  | "taskAction"
  | "listTasks"
  | "plugins"
  | "setupAction"
>;
export interface TaskState {
  detail?: HostTaskDetail;
  observedAt?: number;
  error: string;
  actionError: string;
  busy: boolean;
  canStop: boolean;
  canAct: boolean;
}
const initial: TaskState = {
  error: "",
  actionError: "",
  busy: false,
  canStop: false,
  canAct: false,
};
type Entry = {
  ref: TaskRef;
  requestId?: string;
  state: TaskState;
  listeners: Set<Listener>;
  generation: number;
  backoff: number;
  timer?: Timer;
  expiry?: Timer;
  read?: Promise<void>;
  watching: boolean;
  localStart: boolean;
  uncertain?: TaskActionRequest;
};
type Catalog = { tasks: AutomationTask[]; errors: string[]; loading: boolean };
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const live = (d: HostTaskDetail, localStart: boolean) =>
  d.host ? d.host.source === "live" && d.host.canControl : localStart;
const active = (t: AutomationTask) =>
  t.lifecycle === "preparing" || t.lifecycle === "running";

// One owner per workbench window. A view subscription is not the lifetime
// of an execution. Never let a late list response replace detail or authority.
export class TaskObserver {
  private readonly entries = new Map<string, Entry>();
  private readonly catalogListeners = new Set<Listener>();
  private catalog: Catalog = { tasks: [], errors: [], loading: true };
  private listTimer?: Timer;
  private listing?: Promise<void>;
  private epoch = 0;
  private mounted = false;

  constructor(
    private readonly bridge: () => ReadBridge,
    private readonly onVerified?: (task: AutomationTask) => void,
  ) {}

  getList = () => this.catalog;
  subscribeList = (fn: Listener) => {
    this.catalogListeners.add(fn);
    if (this.catalogListeners.size === 1) void this.refreshList();
    return () => {
      this.catalogListeners.delete(fn);
      if (!this.catalogListeners.size) clearTimeout(this.listTimer);
    };
  };
  private publishList(list: Catalog) {
    this.catalog = list;
    this.catalogListeners.forEach((fn) => fn());
  }
  mount() {
    this.mounted = true;
    for (const e of this.entries.values())
      if (e.listeners.size) void this.refresh(e.ref);
    void this.refreshList();
    return () => {
      this.mounted = false;
      this.reset();
    };
  }
  reset() {
    this.epoch++;
    clearTimeout(this.listTimer);
    this.listing = undefined;
    for (const [key, e] of this.entries) {
      this.cancel(e);
      e.requestId = undefined;
      e.localStart = e.watching = false;
      e.uncertain = undefined;
      e.state = initial;
      if (e.listeners.size) {
        e.listeners.forEach((fn) => fn());
        if (this.mounted) void this.refresh(e.ref);
      } else this.entries.delete(key);
    }
    this.publishList({ tasks: [], errors: [], loading: true });
    if (this.mounted) void this.refreshList();
  }
  refreshList = (): Promise<void> => {
    if (this.listing) return this.listing;
    clearTimeout(this.listTimer);
    const epoch = this.epoch;
    const read = async (source?: "archive") => {
      try {
        const result = source
          ? await this.bridge().listTasks(source)
          : await this.bridge().listTasks();
        if (epoch !== this.epoch) return;
        const tasks = result.tasks.map((task) => {
          const ref = refOf(task);
          const e = this.entries.get(keyOf(ref));
          const previous = e?.state.detail?.task;
          if (!source && executing(task) && !e?.watching && !previous)
            this.track(task);
          return previous && sameRun(previous, task) ? previous : task;
        });
        for (const e of this.entries.values()) {
          const task = e.state.detail?.task;
          if (
            task &&
            e.watching &&
            !tasks.some((t) => t.id === task.id && t.pluginId === task.pluginId)
          )
            tasks.unshift(task);
        }
        this.publishList({ tasks, errors: result.errors, loading: !!source });
      } catch (error) {
        if (epoch === this.epoch)
          this.publishList({
            ...this.catalog,
            loading: !!source,
            errors: [message(error)],
          });
      }
    };
    this.listing = (async () => {
      if (this.catalog.loading) await read("archive");
      if (epoch === this.epoch) await read();
    })().finally(() => {
      if (epoch !== this.epoch) return;
      this.listing = undefined;
      if (this.catalogListeners.size)
        this.listTimer = setTimeout(this.refreshList, 1500);
    });
    return this.listing;
  };
  private entry(ref: TaskRef) {
    const key = keyOf(ref);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = {
        ref: { pluginId: ref.pluginId, taskId: ref.taskId },
        listeners: new Set(),
        state: initial,
        generation: 0,
        backoff: 0,
        watching: false,
        localStart: false,
      };
      this.entries.set(key, entry);
    }
    return entry;
  }
  get = (ref: TaskRef) => this.entries.get(keyOf(ref))?.state ?? initial;
  subscribe(ref: TaskRef, fn: Listener) {
    const e = this.entry(ref);
    e.listeners.add(fn);
    if (e.listeners.size === 1) void this.refresh(ref);
    return () => {
      e.listeners.delete(fn);
      this.prune(e);
    };
  }
  private cancel(e: Entry) {
    ++e.generation;
    clearTimeout(e.timer);
    clearTimeout(e.expiry);
    e.read = undefined;
  }
  private prune(e: Entry) {
    if (e.listeners.size || e.watching || e.state.busy) return;
    this.cancel(e);
    this.entries.delete(keyOf(e.ref));
  }
  private publish(e: Entry, values: Partial<TaskState>) {
    e.state = { ...e.state, ...values };
    e.listeners.forEach((fn) => fn());
  }
  private summary(task: AutomationTask) {
    const index = this.catalog.tasks.findIndex(
      (t) => t.pluginId === task.pluginId && t.id === task.id,
    );
    const next = [...this.catalog.tasks];
    if (index < 0) next.unshift(task);
    else if (sameRun(next[index], task)) next[index] = task;
    else return;
    this.publishList({ ...this.catalog, tasks: next });
  }
  track(task: AutomationTask, localStart = false) {
    const ref = refOf(task);
    const e = this.entry(ref);
    if (e.requestId && e.requestId !== task.requestId)
      throw new Error("工作台已有同编号的其他任务。");
    e.requestId = task.requestId;
    e.watching = true;
    e.localStart ||= localStart;
    this.summary(e.state.detail?.task ?? task);
    void this.refresh(ref);
  }
  refresh = (ref: TaskRef): Promise<void> => {
    const e = this.entry(ref);
    if (e.state.busy) return Promise.resolve();
    if (e.read) return e.read;
    clearTimeout(e.timer);
    const generation = e.generation;
    const read = async () => {
      try {
        const result = await this.bridge().taskDetail(e.ref);
        if (generation !== e.generation) return;
        const detail = checkedDetail(e.ref, result, e.requestId);
        const previous = e.state.detail;
        if (previous && !sameRun(previous.task, detail.task))
          throw new Error("任务来源已变化，请重新核对。");
        e.requestId = detail.task.requestId;
        const facts = reportFacts(detail);
        e.watching =
          facts.awaiting &&
          (e.watching ||
            executing(detail.task) ||
            detail.host?.source === "live");
        const permitted =
          active(detail.task) &&
          live(detail, e.localStart) &&
          !facts.inconsistent &&
          !facts.final;
        // A lost mutation response is not a reason to send the same command
        // with a new ID. A changed action set or a checked receipt resolves it.
        const pending = e.uncertain;
        if (
          pending &&
          (!active(detail.task) ||
            (permitted &&
              !detail.actions?.some(
                (a) =>
                  a.id === pending.actionId && a.targetId === pending.targetId,
              )))
        ) {
          e.uncertain = undefined;
          this.publish(e, { actionError: "" });
        }
        clearTimeout(e.expiry);
        if (permitted)
          e.expiry = setTimeout(() => {
            this.publish(e, {
              canStop: false,
              canAct: false,
              error: "实时回报已过期，等待重新核对。",
            });
          }, 10000);
        this.publish(e, {
          detail,
          observedAt: Date.now(),
          error: "",
          canAct: permitted && !e.uncertain,
          canStop: permitted,
        });
        this.summary(detail.task);
        if (facts.verified) this.onVerified?.(detail.task);
        if (facts.awaiting) {
          const interval = executing(detail.task)
            ? 800
            : Math.min(30000, 800 * 2 ** e.backoff);
          if (executing(detail.task)) e.backoff = 0;
          else if (e.backoff < 6) e.backoff++;
          e.timer = setTimeout(() => void this.refresh(e.ref), interval);
        }
      } catch (error) {
        if (generation !== e.generation) return;
        clearTimeout(e.expiry);
        this.publish(e, {
          error: message(error),
          canStop: false,
          canAct: false,
        });
        e.timer = setTimeout(
          () => void this.refresh(e.ref),
          Math.min(30000, 2000 * 2 ** e.backoff),
        );
        if (e.backoff < 4) e.backoff++;
      }
    };
    e.read = read().finally(() => {
      if (generation !== e.generation) return;
      e.read = undefined;
      this.prune(e);
    });
    return e.read;
  };
  private async lookupCommand(
    detail: HostTaskDetail,
    request: TaskActionRequest,
  ) {
    const bridge = this.bridge();
    const { host, task } = detail;
    if (!host || task.pluginId !== "creator-build" || task.chainId !== "build")
      return;
    const catalog = await bridge.plugins();
    const chain = catalog.plugins
      .find((p) => p.id === task.pluginId)
      ?.chains.find((c) => c.id === task.chainId);
    if (
      catalog.hostId !== host.hostId ||
      !chain?.setupActions?.some((a) => a.id === "queryOperation")
    )
      return;
    const result = await bridge.setupAction(
      task.pluginId,
      {
        chainId: task.chainId,
        actionId: "queryOperation",
        input: { operationId: request.requestId },
      },
      { hostId: host.hostId, requestId: task.requestId },
    );
    const value =
      result.items?.length === 1 ? result.items[0].values : undefined;
    if (
      value?.requestId !== request.requestId ||
      value.taskId !== task.id ||
      value.targetItemId !== request.targetId
    )
      return;
    if (value.status === "blocked") return String(value.reason || "操作被拒绝");
    if (value.status === "accepted") return "";
  }
  async command(ref: TaskRef, action?: Action) {
    const e = this.entry(ref);
    const { detail, canAct, canStop, observedAt, busy } = e.state;
    if (busy && (action || !canStop)) return;
    if (
      !detail ||
      observedAt === undefined ||
      Date.now() - observedAt >= 10000 ||
      (action
        ? !canAct ||
          !detail.actions?.some(
            (a) => a.id === action.id && a.targetId === action.targetId,
          )
        : !canStop)
    ) {
      this.publish(e, {
        actionError: "操作已失效，请重新核对当前状态。",
        canAct: false,
        canStop: false,
      });
      await this.refresh(ref);
      return;
    }
    const control = detail.host && {
      hostId: detail.host.hostId,
      requestId: detail.task.requestId,
    };
    this.cancel(e);
    const generation = e.generation;
    this.publish(e, {
      busy: true,
      canStop: !!action && canStop,
      canAct: false,
      actionError: "",
    });
    if (action && canStop)
      e.expiry = setTimeout(
        () => this.publish(e, { canStop: false }),
        Math.max(0, 10000 - (Date.now() - observedAt)),
      );
    const request: TaskActionRequest | undefined = action
      ? {
          requestId: crypto.randomUUID(),
          actionId: action.id,
          targetId: action.targetId,
        }
      : undefined;
    try {
      if (request) {
        await this.bridge().taskAction(e.ref, request, control);
      } else await this.bridge().stopTask(e.ref, control);
    } catch (error) {
      if (generation !== e.generation) return;
      const outcome = request
        ? await this.lookupCommand(detail, request).catch(() => undefined)
        : undefined;
      if (generation !== e.generation) return;
      if (request && outcome === undefined) e.uncertain = request;
      this.publish(e, {
        actionError:
          outcome ??
          (request ? "操作回报待核对，未重复发送。" : "") + message(error),
      });
    } finally {
      if (generation === e.generation) {
        this.publish(e, { busy: false });
        await this.refresh(ref);
      }
    }
  }
}
