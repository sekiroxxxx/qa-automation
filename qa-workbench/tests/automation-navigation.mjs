import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { _electron } from "playwright-core";

export function workbenchEnvironment(root) {
  const env = { ...process.env, QA_DATA_DIR: resolve(root, "data") };
  for (const key of [
    "ELECTRON_FORCE_IS_PACKAGED",
    "ELECTRON_RUN_AS_NODE",
    "QA_DEV_URL",
    "QA_WEB_DEV_SERVICE",
    "QA_WEB_BRIDGE_INFO",
    "QA_HIDDEN_TEST",
    "QA_PLUGINS_DIR",
    "QA_AUTOMATION_NODE",
  ])
    delete env[key];
  return env;
}

export async function launchWorkbench(root, options = {}) {
  const workbench = resolve(import.meta.dirname, "..");
  const host = await readFile(
    resolve(workbench, "dist-electron/main/index.js"),
    "utf8",
  );
  if (!host.includes("QA_HIDDEN_TEST"))
    throw new Error("请先重新构建工作台，旧宿主不支持隐藏窗口");
  const app = await _electron.launch({
    executablePath: (await import("electron")).default,
    args: [workbench],
    env: {
      ...workbenchEnvironment(root),
      ...options,
      QA_PLUGINS_DIR: resolve(root, "plugins"),
      QA_AUTOMATION_NODE: process.execPath,
      QA_HIDDEN_TEST: "1",
    },
  });
  try {
    const page = await app.firstWindow();
    const win = await app.browserWindow(page);
    if (await win.evaluate((w) => w.isVisible()))
      throw new Error("桌面回归窗口必须隐藏");
    return app;
  } catch (error) {
    await app.close();
    throw error;
  }
}
