import {
  launchWorkbench,
  chooseChain,
  resumeCollection,
} from "./automation-navigation.mjs";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  copyFile,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const root = await mkdtemp(join(tmpdir(), "qa-workbench-smoke-"));
const plugins = join(root, "plugins");
const evidence = join(root, "evidence.txt");
await mkdir(join(plugins, "fixture"), { recursive: true });
await writeFile(
  join(plugins, "fixture/qa-plugin.json"),
  '{"id":"fixture","entry":"plugin.mjs"}',
);
await copyFile(
  join(import.meta.dirname, "fixtures/plugin.mjs"),
  join(plugins, "fixture/plugin.mjs"),
);
await writeFile(evidence, "isolated smoke evidence");
const errors = [];
async function readyPage(app) {
  const page = await app.firstWindow();
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.getByRole("navigation", { name: "工作台导航" }).waitFor();
  return page;
}
let app = await launchWorkbench(root);
try {
  let page = await readyPage(app);
  await page.evaluate(async () => {
    const { state } = await window.qa.bootstrap();
    state.projects = [{ id: "project", name: "隔离测试工程", description: "" }];
    state.environments = [
      {
        id: "environment",
        projectId: "project",
        name: "测试环境",
        version: "fixture",
        softwarePath: "",
        projectPath: "",
        materialsPath: "",
        notes: "",
      },
    ];
    state.selectedProjectId = "project";
    state.selectedEnvironmentId = "environment";
    state.mounts = [
      {
        id: "library",
        name: "人工链路集合",
        sourceName: "smoke fixture",
        content: {
          kind: "qa-test-content",
          schemaVersion: 1,
          id: "library",
          name: "人工链路集合",
          groups: [
            {
              id: "group",
              title: "分组",
              units: [
                {
                  id: "route",
                  title: "人工链路",
                  summary: "",
                  details: [],
                  stages: ["检查"],
                  steps: [
                    {
                      id: "step",
                      title: "初始检查",
                      action: "检查初态",
                      expected: "符合预期",
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
    ];
    await window.qa.saveState(state, state.revision);
  });
  await page.reload();
  await page.getByRole("button", { name: "自己测试", exact: true }).click();
  await page.getByRole("button", { name: "开始测试", exact: true }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "开始测试", exact: true })
    .click();
  await page.getByRole("button", { name: "✓ 通过并继续", exact: true }).click();
  await page
    .getByRole("button", { name: "＋ 添加检查项", exact: true })
    .click();
  let dialog = page.getByRole("dialog");
  await dialog.getByLabel("名称", { exact: true }).fill("途中补充");
  await dialog.getByLabel("检查项操作").fill("补充操作");
  await dialog.getByLabel("检查项预期").fill("补充预期");
  await dialog.getByRole("button", { name: "添加", exact: true }).click();
  await page.getByRole("button", { name: "记录问题", exact: true }).click();
  dialog = page.getByRole("dialog");
  await dialog.getByLabel("问题现象").fill("待复查问题");
  await dialog.getByLabel("复现操作 / 补充说明").fill("隔离 smoke");
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({
      canceled: false,
      filePaths: [path],
    });
  }, evidence);
  await dialog
    .getByRole("button", { name: "＋ 添加证据", exact: true })
    .click();
  await dialog
    .getByRole("button", { name: "移除证据：evidence.txt", exact: true })
    .waitFor();
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await page.getByRole("button", { name: "记录问题", exact: true }).click();
  dialog = page.getByRole("dialog");
  assert.equal(await dialog.getByLabel("问题现象").inputValue(), "待复查问题");
  await dialog.getByRole("checkbox").check();
  await dialog.getByRole("button", { name: /保存.*失败|保存问题/ }).click();
  await page.getByRole("button", { name: "结束整理", exact: true }).click();
  dialog = page.getByRole("dialog");
  await dialog
    .getByLabel("本次结论与后续事项")
    .fill("初始检查通过，补充项失败，问题待复查");
  await dialog.getByRole("button", { name: "保存并结束", exact: true }).click();
  const state = await page.evaluate(
    async () => (await window.qa.bootstrap()).state,
  );
  assert.equal(state.runs.length, 1);
  assert.equal(state.runs[0].items.length, 2);
  assert.equal(state.runs[0].items[0].status, "passed");
  assert.equal(state.runs[0].issues[0].attachments.length, 1);
  assert.ok(state.runs[0].finishedAt);
  assert.equal(state.mounts[0].content.groups[0].units[0].steps.length, 1);
  await page.locator('summary[aria-label="更多功能"]').click();
  await page.getByRole("button", { name: "备忘录", exact: true }).click();
  dialog = page.getByRole("dialog");
  await dialog
    .getByRole("button", { name: "＋ 新增条目", exact: true })
    .click();
  await dialog.getByLabel("备忘内容").fill("重构后的 QA 工具备忘");
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  const backup = join(root, "personal-backup.json");
  await app.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: path });
  }, backup);
  await page.locator("summary[aria-label='更多功能']").click();
  await page.getByRole("button", { name: "备份与恢复", exact: true }).click();
  dialog = page.getByRole("dialog");
  await dialog
    .getByRole("button", { name: "导出个人备份", exact: true })
    .click();
  await page.getByText("个人备份已保存", { exact: true }).first().waitFor();
  const exported = JSON.parse(await readFile(backup, "utf8"));
  assert.equal(exported.state.memo[0].text, "重构后的 QA 工具备忘");
  assert.equal(Object.keys(exported.files).length, 1);
  await dialog.getByRole("button", { name: "关闭弹窗", exact: true }).click();
  await page.evaluate(async () => {
    const { state } = await window.qa.bootstrap();
    state.memo = [];
    await window.qa.saveState(state, state.revision);
  });
  await page.reload();
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({
      canceled: false,
      filePaths: [path],
    });
    dialog.showMessageBox = async () => ({
      response: 1,
      checkboxChecked: false,
    });
  }, backup);
  await page.locator("summary[aria-label='更多功能']").click();
  await page.getByRole("button", { name: "备份与恢复", exact: true }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "从备份恢复", exact: true })
    .click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  const restored = await page.evaluate(
    async () => (await window.qa.bootstrap()).state,
  );
  assert.equal(restored.memo[0].text, "重构后的 QA 工具备忘");
  assert.equal(
    await readFile(restored.runs[0].issues[0].attachments[0].path, "utf8"),
    "isolated smoke evidence",
  );
  await page.getByRole("button", { name: /自动化测试/ }).click();
  await chooseChain(page, "fixture:runtime");
  await page.getByRole("button", { name: "预览执行计划", exact: true }).click();
  await page.getByText(/实际展开 待确认/).waitFor();
  await chooseChain(page, "fixture:chain");
  await page
    .getByRole("checkbox", { name: "接口联调字段（模拟数据）", exact: true })
    .check();
  await page.getByRole("button", { name: "保存个人集合", exact: true }).click();
  await page.getByRole("button", { name: "切换集合", exact: true }).click();
  const personal = page
    .getByRole("heading", { name: "个人集合与草稿", exact: true })
    .locator("..");
  await personal.locator("details").first().locator("summary").click();
  await personal
    .getByRole("button", { name: "另存个人副本", exact: true })
    .first()
    .click();
  const collections = await page.evaluate(
    async () => (await window.qa.bootstrap()).state.automationCollections,
  );
  assert.equal(collections.length, 2);
  await resumeCollection(page, collections[0].collection.id);
  assert.notEqual(collections[0].collection.id, collections[1].collection.id);
  // Accepting a new revision must not bypass the plugin's own validation.
  const action = (name) => page.getByRole("button", { name, exact: true });
  const review = async (caseId) => {
    const saved = structuredClone(collections[0]);
    saved.collection.id = "import-" + caseId;
    saved.collection.revision = "previous";
    saved.collection.cases[0].caseId = caseId;
    saved.collection.cases[0].parameters.value = "invalid boolean";
    const chooser = page.waitForEvent("filechooser");
    await action("导入集合").click();
    await (
      await chooser
    ).setFiles({
      name: caseId + ".json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(saved)),
    });
    await action("核对当前修订").click();
  };
  await review("missing");
  await page.getByText(/当前修订已无此用例/).waitFor();
  assert.ok(await action("确认采用当前修订").isDisabled());
  await action("返回调整").click();
  await review("field");
  await action("确认采用当前修订").click();
  await action("预览执行计划").click();
  await page.getByText("模拟数据：本轮取值不符合当前定义").waitFor();
  assert.equal(await action("开始执行").count(), 0);
  await resumeCollection(page, collections[0].collection.id);
  // A failed save must keep the edit and allow a retry before closing.
  const title = page.getByLabel("集合名称", { exact: true });
  const originalTitle = await title.inputValue();
  await page.evaluate(() => {
    const original = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (stores, mode, ...args) {
      if (String(stores).includes("drafts") && mode === "readwrite") {
        IDBDatabase.prototype.transaction = original;
        throw new DOMException("isolated quota fixture", "QuotaExceededError");
      }
      return original.call(this, stores, mode, ...args);
    };
  });
  await title.fill(originalTitle + "（修改）");
  const notice = page.locator('.draft-notice[role="alert"]');
  await notice.getByText(/保存草稿未完成/).waitFor();
  assert.equal(await title.inputValue(), originalTitle + "（修改）");
  await action("重试保存草稿").click();
  await notice.waitFor({ state: "hidden" });
  await title.fill(originalTitle);
  await page.waitForFunction(() =>
    window.dispatchEvent(new Event("beforeunload", { cancelable: true })),
  );
  // Cancel quitting while unsaved. The same host must still accept the run.
  await page.evaluate(() =>
    window.addEventListener("beforeunload", (e) => e.preventDefault(), {
      once: true,
    }),
  );
  await app.evaluate(async ({ dialog, BrowserWindow }) => {
    const original = dialog.showMessageBoxSync;
    await new Promise((resolve) => {
      dialog.showMessageBoxSync = () => {
        queueMicrotask(resolve);
        return 0;
      };
      BrowserWindow.getAllWindows()[0].close();
    });
    dialog.showMessageBoxSync = original;
  });
  assert.equal((await app.windows()).length, 1);
  assert.equal(
    await page.evaluate(() => document.documentElement.inert),
    false,
  );
  await action("预览执行计划").click();
  await action("开始执行").click();
  const stop = action("停止后续执行");
  await stop.waitFor();
  await assert.rejects(
    page.evaluate(async () => {
      const { outputDirectory, pluginsDirectory, nodePath } =
        await window.qa.getSettings();
      await window.qa.saveSettings({
        outputDirectory,
        pluginsDirectory,
        nodePath,
      });
    }),
    /等待执行任务收尾/,
  );
  await stop.click();
  await page
    .getByText("模拟数据：HTML 报告写入失败", { exact: true })
    .waitFor();
  await page.getByText("样例分项 · 失败", { exact: true }).waitFor();
  await page.getByRole("button", { name: "转人工补查", exact: true }).click();
  await page.getByRole("heading", { name: /人工补查/ }).waitFor();
  const followup = await page.evaluate(async () =>
    (await window.qa.bootstrap()).state.runs.find(
      (run) => run.automationSource,
    ),
  );
  assert.equal(followup.automationSource.itemId, "field-instance");
  assert.equal(followup.automationSource.pluginId, "fixture");
  await page.getByRole("button", { name: /查看原记录/ }).click();
  await page.getByText("样例分项 · 失败", { exact: true }).waitFor();
  await app.close();
  app = undefined;
  await rm(join(plugins, "fixture"), { recursive: true });
  await writeFile(
    join(root, "data/settings-v2.json"),
    "invalid optional backend settings",
  );
  app = await launchWorkbench(root);
  page = await readyPage(app);
  const saved = await page.evaluate(() => window.qa.bootstrap());
  assert.equal(saved.state.runs[0].id, state.runs[0].id);
  assert.equal(saved.state.runs[0].issues[0].attachments.length, 1);
  await page.addInitScript(() => {
    const open = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function (...args) {
      if (sessionStorage.getItem("simulate-draft-read-error"))
        throw new Error("测试注入：无法读取草稿");
      return open.apply(this, args);
    };
  });
  await page.evaluate(() =>
    sessionStorage.setItem("simulate-draft-read-error", "1"),
  );
  await page.waitForFunction(() =>
    window.dispatchEvent(new Event("beforeunload", { cancelable: true })),
  );
  await page.reload({ waitUntil: "domcontentloaded" });
  const retryDrafts = page.getByRole("button", { name: "重试读取草稿" });
  await retryDrafts.waitFor();
  await page.getByRole("button", { name: /自动化测试/ }).click();
  await page.getByRole("button", { name: "测试记录", exact: true }).click();
  await page
    .getByRole("button")
    .filter({ hasText: "我的接口联调链路" })
    .last()
    .click();
  await page.getByText("样例分项 · 失败", { exact: true }).waitFor();
  await page.evaluate(() =>
    sessionStorage.removeItem("simulate-draft-read-error"),
  );
  await retryDrafts.click();
  await retryDrafts.waitFor({ state: "hidden" });
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      passed: true,
      evidenceRoot: root,
      checks: [
        "两个入口",
        "人工快照与途中补项",
        "问题与真实附件复制",
        "结束结论",
        "备忘录和带附件备份恢复",
        "个人自动化集合",
        "保存失败重试、取消退出后执行、执行中禁止更改设置和停止任务",
        "人工补查关联执行实例",
        "报告失败保留结果",
        "重启后保留个人记录，移除插件后回看",
        "草稿读取失败仍可查看归档，重试恢复",
      ],
    }),
  );
} finally {
  if (app) await app.close();
}
