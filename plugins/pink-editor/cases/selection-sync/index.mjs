import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { bounded, click, selected, tracePanels } from "../selection.mjs";
import { isDeepStrictEqual } from "node:util";
import { beforeSession } from "../../../pink-build/dist/connectors/step.js";
import { PinkInstallationError } from "../../../pink-build/dist/connectors/pink-installation.js";
import { scenePanels } from "../../shared/scene-panels.mjs";
import { openSceneSelection } from "../../shared/scene-selection.mjs";
import { currentHashes, planSelection, readInstallation, sceneFiles } from "./fixture.mjs";

export { planSelection };

const evidencePath = "selection/result.json";
const message = (e) => e?.message ?? "现场无法确认";

/** The optional second argument belongs to offline callers, never to the request. */
export async function runSelection(
  { target, parameters, plan, taskId, instanceId, continuation, signal, outputDirectory, suite },
  dependencies,
) {
  const checks = plan.checks.map(({ id, title, expected }) => ({ id, title, expected, status: "skipped" }));
  const report = { taskId, instanceId, plan, checks, actions: [], phase: "preflight", started: new Date().toISOString() };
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

  let session, selection, trace, last, attempt, noSession;
  let lostBeforeInput = false;
  function verifyMaterials() {
    let hashes;
    try {
      hashes = currentHashes(target.projectPath);
    } catch {
      // Missing or unreadable files cannot authorize an input either.
    }
    if (!isDeepStrictEqual(hashes, plan.hashes)) {
      report.materialMismatch = { phase: report.restore ? "restore" : report.phase, actual: hashes ?? null };
      throw Error("场景或元数据已变化或无法核对，未发出本次点击，请重新预览");
    }
  }
  try {
    await mkdir(join(outputDirectory, "selection"), { recursive: true });
    signal?.throwIfAborted();
    const currentPlan = await planSelection({ target, parameters, suite });
    if (!isDeepStrictEqual(plan, currentPlan))
      throw Error("安装、目标、参数或场景文件已变化，请重新预览");
    if (currentPlan.installation) report.installation = currentPlan.installation;
    const { connect, observe } = dependencies ?? {
      connect: (await import("../../../pink-build/dist/connectors/index.js")).openPink,
      observe: openSceneSelection,
    };
    report.phase = "attach";
    signal?.throwIfAborted();
    attempt = AbortSignal.any([AbortSignal.timeout(120000), ...(signal ? [signal] : [])]);
    session = await connect({
      pink: target.executable, project: target.projectPath, port: target.port ?? 9222,
      attachOnly: true, taskId, continuation, signal: attempt,
      expectedInstallation: plan.installation,
    });
    if (session.installation) report.installation = session.installation;
    const { pid, startedAt, identity, mode } = session;
    report.instance = { pid, startedAt, mode, windowId: identity.windowId,
      executable: identity.executable, projectPath: identity.project, port: target.port ?? 9222 };
    if (mode !== "attached") throw Error("本用例仅允许接入已有窗口");
    report.phase = "initial";
    signal?.throwIfAborted();
    verifyMaterials();
    await bounded(session.verify(true), "核对初始窗口");
    const panels = dependencies ? dependencies.panels : scenePanels(session);
    trace = tracePanels(panels);
    selection = await bounded(observe(session, plan.scene, panels ? trace : undefined), "核对初始场景和选区");
    report.initial = selection.initial;
    report.phase = "start-selection";
    if (!selected(report.initial, plan.nodes[1].id))
      throw Error("请打开指定场景并单选 Main Camera");
    // The renderer may have taken time to initialize after the connect check.
    if (plan.installation) {
      report.installation = await readInstallation(target.executable);
      if (!isDeepStrictEqual(plan.installation, report.installation))
        throw Error("接入期间 PinK 安装发生变化，未点击，请重新预览");
    }

    for (const [index, step] of plan.steps.entries()) {
      signal?.throwIfAborted();
      report.phase = "step-" + (index + 1);
      trace.reset();
      const action = {
        step: index + 1, from: last?.to ?? report.initial.nodeId, to: step.nodeId, input: "not-sent",
      };
      report.actions.push(action);
      try {
        const view = await click(session, selection, trace, action, signal, verifyMaterials);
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
    if (!session) noSession = beforeSession(error, attempt);
    if (error instanceof PinkInstallationError) report.installation = error.actual;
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
            await click(session, selection, trace, report.restore, undefined, verifyMaterials);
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
  const materialBlock = report.materialMismatch && !last && check("release").status === "passed";
  const status = materialBlock ? "blocked" : cleanup ? "unknown" : signal?.aborted ? "stopped" :
    report.phase === "initial" || report.phase.startsWith("step-") ? "unknown" :
    report.error ? "blocked" : report.firstDifference ? "failed" : "passed";
  const reason = materialBlock ? report.error : cleanup ? cleanup.title + "未确认" : signal?.aborted ? "已停止" :
    report.error ?? (report.firstDifference && report.firstDifference.title + "不符");
  // settled describes the state before finish(). The release itself can still fail.
  const released = check("release").status === "passed";
  const { mode, ...observed } = report.instance ?? {};
  const handoff = noSession ?? {
    ...(mode === "attached" && observed.executable && observed.projectPath && { instance: observed }),
    pending: !released || report.settled !== true,
    restoration: check("restore-selection").status === "passed" ? "restored" :
      !last && released && (materialBlock || check("files-unchanged").status === "passed") ? "unchanged" : "unknown",
    released,
    ...(cleanup && { reason: cleanup.reason ?? reason }),
  };
  Object.assign(report, { status, reason, handoff, ended: new Date().toISOString() });
  try {
    await writeFile(join(outputDirectory, evidencePath), JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
  } catch (error) {
    return { status: "unknown", checks, handoff, evidence: [], reason: "未写出用例证据，" + message(error) };
  }
  return { status, checks, handoff, evidence: [{ title: "选区、属性及收尾记录", path: evidencePath }], reason };
}
