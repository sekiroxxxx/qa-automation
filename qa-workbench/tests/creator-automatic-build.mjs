import assert from "node:assert/strict";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchWorkbench, workbenchAction } from "./automation-navigation.mjs";
import { automaticBuildFixture } from "../../contracts/automation/tests/fixtures/automatic-build.mjs";

const sample = automaticBuildFixture();

const temp = await mkdtemp(join(tmpdir(), "qa-creator-automatic-build-"));
const plugins = join(temp, "plugins");
const fixture = join(plugins, "creator-build");
const workspace = join(temp, "project-root");
const logPath = join(temp, "calls.ndjson");
const modePath = join(temp, "mode");
const gate = join(temp, "discovery-pending");
await mkdir(fixture, { recursive: true });
await mkdir(workspace);
await writeFile(
  join(fixture, "qa-plugin.json"),
  JSON.stringify({
    id: "creator-build",
    entry: "plugin.mjs",
  }),
);
await copyFile(
  new URL(
    "../../contracts/automation/tests/fixtures/automatic-build.mjs",
    import.meta.url,
  ),
  join(fixture, "automatic-build.mjs"),
);
await copyFile(
  new URL("./fixtures/creator-automatic-build.mjs", import.meta.url),
  join(fixture, "plugin.mjs"),
);
await writeFile(modePath, "bad-template");

const app = await launchWorkbench(temp, {
  QA_AUTO_STUDIO_LOG: logPath,
  QA_AUTO_STUDIO_MODE: modePath,
  QA_AUTO_STUDIO_GATE: gate,
});

try {
  const page = await app.firstWindow();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const button = (scope, name) =>
    scope.getByRole("button", { name, exact: typeof name === "string" });
  const dialog = (name) => page.getByRole("dialog", { name, exact: true });
  const calls = async (action) =>
    (await readFile(logPath, "utf8"))
      .trim()
      .split("\n")
      .map(JSON.parse)
      .filter((entry) => entry.action === action)
      .map((entry) => entry.value);

  const studio = page.locator('[data-page="build-studio"]');
  const auto = page.locator(
    '[data-page="build-studio"][data-dashboard-build="true"]',
  );
  await button(studio, "通过 Dashboard").click();
  await dialog("启动环境")
    .getByLabel("Dashboard 安装路径")
    .fill("/fixture/Dashboard.app");
  await button(dialog("启动环境"), "保存环境").click();
  await button(studio, "开启 Dashboard").click();
  const picker = dialog("选择本轮构建版本");
  await picker.getByRole("checkbox", { name: /3.8.7/ }).check();
  await picker.getByRole("checkbox", { name: /2.4.12/ }).check();
  await button(picker, "加入本轮构建 · 2 项").click();
  await auto.waitFor();
  const actions = auto.getByRole("group", { name: "本轮操作", exact: true });
  const rail = studio.getByRole("region", { name: "本轮构建版本" });
  await button(rail, /^1\. Creator 3\.8\.7/).click();
  await button(rail, "管理版本").click();
  await button(rail, "后移").click();
  await button(rail, /^1\. Creator 2\.4\.12/).waitFor();
  await button(rail, /^2\. Creator 3\.8\.7/).waitFor();
  await button(rail, /^本轮版本/).click();
  assert.equal(await button(rail, /^2\. Creator 3\.8\.7/).isVisible(), false);
  await button(rail, /^本轮版本/).click();
  assert.equal(await button(actions, "预览整轮").isDisabled(), true);
  assert.equal(
    await auto.getByLabel("默认工程模板").inputValue(),
    "hello-world",
  );
  await auto.getByLabel(/新建工程根目录/).fill(workspace);

  const changeProject = async (version, option, path) => {
    await button(
      rail,
      new RegExp("Creator " + version.replaceAll(".", "\\.")),
    ).click();
    await button(auto, "工程设置").click();
    const sheet = dialog("Creator " + version + " 工程设置");
    await sheet.getByLabel("工程来源").selectOption(option);
    if (path) await sheet.getByLabel(/已有工程目录/).fill(path);
    await button(sheet, path ? "使用此工程" : "保存新建计划").click();
  };
  await changeProject("3.8.7", "gi");
  assert.equal(await button(auto, "接入并获取用例").count(), 0);
  await button(studio, "自定义用例").click();
  await button(auto, "接入并获取用例").click();
  const projectSettings = dialog("Creator 3.8.7 工程设置");
  await projectSettings.waitFor();
  assert.equal(await auto.isVisible(), true);
  await button(projectSettings, "取消").click();
  await button(studio, "全部平台").click();
  await button(rail, /^1\. Creator 2\.4\.12/).waitFor();
  await button(rail, /^2\. Creator 3\.8\.7/).waitFor();
  assert.equal(await auto.getByLabel(/新建工程根目录/).inputValue(), workspace);
  await button(rail, /^2\. Creator 3\.8\.7.*GI/).waitFor();
  await button(rail, /^2\. Creator 3\.8\.7/).click();
  async function preview() {
    await button(actions, "预览整轮").click();
    const plan = auto.getByRole("region", { name: "执行器确认的自动构建计划" });
    await plan.waitFor();
    if (await button(plan, "全部展开").isVisible())
      await button(plan, "全部展开").click();
    return plan;
  }

  let plan = await preview();
  await plan.getByText("此安装缺少所选模板").waitFor();
  assert.equal(await button(actions, "开始构建").isDisabled(), true);
  await button(plan, "调整此版本").click();
  await auto
    .locator(".automatic-current-version")
    .getByRole("heading", { name: "Creator 2.4.12", exact: true })
    .waitFor();
  await page.waitForFunction(() =>
    document.activeElement?.matches("[data-version-project]"),
  );
  await writeFile(modePath, "complete");
  await changeProject("3.8.7", "existing", join(workspace, "existing"));
  plan = await preview();
  await plan.getByText("使用已有工程", { exact: true }).waitFor();
  assert.deepEqual(
    (await calls("preview")).at(-1).target.versionItems[1].projectPath,
    join(workspace, "existing"),
  );
  await button(studio, "返回配置").click();
  await changeProject("3.8.7", "gi");
  plan = await preview();
  await plan.getByText(/平台清单和提交数待发现/).waitFor();
  await plan
    .getByText(join(workspace, "creator-2.4.12"), { exact: true })
    .waitFor();
  await plan
    .getByText(join(workspace, "creator-3.8.7"), { exact: true })
    .waitFor();
  assert.deepEqual(await calls("prepareCases"), []);
  assert.deepEqual(await calls("start"), []);
  const firstRequest = (await calls("preview")).at(-1);
  assert.deepEqual(
    firstRequest.target.versionItems.map((row) => row.version),
    ["2.4.12", "3.8.7"],
  );
  assert.equal(firstRequest.target.versionItems[1].template, "gi");
  assert.deepEqual(firstRequest.collection.cases, []);
  for (const field of ["groups", "definitions", "targetDefinitions"]) {
    assert.equal(field in firstRequest, false);
    assert.equal(field in firstRequest.collection, false);
  }

  const task = page.locator('[data-page="automation-run"]');
  const versions = task.getByRole("region", { name: "本轮版本结果" });
  const facts = task.getByRole("region", { name: "当前查看的版本" });
  const platforms = task.getByRole("region", { name: "此版本的平台结果" });
  const select = (version) =>
    button(
      versions,
      new RegExp("Creator " + version.replaceAll(".", "\\.")),
    ).click();
  const backToBuild = () => button(task, "返回本轮配置").click();

  await writeFile(gate, "create");
  await button(actions, "开始构建").click();
  await task.getByText("等待 Dashboard 建项回报", { exact: true }).waitFor();
  await writeFile(gate, "open");
  await task.getByText("正在启动并核验 Creator", { exact: true }).waitFor();
  await writeFile(gate, "discover");
  await task.getByText("正在读取 Builder 平台", { exact: true }).waitFor();
  await task
    .locator(".creator-directory")
    .getByRole("region", { name: "本轮版本结果" })
    .waitFor();
  assert.equal(await button(task, "用例与草稿").count(), 0);
  const taskId = () =>
    page.evaluate(
      () =>
        JSON.parse(localStorage.getItem("qa.workbench.locations.v1")).automatic
          .id,
    );
  const activeId = await taskId();
  assert.ok(activeId);
  await workbenchAction(page, "测试记录");
  await page.locator('section[data-page="records"]').waitFor();
  await workbenchAction(page, "自动化测试");
  await task.getByText("正在读取 Builder 平台", { exact: true }).waitFor();
  assert.equal(await taskId(), activeId);
  await backToBuild();
  await button(rail, /^1\. Creator 2\.4\.12/).click();
  await studio.getByLabel("本轮设置").click();
  await button(auto, "查看本版接入").click();
  const scene = auto.getByRole("region", { name: "Dashboard 启动面板" });
  await scene.getByText("正在读取 Builder 平台", { exact: true }).waitFor();
  await scene
    .getByText(join(workspace, "creator-2.4.12"), { exact: true })
    .waitFor();
  await button(auto, "返回本轮").click();
  await button(rail, /^2\. Creator 3\.8\.7/).click();
  await studio.getByLabel("本轮设置").click();
  await button(auto, "查看本版接入").click();
  await scene.getByText("等待派发此版本", { exact: true }).waitFor();
  await button(scene, /构建任务.*Dashboard 自动构建/).click();
  await platforms.getByText("尚未发现平台", { exact: true }).waitFor();
  assert.equal(
    await button(versions, /^2\. Creator 3\.8\.7/).getAttribute("aria-pressed"),
    "true",
  );
  await select("2.4.12");
  await task.getByText("正在读取 Builder 平台", { exact: true }).waitFor();
  assert.equal(await taskId(), activeId);
  await writeFile(gate, "close");
  await task
    .getByText("正在关闭 Creator，等待确认收尾", { exact: true })
    .waitFor();
  await unlink(gate);
  await platforms.getByText("已发现 3 个平台").waitFor();
  await platforms.getByText("缺少此平台的工具链").waitFor();
  await platforms.getByText("失败", { exact: true }).waitFor();
  await platforms.getByText("通过", { exact: true }).waitFor();
  const webNative = sample.task.groups.filter(
    (row) => row.platformId === "web",
  );
  assert.equal(webNative[0].nativeTasks[0].id, webNative[1].nativeTasks[0].id);
  const nativeLabel = "Creator 构建任务 #" + webNative[0].nativeTasks[0].id;
  for (const [version, label] of [
    ["2.4.12", "A-web"],
    ["3.8.7", "B-web"],
  ]) {
    if (version === "3.8.7") {
      await select(version);
      await platforms.getByText("已发现 1 个平台").waitFor();
    }
    await platforms
      .getByRole("row")
      .filter({ hasText: "web" })
      .getByRole("button", { name: "详情" })
      .first()
      .click();
    if (version === "2.4.12")
      await facts
        .locator("summary")
        .filter({ hasText: "工程与接入详情" })
        .click();
    await platforms.getByText(nativeLabel, { exact: false }).waitFor();
    await facts
      .getByText(join(workspace, "creator-" + version), { exact: true })
      .first()
      .waitFor();
    await button(task, "查看" + label).click();
    await page
      .frameLocator("iframe")
      .getByText("证据 · " + label)
      .waitFor();
    await button(page.getByRole("dialog"), "关闭弹窗").click();
  }
  assert.deepEqual(
    (await calls("start")).map((call) => call.requestId),
    [firstRequest.requestId],
  );

  await backToBuild();
  await writeFile(modePath, "interrupted");
  await preview();
  await writeFile(gate, "create");
  await button(actions, "开始构建").click();
  await task.getByText("等待 Dashboard 建项回报", { exact: true }).waitFor();
  const nextId = await taskId();
  assert.notEqual(nextId, activeId);
  await select("3.8.7");
  await platforms.getByText("尚未发现平台", { exact: true }).waitFor();
  const report = page.locator(
    'main[data-page="automation-report"] .creator-task:visible',
  );
  const openReport = async () => {
    await workbenchAction(page, "测试记录");
    await page
      .locator('section[data-page="records"] .run-row')
      .filter({ hasText: "已结束" })
      .click();
    await report.getByLabel("报告与文件").click();
    await report
      .getByRole("button", { name: "导出本轮记录", exact: true })
      .waitFor();
  };
  await openReport();
  assert.equal(await taskId(), nextId);
  await button(report, "返回测试记录").click();
  await page.locator('section[data-page="records"]').waitFor();
  await workbenchAction(page, "自动化测试");
  await platforms.getByText("尚未发现平台", { exact: true }).waitFor();
  assert.equal(
    await button(versions, /^2\. Creator 3\.8\.7/).getAttribute("aria-pressed"),
    "true",
  );
  assert.equal(await taskId(), nextId);
  await openReport();
  await unlink(gate);
  await page.evaluate(
    (id) => window.qa.taskDetail({ pluginId: "creator-build", taskId: id }),
    nextId,
  );
  await workbenchAction(page, "自动化测试");
  assert.equal(await taskId(), nextId);
  await task.getByText(/后续派发已暂停/).waitFor();
  await select("3.8.7");
  await platforms.getByText(/尚未发现平台.*上一版现场待确认/).waitFor();
  await facts.getByText("未执行", { exact: true }).waitFor();
  await task.getByLabel("报告与文件").click();
  await button(task, "导出本轮记录").waitFor();
  await task.getByLabel("报告与文件").click();
  assert.equal(await button(task, "沿用此工程重试").count(), 0);
  await backToBuild();
  await writeFile(modePath, "launch-failed");
  await preview();
  await button(actions, "开始构建").click();
  await versions.waitFor();
  await select("3.8.7");
  await facts.getByText("已建 GI 工程首次启动受阻", { exact: true }).waitFor();
  assert.equal(await facts.getByText("实际版本", { exact: true }).count(), 0);
  await button(facts, "沿用此工程重试").click();
  await auto.getByText("已关联建项回执").waitFor();
  assert.equal(await auto.getByLabel(/新建工程根目录/).count(), 0);
  assert.equal(await button(rail, /Creator 2\.4\.12/).count(), 0);
  await button(auto, "返回完整队列").waitFor();
  assert.equal((await calls("start")).length, 3);
  await writeFile(modePath, "retry");
  await preview();
  const retry = (await calls("preview")).at(-1);
  const { template, ...originalVersion } = firstRequest.target.versionItems[1];
  assert.equal(template, "gi");
  assert.deepEqual(retry.target.versionItems, [
    {
      ...originalVersion,
      projectPath: join(workspace, "creator-3.8.7"),
      creationReceiptId: sample.retry.creationReceiptId,
    },
  ]);
  assert.equal("projectRoot" in retry.target, false);
  assert.equal((await calls("start")).length, 3);
  await button(actions, "开始构建").click();
  await facts.getByText("通过", { exact: true }).waitFor();
  await backToBuild();
  await changeProject("3.8.7", "existing", join(workspace, "new-choice"));
  await preview();
  assert.equal(
    "creationReceiptId" in
      (await calls("preview")).at(-1).target.versionItems[0],
    false,
  );
  await button(studio, "返回配置").click();
  await button(auto, "返回完整队列").click();
  await button(rail, /^1\. Creator 2\.4\.12/).waitFor();
  await button(rail, /^2\. Creator 3\.8\.7.*GI/).waitFor();
  assert.equal((await calls("start")).length, 4);
  await writeFile(modePath, "stopped-after-creation");
  await preview();
  await button(actions, "开始构建").click();
  await versions.waitFor();
  await select("3.8.7");
  await facts
    .getByText("已建工程，停止在 Creator 启动前", { exact: true })
    .waitFor();
  await button(facts, "沿用此工程重试").click();
  await auto.getByText("已关联建项回执").waitFor();
  await writeFile(modePath, "retry");
  await preview();
  assert.equal(
    (await calls("preview")).at(-1).target.versionItems[0].creationReceiptId,
    sample.retry.creationReceiptId,
  );
  assert.equal((await calls("start")).length, 5);
  assert.deepEqual(await calls("prepareCases"), []);
  await button(studio, "返回配置").click();
  await button(auto, "返回完整队列").click();
  await button(rail, /^1\. Creator 2\.4\.12/).waitFor();
  const roundAgc = dialog("整轮 AGC 材料");
  const versionAgc = dialog("此版本 AGC 材料");
  const agcFile = (sheet) => sheet.getByLabel(/华为 AGC 服务配置文件/);
  const allowReplace = (sheet) =>
    sheet.getByRole("checkbox", { name: /允许替换未通过校验/ });
  const source = versionAgc.getByLabel("文件来源");
  const permission = versionAgc.getByLabel("替换权限");
  const common = join(workspace, "common.json");
  const special = join(workspace, "special.json");
  const saveVersion = () => button(versionAgc, "用于此版本").click();
  const openVersionAgc = async (version) => {
    await button(
      rail,
      new RegExp("Creator " + version.replaceAll(".", "\\.")),
    ).click();
    await studio.locator("summary").filter({ hasText: "材料与工具" }).click();
    await button(auto, "此版本 AGC 材料").click();
    await versionAgc
      .getByText(new RegExp("Creator " + version.replaceAll(".", "\\.")))
      .waitFor();
  };
  const lastTarget = async () => (await calls("preview")).at(-1).target;
  const returnToSettings = () => button(studio, "返回配置").click();

  await writeFile(modePath, "agc-checks");
  await studio.locator("summary").filter({ hasText: "材料与工具" }).click();
  await button(auto, "整轮 AGC 材料").click();
  await agcFile(roundAgc).fill(common);
  await allowReplace(roundAgc).check();
  await button(roundAgc, "用于整轮").click();
  await openVersionAgc("3.8.7");
  assert.equal(await permission.inputValue(), "inherit");
  await permission.selectOption("false");
  await saveVersion();
  await preview();
  const inherited = await lastTarget();
  assert.equal(inherited.agcServiceConfigPath, common);
  assert.equal(inherited.replaceAgcServiceConfig, true);
  const [first, second] = inherited.versionItems;
  assert.equal(first.replaceAgcServiceConfig, undefined);
  assert.equal(second.replaceAgcServiceConfig, false);
  assert.equal(second.agcServiceConfigPath, undefined);
  await returnToSettings();

  await openVersionAgc("3.8.7");
  await button(versionAgc, "恢复整轮设置").click();
  await saveVersion();
  await openVersionAgc("3.8.7");
  await source.selectOption("override");
  await agcFile(versionAgc).fill(special);
  assert.equal(await allowReplace(versionAgc).isChecked(), false);
  await allowReplace(versionAgc).check();
  await saveVersion();
  await changeProject("3.8.7", "existing", join(workspace, "existing-B"));
  await changeProject("2.4.12", "existing", join(workspace, "existing-A"));
  assert.equal(await auto.getByLabel(/新建工程根目录/).count(), 0);
  await openVersionAgc("3.8.7");
  assert.equal(await agcFile(versionAgc).inputValue(), special);
  assert.equal(await allowReplace(versionAgc).isChecked(), false);
  await allowReplace(versionAgc).check();
  await saveVersion();

  await preview();
  const frozen = await lastTarget();
  assert.equal("projectRoot" in frozen, false);
  assert.equal(frozen.versionItems[0].replaceAgcServiceConfig, false);
  assert.equal(frozen.versionItems[1].replaceAgcServiceConfig, true);
  await button(actions, "开始构建").click();
  await facts.getByText(/整轮默认.*common\.json.*不允许替换/).waitFor();
  await facts.getByText(/沿用工程配置/).waitFor();
  await select("3.8.7");
  await facts.getByText(/本版指定.*special\.json.*允许替换无效配置/).waitFor();
  await facts.getByText(/已导入并核对内容/).waitFor();
  await backToBuild();
  await preview();
  const consumed = await lastTarget();
  assert.equal(consumed.replaceAgcServiceConfig, undefined);
  assert.equal(consumed.versionItems[0].replaceAgcServiceConfig, false);
  assert.equal(consumed.versionItems[1].replaceAgcServiceConfig, undefined);
  assert.equal(consumed.versionItems[1].agcServiceConfigPath, special);
  await returnToSettings();

  await writeFile(modePath, "agc-start-error");
  await studio.locator("summary").filter({ hasText: "材料与工具" }).click();
  await button(auto, "整轮 AGC 材料").click();
  await allowReplace(roundAgc).check();
  await button(roundAgc, "用于整轮").click();
  await openVersionAgc("3.8.7");
  await allowReplace(versionAgc).check();
  await saveVersion();
  await preview();
  await button(actions, "开始构建").click();
  await studio
    .getByText(/模拟派发回报中断/)
    .first()
    .waitFor();
  await preview();
  assert.equal((await lastTarget()).replaceAgcServiceConfig, undefined);
  assert.equal(
    (await lastTarget()).versionItems[1].replaceAgcServiceConfig,
    undefined,
  );
  await returnToSettings();

  await studio.locator("summary").filter({ hasText: "材料与工具" }).click();
  await button(auto, "整轮 AGC 材料").click();
  await allowReplace(roundAgc).check();
  await button(roundAgc, "用于整轮").click();
  await button(rail, /^1\. Creator 2\.4\.12/).click();
  await button(studio, "新一轮测试").click();
  await button(dialog("开始新一轮测试？"), "开始新一轮").click();
  await button(studio, "选择本轮构建版本").click();
  await picker.getByRole("checkbox", { name: /2.4.12/ }).check();
  await button(picker, "加入本轮构建 · 1 项").click();
  await auto.getByLabel(/新建工程根目录/).fill(workspace);
  await preview();
  const fresh = await lastTarget();
  assert.notEqual(fresh.replaceAgcServiceConfig, true);
  assert.notEqual(fresh.versionItems[0].replaceAgcServiceConfig, true);
  assert.deepEqual(await calls("prepareCases"), []);
  assert.deepEqual(errors, []);
} catch (error) {
  const page = await app.firstWindow();
  console.error(temp);
  await page.screenshot({ path: join(temp, "failure.png"), scale: "css" });
  console.error((await page.locator("body").innerText()).slice(-3000));
  throw error;
} finally {
  await app.close();
}

console.log(
  JSON.stringify({
    passed: true,
    temp,
    checks:
      "Dashboard queue, live task and report navigation, per-version evidence, AGC defaults, overrides, refusal, archived checks, grant consumption on start failure, receipt retry and new round",
  }),
);
