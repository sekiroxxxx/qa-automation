import { randomUUID } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { PluginHost } from "../dist-electron/main/plugin-host/index.js";
import { automationHandlers } from "../dist-electron/main/plugin-host/bridge.js";

const str = { type: "string" },
  flag = { type: "boolean" };
const { values: f } = parseArgs({
  options: {
    data: str,
    suite: str,
    executable: str,
    project: str,
    port: str,
    version: str,
    materials: str,
    run: flag,
    list: flag,
    view: str,
    recover: str,
    "repeat-of": str,
  },
});
const print = (value) => console.log(JSON.stringify(value, null, 2));
const read = async (path) => JSON.parse(await readFile(path, "utf8"));
if (
  !f.data ||
  [f.view, f.recover, f.list, f.suite].filter(Boolean).length !== 1 ||
  (f.run && !f.suite) ||
  (f.suite && (!f.executable || !f.project))
)
  throw Error(
    "需要 --data 目录，并选择 --list、--view 运行号、--recover 运行号 或 --suite 集合文件 --executable 程序 --project 工程 [--run]",
  );
const host = new PluginHost({
  pluginsDirectory: resolve(import.meta.dirname, "../../plugins"),
  dataDirectory: resolve(f.data, "plugins"),
  outputDirectory: resolve(f.data, "automation"),
  nodePath: process.execPath,
});
const api = automationHandlers(() => host);
const display = (report) => {
  print(report);
  if (report.outcome !== "passed") process.exitCode = 1;
};
async function main() {
  if (f.list) return print(await api.listSuiteRuns());
  if (f.view) return display(await api.suiteDetail(f.view));
  if (f.recover) {
    await host.load(["pink-editor", "pink-build"]);
    return display(await api.suiteDetail(f.recover));
  }
  const suite = await read(f.suite);
  const catalog = await host.load([
    ...new Set(suite.steps.map((s) => s.collection.pluginId)),
  ]);
  if (catalog.errors.length) throw Error(catalog.errors.join("；"));
  const executable = await realpath(f.executable);
  if (!(await stat(executable)).isFile())
    throw Error("请选择实际主程序，Mac 使用 .app/Contents/MacOS/PinK");
  const requestId = randomUUID();
  const plan = await api.previewSuite({
    requestId,
    draftId: randomUUID(),
    inputRev: 1,
    suite,
    ...(f["repeat-of"] && { repeatOf: f["repeat-of"] }),
    environment: {
      executable,
      projectPath: await realpath(f.project),
      port: Number(f.port ?? 9222),
      ...(f.version !== undefined && { version: f.version }),
      ...(f.materials && { materialsPath: resolve(f.materials) }),
    },
  });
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
} finally {
  await host.shutdown();
}
