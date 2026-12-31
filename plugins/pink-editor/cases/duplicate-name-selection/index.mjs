import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { beforeSession } from "../../../pink-build/dist/connectors/step.js";
import { PinkInstallationError } from "../../../pink-build/dist/connectors/pink-installation.js";
import { openPink } from "../../../pink-build/dist/connectors/index.js";
import { bounded, click, selected, tracePanels } from "../selection.mjs";
import { scenePanels } from "../../shared/scene-panels.mjs";
import { openSceneSelection } from "../../shared/scene-selection.mjs";
import { axes, installationAt, planDuplicateNameSelection, sceneFiles, sceneStamp } from "./fixture.mjs";

export { planDuplicateNameSelection };
export const evidencePath = "duplicate-name-selection/result.json";
const message = (error) => error?.message ?? "现场无法确认";

function inspectorStillOnInitial(ownership, initial, action) {
  if (ownership?.source !== "panel" || ownership.frame !== initial.frame ||
      ownership.scene !== initial.url || !isDeepStrictEqual(ownership.selected, [action.to]))
    return false;
  try {
    return isDeepStrictEqual(JSON.parse(ownership.inspector),
      [initial.url, initial.runtimeId, initial.generation, [action.from]]);
  } catch {
    return false;
  }
}

export async function runDuplicateNameSelection({
  target, parameters, plan, taskId, instanceId, continuation, signal, outputDirectory, suite,
}) {
  const checks = plan.checks.map(({ id, title, expected }) => ({ id, title, expected, status: "skipped" }));
  const report = { taskId, instanceId, plan, checks, phase: "preflight" };
  const check = (id) => checks.find((item) => item.id === id);
  const files = check("files");
  function record(id, actual) {
    const row = check(id);
    row.actual = actual;
    row.status = actual === row.expected ? "passed" : "failed";
    if (row.status === "failed" && id.startsWith("switch.")) report.firstDifference ??= { ...row };
  }
  function unknown(id, reason) {
    Object.assign(check(id), { status: "unknown", reason });
  }
  async function checkFiles() {
    try {
      report.after = (await sceneFiles(target.projectPath)).hashes;
      record("files", isDeepStrictEqual(report.after, plan.hashes));
      if (files.status === "failed") files.reason = "场景或元数据摘要与预览不符，请重新预览";
    } catch (error) {
      // An earlier successful read cannot stand in for the final observation.
      delete report.after;
      delete files.actual;
      unknown("files", "无法复核场景或元数据：" + message(error));
    }
  }

  const evidence = join(outputDirectory, evidencePath);
  let attempt, session, reader, trace, action, handoff, stamp;
  function verifyInput() {
    if (!isDeepStrictEqual(stamp, sceneStamp(target.projectPath)))
      throw Error("场景或元数据已变化，未发出本次单击，请重新预览");
  }
  try {
    await mkdir(dirname(evidence), { recursive: true });
    signal?.throwIfAborted();
    const current = await planDuplicateNameSelection({ target, parameters, suite });
    if (!isDeepStrictEqual(plan, current))
      throw Error("安装、工程、参数或场景材料已变化，请重新预览");
    if (current.installation) report.installation = current.installation;
    const port = target.port ?? 9222;
    report.phase = "attach";
    signal?.throwIfAborted();
    attempt = AbortSignal.any([AbortSignal.timeout(120000), ...(signal ? [signal] : [])]);
    session = await openPink({
      pink: target.executable, project: target.projectPath, port, taskId, continuation, attachOnly: true,
      signal: attempt, expectedInstallation: plan.installation,
    });
    if (session.installation) report.installation = session.installation;
    if (session.mode !== "attached") throw Error("同名节点用例只允许接入现有实例");
    const { pid, startedAt, identity } = session;
    report.instance = { pid, startedAt, executable: identity.executable, projectPath: identity.project,
      port, windowId: identity.windowId };
    report.phase = "initial";
    signal?.throwIfAborted();
    await bounded(session.verify(true), "核对初始窗口");
    trace = tracePanels(scenePanels(session));
    reader = await bounded(openSceneSelection(session, plan.scene, trace), "核对初始场景和选区");
    report.initial = reader.initial;
    if (!selected(reader.initial, plan.initial.id))
      throw Error("请打开同名节点场景并单选第一个 QA Pair（灯光）");
    if (plan.installation)
      report.installation = await installationAt(target.executable, plan.installation);
    report.phase = "switch";
    action = report.switch = { from: plan.initial.id, to: plan.destination.id, input: "not-sent" };
    stamp = sceneStamp(target.projectPath);
    report.beforeInput = (await bounded(sceneFiles(target.projectPath), "核对点击前材料")).hashes;
    if (!isDeepStrictEqual(report.beforeInput, plan.hashes))
      throw Error("场景或元数据已变化，未单击，请重新预览");
    const view = await click(session, reader, trace, action, signal, verifyInput);
    record("switch.hierarchy-id", view.nodeId);
    record("switch.inspector-id", view.inspector.nodeId);
    record("switch.name", view.inspector.name);
    for (const axis of axes) record("switch.position-" + axis, view.inspector.position[axis]);
    report.phase = "complete";
  } catch (error) {
    if (!session) handoff = beforeSession(error, attempt);
    if (error instanceof PinkInstallationError && error.actual) report.installation = error.actual;
    report.error = message(error);
    if (!session && signal?.aborted && handoff.pending) unknown("release", report.error);
    report.lastOwnership = trace?.last(error, action?.observation) ?? null;
    if (action?.input === "unconfirmed") {
      if (inspectorStillOnInitial(report.lastOwnership, report.initial, action)) {
        report.error = "层级已选中目标节点，最后一次读取的检查器仍归属初始节点";
      }
      for (const row of checks.filter((item) => item.id.startsWith("switch."))) {
        unknown(row.id, report.error);
      }
    }
  } finally {
    if (session) {
      const inputSent = action !== undefined && action.input !== "not-sent";
      if (inputSent) {
        trace.reset();
        try {
          if (action.input !== "confirmed") throw Error("单击结果未确认，保留现场");
          const before = await bounded(reader.read(), "核对恢复前的选区");
          report.restore = { from: action.to, to: action.from, input: "not-sent", before };
          if (!selected(before, action.to)) throw Error("当前选区已变化，保留现场");
          await click(session, reader, trace, report.restore, undefined, verifyInput);
          await bounded(session.verify(true), "核对恢复后的窗口");
          record("restore", true);
        } catch (error) {
          report.restoreOwnership = trace.last(error, report.restore?.observation ?? report.restore?.before);
          unknown("restore", message(error));
        }
      }
      await checkFiles();
      // Without any attempted input there is no selection change to settle.
      // finish(true) still checks the final window before releasing the session.
      const settled = !inputSent || (files.status === "passed" && check("restore").status === "passed");
      let released = false;
      try {
        await session.finish(settled);
        released = settled;
        record("release", released);
      } catch (error) {
        if (error?.code === "PINK_USAGE_UNRESOLVED") {
          record("release", false);
          check("release").reason = message(error);
        } else {
          unknown("release", message(error));
        }
      }
      handoff = {
        ...(report.instance && { instance: report.instance }),
        pending: !settled || !released,
        restoration: check("restore").status === "passed" ? "restored" : !inputSent && released ? "unchanged" : "unknown",
        released,
      };
    }
    // finish() can take time. Recheck a clean snapshot before signing off,
    // without erasing an earlier discrepancy or changing the release decision.
    if (session && files.status === "passed") {
      report.beforeRelease = report.after;
      await checkFiles();
    } else if (!session && signal?.aborted) {
      // Attachment and its cleanup can both fail before a session is returned.
      await checkFiles();
    }
  }

  // No click means no selection to restore. A new preview must still read
  // the current files. The original plan cannot continue on a material error.
  if (files.reason && handoff?.restoration === "unchanged") {
    handoff.reason = "本轮未点击节点。" + files.reason;
  }
  const status = handoff?.pending || files.status === "unknown" ? "unknown" :
    files.status === "failed" ? "blocked" : report.firstDifference ? "failed" :
    signal?.aborted ? "stopped" : report.error ? "blocked" : "passed";
  const cleanupReason = check("restore").reason ?? check("release").reason;
  const releaseIssue = check("release").status === "unknown" && check("release").reason;
  const reason = releaseIssue ? [releaseIssue, files.reason].filter(Boolean).join("；") :
    files.reason ?? report.error ?? (handoff?.pending ? cleanupReason ?? "使用权未确认" :
    report.firstDifference ? report.firstDifference.title + "不符" : status === "stopped" ? "已停止" : undefined);
  if (releaseIssue) handoff.reason = reason;
  else if (handoff && (status === "blocked" || status === "unknown")) handoff.reason ??= reason;
  Object.assign(report, { status, reason, handoff });
  try {
    await writeFile(evidence, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
  } catch (error) {
    return { status: "unknown", checks, handoff, evidence: [], reason: "未写出同名节点证据，" + message(error) };
  }
  return { status, checks, handoff, evidence: [{ title: "同名节点切换、位置及收尾记录", path: evidencePath }], reason };
}
