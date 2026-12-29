// V4 must stay on Creator even if a working non-Creator plugin is installed.
// Exercise the actual recovery UI without opening a system file picker.
import { launchWorkbench } from "./automation-navigation.mjs";
import { mkdtemp, mkdir, writeFile, copyFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const root = await mkdtemp(join(tmpdir(), "qa-workbench-smoke-"));
const sample = join(root, "plugins", "fixture");
await mkdir(sample, { recursive: true });
await writeFile(
  join(sample, "qa-plugin.json"),
  JSON.stringify({ id: "fixture", entry: "plugin.mjs" }),
);
await copyFile(
  join(import.meta.dirname, "fixtures/plugin.mjs"),
  join(sample, "plugin.mjs"),
);
const app = await launchWorkbench(root);
try {
  const page = await app.firstWindow();
  if (process.platform === "win32") {
    assert.deepEqual(
      await app.evaluate(({ BrowserWindow, Menu }) => {
        const win = BrowserWindow.getAllWindows()[0];
        return {
          appMenu: Menu.getApplicationMenu(),
          visible: win?.isMenuBarVisible(),
        };
      }),
      { appMenu: null, visible: false },
    );
  }
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const button = (name) => page.getByRole("button", { name, exact: true });
  await button("选择执行器目录").waitFor();
  assert.deepEqual(
    await page.evaluate(async () =>
      (await window.qa.plugins()).plugins.map((p) => p.id),
    ),
    ["fixture"],
  );
  const original = await page.evaluate(async () => {
    const { state } = await window.qa.bootstrap();
    state.projects.push({
      id: "project",
      name: "历史工程",
      description: "保留",
    });
    const collection = {
      id: "legacy",
      pluginId: "creator-build",
      chainId: "build",
      revision: "1",
      title: "旧个人集合",
      cases: [],
    };
    state.automationCollections.push({
      collection,
      pluginName: "Creator",
      definitions: [],
      target: {},
    });
    const stored = await window.qa.saveState(state, state.revision);
    localStorage.setItem(
      "qa.workbench.locations.v1",
      JSON.stringify({
        active: "automatic",
        manual: { kind: "manual-entry" },
        automatic: {
          kind: "automation-entry",
          automation: {
            view: "editor",
            pluginId: collection.pluginId,
            chainId: collection.chainId,
            collectionId: collection.id,
          },
        },
      }),
    );
    return stored;
  });
  const pluginsDirectory = join(root, "recovered");
  const creator = join(pluginsDirectory, "creator-build");
  await mkdir(creator, { recursive: true });
  await writeFile(
    join(creator, "qa-plugin.json"),
    JSON.stringify({ id: "creator-build", entry: "plugin.mjs" }),
  );
  await copyFile(
    join(import.meta.dirname, "fixtures/creator-automatic-build.mjs"),
    join(creator, "plugin.mjs"),
  );
  await copyFile(
    new URL(
      "../../contracts/automation/tests/fixtures/automatic-build.mjs",
      import.meta.url,
    ),
    join(creator, "automatic-build.mjs"),
  );
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({
      canceled: false,
      filePaths: [path],
    });
  }, pluginsDirectory);
  // Electron delegates confirm() to the native dialog service.
  await page.evaluate((expected) => {
    window.confirm = (message) => message.endsWith("\n" + expected);
  }, pluginsDirectory);
  await button("选择执行器目录").click();
  await button("通过 Dashboard").waitFor();
  for (const name of ["稳定用例库", "运行记录", "测试工作区"]) {
    await button(name).click();
    await page
      .locator('nav[aria-label="Creator 测试"] [aria-current="page"]')
      .filter({ hasText: name })
      .waitFor();
    assert.equal(
      await page
        .getByText(/旧个人集合|载入已有集合|管理个人集合|集合与草稿|自己测试/)
        .count(),
      0,
    );
  }
  await page.reload();
  await button("通过 Dashboard").waitFor();
  const restored = await page.evaluate(
    async () => (await window.qa.bootstrap()).state,
  );
  assert.deepEqual(
    restored.automationCollections,
    original.automationCollections,
  );
  assert.deepEqual(restored.projects, original.projects);
  assert.deepEqual(errors, []);
  console.log("Creator V4 执行器恢复、旧位置隔离、导航与历史数据保留通过");
} finally {
  await app.close();
  await rm(root, { recursive: true, force: true });
}
