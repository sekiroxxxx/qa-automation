import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { ZodError } from "zod";
import { PluginHost } from "../dist-electron/main/plugin-host/index.js";
import { InvalidSuiteRecord } from "../dist-electron/main/plugin-host/suite-record.js";
import {
  hasRuntimeLayout,
  workbenchRuntime,
} from "../dist-electron/main/plugin-host/runtime.js";
import { automationHandlers } from "../dist-electron/main/plugin-host/bridge.js";
import { portableSuite } from "../dist-electron/domain/automation/suite.js";

const str = { type: "string" },
  flag = { type: "boolean" };
const { values: f } = parseArgs({
  options: {
    data: str,
    "runtime-root": str,
    suite: str,
    executable: str,
    project: str,
    port: str,
    version: str,
    materials: str,
    "step-environments": str,
    run: flag,
    list: flag,
    view: str,
    recover: str,
    "repeat-of": str,
  },
});
const print = (value) => console.log(JSON.stringify(value, null, 2));
async function read(path, label) {
  const text = await readFile(path, "utf8");
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (cause) {
    throw Error(label + "不是有效的 JSON 文件：" + path, { cause });
  }
}
if (
  !f.data ||
  f["runtime-root"] === "" ||
  [f.view, f.recover, f.list, f.suite].filter(Boolean).length !== 1 ||
  (f.run && !f.suite) ||
  (f["step-environments"] !== undefined && !f.suite) ||
  (f.suite && (!f.executable || !f.project))
)
  throw Error(
    "需要 --data 数据目录，可指定 --runtime-root 运行根目录（包含 plugins），并选择 --list、--view 运行号、--recover 运行号 或 --suite 集合文件 --executable 程序 --project 工程 [--run]",
  );
// Both <repo>/qa-workbench/scripts and <resources>/app/scripts use this layout.
// Never search another installation or read GUI preferences as a fallback.
const localRoot = resolve(import.meta.dirname, "../..");
const runtimeRoot = resolve(f["runtime-root"] ?? localRoot);
const pluginsDirectory = resolve(runtimeRoot, "plugins");
const data = resolve(f.data);
const runtime = workbenchRuntime(resolve(import.meta.dirname, ".."));
const installedTarget = () =>
  existsSync(resolve(runtimeRoot, "app/build-info.json")) ||
  hasRuntimeLayout(resolve(runtimeRoot, "app"));
const { workbenchBuild } = runtime;
const dataDirectory = resolve(data, "plugins");
const outputDirectory = resolve(data, "automation");
const host = new PluginHost({
  pluginsDirectory,
  bundledDirectory: workbenchBuild ? resolve(localRoot, "plugins") : undefined,
  workbenchBuild,
  dataDirectory,
  outputDirectory,
  verifyBundledPlugins: runtime.verifySelection ? verifySelection : undefined,
  // A read before source and data-path checks must not compact old snapshots.
  compactOnRead:
    Boolean(f.suite) || (!runtime.verifySelection && !installedTarget()),
  nodePath: process.execPath,
});
const showRuntime = () =>
  console.error(
    JSON.stringify({
      runtimeRoot,
      pluginsDirectory,
      dataDirectory: data,
      workbenchBuild,
      nodePath: process.execPath,
      nodeVersion: process.version,
    }),
  );
const api = automationHandlers(() => host);
async function verifySelection(pluginIds) {
  if (!runtime.verifySelection) {
    if (installedTarget())
      throw Error("请使用运行目录配套的 Node 和 app/scripts/suite.mjs");
    return;
  }
  await runtime.verifySelection(runtimeRoot, process.execPath, pluginIds);
  runtime.storage.data(dataDirectory, pluginIds, "--data ");
  runtime.storage.output(outputDirectory, pluginIds, "--data ");
}
async function load(pluginIds) {
  if (!runtime.verifySelection) await verifySelection(pluginIds);
  const catalog = await host.load({ pluginIds });
  for (const { id, version } of catalog.plugins)
    console.error(JSON.stringify({ id, version, ...catalog.sources[id] }));
  for (const issue of catalog.errors) console.error(issue);
}
const display = (report) => {
  print(report);
  if (report.outcome !== "passed") process.exitCode = 1;
};
async function main() {
  const id = f.view || f.recover;
  let report;
  if (id) {
    try {
      report = await api.suiteDetail(id);
    } catch (error) {
      if (!(error instanceof InvalidSuiteRecord)) showRuntime();
      throw error;
    }
  }
  showRuntime();
  if (f.list) {
    const { rows, issues } = await api.listSuiteHistory();
    for (const { fileName, reason } of issues)
      console.error(
        `列表已跳过 ${JSON.stringify(fileName)}（${reason}），原文件已保留。`,
      );
    return print(rows);
  }
  if (f.view) return display(report);
  if (f.recover) {
    // Resolve archived receipts first. Only a still-unresolved original
    // request needs a plugin, and the host verifies its pinned source.
    const ids = report.steps.flatMap((state, i) =>
      !state.taskRef && state.state === "unknown"
        ? [report.plan.steps[i].preview.pluginId]
        : [],
    );
    if (!ids.length) return display(report);
    try {
      await load([...new Set(ids)]);
    } catch (error) {
      console.error("无法核对原执行器，保留原请求待核对", error.message);
      return display(report);
    }
    return display(await api.suiteDetail(f.recover));
  }
  const requestId = randomUUID();
  let plan, ids;
  try {
    const suite = portableSuite(await read(f.suite, "集合"));
    const bindings = f["step-environments"];
    const stepEnvironments =
      bindings === undefined ? undefined : await read(bindings, "本机环境");
    ids = [...new Set(suite.steps.map((s) => s.collection.pluginId))];
    await load(ids);
    plan = await api.previewSuite({
      requestId,
      draftId: randomUUID(),
      inputRev: 1,
      suite,
      ...(stepEnvironments !== undefined && { stepEnvironments }),
      ...(f["repeat-of"] && { repeatOf: f["repeat-of"] }),
      environment: {
        executable: resolve(f.executable),
        projectPath: resolve(f.project),
        port: Number(f.port ?? 9222),
        ...(f.version !== undefined && { version: f.version }),
        ...(f.materials && { materialsPath: resolve(f.materials) }),
      },
    });
  } catch (error) {
    const issue = error instanceof ZodError && error.issues[0];
    const reason = issue
      ? `请核对 ${issue.path.join(".")} · ${issue.message}`
      : error instanceof Error
        ? error.message
        : String(error);
    console.error("集合预览失败，未启动任务：" + reason);
    process.exitCode = 1;
    return;
  }
  print(plan);
  if (!plan.canStart) throw Error("整轮预览尚未就绪");
  if (!f.run) return;
  if (!process.stdin.isTTY) throw Error("需要终端确认");
  const terminal = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    if (
      (await terminal.question(
        "请核对步骤、目标、预期与提交次数。续接步骤仅接入原实例，独立构建允许启动产品。输入 RUN 确认整轮执行：",
      )) !== "RUN"
    )
      return;
  } finally {
    terminal.close();
  }
  await verifySelection(ids);
  let accepted = false,
    interrupt = false,
    stopping;
  const stop = () => {
    interrupt = true;
    if (accepted)
      stopping ??= api
        .stopSuite(requestId, plan.confirmation.hostId)
        .catch((e) => console.error(e.message));
  };
  process.on("SIGINT", stop);
  try {
    print(await api.startSuite(plan.confirmation));
    accepted = true;
    if (interrupt) stop();
    let last = "";
    for (;;) {
      const report = await api.suiteDetail(requestId);
      if (report.outcome !== "running") return display(report);
      const state = report.steps
        .map(
          (s) =>
            s.stepId +
            " " +
            s.state +
            (s.taskRef ? " " + s.taskRef.taskId : ""),
        )
        .join(" / ");
      if (last !== state) console.error((last = state));
      await delay(500);
    }
  } finally {
    await stopping;
    process.off("SIGINT", stop);
  }
}
try {
  await main();
} catch (error) {
  const id = f.view || f.recover;
  if (!id || !(error instanceof InvalidSuiteRecord)) throw error;
  console.error(
    `无法核对运行记录 ${id}.json（${error.message}）。请保留原文件，按原运行号联系维护者核查，勿重新发起任务。`,
  );
  process.exitCode = 1;
} finally {
  await host.shutdown();
}
