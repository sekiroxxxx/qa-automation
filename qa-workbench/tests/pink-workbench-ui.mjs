// Opt-in, isolated renderer check. Load the real HTML and both installed PinK
// catalogs. Only preview reaches the actual host, never start or product UI.
import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "vite";
import { chromium } from "playwright-core";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { suiteSchema } from "@qa/automation-contracts";
import { describe } from "../../plugins/creator-build/plugin/cases.mjs";
import "./renderer-test-source.mjs";

const { PluginHost } = await import("../src/main/plugin-host/index.ts");
const { emptyState } = await import("../src/shared/model.ts");
const { checkedState } = await import("../src/main/store.ts");
const { suiteRefusal } = await import("../src/shared/suite.ts");
const root = resolve(import.meta.dirname, "..");
const load = async (name) =>
  JSON.parse(await readFile(join(root, "examples", name + ".json"), "utf8"));

async function fixture(t) {
  const dir = await realpath(
    await mkdtemp(join(tmpdir(), "qa-pink-renderer-")),
  );
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pluginsDirectory = resolve(root, "../plugins");
  const host = new PluginHost({
    pluginsDirectory,
    dataDirectory: join(dir, "data"),
    outputDirectory: join(dir, "automation"),
    nodePath: process.execPath,
  });
  await host.load(["pink-editor", "pink-build"]);
  t.after(() => host.shutdown());
  const catalog = host.catalog();
  assert.deepEqual(catalog.errors, []);
  assert.equal(catalog.plugins.length, 2);
  catalog.plugins.push(describe("offline"));
  const project = join(dir, "Sample QA");
  await cp(
    join(pluginsDirectory, "pink-build/fixtures/failure-continuation/project"),
    project,
    { recursive: true },
  );
  await mkdir(join(dir, "resources/app"), { recursive: true });
  const executable = join(dir, "PinK.exe");
  await writeFile(executable, "offline fixture");
  await writeFile(
    join(dir, "resources/app/product.json"),
    JSON.stringify({
      pinkVersion: "0.0.2.4",
      commit: "offline",
      nameShort: "PinK",
    }),
  );
  const { output } = await build({
    root,
    configFile: false,
    logLevel: "error",
    build: { write: false },
  });
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PINK_UI_BROWSER,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1320, height: 900 },
  });
  const errors = [];
  page.on("pageerror", (e) => {
    console.error(e);
    errors.push(e.message);
  });
  page.setDefaultTimeout(7000);
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    const file = output.find((f) => f.fileName === url.pathname.slice(1));
    if (!file || url.hostname !== "renderer.invalid") return route.abort();
    return route.fulfill({
      body: file.type === "chunk" ? file.code : file.source,
      contentType:
        file.type === "chunk"
          ? "text/javascript"
          : file.fileName.endsWith(".css")
            ? "text/css"
            : "text/html",
    });
  });
  let state = emptyState();
  const inputs = [];
  await page.exposeFunction(
    "saveOffline",
    (value) => (state = checkedState(value)),
  );
  await page.exposeFunction("stateOffline", () => state);
  await page.exposeFunction("previewOffline", async (input) => {
    inputs.push(input);
    const plan = await host.suites.preview({
      ...input,
      environment: { ...input.environment, executable, projectPath: project },
      repeatOf: undefined,
    });
    // Synthetic display paths are independent of the developer's machine.
    plan.input.environment = {
      ...input.environment,
      executable: "/Applications/PinK.app/Contents/MacOS/PinK",
    };
    for (const step of plan.steps)
      Object.assign(step.request.target, {
        executable: plan.input.environment.executable,
        projectPath: plan.input.environment.projectPath,
      });
    plan.input.repeatOf = input.repeatOf;
    for (const s of plan.steps)
      s.source.entry = "plugins/" + s.preview.pluginId + "/index.js";
    return plan;
  });
  await page.addInitScript(
    ({ catalog, refusal }) => {
      let plan;
      const reports = () =>
        JSON.parse(localStorage.getItem("fixtureRuns") ?? "{}");
      const save = (r) =>
        localStorage.setItem(
          "fixtureRuns",
          JSON.stringify({
            [r.runId]: r,
            ...Object.fromEntries(
              Object.entries(reports()).filter(([k]) => k !== r.runId),
            ),
          }),
        );
      window.starts = [];
      window.stops = [];
      window.qa = {
        bootstrap: async () => ({
          state: await window.stateOffline(),
          dataPath: "offline",
        }),
        plugins: async () => {
          if (localStorage.noPlugins) return { plugins: [], errors: [] };
          const installed = structuredClone(catalog);
          if (window.extraCase) {
            const { cases } = installed.plugins
              .find((p) => p.id === "pink-editor")
              .chains.find((c) => c.id === "editor");
            cases.push({
              ...cases[0],
              id: "editor.other",
              title: "另一个场景用例",
              revision: "2",
            });
          }
          return installed;
        },
        saveState: async (v) => {
          if (window.blockSave)
            await new Promise((resolve) => (window.finishSave = resolve));
          return window.saveOffline(v);
        },
        listTasks: async () => ({ tasks: [], errors: [] }),
        listPendingStarts: async () => [],
        pickPath: async (k) =>
          k === "editor" ? "/Applications/PinK.app" : "/QA/Sample QA",
        previewSuite: async (input) => {
          plan = await window.previewOffline(input);
          if (window.tamper === "port") plan.input.environment.port++;
          if (window.tamper === "field")
            plan.steps[0].request.collection.groups[0].members[0].parameters.value = true;
          return plan;
        },
        listSuiteRuns: async () =>
          localStorage.hideReceipt
            ? []
            : Object.values(reports()).map((r) => ({
                ...r,
                title: r.plan.input.suite.title,
              })),
        suiteDetail: async (id) => {
          if (localStorage.hideReceipt) throw Error("等待原请求回执");
          const r = reports()[id];
          if (!r) throw Error("未找到原轮");
          return r;
        },
        async startSuite(c) {
          if (c.planId !== plan.confirmation.planId)
            throw Error("plan mismatch");
          window.starts.push(c.requestId);
          if (window.refuse) throw Error(refusal);
          const runId = c.requestId;
          const report = {
            runId,
            plan,
            hostId: c.hostId,
            startedAt: "2026-12-29T02:00:00Z",
            stopRequested: false,
            canStop: true,
            outcome: "running",
            steps: plan.input.suite.steps.map((s, i) => ({
              stepId: s.stepId,
              state: i === 0 ? "running" : "waiting",
              issues: [],
              verified: false,
              safe: false,
            })),
          };
          save(report);
          if (window.hang) return new Promise(() => {});
          if (window.lost) throw Error("无启动回执");
          return { runId };
        },
        async stopSuite(id, hostId) {
          const r = reports()[id];
          if (!r?.canStop || hostId !== r.hostId) throw Error("禁止控制");
          window.stops.push(id);
          save({
            ...r,
            canStop: false,
            stopRequested: true,
            finishedAt: new Date().toISOString(),
            outcome: "stopped",
            steps: r.steps.map((s) => ({
              ...s,
              state: "not-run",
              reason: "已停止后续派发",
            })),
          });
        },
      };
      window.finishOffline = () => {
        const r = reports()[window.starts.at(-1)];
        r.finishedAt = new Date().toISOString();
        r.canStop = false;
        r.canRepeat = true;
        r.outcome = "passed";
        r.steps = r.steps.map((step, i) => {
          const { request, preview } = r.plan.steps[i];
          const taskId = crypto.randomUUID();
          const items = preview.expectedItems.map((v) => ({
            ...v,
            status: "passed",
            nativeTasks: [],
            evidence: [],
            checks: v.verification.checks.map((c) => {
              const negative = c.expected === 999;
              if (negative) r.outcome = "failed";
              return {
                ...c,
                status: negative ? "failed" : "passed",
                actual: negative ? 10 : c.expected,
              };
            }),
          }));
          const originalOutcome = items.some((m) =>
            m.checks.some((c) => c.status === "failed"),
          )
            ? "failed"
            : "passed";
          for (const item of items)
            if (item.checks.some((c) => c.status === "failed"))
              item.status = "failed";
          return {
            ...step,
            state: "finished",
            originalOutcome,
            taskRef: { taskId, pluginId: preview.pluginId },
            recordDigest: "offline",
            verified: true,
            safe: true,
            handoff: {
              restoration: i === 0 ? "restored" : "retained",
              pending: false,
              released: true,
            },
            task: {
              id: taskId,
              requestId: request.requestId,
              phase: { label: "离线界面样本" },
              errors: [],
              items,
            },
          };
        });
        save(r);
      };
    },
    { catalog, refusal: suiteRefusal.busy },
  );
  await page.goto("https://renderer.invalid/index.html");
  async function cliPreview(suite) {
    const path = join(dir, "from-workbench.json");
    await writeFile(path, JSON.stringify(suite));
    // Deliberately omit --run. Use the command's own plan, not a desktop grant.
    return JSON.parse(
      execFileSync(
        process.execPath,
        [
          join(root, "scripts/suite.mjs"),
          "--data",
          join(dir, "cli"),
          "--suite",
          path,
          "--executable",
          executable,
          "--project",
          project,
          "--port",
          "9222",
          "--version",
          "0.0.2.4",
        ],
        { encoding: "utf8" },
      ),
    );
  }
  return { page, inputs, errors, cliPreview };
}

test(
  "PinK desktop renderer · isolated selection, preview, start recovery and repeat",
  { timeout: 90000 },
  async (t) => {
    const { page: p, inputs, errors, cliPreview } = await fixture(t);
    const shot = async (name) => {
      if (process.env.PINK_UI_PROOF) {
        await mkdir(process.env.PINK_UI_PROOF, { recursive: true });
        await p.screenshot({
          path: join(process.env.PINK_UI_PROOF, name + ".png"),
        });
      }
    };
    const button = (name) => p.getByRole("button", { name, exact: true });
    const click = (name) => button(name).click();
    const visible = async (text) =>
      p.getByText(text, { exact: false }).first().waitFor();
    const fit = async () => {
      const overflow = await p
        .locator(
          ".ps-header,.ps-layout,.ps-sidebar,.ps-scroll,.ps-content,.ps-foot,.ps-title,.ps-checks,.ps-live",
        )
        .evaluateAll((nodes) =>
          nodes
            .filter((n) => n.scrollWidth > n.clientWidth + 1)
            .map((n) => [n.className, n.scrollWidth, n.clientWidth]),
        );
      assert.deepEqual(overflow, []);
    };
    const upload = async (value, replace = false) => {
      const waiting = p.waitForEvent("filechooser");
      await click("导入集合");
      await (
        await waiting
      ).setFiles({
        name: "suite.json",
        mimeType: "application/json",
        buffer: Buffer.from(JSON.stringify(value)),
      });
      if (replace) await click("替换草稿");
    };
    const download = async () => {
      const waiting = p.waitForEvent("download");
      await click("导出集合");
      return suiteSchema.parse(
        JSON.parse(await readFile(await (await waiting).path(), "utf8")),
      );
    };
    try {
      await visible("Creator 测试");
      await shot("creator");
      await click("运行记录");
      await visible("当前范围还没有运行记录");
      await click("测试工作区");
      const dashboard = p
        .locator(".ps-creator input[type=text], .ps-creator input:not([type])")
        .first();
      await dashboard.fill("/QA/Test Dashboard.app");
      await button("PinK 编辑器").focus();
      await p.keyboard.press("Enter");
      await visible("Main Camera");
      await p.locator(".ps-env").click();
      await click("选择程序");
      await p.getByLabel("测试工程", { exact: false }).fill("/QA/Sample QA");
      await p.getByLabel("预期 PinK 版本", { exact: false }).fill("0.0.2.4");
      await click("保存环境");
      await shot("editor");
      await click("稳定用例库");
      await click("另存为稳定用例");
      await visible("来源修订 1");
      await click("预览整轮");
      await visible("恢复原选区");
      assert.equal(await p.locator(".ps-checks tbody tr").count(), 9);
      await click("返回调整");
      await click("加入测试集合");
      await click("PinK 构建");
      await visible("构建字段");
      const selectField = async (query, id) => {
        const search = p.getByPlaceholder("搜索字段或编号");
        await search.fill(query);
        await p
          .locator(".ps-field")
          .filter({ has: p.getByText(id, { exact: true }) })
          .getByRole("checkbox")
          .check();
        await search.fill("");
      };
      await selectField("调试", "debug");
      await selectField("MD5", "md5Cache");
      await p
        .getByRole("group", { name: "MD5 缓存取值" })
        .getByRole("button", { name: "开", exact: true })
        .click();
      await p.getByLabel("只看已选").check();
      await shot("build");
      await p
        .getByRole("group", { name: "调试模式取值" })
        .getByRole("button", { name: "开", exact: true })
        .click();
      await click("PinK 编辑器");
      await click("PinK 构建");
      assert.equal(
        (await download()).steps[0].collection.groups[0].members[0].parameters
          .value,
        true,
      );
      await p
        .getByRole("group", { name: "调试模式取值" })
        .getByRole("button", { name: "关", exact: true })
        .click();
      await click("稳定用例库");
      await click("另存为稳定用例");
      await visible("来源修订 1");
      for (const change of ["port", "field"]) {
        await p.evaluate((v) => (window.tamper = v), change);
        await click("预览整轮");
        await visible("预览与草稿不一致");
        assert.equal(await button("确认并执行").count(), 0);
      }
      await p.evaluate(() => (window.tamper = undefined));
      await click("预览整轮");
      await visible("未覆盖");
      await click("返回调整");
      await click("加入测试集合");
      await visible("续接上一步实例");
      await p.getByLabel("集合名称").fill("PinK 基础回归");
      await visible("本机草稿已保存");
      await shot("suite");
      await p.setViewportSize({ width: 960, height: 680 });
      await fit();
      await shot("compact");
      await p.setViewportSize({ width: 1320, height: 900 });
      const saved = await download();
      assert.equal(saved.steps[1].followStepId, saved.steps[0].stepId);
      assert.equal(saved.steps[1].requires, undefined);
      assert.deepEqual(
        saved.steps[1].collection.groups[0].members.map(
          (m) => m.parameters.value,
        ),
        [false, true],
      );
      await click("预览整轮");
      await visible("确认执行计划");
      assert.deepEqual(inputs.at(-1).suite, saved);
      await shot("preview");
      const cli = await cliPreview(saved);
      assert.deepEqual(cli.input.suite, saved);
      assert.notEqual(cli.input.requestId, inputs.at(-1).requestId);
      assert.deepEqual(
        cli.steps.map((s) => s.preview.plannedSubmissions),
        [0, 1],
      );
      assert.equal(
        cli.steps[0].preview.expectedItems[0].verification.checks.length,
        9,
      );
      await p.locator(".ps-sidebar .ps-item").last().click();
      await shot("web-preview");
      await click("返回调整");
      await click("保存集合");
      await click("保存修订 1");
      await visible("已保存「");
      await click("新建集合");
      await visible("添加第一个测试步骤");
      await click("打开集合");
      await p.locator(".ps-open").first().click();
      await visible("复制步骤");
      await click("复制步骤");
      await click("确认复制");
      const duplicate = await download();
      assert.equal(duplicate.steps.length, 3);
      assert.equal(new Set(duplicate.steps.map((s) => s.stepId)).size, 3);
      assert.equal(duplicate.steps[1].followStepId, duplicate.steps[0].stepId);
      await click("预览整轮");
      await visible("确认执行计划");
      assert.equal(inputs.at(-1).suite.steps.length, 3);
      await click("返回调整");
      await click("移除步骤");
      const outdated = await load("pink-editor-only");
      outdated.steps[0].collection.cases.push({
        caseId: "retired",
        instanceId: "retired-case",
        caseRevision: "old",
        parameters: {},
      });
      await upload(outdated, true);
      await click("查看修订差异");
      await click("移除缺失项并更新");
      await visible("Main Camera");
      assert.deepEqual(await download(), await load("pink-editor-only"));
      await click("变更材料要求");
      await click("解除额外要求");
      assert.equal((await download()).steps[0].materialIds, undefined);
      await click("预览整轮");
      await visible("恢复原选区");
      await click("返回调整");
      const negative = await load("pink-suite");
      negative.steps[0].collection.cases[0].parameters.middleExpectedY = 999;
      await upload(negative, true);
      await visible("999");
      assert.deepEqual(await download(), negative);
      await click("预览整轮");
      await visible("确认执行计划");
      await p.evaluate(() => (window.lost = true));
      await click("确认并执行");
      await button("停止整轮").waitFor();
      await shot("progress");
      await click("Creator 构建");
      await visible("Creator 测试");
      assert.equal(await dashboard.inputValue(), "/QA/Test Dashboard.app");
      await click("测试集合");
      await p.getByLabel("集合名称").fill("下一轮草稿");
      await p.evaluate(() => window.finishOffline());
      await p.locator(".ps-live").waitFor({ state: "detached" });
      await click("PinK 运行记录");
      await visible("创建复验");
      await visible("原判失败");
      await shot("failed");
      await p.setViewportSize({ width: 850, height: 640 });
      await fit();
      await p.setViewportSize({ width: 1320, height: 900 });
      await p.locator(".ps-overview button").first().click();
      await shot("difference");
      assert.equal(await p.locator(".ps-checks tr[data-attention]").count(), 1);
      assert.equal(await p.evaluate(() => window.starts.length), 1);
      await click("创建复验");
      await p.locator("dialog .ps-choice input").nth(1).check();
      await visible("改为独立构建");
      await p.locator("dialog .ps-note input").check();
      await shot("repeat");
      await click("生成复验草稿（1 步）");
      await click("预览整轮");
      await visible("关联复验");
      assert.equal(
        inputs.at(-1).repeatOf,
        await p.evaluate(() => window.starts[0]),
      );
      assert.equal(inputs.at(-1).suite.steps.length, 1);
      assert.equal(inputs.at(-1).suite.steps[0].followStepId, undefined);
      await click("返回调整");
      await click("返回主草稿");
      assert.equal(await p.getByLabel("集合名称").inputValue(), "下一轮草稿");
      await click("预览整轮");
      await p.evaluate(() => (window.refuse = true));
      await click("确认并执行");
      await visible("整轮未受理");
      await click("返回编辑");
      await click("预览整轮");
      await p.evaluate(() => {
        window.hang = true;
        window.refuse = false;
      });
      await click("确认并执行");
      await button("停止整轮").waitFor();
      await click("PinK 编辑器");
      await p.evaluate(() => (window.blockSave = true));
      await click("稳定用例库");
      const checkStopFocus = async () => {
        const active = () =>
          p.evaluate(
            () =>
              document.activeElement.getAttribute("aria-label") ??
              document.activeElement.textContent,
          );
        await p.locator("dialog[open]").waitFor();
        assert.equal(await active(), "关闭弹窗");
        await p.keyboard.press("Tab");
        assert.equal(await active(), "停止整轮");
      };
      await checkStopFocus();
      await click("另存为稳定用例");
      await visible("保存中…");
      await p
        .locator("dialog")
        .getByRole("button", { name: "停止整轮" })
        .click();
      await p.waitForFunction(() => window.stops.length === 1);
      await p.evaluate(() => window.finishSave());
      await p.locator("dialog").waitFor({ state: "detached" });
      await click("PinK 运行记录");
      await visible("已停止后续派发");
      assert.equal(await p.evaluate(() => window.stops.length), 1);
      await visible("宿主未提供复验资格");
      assert.equal(await button("创建复验").count(), 0);
      await click("测试集合");
      await click("预览整轮");
      await click("确认并执行");
      await button("停止整轮").waitFor();
      await click("Creator 构建");
      await click("稳定用例库");
      await click("新建用例");
      await checkStopFocus();
      const creator = p.locator(".creator-application");
      // Reproduce the real App.save fieldset lock without fetching Creator cases.
      await creator.evaluate((field) => (field.disabled = true));
      assert.equal(await button("取消").isDisabled(), true);
      await creator.getByRole("button", { name: "停止整轮" }).press("Space");
      await p.waitForFunction(() => window.stops.length === 2);
      await creator.evaluate((field) => (field.disabled = false));
      await click("取消");
      await p.locator(".ps-live").waitFor({ state: "detached" });
      await click("测试集合");
      await click("预览整轮");
      await p.evaluate(() => (localStorage.hideReceipt = "1"));
      await click("确认并执行");
      await visible("核对原请求");
      const original = await p.evaluate(() => window.starts.at(-1));
      await p.reload();
      await visible("核对原请求");
      await p.evaluate((id) => {
        const runs = JSON.parse(localStorage.fixtureRuns);
        const run = runs[id];
        run.canStop = false;
        run.outcome = "unknown";
        run.finishedAt = new Date().toISOString();
        run.canRepeat = false;
        run.repeatBlockedReason =
          "原轮第 1 步的受理或执行记录仍待核对，不能复验重发";
        run.steps.forEach((s) => (s.state = "blocked"));
        localStorage.fixtureRuns = JSON.stringify(runs);
        delete localStorage.hideReceipt;
      }, original);
      await click("核对原请求");
      await p.locator(".ps-live").waitFor({ state: "detached" });
      await click("PinK 运行记录");
      await visible("不能复验重发");
      assert.equal(await button("创建复验").count(), 0);
      assert.equal(await button("停止整轮").count(), 0);
      assert.equal(await p.evaluate(() => window.starts.length), 0);
      await shot("readonly");
      await p.evaluate(() => (window.extraCase = true));
      await click("PinK 编辑器");
      const boxes = p.locator(".ps-case input[type=checkbox]");
      await boxes.nth(1).waitFor();
      await boxes.first().uncheck();
      await boxes.nth(1).check();
      const extra = (await download()).steps[0];
      assert.equal(extra.collection.cases[0].caseId, "editor.other");
      assert.equal(extra.materialIds, undefined);
      await click("加入测试集合");
      assert.deepEqual(
        (await download()).steps.at(-1).collection,
        extra.collection,
      );
      await p.evaluate(() => {
        localStorage.noPlugins = "1";
        const runs = JSON.parse(localStorage.fixtureRuns);
        const r = Object.values(runs).find((x) => x.outcome === "failed");
        r.steps[1].verified = false;
        r.steps[1].issues = ["缺少原始文件"];
        localStorage.fixtureRuns = JSON.stringify(runs);
      });
      await p.reload();
      await click("PinK 运行记录");
      await p.locator(".ps-item").last().click();
      await visible("原判失败");
      await visible("当前证据不完整");
      await button("创建复验").waitFor();
      await shot("evidence");
      assert.equal(await button("停止整轮").count(), 0);
      assert.deepEqual(errors, []);
    } catch (e) {
      await shot("failure-debug");
      console.error((await p.locator("body").innerText()).slice(0, 1100));
      throw e;
    }
  },
);

test("PinK suite · stop during observation errors and settle a refused start", async (t) => {
  const { page: p, inputs, errors } = await fixture(t);
  const button = (name) => p.getByRole("button", { name, exact: true });
  const click = (name) => button(name).click();
  const stop = button("停止整轮");
  const idle = () => p.locator(".ps-live").waitFor({ state: "detached" });
  const confirm = async () => {
    await click("预览整轮");
    await click("确认并执行");
    return inputs.at(-1).requestId;
  };
  await click("PinK 编辑器");
  await p.locator(".ps-env").click();
  await click("选择程序");
  await p.getByLabel("测试工程").fill("/QA/Sample QA");
  await p.getByLabel("预期 PinK 版本").fill("0.0.2.4");
  await click("保存环境");
  await p.evaluate((reason) => {
    const { startSuite, suiteDetail, stopSuite } = window.qa;
    // Delay the first, unaccepted start until observation has already begun.
    window.qa.startSuite = async (c) => {
      if (window.starts.length) return startSuite(c);
      window.starts.push(c.requestId);
      await new Promise((resolve) => (window.refuseFirst = resolve));
      throw Error(reason);
    };
    window.validReads = 0;
    window.qa.suiteDetail = async (id) => {
      if (id === window.starts[0])
        return new Promise(
          (_, reject) =>
            (window.lateReply = () => reject(Error("延迟查询未找到记录"))),
        );
      if (window.fault === "offline") throw Error("暂时无法读取");
      const row = await suiteDetail(id);
      if (window.fault === "run") row.runId = crypto.randomUUID();
      else if (window.fault === "host") row.hostId = crypto.randomUUID();
      else if (window.fault === "digest")
        row.plan.confirmation.digest = "a".repeat(64);
      else window.validReads++;
      return row;
    };
    // Keep the cleanup fault through the final report. Then independently
    // reject a new pending-reference write to verify the pre-dispatch guard.
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      if (key === "pink-suite.pending.v1") {
        if (window.fault === "cleanup" && value.value === null)
          throw Error("无法清除本地引用");
        if (window.fault === "write" && value.value !== null)
          throw Error("无法保存本地引用");
      }
      return put.apply(this, arguments);
    };
    window.qa.stopSuite = async (id, hostId) => {
      await stopSuite(id, hostId);
      if (window.fault === "offline") window.fault = "";
    };
    window.hang = true;
  }, suiteRefusal.unpublished);

  const rejected = await confirm();
  await p.waitForFunction(() => window.refuseFirst && window.lateReply);
  await p.evaluate(() => window.refuseFirst());
  await p.getByText(suiteRefusal.unpublished, { exact: true }).waitFor();
  await idle();
  await click("返回编辑");
  await p.evaluate(() => (window.fault = "offline"));
  const observed = await confirm();
  await p.evaluate(() => window.lateReply());
  await p.getByText(/暂时无法读取/).waitFor();
  assert.equal(await stop.count(), 0);
  const refresh = async (fault) => {
    await p.evaluate((value) => (window.fault = value), fault);
    await click("重新核对");
  };
  await refresh("");
  await stop.waitFor();
  await p.waitForFunction(() => window.validReads >= 2);
  for (const fault of ["run", "host", "digest"]) {
    await refresh(fault);
    await p.getByText(/轮次身份或步骤与确认计划不一致/).waitFor();
    assert.equal(await stop.count(), 0);
    await refresh("");
    await stop.waitFor();
  }
  await refresh("offline");
  await p.getByText(/暂时无法读取/).waitFor();
  assert.equal(await stop.isEnabled(), true);
  await stop.click();
  await idle();
  await click("返回编辑");

  await p.evaluate(() => (window.fault = "cleanup"));
  const clearing = await confirm();
  await p.getByText(/清除草稿未完成/).waitFor();
  await p
    .getByRole("navigation", { name: "业务工作区" })
    .getByRole("button", { name: "PinK 编辑器" })
    .click();
  await p.locator(".ps-env").click();
  await p.locator("dialog").getByRole("button", { name: "停止整轮" }).click();
  await idle();
  await click("取消");
  await click("PinK 运行记录");
  await p.getByText(/已核实终报，本机启动引用未清除/).waitFor();
  await p.getByText("已停止后续派发").first().waitFor();
  await click("返回编辑");
  await p.evaluate(() => (window.fault = "write"));
  await confirm();
  await p.getByText(/保存草稿未完成/).waitFor();
  assert.deepEqual(await p.evaluate(() => window.starts), [
    rejected,
    observed,
    clearing,
  ]);
  assert.deepEqual(await p.evaluate(() => window.stops), [observed, clearing]);
  await p.reload();
  await click("PinK 运行记录");
  await p.getByText("已停止后续派发").first().waitFor();
  assert.equal(await stop.count(), 0);
  assert.equal(await p.evaluate(() => window.starts.length), 0);
  assert.deepEqual(errors, []);
});
