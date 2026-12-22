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

export async function workbenchAction(page, name) {
  const target = page.getByRole("button", { name, exact: true });
  const menu = page.getByRole("button", { name: "工作台菜单", exact: true });
  await target.or(menu).first().click();
  if (await page.locator(".workspace-popover:popover-open").count())
    await target.click();
}
export async function chooseChain(page, key) {
  // The loading shell and Creator studio both have a chain picker. Wait for
  // the default route to settle before opening a menu that it could unmount.
  const entry = page.locator('section[data-page="automation-entry"]:visible');
  await entry.waitFor();
  await entry
    .getByText("正在打开工作区…", { exact: true })
    .waitFor({ state: "hidden" });
  await workbenchAction(page, "切换业务链路");
  const picker = page.getByRole("dialog", { name: "切换业务链路" });
  await picker.locator('[data-chain="' + key + '"]').click();
  await picker.waitFor({ state: "hidden" });
}
export async function resumeCollection(page, id) {
  await page
    .getByRole("navigation", { name: "自动化导航" })
    .getByRole("button", { name: "集合与草稿", exact: true })
    .click();
  const row = page.locator('[data-collection-id="' + id + '"]');
  if (
    !(await row.count()) &&
    (await page
      .getByRole("button", { name: "查看全部链路", exact: true })
      .isVisible())
  )
    await page
      .getByRole("button", { name: "查看全部链路", exact: true })
      .click();
  await row.getByRole("button", { name: "继续编辑", exact: true }).click();
}
