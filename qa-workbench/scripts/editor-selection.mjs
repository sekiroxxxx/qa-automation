// Headless client for the same preview, confirmation and archive handlers used by Electron.
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { PluginHost } from "../dist-electron/main/plugin-host/index.js";
import { automationHandlers } from "../dist-electron/main/plugin-host/bridge.js";

const { values: flags } = parseArgs({
  options: {
    data: { type: "string" },
    executable: { type: "string" },
    project: { type: "string" },
    port: { type: "string", default: "9222" },
    "middle-expected-y": { type: "string" },
    run: { type: "boolean" },
    view: { type: "string" },
  },
});
if (
  !flags.data ||
  (flags.view && flags.run) ||
  (!flags.view && (!flags.executable || !flags.project))
)
  throw Error(
    "需要 --data 独立目录，并指定 --view 任务号 或 --executable 程序 --project 工程副本 [--port 9222] [--run]",
  );
const pluginId = "pink-editor",
  chainId = "editor";
const host = new PluginHost({
  pluginsDirectory: resolve(import.meta.dirname, "../../plugins"),
  dataDirectory: resolve(flags.data, "plugins"),
  outputDirectory: resolve(flags.data, "automation"),
  nodePath: process.execPath,
});
const api = automationHandlers(() => host);
const print = (value) => console.log(JSON.stringify(value, null, 2));

async function inspect(ref) {
  const detail = await api.taskDetail(ref);
  const { task, record } = detail;
  print({
    taskId: task.id,
    outcome: task.outcome,
    originalOutcome: record?.task.outcome,
    checks: task.items[0]?.checks,
    errors: task.errors,
    archive: detail.host,
    storage: detail.archive,
    directory: host.runDirectory(ref),
    artifacts: record?.artifacts,
  });
  if (!detail.host.archiveVerified || task.outcome !== "passed")
    process.exitCode = 1;
}

async function main() {
  if (flags.view) return inspect({ pluginId, taskId: flags.view });
  const catalog = await host.load(pluginId);
  const chain = catalog.plugins
    .find((p) => p.id === pluginId)
    ?.chains.find((c) => c.id === chainId);
  if (!chain?.supportsItemVerification)
    throw Error(catalog.errors.join("；") || "缺少选区执行器");
  const override = flags["middle-expected-y"];
  if (override !== undefined && !override.trim())
    throw Error("反例预期不能为空");
  const target = {
    executable: resolve(flags.executable),
    projectPath: resolve(flags.project),
    port: Number(flags.port),
  };
  const request = {
    requestId: randomUUID(),
    title: chain.title,
    target,
    chainId,
    collection: {
      pluginId,
      chainId,
      id: randomUUID(),
      revision: chain.revision,
      title: chain.title,
      cases: [
        {
          instanceId: "selection-01",
          caseId: "editor.selection-sync",
          parameters:
            override === undefined ? {} : { middleExpectedY: Number(override) },
        },
      ],
    },
  };
  const context = { draftId: request.collection.id, inputRev: 1 };
  const plan = await api.previewTask(pluginId, request, context);
  print({ target, plan });
  if (!plan.canStart) throw Error(plan.reason);
  if (!flags.run) return;
  if (!process.stdin.isTTY) throw Error("需要在终端核对本轮预期并确认");
  const terminal = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    if (
      (await terminal.question(
        "确认仅接入该工程现有实例并切换选区？输入 RUN 执行：",
      )) !== "RUN"
    )
      return;
  } finally {
    terminal.close();
  }
  let ref,
    interrupted = false,
    stopping;
  const cancel = () => {
    interrupted = true;
    if (ref)
      stopping ??= api
        .stopTask(ref, { hostId: plan.hostId, requestId: plan.requestId })
        .catch((e) => console.error(e.message));
  };
  process.on("SIGINT", cancel);
  try {
    const task = await api.startTask(pluginId, plan.id, {
      ...context,
      hostId: plan.hostId,
      chainId,
      requestId: plan.requestId,
    });
    ref = { pluginId, taskId: task.id };
    print(ref);
    if (interrupted) cancel();
    while ((await api.taskDetail(ref)).reportState === "pending")
      await delay(250);
    await inspect(ref);
  } finally {
    await stopping;
    process.off("SIGINT", cancel);
  }
}
try {
  await main();
} finally {
  await host.shutdown();
}
