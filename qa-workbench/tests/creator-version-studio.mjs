import assert from "node:assert/strict";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchWorkbench } from "./automation-navigation.mjs";

const temp = await mkdtemp(join(tmpdir(), "qa-creator-version-studio-"));
const plugins = join(temp, "plugins");
const plugin = join(plugins, "creator-build");
await mkdir(plugin, { recursive: true });
await copyFile(
  new URL(
    "../../contracts/automation/tests/fixtures/case-targets.mjs",
    import.meta.url,
  ),
  join(plugin, "case-targets.mjs"),
);
await writeFile(
  join(plugin, "qa-plugin.json"),
  JSON.stringify({ id: "creator-build", entry: "plugin.mjs" }),
);
const logPath = join(temp, "calls.ndjson");
const gatePath = join(temp, "prepare-b");
const buildGate = join(temp, "build-active");

await copyFile(
  new URL("./fixtures/creator-versions.mjs", import.meta.url),
  join(plugin, "plugin.mjs"),
);

const app = await launchWorkbench(temp, {
  QA_VERSION_STUDIO_LOG: logPath,
  QA_VERSION_STUDIO_GATE: gatePath,
  QA_VERSION_BUILD_GATE: buildGate,
});
try {
  const page = await app.firstWindow();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const button = (scope, name) =>
    scope.getByRole("button", { name, exact: typeof name === "string" });
  const dialog = (name) => page.getByRole("dialog", { name, exact: true });
  const studio = page.locator('[data-page="build-studio"]');
  const nav = page.getByRole("navigation", { name: "Creator 测试" });
  const calls = async (action) =>
    (await readFile(logPath, "utf8"))
      .trim()
      .split("\n")
      .map(JSON.parse)
      .filter((c) => c.action === action)
      .map((c) => c.value);
  await button(studio, "通过 Dashboard").click();
  await studio.getByLabel("Dashboard 安装路径").fill("/sample/Dashboard");
  await button(studio, "开启 Dashboard").click();
  const picker = page.getByRole("region", { name: "选择接入版本" });
  await picker.getByRole("checkbox", { name: /2\.4\.12/ }).check();
  await picker.getByRole("checkbox", { name: /3\.8\.7/ }).check();
  await button(picker, "加入本轮构建 · 2 项").click();
  const first = studio.getByRole("checkbox", { name: /选入 .*2\.4\.12/ });
  const second = studio.getByRole("checkbox", { name: /选入 .*3\.8\.7/ });
  await first.check();
  await second.uncheck();
  const rail = studio.locator(".build-version-list");
  await button(rail, /3\.8\.7/).click();
  assert.equal(await first.isChecked(), true);
  assert.equal(await second.isChecked(), false);
  await button(rail, /2\.4\.12/).click();
  await button(studio, "选择工程").and(studio.locator("button.primary")).click();
  const project = dialog("选择工程");
  await project.getByLabel("工程目录").fill("/sample/A");
  await button(project, "用于此版本").click();
  await button(studio, "获取此版本用例").click();
  await button(studio, "重新获取用例").waitFor();
  assert.equal((await calls("prepare")).length, 1);
  await button(nav, "运行记录").click();
  await button(nav, "测试工作区").click();
  await button(studio, "重新获取用例").waitFor();
  assert.equal(await second.isChecked(), false);
  const field = studio.locator('[data-field-key="compress"]');
  await studio.locator('button.branch-open[title="示例平台"]').click();
  await field.getByRole("checkbox").check();
  await button(field, "关").click();
  await button(studio, "预览测试").click();
  await button(studio, "开始构建").waitFor();
  const plans = await calls("preview");
  assert.equal(plans.length, 1);
  const request = plans[0];
  assert.deepEqual(
    request.target.versionItems.map((v) => v.version),
    ["2.4.12"],
  );
  assert.ok(request.collection.groups.length);
  assert.ok(
    request.collection.groups.every(
      (g) => g.targetItemId === request.target.versionItems[0].versionItemId,
    ),
  );
  assert.deepEqual(await calls("start"), []);
  assert.equal(
    request.collection.groups[0].members[0].parameters.compress,
    false,
  );
  await button(studio, "保存为稳定用例").click();
  const save = dialog("保存为稳定用例");
  await save.getByLabel("用例名称").fill("V4 双版本");
  await button(save, "确认保存").click();
  await save.waitFor({ state: "hidden" });
  await button(studio, "开始构建").click();
  await button(page, "重新测试").waitFor();
  assert.equal((await calls("start")).length, 1);
  await button(page, "重新测试").click();
  await button(studio, "预览测试").click();
  await button(studio, "开始构建").waitFor();
  const retry = (await calls("preview")).at(-1);
  assert.notEqual(retry.requestId, request.requestId);
  assert.equal(
    retry.collection.groups[0].members[0].parameters.compress,
    false,
  );
  assert.equal((await calls("start")).length, 1);
  await button(nav, "稳定用例库").click();
  await studio.getByText("V4 双版本", { exact: true }).first().waitFor();
  assert.deepEqual(errors, []);
  console.log("V4 多版本选择、取例切页、稳定用例、模拟构建和独立复跑预览通过");
} finally {
  await app.close();
  await rm(temp, { recursive: true, force: true });
}
