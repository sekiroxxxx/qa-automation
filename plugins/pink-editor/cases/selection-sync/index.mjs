import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { scenePanels } from "../../../../examples/pink-editor/scene-panels.mjs";
import { openSceneSelection } from "../../../../examples/pink-editor/scene-selection.mjs";
import { planSelection, sceneFiles } from "./fixture.mjs";

export { planSelection };

const evidencePath = "selection/result.json";
const message = (e) => e?.message ?? "现场无法确认";

function selected(view, nodeId) {
  return view.nodeId === nodeId && view.inspector.nodeId === nodeId;
}

// Keep the last completed panel read even if the next read hangs, or validation
// rejects a new runtime. A late reply belongs to the phase that requested it.
function tracePanels(panels) {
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
async function bounded(call, operation, ms = 12000) {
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
async function click(session, selection, trace, action, signal) {
  const { x, y } = await bounded(selection.pointFor(action.from, action.to), "定位层级行");
  await bounded(session.verify(true), "核对输入窗口");
  signal?.throwIfAborted();
  trace.reset(); // Never attribute a pre-click reading to the attempted transition.
  action.input = "unconfirmed";
  await bounded(session.page.mouse.click(x, y), "层级单击");
  // Once dispatched, finish observing this input even on cancellation.
  const until = Date.now() + 5000;
  do {
    // Leave the reader time to report its own 5 s timeout with the last panel
    // sample. The longer per-call limit handles a non-responding renderer.
    const view = await bounded(selection.read(), "核对目标选区");
    action.observation = view;
    if (Date.now() > until) break;
    if (selected(view, action.to)) {
      action.input = "confirmed";
      return view;
    }
    if (!selected(view, action.from)) throw Error("观察到非本步的选区，停止输入");
    await delay(120);
  } while (Date.now() < until);
  throw Error("未确认目标选区与检查器归属");
}

/** The optional second argument belongs to offline callers, never to the request. */
export async function runSelection(
  { target, parameters, plan, taskId, signal, outputDirectory },
  dependencies,
) {
  const checks = plan.checks.map(({ id, title, expected }) => ({ id, title, expected, status: "skipped" }));
  const report = { taskId, plan, checks, actions: [], phase: "preflight", started: new Date().toISOString() };
  const check = (id) => checks.find((c) => c.id === id);
  function record(id, actual) {
    const c = check(id);
    c.actual = actual;
    c.status = actual === c.expected ? "passed" : "failed";
    if (c.status === "failed" && id.startsWith("step-")) report.firstDifference ??= { ...c };
  }
  function unknown(id, reason) {
    Object.assign(check(id), { status: "unknown", reason });
  }

  let session, selection, trace, last;
  let lostBeforeInput = false;
  try {
    await mkdir(join(outputDirectory, "selection"), { recursive: true });
    signal?.throwIfAborted();
    if (!isDeepStrictEqual(plan, await planSelection({ target, parameters })))
      throw Error("目标、参数或场景文件已变化，请重新预览");
    const { connect, observe } = dependencies ?? {
      connect: (await import("../../../pink-build/dist/connectors/index.js")).openPink,
      observe: openSceneSelection,
    };
    report.phase = "attach";
    signal?.throwIfAborted();
    session = await connect({
      pink: target.executable, project: target.projectPath, port: target.port ?? 9222,
      attachOnly: true, taskId,
      signal: AbortSignal.any([AbortSignal.timeout(120000), ...(signal ? [signal] : [])]),
    });
    const { pid, startedAt, identity, mode } = session;
    report.instance = { pid, startedAt, mode, windowId: identity.windowId };
    if (mode !== "attached") throw Error("本用例仅允许接入已有窗口");
    report.phase = "initial";
    signal?.throwIfAborted();
    await bounded(session.verify(true), "核对初始窗口");
    const panels = dependencies ? dependencies.panels : scenePanels(session);
    trace = tracePanels(panels);
    selection = await bounded(observe(session, plan.scene, panels ? trace : undefined), "核对初始场景和选区");
    report.initial = selection.initial;
    report.phase = "start-selection";
    if (!selected(report.initial, plan.nodes[1].id))
      throw Error("请打开指定场景并单选 Main Camera");

    for (const [index, step] of plan.steps.entries()) {
      signal?.throwIfAborted();
      report.phase = "step-" + (index + 1);
      trace.reset();
      const action = {
        step: index + 1, from: last?.to ?? report.initial.nodeId, to: step.nodeId, input: "not-sent",
      };
      report.actions.push(action);
      try {
        const view = await click(session, selection, trace, action, signal);
        record(report.phase + ".name", view.inspector.name);
        record(report.phase + ".position-y", view.inspector.position.y);
      } catch (error) {
        const status = action.input === "not-sent" ? "skipped" : "unknown";
        // A later return to the same tab cannot undo an observed context loss.
        // A clean stop between confirmed inputs still permits owned cleanup.
        lostBeforeInput = action.input === "not-sent" && !(signal?.aborted && error === signal.reason);
        for (const suffix of [".name", ".position-y"])
          Object.assign(check(report.phase + suffix), { status, reason: message(error) });
        throw error;
      } finally {
        if (action.input !== "not-sent") last = action;
      }
    }
    report.phase = "complete";
  } catch (error) {
    report.error = message(error);
    report.code = error?.code;
    report.lastOwnership = trace?.last(error, report.actions.at(-1)?.observation) ?? null;
    // openPink performs its own cleanup if it fails before handing out a session.
    // A compound failure includes the original cause followed by cleanup errors.
    if (report.phase === "attach" && !session && error instanceof AggregateError &&
        error.errors.length > 1 && error.cause === error.errors[0]) {
      report.error = message(error.cause);
      unknown("release", message(error));
    }
  } finally {
    if (session) {
      // A failed or cancelled input is never retried. A confirmed selection can
      // be restored only after the bound reader confirms that it is still ours.
      if (last) {
        trace.reset();
        try {
          if (last.input !== "confirmed") throw Error("已有输入效果未确认，保留现场");
          if (lostBeforeInput && last.to !== report.initial.nodeId)
            throw Error("下一步输入前现场核验中断，禁止再次点击恢复");
          const current = await bounded(selection.read(), "核对恢复前的选区");
          report.restore = { before: current, from: current.nodeId, to: report.initial.nodeId, input: "not-sent" };
          if (!selected(current, last.to)) throw Error("现场已离开最后确认的选区，禁止覆盖");
          if (current.nodeId !== report.initial.nodeId)
            await click(session, selection, trace, report.restore);
          else report.restore.observation = current;
          await bounded(session.verify(true), "核对恢复后的窗口");
          record("restore-selection", true);
        } catch (error) {
          report.restoreOwnership = trace.last(error, report.restore?.input === "not-sent"
            ? report.restore.before : report.restore?.observation);
          unknown("restore-selection", message(error));
        }
      }
      try {
        report.after = (await sceneFiles(target.projectPath)).hashes;
        record("files-unchanged", isDeepStrictEqual(report.after, plan.hashes));
      } catch (error) {
        unknown("files-unchanged", message(error));
      }
      const settled = !last || (check("restore-selection").status === "passed" &&
        check("files-unchanged").status === "passed");
      report.settled = settled;
      try {
        await session.finish(settled);
        record("release", settled);
      } catch (error) {
        if (error?.code === "PINK_USAGE_UNRESOLVED") record("release", false);
        else unknown("release", message(error));
        check("release").reason = message(error);
      }
    }
  }

  const cleanup = checks.find((c) => !c.id.startsWith("step-") &&
    (c.status === "failed" || c.status === "unknown"));
  const status = cleanup ? "unknown" : signal?.aborted ? "stopped" :
    report.phase === "initial" || report.phase.startsWith("step-") ? "unknown" :
    report.error ? "blocked" : report.firstDifference ? "failed" : "passed";
  const reason = cleanup ? cleanup.title + "未确认" : signal?.aborted ? "已停止" :
    report.error ?? (report.firstDifference && report.firstDifference.title + "不符");
  Object.assign(report, { status, reason, ended: new Date().toISOString() });
  try {
    await writeFile(join(outputDirectory, evidencePath), JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
  } catch (error) {
    return { status: "unknown", checks, evidence: [], reason: "未写出用例证据，" + message(error) };
  }
  return { status, checks, evidence: [{ title: "选区、属性及收尾记录", path: evidencePath }], reason };
}
