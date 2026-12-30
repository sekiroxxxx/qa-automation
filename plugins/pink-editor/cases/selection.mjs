import { setTimeout as delay } from "node:timers/promises";

export function selected(view, nodeId) {
  return view.nodeId === nodeId && view.inspector.nodeId === nodeId;
}

// Keep the last completed panel read even if the next read hangs, or validation
// rejects a new runtime. A late reply belongs to the phase that requested it.
export function tracePanels(panels) {
  let phase = {};
  return {
    reset() { phase = {}; },
    async sample(target) {
      const pending = phase;
      const value = await panels.sample(target);
      pending.sample = value;
      return value;
    },
    last(error, view) {
      const sample = error?.sample ?? phase.sample;
      if (sample) return {
        source: "panel", scene: sample.surface?.url ?? null, frame: sample.frame ?? null,
        selected: sample.hierarchy?.selected ?? null, inspector: sample.properties?.key ?? null,
      };
      return view ? { source: "observation", view } : null;
    },
  };
}

// Limit one outstanding UI call, never a sequence that could dispatch later.
// A click that loses the race remains unconfirmed until the operator reconciles it.
export async function bounded(call, operation, ms = 12000) {
  let timer;
  try {
    return await Promise.race([call, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error(operation + "超时")), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

// Only the node identity determines when to compare. Values may legitimately fail.
export async function click(session, selection, trace, action, signal, checkBeforeInput) {
  const { x, y } = await bounded(selection.pointFor(action.from, action.to), "定位层级行");
  await bounded(session.verify(true), "核对输入窗口");
  signal?.throwIfAborted();
  checkBeforeInput?.(); // Synchronous only: don't carry the hit point across another wait.
  trace.reset(); // Never attribute a pre-click reading to the attempted transition.
  action.input = "unconfirmed";
  await bounded(session.page.mouse.click(x, y), "层级单击");
  // Once dispatched, finish observing this input even on cancellation.
  const until = Date.now() + 10000;
  do {
    // The poll window limits new reads. Always account for the completed
    // read, which has its own per-call timeout.
    const view = await bounded(selection.read(), "核对目标选区");
    action.observation = view;
    if (selected(view, action.to)) {
      action.input = "confirmed";
      return view;
    }
    if (!selected(view, action.from)) throw Error("观察到非本步的选区，停止输入");
    if (Date.now() >= until) break;
    await delay(120);
  } while (Date.now() < until);
  throw Error("未确认目标选区与检查器归属");
}
