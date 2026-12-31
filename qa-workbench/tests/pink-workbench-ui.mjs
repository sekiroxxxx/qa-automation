// Opt-in, isolated renderer check. Load the real HTML and both installed PinK
// catalogs. Only preview reaches the actual host, never start or product UI.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { caseSchema, suiteSchema } from "@qa/automation-contracts";
import { describe } from "../../plugins/creator-build/plugin/cases.mjs";
import "./renderer-test-source.mjs";

const { PluginHost } = await import("../src/main/plugin-host/index.ts");
const { emptyState } = await import("../src/shared/model.ts");
const { checkedState } = await import("../src/main/store.ts");
const { suiteRefusal } = await import("../src/shared/suite.ts");
const root = resolve(import.meta.dirname, "..");
const load = async (name) =>
  JSON.parse(await readFile(join(root, "examples", name + ".json"), "utf8"));

async function fixture(t, inspectWorkspaces = false, useFixturePaths = false) {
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
    cacheDir: join(dir, "vite-cache"),
    logLevel: "error",
    build: {
      write: false,
      // A second, test-only module entry lets the isolated browser inspect
      // registration with transient objects. No fixture entries enter the UI.
      ...(inspectWorkspaces && {
        rolldownOptions: {
          input: {
            index: join(root, "index.html"),
            workspaces: join(
              root,
              "src/renderer/features/suites/workspaces.ts",
            ),
          },
          preserveEntrySignatures: "strict",
        },
      }),
    },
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
  const plans = [];
  await page.exposeFunction(
    "saveOffline",
    (value) => (state = checkedState(value)),
  );
  await page.exposeFunction("stateOffline", () => state);
  await page.exposeFunction("previewOffline", async (input) => {
    inputs.push(input);
    if (useFixturePaths) {
      // Only history and acceptance are mocked. Read each actual temporary
      // project through the installed plugins without rewriting its targets.
      const plan = await host.suites.preview({ ...input, repeatOf: undefined });
      plan.input.repeatOf = input.repeatOf;
      plans.push(plan);
      return plan;
    }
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
      if (localStorage.withHistory) {
        window.qa.listSuiteHistory = () => window.historyOffline();
        const read = window.qa.suiteDetail;
        window.lookups = [];
        window.qa.suiteDetail = (id) => {
          window.lookups.push(id);
          return read(id);
        };
      }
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
  const registry = output.find(
    (f) => f.type === "chunk" && f.isEntry && f.name === "workspaces",
  );
  return {
    page,
    host,
    inputs,
    plans,
    errors,
    dir,
    catalog: host.catalog(),
    cliPreview,
    registryUrl: registry && "/" + registry.fileName,
  };
}

async function seedEditorDraft(page, suite) {
  return page.evaluate(async (initial) => {
    const draftId = crypto.randomUUID();
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("qa-workbench-architecture-v3");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const tx = db.transaction("drafts", "readwrite");
    tx.objectStore("drafts").put(
      {
        revision: 1,
        value: {
          draftId,
          inputRev: 1,
          suite: initial ?? {
            schemaVersion: 1,
            id: crypto.randomUUID(),
            revision: 1,
            title: "未命名集合",
            steps: [],
          },
        },
      },
      "pink-suite.v1.editor",
    );
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
    db.close();
    return draftId;
  }, suite);
}

// Use the real discovery path. The catalog withholds both conflicting editor
// copies and still supplies the unaffected build descriptor.
async function conflictCatalog(dir) {
  const base = join(dir, "conflict");
  const pluginsDirectory = join(base, "plugins");
  const source = resolve(root, "../plugins");
  const build = join(pluginsDirectory, "pink-build");
  await mkdir(build, { recursive: true });
  for (const name of ["pink-editor", "pink-editor-copy"]) {
    await cp(join(source, "pink-editor"), join(pluginsDirectory, name), {
      recursive: true,
    });
  }
  for (const name of [
    "dist",
    "builtin-cases",
    "package.json",
    "qa-plugin.json",
  ]) {
    await cp(join(source, "pink-build", name), join(build, name), {
      recursive: true,
    });
  }
  await symlink(
    join(source, "pink-build/node_modules"),
    join(build, "node_modules"),
    "junction",
  );
  const host = new PluginHost({
    pluginsDirectory,
    dataDirectory: join(base, "data"),
    outputDirectory: join(base, "automation"),
    nodePath: process.execPath,
  });
  try {
    await host.load();
    return host.catalog();
  } finally {
    await host.shutdown();
  }
}

test(
  "PinK workspace adapters · catalog, shared forms and archived steps",
  { timeout: 60000 },
  async (t) => {
    const {
      page: p,
      inputs,
      errors,
      registryUrl,
      dir,
      catalog,
    } = await fixture(t, true);
    const button = (name) => p.getByRole("button", { name, exact: true });
    const click = (name) => button(name).click();
    const text = (name) =>
      p.getByText(name, { exact: false }).first().waitFor();
    const steps = () => p.locator(".ps-sidebar .ps-item");
    const upload = async (suite) => {
      const wait = p.waitForEvent("filechooser");
      await click("导入集合");
      await (
        await wait
      ).setFiles({
        name: "input.json",
        mimeType: "application/json",
        buffer: Buffer.from(JSON.stringify(suite)),
      });
    };
    const snapshot = async (name) => {
      const overflow = await p
        .locator(
          ".ps-header,.ps-layout,.ps-sidebar,.ps-content,.ps-foot,.ps-title,.ps-relations",
        )
        .evaluateAll((nodes) =>
          nodes
            .filter((n) => n.scrollWidth > n.clientWidth + 1)
            .map((n) => n.className),
        );
      assert.deepEqual(overflow, []);
      if (!process.env.PINK_UI_PROOF) return;
      await mkdir(process.env.PINK_UI_PROOF, { recursive: true });
      await p.screenshot({
        path: join(process.env.PINK_UI_PROOF, name + ".png"),
      });
    };
    await text("Creator 测试");
    assert.ok(registryUrl);
    const directory = await p.evaluate(async (url) => {
      const {
        entriesFor,
        suiteWorkspace,
        workspaces,
        titleOf,
        canFollow,
        recordedAction,
        createStep,
      } = await import(url);
      const { plugins } = await window.qa.plugins();
      const [editor, build] = suiteWorkspace.actions;
      // Three real names, nine transient descriptors. The mock entries even
      // advertise build capabilities; none has a registered business adapter.
      const creator = {
        ...build,
        product: "Creator",
        pluginId: "creator-build",
      };
      const others = [
        "资源检查",
        "场景保存",
        "属性核对",
        "预览",
        "产物核对",
        "启动",
        "截图比对",
        "日志检查",
        "文件比对",
      ].map((name, i) => ({ ...build, name, pluginId: "other-" + i }));
      const installed = plugins.find((v) => v.id === build.pluginId);
      const loaded = [
        ...plugins,
        ...others.map((a) => ({ ...installed, id: a.pluginId })),
      ];
      const links = { actions: [creator, editor, build, ...others] };
      const list = entriesFor(links, loaded);
      const direct = entriesFor(workspaces[0], loaded)[0];
      const first = createStep(direct),
        second = createStep(list[2]);
      const other = structuredClone(second);
      other.collection.pluginId = others.at(-1).pluginId;
      const missing = entriesFor(suiteWorkspace, [])[1];
      const incompatible = structuredClone(installed);
      incompatible.chains[0].supportsResolveStart = false;
      const unsupported = entriesFor(suiteWorkspace, [incompatible])[1];
      return {
        titles: list.map((e) => titleOf(e.action)),
        available: list.filter((e) => e.business).map((e) => e.action.pluginId),
        disabled: list.filter((e) => !e.business && e.problem).length,
        shared:
          direct.action === list[1].action &&
          list[2].action === workspaces[1].actions[0],
        follows: canFollow(first, second),
        unknown: !!(canFollow(first, other) || recordedAction(other)),
        problems: [missing, unsupported].map((e) => e.problem),
      };
    }, registryUrl);
    assert.equal(directory.titles.length, 12);
    assert.deepEqual(directory.titles.slice(0, 3), [
      "Creator 构建",
      "PinK 编辑器",
      "PinK 构建",
    ]);
    assert.equal(directory.titles.at(-1), "PinK 文件比对");
    assert.deepEqual(directory.available, ["pink-editor", "pink-build"]);
    assert.equal(directory.disabled, 10);
    assert.ok(directory.shared && directory.follows && !directory.unknown);
    assert.ok(directory.problems.every(Boolean));

    // Reopen an older single-workspace draft saved before plugin installation.
    const draftId = await seedEditorDraft(p);
    await p.reload();
    await text("Creator 测试");
    const nav = p.getByRole("navigation", { name: "业务工作区" });
    assert.deepEqual(await nav.locator("button").allTextContents(), [
      "Creator 构建",
      "PinK 编辑器",
      "PinK 构建",
      "测试集合",
      "PinK 运行记录",
    ]);
    await p.evaluate(() => (localStorage.noPlugins = "1"));
    await click("PinK 编辑器");
    await p
      .locator(".ps-content")
      .getByText("未加载执行器", { exact: false })
      .waitFor();
    await p.locator(".ps-env").click();
    await click("选择程序");
    await p.getByLabel("测试工程").fill("/QA/Sample QA");
    await p.getByLabel("预期 PinK 版本").fill("0.0.2.4");
    await click("保存环境");
    await p.evaluate(() => delete localStorage.noPlugins);
    await click("刷新目录");
    await p.getByRole("checkbox", { name: /层级选区与属性同步/ }).check();
    const prep = p.getByText("场景与节点准备", { exact: true });
    await prep.waitFor();
    const note = p.getByText(/打开 assets\/selfcheck.scene/);
    await note.waitFor();
    await prep.focus();
    await p.keyboard.press("Enter");
    await note.waitFor({ state: "hidden" });
    await p.keyboard.press("Enter");
    await note.waitFor();
    await p.setViewportSize({ width: 960, height: 680 });
    await snapshot("editor");
    await click("预览整轮");
    await text("恢复原选区");
    assert.equal(inputs.at(-1).draftId, draftId);
    const editor = inputs.at(-1).suite.steps[0].collection;
    const checks = await p.locator(".ps-checks tbody").innerText();
    assert.equal(await p.locator(".ps-checks tbody tr").count(), 9);
    await click("返回调整");
    await click("稳定用例库");
    await click("另存为稳定用例");
    await text("来源修订 1");
    await click("加入测试集合");
    await note.waitFor();
    await click("预览整轮");
    await text("恢复原选区");
    assert.deepEqual(inputs.at(-1).suite.steps[0].collection, editor);
    assert.equal(inputs.at(-1).suite.steps[0].source.revision, 1);
    assert.equal(await p.locator(".ps-checks tbody").innerText(), checks);
    await click("返回调整");

    const selected = inputs.at(-1).suite;
    const blocked = await conflictCatalog(dir);
    assert.deepEqual(
      blocked.plugins.map((plugin) => plugin.id),
      ["pink-build"],
    );
    assert.equal(blocked.errors.length, 1);
    assert.match(blocked.errors[0], /pink-editor-copy/);
    const refresh = async (value) => {
      await p.evaluate((snapshot) => {
        window.qa.plugins = async () => structuredClone(snapshot);
      }, value);
      await click("刷新目录");
    };
    const previews = inputs.length;
    await refresh(blocked);
    await p
      .locator(".ps-content")
      .getByText("未加载执行器", { exact: false })
      .waitFor();
    assert.ok(await button("添加PinK 编辑器步骤").isDisabled());
    assert.ok(await button("添加PinK 构建步骤").isEnabled());
    await p
      .locator(".ps-sidebar summary")
      .filter({ hasText: "目录诊断" })
      .click();
    await p.getByText(blocked.errors[0], { exact: true }).waitFor();
    await snapshot("conflict");
    await click("预览整轮");
    await text("步骤 1（pink-editor / editor）");
    await click("PinK 编辑器");
    assert.ok(await button("加入测试集合").isDisabled());
    await click("预览整轮");
    await text("步骤 1（pink-editor / editor）");
    assert.equal(await button("确认并执行").count(), 0);
    assert.equal(inputs.length, previews);
    assert.equal(await p.evaluate(() => window.starts.length), 0);
    await refresh(catalog);
    await text("来源修订 1");
    await note.waitFor();
    await click("测试集合");
    await click("预览整轮");
    await text("恢复原选区");
    assert.deepEqual(inputs.at(-1).suite, selected);
    await click("返回调整");
    assert.equal(await p.locator(".ps-add").count(), 2);
    await p.locator(".ps-add").first().focus();
    await p.keyboard.press("Tab");
    assert.equal(
      await p
        .locator(".ps-add")
        .last()
        .evaluate((b) => b === document.activeElement),
      true,
    );
    await click("PinK 构建");
    await click("配置检查");
    const field = p
      .locator(".ps-field")
      .filter({ has: p.getByText("debug", { exact: true }) });
    await field.getByRole("checkbox").check();
    await field.getByRole("button", { name: "关", exact: true }).click();
    await click("预览整轮");
    await text("预计提交 0 次");
    const configuration = inputs.at(-1).suite.steps[0];
    assert.equal(configuration.options.mode, "configuration");
    await click("返回调整");
    await click("加入测试集合");
    assert.ok(await p.getByLabel("续接上一步实例").isChecked());
    await click("复制步骤");
    await click("确认复制");
    await click("真实构建");
    await field.getByRole("button", { name: "开", exact: true }).click();
    await click("PinK 构建");
    await text("会操作配置并核对恢复");
    await click("测试集合");
    await text("将提交真实构建");
    assert.equal(await steps().nth(2).getAttribute("aria-current"), "step");
    await snapshot("combination");
    await click("预览整轮");
    await text("预计提交 1 次");
    const [first, original, copy] = inputs.at(-1).suite.steps;
    assert.deepEqual(original.collection, configuration.collection);
    assert.deepEqual(original.options, configuration.options);
    assert.equal(original.followStepId, first.stepId);
    assert.equal(copy.followStepId, original.stepId);
    assert.notEqual(copy.stepId, original.stepId);
    assert.equal(copy.options.mode, "build");
    assert.deepEqual(
      [original, copy].map(
        (s) => s.collection.groups[0].members[0].parameters.value,
      ),
      [false, true],
    );
    const effects = await p.locator(".ps-overview").innerText();
    assert.match(effects, /配置检查 · 恢复初态/);
    assert.match(effects, /真实构建 · 正常结束保留末组设置/);
    await snapshot("plan");
    // Only the in-page mock handles confirmation. It cannot call host.start.
    await click("确认并执行");
    await button("停止整轮").waitFor();
    await click("Creator 构建");
    assert.ok(await button("停止整轮").isEnabled());
    await p.evaluate(() => window.finishOffline());
    await p.locator(".ps-live").waitFor({ state: "detached" });
    await click("PinK 运行记录");
    await click("创建复验");
    const choose = p.locator("dialog .ps-choice input");
    const create = button("生成复验草稿（1 步）");
    const acknowledge = p.locator("dialog .ps-note input");
    await choose.nth(1).check();
    await text("独立配置检查");
    assert.ok(await create.isDisabled());
    await acknowledge.check();
    assert.ok(await create.isEnabled());
    await choose.nth(1).uncheck();
    await choose.nth(2).check();
    await text("改为独立构建");
    assert.ok(await create.isDisabled());
    await acknowledge.check();
    await create.click();
    await click("预览整轮");
    await button("确认并执行").waitFor();
    await p
      .locator(".ps-plan")
      .getByText("关联复验", { exact: false })
      .waitFor();
    const rerun = inputs.at(-1);
    assert.equal(rerun.repeatOf, inputs.at(-2).requestId);
    assert.equal(rerun.suite.steps.length, 1);
    assert.equal(rerun.suite.steps[0].followStepId, undefined);
    assert.equal(rerun.suite.steps[0].options.mode, "build");
    await click("确认并执行");
    await button("停止整轮").waitFor();
    await click("Creator 构建");
    await click("停止整轮");
    await p.locator(".ps-live").waitFor({ state: "detached" });
    assert.deepEqual(await p.evaluate(() => window.stops), [rerun.requestId]);

    const stale = await load("pink-editor-only");
    stale.steps[0].collection.cases[0].caseRevision = "older";
    await click("测试集合");
    await upload(stale);
    await click("替换草稿");
    await button("添加PinK 构建步骤").focus();
    await p.keyboard.press("Enter");
    assert.ok(await p.getByLabel("续接上一步实例").isChecked());
    const before = inputs.length;
    await click("预览整轮");
    await text("请先核对固定修订");
    assert.equal(inputs.length, before);
    await click("查看修订差异");
    await click("更新当前步骤");
    await steps().last().click();
    assert.ok(await p.getByLabel("续接上一步实例").isChecked());
    const other = await load("pink-web-only");
    other.steps[0].collection.pluginId = "unregistered";
    await upload(other);
    await text("步骤 1（unregistered / build）");
    assert.equal(await steps().count(), 2);
    assert.equal(inputs.length, before);
    await p.evaluate(() => {
      const stored = JSON.parse(localStorage.fixtureRuns);
      const report = Object.values(stored).find((r) => r.steps.length === 3);
      const { input, steps } = report.plan;
      input.suite.steps[2].collection.pluginId = "unregistered";
      steps[2].preview.pluginId = steps[2].request.collection.pluginId =
        "unregistered";
      report.steps[2].taskRef.pluginId = "unregistered";
      localStorage.fixtureRuns = JSON.stringify(stored);
      localStorage.noPlugins = "1";
    });
    await p.reload();
    await click("PinK 运行记录");
    await steps().last().click();
    await text("缺少匹配的业务适配，仅显示原记录");
    const unknown = await p.locator(".ps-plan-step").last().innerText();
    assert.match(unknown, /unregistered \/ build/);
    assert.doesNotMatch(unknown, /可启动 PinK|允许启动 PinK/);
    await click("创建复验");
    assert.ok(await choose.nth(2).isDisabled());
    assert.equal(await button("停止整轮").count(), 0);
    assert.deepEqual(errors, []);
  },
);

test("PinK workspace adapters · sample overrides stay read-only while normal fields change", async (t) => {
  const { page: p, catalog, inputs, errors } = await fixture(t);
  const click = (name) => p.getByRole("button", { name, exact: true }).click();
  // Only a temporary catalog definition. No product executor or new operation.
  const second = caseSchema.parse({
    id: "editor.node-state",
    revision: "2",
    title: "节点显示状态",
    summary: "核对指定节点的显示状态。",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["node", "checkVisible"],
      properties: {
        node: { type: "string", title: "目标节点" },
        checkVisible: { type: "boolean", title: "检查可见性" },
        forcedHeight: { type: "number", title: "高度反例预期" },
        skipSync: { type: "boolean", title: "调试专用跳过同步" },
        extraDelay: { type: "number", title: "调试专用等待时间" },
        note: { type: "string", title: "附注" },
      },
    },
    defaults: { node: "Main Camera", checkVisible: false },
    steps: [
      {
        title: "读取节点",
        action: "选择指定节点",
        expected: "可见状态符合预期",
      },
    ],
  });
  const chain = catalog.plugins
    .find((plugin) => plugin.id === "pink-editor")
    .chains.find((v) => v.id === "editor");
  chain.cases.push(second);
  const sample = await load("pink-editor-only");
  const cases = sample.steps[0].collection.cases;
  cases[0].parameters = { middleExpectedY: 999 };
  cases.push({
    caseId: second.id,
    caseRevision: second.revision,
    instanceId: "node-02",
    parameters: {
      ...second.defaults,
      forcedHeight: 37,
      skipSync: false,
      note: "离线示例",
    },
  });
  await p.getByText("Creator 测试").first().waitFor();
  await seedEditorDraft(p, sample);
  await p.reload();
  await p.evaluate((value) => {
    window.qa.plugins = async () => structuredClone(value);
  }, catalog);
  const node = p.getByLabel("目标节点", { exact: true });
  const flag = p.getByLabel("检查可见性", { exact: true });
  async function verify(label) {
    await node.waitFor();
    const notice = await p
      .locator(".ps-note.warn")
      .filter({ hasText: "已指定用例参数" })
      .innerText();
    assert.match(notice, /反例第二步 Y 预期 · 999（只读）/);
    assert.match(notice, /高度反例预期 · 37（只读）/);
    assert.match(notice, /调试专用跳过同步 · false（只读）/);
    const form = p.locator(".ps-case");
    assert.doesNotMatch(
      (await form.allTextContents()).join(" "),
      /反例|调试专用|middleExpectedY|forcedHeight|skipSync|extraDelay/,
    );
    assert.equal(
      await form
        .getByRole("button", {
          name: /移除 (middleExpectedY|forcedHeight|skipSync|extraDelay)/,
        })
        .count(),
      0,
    );
    assert.equal(await flag.inputValue(), "false");
    assert.equal(await node.inputValue(), label);
    const download = p.waitForEvent("download");
    await click("导出集合");
    const exported = JSON.parse(
      await readFile(await (await download).path(), "utf8"),
    );
    assert.deepEqual(
      exported.steps[0].collection.cases.map((c) => c.parameters),
      [
        { middleExpectedY: 999 },
        { node: label, checkVisible: false, forcedHeight: 37, skipSync: false },
      ],
    );
  }
  await click("PinK 编辑器");
  await node.fill("Main Light");
  await flag.selectOption("true");
  await flag.selectOption("false");
  await click("移除 note");
  await verify("Main Light");
  await click("加入测试集合");
  await verify("Main Light");
  await node.fill("Camera 2");
  await verify("Camera 2");
  await click("PinK 编辑器");
  await verify("Main Light");
  assert.equal(inputs.length, 0);
  assert.equal(await p.evaluate(() => window.starts.length), 0);
  assert.deepEqual(errors, []);
});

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
      await p.getByRole("checkbox", { name: /层级选区与属性同步/ }).check();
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
      await p.getByRole("checkbox", { name: /层级选区与属性同步/ }).uncheck();
      await p.getByRole("checkbox", { name: /另一个场景用例/ }).check();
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

async function historyView(page, name) {
  const overflow = await page
    .locator(
      ".ps-layout,.ps-sidebar,.ps-history-issues,.ps-history-issues ul,.ps-content,.ps-foot,.ps-live",
    )
    .evaluateAll((nodes) =>
      nodes
        .filter((n) => n.scrollWidth > n.clientWidth + 1)
        .map((n) => n.className),
    );
  assert.deepEqual(overflow, []);
  if (!process.env.PINK_UI_PROOF) return;
  await mkdir(process.env.PINK_UI_PROOF, { recursive: true });
  await page.screenshot({
    path: join(process.env.PINK_UI_PROOF, name + ".png"),
  });
}

// These checks use the shipped renderer, catalog and preview. Fake files in a
// temporary folder stand in for the installation. No host start is exposed.
async function bindingFixture(t) {
  const ctx = await fixture(t, false, true);
  const { page: p, dir, plans, errors } = ctx;
  const button = (name) => p.getByRole("button", { name, exact: true });
  const click = (name) => button(name).click();
  const visible = (text) =>
    p.getByText(text, { exact: false }).first().waitFor();
  const upload = async (name, value) => {
    const waiting = p.waitForEvent("filechooser");
    await click(name);
    await (
      await waiting
    ).setFiles({
      name: "exchange.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(value)),
    });
  };
  const download = async (control) => {
    const waiting = p.waitForEvent("download", { timeout: 7000 });
    await control.click();
    return JSON.parse(await readFile(await (await waiting).path(), "utf8"));
  };
  const preview = async () => {
    await click("预览整轮");
    await button("确认并执行").waitFor();
    assert.ok(await button("确认并执行").isEnabled());
    return plans.at(-1);
  };
  const configure = async (project, port, single, materials = "") => {
    if (single) await click("步骤环境");
    else await p.locator(".ps-env").click();
    await p.getByLabel("PinK 程序").fill(join(dir, "PinK.exe"));
    await p.getByLabel("测试工程").fill(project);
    await p.getByLabel("调试端口").fill(String(port));
    await p.getByLabel("构建材料清单").fill(materials);
    await click("保存环境");
  };
  await visible("Creator 测试");
  t.after(() => assert.deepEqual(errors, []));
  return {
    ...ctx,
    p,
    visible,
    configure,
    click,
    button,
    preview,
    upload,
    download,
  };
}

test(
  "PinK step bindings · independent projects, frozen preview and local replay",
  { timeout: 60000 },
  async (t) => {
    const {
      p,
      dir,
      visible,
      configure,
      click,
      button,
      preview,
      upload,
      download,
      inputs,
    } = await bindingFixture(t);
    const hashes = new Map();
    const alpha = join(dir, "工程甲"),
      beta = join(dir, "工程乙");
    for (const [project, y] of [
      [alpha, 10],
      [beta, 27],
    ]) {
      await cp(join(dir, "Sample QA"), project, { recursive: true });
      const file = join(project, "assets/selfcheck.scene");
      const scene = JSON.parse(await readFile(file, "utf8"));
      Object.assign(scene.find((n) => n._name === "Main Camera")._lpos, {
        y,
        z: 83,
      });
      await writeFile(file, JSON.stringify(scene));
      hashes.set(
        project,
        createHash("sha256")
          .update(await readFile(file))
          .digest("hex"),
      );
    }
    for (const file of [
      "duplicate-name-selection.scene",
      "duplicate-name-selection.scene.meta",
    ])
      await cp(
        join(
          root,
          "../plugins/pink-editor/cases/duplicate-name-selection/fixtures",
          file,
        ),
        join(alpha, "assets", file),
      );
    if (process.env.PINK_UI_PROOF) {
      for (const [name, project] of [
        ["alpha", alpha],
        ["beta", beta],
      ])
        await cp(project, join(process.env.PINK_UI_PROOF, name), {
          recursive: true,
        });
    }
    await click("PinK 编辑器");
    const selection = p.getByRole("checkbox", { name: /层级选区与属性同步/ });
    const pair = p.getByRole("checkbox", { name: /同名节点切换与位置归属/ });
    assert.ok(!(await selection.isChecked()) && !(await pair.isChecked()));
    await configure(alpha, 9341, true);
    await pair.check();
    await historyView(p, "new-case");
    const pairPlan = await preview();
    assert.equal(
      pairPlan.steps[0].request.collection.cases[0].caseId,
      "editor.duplicate-name-selection",
    );
    assert.equal(
      pairPlan.steps[0].preview.expectedItems[0].verification.checks.length,
      9,
    );
    await historyView(p, "new-case-plan");
    await click("返回调整");
    await pair.uncheck();
    await selection.check();
    await click("加入测试集合");
    assert.equal(await p.locator(".ps-add").count(), 2);
    assert.ok((await selection.isChecked()) && !(await pair.isChecked()));
    await click("复制步骤");
    const original = await preview();
    const [a, b] = original.input.suite.steps.map((s) => s.stepId);
    assert.notEqual(a, b);
    for (const id of [a, b])
      assert.equal(original.input.stepEnvironments[id].projectPath, alpha);
    await click("返回调整");
    await configure(beta, 9342, true);
    const check = async (ids) => {
      const plan = await preview();
      assert.deepEqual(
        plan.input.suite.steps.map((s) => s.stepId),
        ids,
      );
      for (const [index, id] of ids.entries()) {
        const { request, preview } = plan.steps[index];
        const project = id === a ? alpha : beta;
        assert.equal(request.target.projectPath, project);
        assert.equal(request.target.port, id === a ? 9341 : 9342);
        assert.equal(
          preview.expectedItems[0].verification.checks.find(
            (c) => c.id === "step-2.position-y",
          ).expected,
          id === a ? 10 : 27,
        );
        const hash = preview.materials.find(
          (m) => m.id === "assets/selfcheck.scene",
        ).sha256;
        assert.equal(hash, hashes.get(project));
        const step = p.locator(".ps-plan-step").nth(index);
        assert.ok(
          (await step.locator(".ps-target").innerText()).includes(project),
        );
        assert.ok((await step.textContent()).includes(hash));
      }
      if (process.env.PINK_UI_PROOF)
        await writeFile(
          join(
            process.env.PINK_UI_PROOF,
            "order-" + (ids[0] === a ? "ab" : "ba") + ".json",
          ),
          JSON.stringify(plan, null, 2),
        );
    };
    await check([a, b]);
    await click("返回调整");
    const follow = p.getByLabel("续接上一步实例");
    await follow.check();
    await click("预览整轮");
    await visible("无法续接");
    const failure = p.locator(".ps-feedback");
    assert.match(await failure.innerText(), /第 2 步.*无法续接第 1 步/);
    const reason = await failure.getAttribute("title");
    assert.ok(reason.includes(b) && reason.includes(a));
    assert.equal(await button("确认并执行").count(), 0);
    await historyView(p, "cross-project-rejected");
    await follow.uncheck();
    await click("上移");
    await check([b, a]);
    await historyView(p, "reordered");
    await click("返回调整");
    await click("保存集合");
    await click("保存修订 1");
    await visible("已保存「");
    await p.reload();
    await click("测试集合");
    await check([b, a]);
    await click("返回调整");
    const portable = suiteSchema.parse(await download(button("导出集合")));
    assert.ok(!JSON.stringify(portable).includes(dir));
    await click("新建集合");
    await click("打开集合");
    await p.locator("dialog .ps-open").click();
    await check([b, a]);
    // Only the isolated page handles this click. The report is synthetic.
    await click("确认并执行");
    await button("停止整轮").waitFor();
    await p.evaluate(() => window.finishOffline());
    await button("创建复验").waitFor();
    assert.ok(
      (
        await p.locator(".ps-plan-step .ps-target").first().innerText()
      ).includes(beta),
    );
    const repeat = async () => {
      await click("创建复验");
      await p.locator("dialog .ps-choice input").first().check();
      await click("生成复验草稿（1 步）");
    };
    await repeat();
    await visible("复验草稿");
    assert.equal((await preview()).steps[0].request.target.projectPath, beta);
    assert.deepEqual(Object.keys(inputs.at(-1).stepEnvironments), [b]);
    assert.ok(inputs.at(-1).repeatOf);
    await click("返回调整");
    await configure(alpha, 9341, true);
    await preview();
    await visible("本机绑定变化");
    await click("返回调整");
    await click("返回主草稿");
    await click("移除步骤");
    const remaining = await preview();
    assert.deepEqual(Object.keys(remaining.input.stepEnvironments), [a]);
    await click("返回调整");
    await upload("导入集合", portable);
    await click("替换草稿");
    await visible("使用默认环境");
    await click("预览整轮");
    await p.getByLabel("测试工程").waitFor();
    assert.equal(await p.getByLabel("测试工程").inputValue(), "");
    await click("取消");
    await configure(alpha, 9341, false, join(alpha, "build.json"));
    assert.equal((await preview()).input.stepEnvironments, undefined);
    await click("返回调整");
    await configure(beta, 9342, true);
    const mixed = await preview();
    assert.equal(mixed.input.stepEnvironments[b].materialsPath, undefined);
    assert.equal(
      mixed.input.environment.materialsPath,
      join(alpha, "build.json"),
    );
    assert.deepEqual(
      mixed.steps.map((s) => s.request.target.projectPath),
      [beta, alpha],
    );
    await p.evaluate(() => {
      const run = window.qa.previewSuite;
      window.qa.previewSuite = async (input) => {
        const result = await run(input);
        window.qa.previewSuite = run;
        delete result.input.stepEnvironments;
        return result;
      };
    });
    await click("返回调整");
    await click("预览整轮");
    await visible("预览与草稿不一致");
    assert.equal(await button("确认并执行").count(), 0);
    await click("PinK 运行记录");
    await repeat();
    await click("替换复验草稿");
    await visible("需重新绑定");
    await click("预览整轮");
    assert.equal(await p.getByLabel("测试工程").inputValue(), "");
    await click("改用默认环境");
    assert.equal((await preview()).input.stepEnvironments, undefined);
    assert.equal(await p.evaluate(() => window.starts.length), 1);
  },
);

test(
  "PinK step bindings · v1, stable branching, single-case exchange and isolated differences",
  { timeout: 60000 },
  async (t) => {
    const {
      p,
      dir,
      click,
      button,
      visible,
      upload,
      download,
      preview,
      configure,
    } = await bindingFixture(t);
    const project = join(dir, "Sample QA");
    const saved = () =>
      p.evaluate(
        async () => (await window.stateOffline()).automationCollections,
      );
    const library = () =>
      p.getByRole("button", { name: /^稳定用例库/ }).click();
    const file = (title, n) =>
      download(button("导出单条用例 " + title + " 修订 " + n));
    const old = await load("pink-editor-only");
    const sample = await load("pink-suite");
    await seedEditorDraft(p, old);
    await p.reload();
    await click("PinK 编辑器");
    await visible("场景与节点准备");
    assert.deepEqual(await download(button("导出集合")), old);
    await configure(project, 9350, false);
    await click("测试集合");
    await click("添加PinK 编辑器步骤");
    await visible("同名节点切换与位置归属");
    assert.equal(await p.locator(".ps-case input:checked").count(), 0);
    await click("移除步骤");
    await upload("导入集合", sample);
    await visible("场景与节点准备");
    const initial = await preview();
    assert.deepEqual(initial.input.suite, sample);
    assert.equal(initial.input.stepEnvironments, undefined);
    assert.equal(initial.steps[1].preview.plannedSubmissions, 1);
    assert.equal(initial.steps[1].request.suite.followStepId, "editor");
    await click("确认并执行");
    await button("停止整轮").waitFor();
    await p.evaluate(() => window.finishOffline());
    await button("创建复验").waitFor();
    // A step originally on the default now has its own local target.
    await click("测试集合");
    await configure(project, 9351, true);
    await click("PinK 运行记录");
    await click("创建复验");
    await p.locator("dialog .ps-choice input").first().check();
    await click("生成复验草稿（1 步）");
    assert.equal((await preview()).steps[0].request.target.port, 9351);
    await visible("本机绑定变化");
    await click("返回调整");
    await click("步骤环境");
    await click("改用默认环境");
    await library();
    await click("另存为稳定用例");
    await click("变更材料要求");
    await click("解除额外要求");
    const repeated = await preview();
    const before = initial.input.suite.steps[0],
      after = repeated.input.suite.steps[0];
    assert.deepEqual(after.collection, before.collection);
    assert.equal(after.source.revision, 1);
    assert.equal(after.materialIds, undefined);
    assert.deepEqual(
      initial.steps[0].preview.materials,
      repeated.steps[0].preview.materials,
    );
    const diff = await p.locator(".ps-plan > .ps-note.warn").innerText();
    assert.match(diff, /稳定用例来源 无 → .+r1/);
    assert.match(diff, /额外材料要求 assets\/selfcheck.scene.* → 无/);
    assert.match(diff, /未选入.*Web Desktop/);
    await historyView(p, "repeat-changes");
    await click("返回调整");
    await library();
    await p.getByLabel("用例名称").fill("独立修改");
    await click("保存为修订 2");
    const [one, two] = await saved();
    assert.equal(two.stable.parentRevision, 1);
    await library();
    await p
      .locator(".ps-library-item .ps-open")
      .filter({ hasText: one.collection.title })
      .click();
    await click("应用到当前步骤");
    await library();
    await click("保存为修订 3");
    const [r1, r2, r3] = await saved();
    assert.deepEqual([r1, r2], [one, two]);
    assert.equal(r3.stable.familyId, one.stable.familyId);
    assert.equal(r3.stable.revision, 3);
    assert.equal(r3.stable.parentRevision, 1);
    assert.deepEqual(r3.target, r1.target);
    assert.notDeepEqual(r3.target, r2.target);
    await library();
    await p.setViewportSize({ width: 960, height: 680 });
    await historyView(p, "stable-branch");
    assert.ok(
      await p
        .locator("dialog .dialog-body")
        .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    );
    const portable = await file(one.collection.title, 1);
    assert.deepEqual(portable.collection.cases[0].parameters, {});
    assert.deepEqual(portable.materialIds, before.materialIds);
    assert.deepEqual(Object.keys(portable).sort(), [
      "collection",
      "kind",
      "materialIds",
      "schemaVersion",
    ]);
    const loadCase = (value) => upload("导入单条用例", value);
    await loadCase(portable);
    await visible("当前步骤未改变");
    const imported = (await saved()).at(-1);
    assert.equal(imported.stable.revision, 1);
    assert.notEqual(imported.stable.familyId, one.stable.familyId);
    assert.notEqual(imported.collection.id, one.collection.id);
    assert.notEqual(
      imported.collection.cases[0].instanceId,
      one.collection.cases[0].instanceId,
    );
    assert.deepEqual(imported.target.materialIds, before.materialIds);
    assert.deepEqual(imported.collection.cases[0].parameters, {});
    const reject = async (raw, reason) => {
      const original = await saved();
      await loadCase(raw);
      await p
        .locator("dialog [role=alert]")
        .filter({ hasText: reason })
        .waitFor();
      assert.deepEqual(await saved(), original);
    };
    await reject(
      {
        ...portable,
        followStepId: "editor",
        requires: ["editor"],
        confirmation: {},
      },
      "单条用例文件",
    );
    for (const [key, value, issue] of [
      ["caseId", "missing", "缺少用例"],
      ["caseRevision", "999", "修订不对应"],
      ["parameters", { middleExpectedY: "999" }, "参数与当前用例定义不符"],
      ["parameters", { path: "C:\\QA\\case.json" }, "本机路径"],
    ]) {
      const invalid = structuredClone(portable);
      invalid.collection.cases[0][key] = value;
      await reject(invalid, issue);
    }
    await reject(
      { ...portable, collection: { ...portable.collection, revision: "999" } },
      "链路修订不一致",
    );
    for (const path of [
      "/tmp/local.json",
      "\\QA\\sample",
      "file:/Users/qa/sample",
      "file:C:/QA/sample",
    ])
      await reject({ ...portable, materialIds: [path] }, "本机路径");
    await click("关闭弹窗");
    assert.equal(
      (await download(button("导出集合"))).steps[0].source.revision,
      3,
    );
    await click("返回主草稿");
    await click("步骤环境");
    await click("改用默认环境");
    assert.deepEqual(await download(button("导出集合")), sample);
    await p.locator(".ps-sidebar .ps-item").nth(1).click();
    await library();
    assert.equal(await p.locator("dialog .ps-library-item").count(), 0);
    await reject(portable, "对应业务");
    await click("另存为稳定用例");
    await library();
    const web = await file(sample.steps[1].collection.title, 1);
    assert.deepEqual(web.options, sample.steps[1].options);
    assert.equal(web.collection.groups[0].members[0].parameters.value, false);
    assert.ok(
      !(
        "stepId" in web ||
        "followStepId" in web ||
        "requires" in web ||
        "source" in web
      ),
    );
    assert.ok(!JSON.stringify(web).includes(dir));
    const other = structuredClone(web);
    other.collection.id = one.collection.id;
    other.options.mode = "configuration";
    await loadCase(other);
    await visible("当前步骤未改变");
    const build = (await saved()).at(-1);
    assert.equal(build.target.options.mode, "configuration");
    assert.deepEqual(build.target.options.platforms, ["web-desktop"]);
    assert.notEqual(build.collection.id, one.collection.id);
    assert.notEqual(
      build.collection.groups[0].groupId,
      web.collection.groups[0].groupId,
    );
    assert.equal(build.collection.groups[0].members[0].parameters.value, false);
    assert.deepEqual((await saved()).slice(0, 3), [one, two, r3]);
    const refs = structuredClone(web);
    refs.collection.title = "材料和场景";
    const members = refs.collection.groups[0].members;
    members[0].caseId = "field.buildPath";
    members[0].parameters.value = { $material: "buildOutput" };
    members[1].caseId = "field.startScene";
    members[1].parameters.value = { $scene: "primary" };
    await loadCase(refs);
    await visible("已导入「材料和场景」");
    const exchanged = await file(refs.collection.title, 1);
    assert.deepEqual(
      exchanged.collection.groups[0].members.map((m) => m.parameters),
      members.map((m) => m.parameters),
    );
    await reject(
      { ...web, options: { ...web.options, platforms: ["missing"] } },
      "支持的平台",
    );
    await p.locator("dialog .ps-open").filter({ hasText: "导入 1" }).click();
    await click("应用到当前步骤");
    const applied = await preview();
    assert.equal(applied.steps[1].preview.plannedSubmissions, 0);
    assert.equal(applied.steps[1].request.suite.followStepId, "editor");
    assert.equal(await p.evaluate(() => window.starts.length), 1);
  },
);

test(
  "PinK build references · apply and revise in both workspaces",
  { timeout: 30000 },
  async (t) => {
    const { p, click, button, visible, upload, download } =
      await bindingFixture(t);
    const { collection, options } = (await load("pink-web-only")).steps[0];
    collection.title = "引用回显";
    const { members } = collection.groups[0];
    const ref = (key, value) => ({
      instanceId: key,
      caseId: "field." + key,
      caseRevision: members[0].caseRevision,
      parameters: { value },
    });
    members.push(
      ref("buildPath", { $material: "buildOutput" }),
      ref("startScene", { $scene: "primary" }),
      ref("scenes", [
        { $scene: "secondary" },
        "plain",
        { $material: "sceneInput" },
      ]),
      ref("name", "buildOutput"),
    );
    const field = (key) =>
      p.locator(".ps-field").filter({ has: p.getByText(key, { exact: true }) });
    const library = () =>
      p.getByRole("button", { name: /^稳定用例库/ }).click();
    const file = (n) => button("导出单条用例 引用回显 修订 " + n);
    const applyFirst = async () => {
      await p
        .locator("dialog .ps-library-item")
        .filter({ has: file(1) })
        .locator(".ps-open")
        .click();
      await click("应用到当前步骤");
      await p.getByRole("checkbox", { name: "只看已选" }).check();
    };
    const read = async (name) => {
      await field("buildPath").scrollIntoViewIfNeeded();
      await historyView(p, name);
      const material = field("buildPath").getByRole("textbox");
      const scene = field("startScene").getByRole("textbox");
      assert.deepEqual(
        [await material.inputValue(), await scene.inputValue()],
        ["buildOutput", "primary"],
      );
      assert.match(
        await field("buildPath").innerText(),
        /材料引用.*\$material/,
      );
      assert.match(await field("startScene").innerText(), /场景引用.*\$scene/);
      await field("startScene").scrollIntoViewIfNeeded();
      await historyView(p, name + "-scene");
      const list = field("scenes").getByRole("textbox");
      assert.deepEqual(
        await list.evaluateAll((nodes) => nodes.map((n) => n.value)),
        ["secondary", "plain", "sceneInput"],
      );
      assert.equal(
        await field("name").getByRole("textbox").inputValue(),
        "buildOutput",
      );
      assert.doesNotMatch(await field("name").innerText(), /引用/);
    };
    const values = (c) =>
      Object.fromEntries(
        c.groups[0].members.map((m) => [m.caseId, m.parameters.value]),
      );
    const revise = async (n, text) => {
      await field("name").getByRole("textbox").fill(text);
      await library();
      await click("保存为修订 " + n);
      await library();
      const result = await download(file(n));
      assert.deepEqual(result.options, options);
      assert.deepEqual(values(result.collection), {
        ...values(collection),
        "field.name": text,
      });
      assert.deepEqual(
        values((await download(file(1))).collection),
        values(collection),
      );
      await click("关闭弹窗");
      return result;
    };
    await click("PinK 构建");
    await library();
    await upload("导入单条用例", {
      kind: "pink-stable-case",
      schemaVersion: 1,
      collection,
      options,
    });
    await visible("已导入「引用回显」");
    await applyFirst();
    await read("references-standalone");
    const independent = await revise(2, "独立配置");
    await click("加入测试集合");
    await library();
    await applyFirst();
    await p.setViewportSize({ width: 960, height: 680 });
    await read("references-suite");
    const combined = await revise(3, "组合配置");
    const scene = field("startScene").getByRole("textbox");
    await scene.fill("");
    await scene.fill("secondary");
    await click("PinK 构建");
    const suite = async () => (await download(button("导出集合"))).steps[0];
    assert.deepEqual(
      values((await suite()).collection),
      values(independent.collection),
    );
    await click("测试集合");
    const edited = await suite();
    assert.deepEqual(values(edited.collection), {
      ...values(collection),
      "field.name": "组合配置",
      "field.startScene": { $scene: "secondary" },
    });
    assert.equal(edited.source.revision, 3);
    assert.equal(await p.evaluate(() => window.starts.length), 0);
    if (process.env.PINK_UI_PROOF)
      await writeFile(
        join(process.env.PINK_UI_PROOF, "reference-values.json"),
        JSON.stringify({ collection, independent, combined, edited }, null, 2),
      );
  },
);

async function previewHistoryEditor(p) {
  const click = (name) => p.getByRole("button", { name, exact: true }).click();
  await click("PinK 编辑器");
  await p.getByRole("checkbox", { name: /层级选区与属性同步/ }).check();
  await p.locator(".ps-env").click();
  await click("选择程序");
  await p.getByLabel("测试工程").fill("/QA/Sample QA");
  await p.getByLabel("预期 PinK 版本").fill("0.0.2.4");
  await click("保存环境");
  await click("预览整轮");
}

async function repeatHistoryStep(p) {
  const button = (name) => p.getByRole("button", { name, exact: true });
  await button("创建复验").click();
  await p.locator("dialog .ps-choice input").check();
  await button("生成复验草稿（1 步）").click();
}

async function holdRefreshWhileReplacing(p) {
  const button = (name) => p.getByRole("button", { name, exact: true });
  await button("创建复验").waitFor();
  await p.evaluate(() => {
    const read = window.qa.listSuiteHistory;
    window.qa.listSuiteHistory = () =>
      new Promise((resolve) => {
        window.finishRefresh = () => {
          delete window.finishRefresh;
          window.qa.listSuiteHistory = read;
          resolve(read());
        };
      });
  });
  await button("刷新记录").click();
  await p.waitForFunction(() => !!window.finishRefresh);
  await repeatHistoryStep(p);
  await button("替换复验草稿").waitFor();
}

test("PinK history · valid and unreadable files, refresh and legacy lists", async (t) => {
  const { host, dir, page: p, errors } = await fixture(t);
  const { SuiteRecords } =
    await import("../src/main/plugin-host/suite-record.ts");
  const { automationHandlers } =
    await import("../src/main/plugin-host/bridge.ts");
  const button = (name) => p.getByRole("button", { name, exact: true });
  const records = p.locator(".ps-sidebar .ps-item");
  const warning = p.getByRole("region", { name: "异常记录" });
  const runId = crypto.randomUUID();
  const dataDirectory = join(dir, "archive");
  const folder = join(dataDirectory, ".suite-runs");
  const plan = await host.suites.preview({
    requestId: runId,
    draftId: "fixture",
    inputRev: 1,
    suite: await load("pink-editor-only"),
    environment: {
      executable: join(dir, "PinK.exe"),
      projectPath: join(dir, "Sample QA"),
      port: 9222,
      version: "0.0.2.4",
    },
  });
  // Publish only a synthetic stopped record, never a host start.
  await new SuiteRecords(folder).save({
    plan,
    startedAt: "2026-12-29T02:00:00Z",
    finishedAt: "2026-12-29T02:00:01Z",
    stopRequested: true,
    steps: [
      {
        stepId: plan.input.suite.steps[0].stepId,
        state: "not-run",
        reason: "派发前已停止",
      },
    ],
  });
  const reader = new PluginHost({
    pluginsDirectory: join(dir, "no-plugins"),
    dataDirectory,
    outputDirectory: join(dir, "unused"),
    nodePath: process.execPath,
  });
  t.after(() => reader.shutdown());
  const api = automationHandlers(() => reader);
  let denied = false;
  await p.exposeFunction("historyOffline", () => {
    if (denied) throw Error("无法读取记录目录");
    return api.listSuiteHistory();
  });
  await p.evaluate(
    (report) => {
      localStorage.noPlugins = localStorage.withHistory = "1";
      // Keep a readable detail in the fixture, even when a later list excludes it.
      localStorage.fixtureRuns = JSON.stringify({ [report.runId]: report });
    },
    await api.suiteDetail(runId),
  );
  const reopen = async () => {
    await p.reload();
    await button("PinK 运行记录").click();
  };
  await reopen();
  await button("创建复验").waitFor();
  assert.equal(await warning.count(), 0);
  assert.equal(await records.count(), 1);
  await historyView(p, "history-clean");

  const good = join(folder, runId + ".json");
  const bytes = await readFile(good);
  const bad = crypto.randomUUID() + ".json";
  await writeFile(join(folder, bad), "{");
  const { issues } = await api.listSuiteHistory();
  assert.equal(issues.length, 1);
  await reopen();
  await warning.getByText(bad, { exact: true }).waitFor();
  await warning.getByText(issues[0].reason, { exact: true }).waitFor();
  assert.match(await warning.innerText(), /原件未改动.*勿重复提交/);
  assert.equal(await warning.getByRole("button").count(), 0);
  await p.locator(".ps-overview").getByText("派发前已停止").waitFor();
  assert.equal(await records.count(), 1);
  assert.equal(await button("停止整轮").count(), 0);
  await button("创建复验").waitFor();
  await historyView(p, "history-mixed");
  await p.setViewportSize({ width: 960, height: 680 });
  await historyView(p, "history-compact");
  assert.deepEqual(await readFile(good), bytes);
  assert.equal(await readFile(join(folder, bad), "utf8"), "{");
  assert.deepEqual(await p.evaluate(() => [...new Set(window.lookups)]), [
    runId,
  ]);

  // The old bridge exposes only normal rows. Never fall back to it on error.
  await p.evaluate(() => delete window.qa.listSuiteHistory);
  await button("刷新记录").click();
  await warning.waitFor({ state: "detached" });
  assert.equal(await records.count(), 1);
  await button("创建复验").click();
  await button("取消").click();
  denied = true;
  await reopen();
  await p
    .locator(".ps-sidebar [role=alert]")
    .filter({ hasText: "无法读取记录目录" })
    .waitFor();
  assert.equal(await records.count(), 0);
  assert.equal(await p.getByText("暂无运行记录").count(), 0);
  assert.equal(await button("创建复验").count(), 0);
  denied = false;
  await button("刷新记录").click();
  await button("创建复验").waitFor();

  const title = p.getByLabel("集合名称");
  await repeatHistoryStep(p);
  await title.fill("旧草稿");
  await button("PinK 运行记录").click();
  await repeatHistoryStep(p);
  await button("替换复验草稿").click();
  assert.equal(await title.inputValue(), plan.input.suite.title + " · 复验");
  await title.fill("保留这份草稿");
  await button("PinK 运行记录").click();
  await holdRefreshWhileReplacing(p);
  // A failed directory refresh keeps the last view but retires both dialogs.
  denied = true;
  await p.evaluate(() => window.finishRefresh());
  await p
    .locator(".ps-sidebar [role=alert]")
    .filter({ hasText: "下方保留上次读取的结果" })
    .waitFor();
  await historyView(p, "history-directory-unavailable");
  assert.equal(await p.locator("dialog[open]").count(), 0);
  assert.equal(await button("创建复验").count(), 0);
  assert.equal(await records.count(), 1);
  await p.locator(".ps-overview").getByText("派发前已停止").waitFor();

  // The same run must be checked again. Do not resurrect a previous choice.
  const reads = await p.evaluate(() => window.lookups.length);
  denied = false;
  await button("刷新记录").click();
  await p.locator(".ps-sidebar [role=alert]").waitFor({ state: "detached" });
  await button("创建复验").waitFor();
  assert.deepEqual(await p.evaluate((n) => window.lookups.slice(n), reads), [
    runId,
  ]);
  assert.equal(await p.locator("dialog[open]").count(), 0);
  await historyView(p, "history-directory-recovered");
  await button("测试集合").click();
  await button("复验草稿").click();
  assert.equal(await title.inputValue(), "保留这份草稿");
  await button("PinK 运行记录").click();
  await holdRefreshWhileReplacing(p);
  await writeFile(good, "{");
  await p.evaluate(() => window.finishRefresh());
  await p.locator("dialog[open]").first().waitFor({ state: "detached" });
  await warning.getByText(runId + ".json", { exact: true }).waitFor();
  assert.equal(await records.count(), 0);
  assert.equal(await p.getByText("暂无运行记录").count(), 0);
  assert.equal(await p.locator(".ps-live,.ps-plan").count(), 0);
  assert.equal(await button("创建复验").count(), 0);
  assert.deepEqual(await p.evaluate(() => [window.starts, window.stops]), [
    [],
    [],
  ]);
  await historyView(p, "history-unreadable");
  await button("测试集合").click();
  await button("复验草稿").click();
  assert.equal(await title.inputValue(), "保留这份草稿");
  assert.deepEqual(errors, []);
});

test("PinK history · a same-window report loses its file, a failed write retains its diagnosis", async (t) => {
  const { page: p, errors } = await fixture(t);
  const button = (name) => p.getByRole("button", { name, exact: true });
  const click = (name) => button(name).click();
  await p.evaluate(() => {
    window.qa.listSuiteHistory = async () =>
      window.showRows
        ? { rows: await window.qa.listSuiteRuns(), issues: [] }
        : {
            rows: [],
            issues: [
              { fileName: "other.json", reason: "文件名或记录格式无效" },
            ],
          };
  });
  await previewHistoryEditor(p);
  await click("确认并执行");
  await button("停止整轮").waitFor();
  await p.evaluate(() => window.finishOffline());
  // An unrelated bad file cannot hide the just-finished, verified report.
  await p.getByText(/本轮未列入可读记录/).waitFor();
  await p.getByText("other.json", { exact: true }).waitFor();
  await p.locator(".ps-overview").getByText("原判通过").waitFor();
  assert.equal(await button("创建复验").count(), 0);
  await p.evaluate(() => (window.showRows = true));
  await click("刷新记录");
  await repeatHistoryStep(p);
  const title = p.getByLabel("集合名称");
  await title.fill("上次复验");
  await click("PinK 运行记录");
  await holdRefreshWhileReplacing(p);
  await p.evaluate(() => {
    localStorage.fixtureRuns = "{}";
    window.finishRefresh();
  });
  await p.getByText("未找到原轮", { exact: true }).waitFor();
  assert.equal(
    await p
      .locator("dialog[open], .ps-item, .ps-history-issues, .ps-plan")
      .count(),
    0,
  );
  assert.equal(await button("创建复验").count(), 0);
  await click("测试集合");
  await click("复验草稿");
  assert.equal(await title.inputValue(), "上次复验");

  // The host can still return its in-memory terminal diagnostic when no
  // readable archive exists. A later, mismatched detail must not replace it.
  await p.evaluate(() => {
    window.showRows = false;
    window.diagnosticReads = 0;
    const read = window.qa.suiteDetail;
    window.qa.suiteDetail = async (id) => {
      if (window.showRows && ++window.diagnosticReads > 3)
        throw Error("不应重复认领已收到终报诊断的旧行");
      const report = await read(id);
      if (window.mismatch) report.plan.confirmation.digest = "f".repeat(64);
      return {
        ...report,
        steps: report.steps.map((s) => ({ ...s, state: "unknown" })),
        finishedAt: new Date().toISOString(),
        outcome: "unknown",
        canStop: false,
        canRepeat: false,
        repeatBlockedReason: "原轮记录异常，收尾待核对",
        error: "整轮终报写入失败，请核对原任务：离线样本",
      };
    };
  });
  await click("PinK 编辑器");
  await click("预览整轮");
  await click("确认并执行");
  await p.getByText("other.json", { exact: true }).waitFor();
  await p.getByText(/只读 · 原轮记录异常/).waitFor();
  await p
    .locator(".ps-plan")
    .getByText(/整轮终报写入失败/)
    .waitFor();
  assert.equal(await button("停止整轮").count(), 0);
  assert.equal(await button("创建复验").count(), 0);
  await historyView(p, "history-write-error");
  // The archive's last successful write may also be a valid unfinished row.
  await p.evaluate(() => (window.showRows = true));
  await click("刷新记录");
  await p.locator(".ps-sidebar .ps-item").waitFor();
  await p.getByText(/只读 · 原轮记录异常/).waitFor();
  assert.equal(await p.evaluate(() => window.diagnosticReads), 1);
  assert.equal(await p.locator(".ps-live").count(), 0);
  assert.equal(await button("创建复验").count(), 0);
  await p.evaluate(() => {
    window.showRows = false;
    window.mismatch = true;
  });
  await click("刷新记录");
  await p.getByText(/轮次身份或步骤与确认计划不一致/).waitFor();
  assert.equal(await p.locator(".ps-plan").count(), 0);
  await p.evaluate(() => (window.mismatch = false));
  await click("刷新记录");
  await p.getByText(/只读 · 原轮记录异常/).waitFor();
  assert.equal(await p.evaluate(() => window.starts.length), 2);
  assert.deepEqual(errors, []);
});

test("PinK history · pending lookup and active stop stay with the original request", async (t) => {
  const { page: p, errors } = await fixture(t);
  const button = (name) => p.getByRole("button", { name, exact: true });
  const click = (name) => button(name).click();
  await previewHistoryEditor(p);
  await p.evaluate(
    () => (localStorage.hideReceipt = localStorage.withHistory = "1"),
  );
  await click("确认并执行");
  await button("核对原请求").waitFor();
  const original = await p.evaluate(() => window.starts[0]);
  const other = crypto.randomUUID() + ".json";
  const history = {
    rows: [],
    issues: [original + ".json", other].map((fileName) => ({
      fileName,
      reason: "整轮记录校验不一致",
    })),
  };
  await p.exposeFunction("historyOffline", () => history);
  await p.reload();
  await click("PinK 运行记录");
  await p.getByText(other, { exact: true }).waitFor();
  await p.getByText(/原请求待核对，未重新发起/).waitFor();
  assert.equal(await button("停止整轮").count(), 0);
  assert.equal(await button("创建复验").count(), 0);
  await historyView(p, "history-pending");
  await click("测试集合");
  await p.locator(".ps-add").first().waitFor();
  assert.equal(await p.locator(".ps-add").count(), 2);
  await p
    .getByRole("navigation", { name: "业务工作区" })
    .getByRole("button", { name: "PinK 编辑器", exact: true })
    .click();
  await click("预览整轮");
  await button("确认并执行").waitFor();
  await p.getByText("等待当前轮次结束", { exact: true }).waitFor();
  assert.ok(await button("确认并执行").isDisabled());
  assert.deepEqual(await p.evaluate(() => [...new Set(window.lookups)]), [
    original,
  ]);
  await click("返回调整");

  history.issues.shift();
  history.rows.push({
    runId: original,
    title: "原任务",
    startedAt: "2026-12-29T02:00:00Z",
    stopRequested: false,
  });
  await p.evaluate(() => delete localStorage.hideReceipt);
  await click("核对原请求");
  await button("停止整轮").waitFor();
  await click("PinK 运行记录");
  await p.getByText("原任务", { exact: true }).waitFor();
  await p.getByText(other, { exact: true }).waitFor();
  assert.deepEqual(await p.evaluate(() => window.starts), []);
  // Rediscover the active row on reload, with no new start.
  await p.reload();
  await button("停止整轮").waitFor();
  assert.deepEqual(await p.evaluate(() => [...new Set(window.lookups)]), [
    original,
  ]);
  await click("Creator 构建");
  // The next list read follows the stop receipt.
  Object.assign(history.rows[0], {
    finishedAt: "2026-12-29T02:00:04Z",
    stopRequested: true,
  });
  await click("停止整轮");
  await p.locator(".ps-live").waitFor({ state: "detached" });
  assert.deepEqual(await p.evaluate(() => window.stops), [original]);
  assert.deepEqual(errors, []);
});

test("PinK history · dev bridge distinguishes an old method enum from list failures", async (t) => {
  // Use the actual RPC parser with the pre-history method set. No dev server
  // or service is started. Every request is fulfilled inside this browser.
  const { rpcSchema } = await import("../src/development/http.ts");
  const legacy = rpcSchema.extend({
    method: rpcSchema.shape.method.exclude(["listSuiteHistory"]),
  });
  const missing = legacy.safeParse({ method: "listSuiteHistory", args: [] })
    .error.message;
  const dir = await mkdtemp(join(tmpdir(), "history-web-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { output } = await build({
    root,
    configFile: false,
    cacheDir: dir,
    logLevel: "error",
    define: { "import.meta.env.DEV": "true" },
    build: {
      write: false,
      rolldownOptions: { input: join(root, "src/renderer/browserBridge.ts") },
    },
  });
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PINK_UI_BROWSER,
  });
  t.after(() => browser.close());
  const p = await browser.newPage();
  const calls = [];
  const rows = [
    {
      runId: crypto.randomUUID(),
      title: "旧记录",
      startedAt: "2026-12-29T02:00:00Z",
      stopRequested: false,
    },
  ];
  const modern = {
    rows,
    issues: [{ fileName: "bad.json", reason: "无法读取记录" }],
  };
  let status = 400,
    failure = missing,
    oldFailure;
  await p.route("**/*", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/")
      return route.fulfill({
        contentType: "text/html",
        body: "<!doctype html>",
      });
    if (path === "/__qa_dev__/status")
      return route.fulfill({
        json: { kind: "qa-workbench-web-dev-status", connected: true },
      });
    if (path !== "/__qa_dev__/rpc") return route.abort();
    const { method } = route.request().postDataJSON();
    calls.push(method);
    const error = method === "listSuiteHistory" ? failure : oldFailure;
    if (error) return route.fulfill({ status, json: { ok: false, error } });
    return route.fulfill({
      json: { ok: true, value: method === "listSuiteRuns" ? rows : modern },
    });
  });
  await p.goto("https://history.invalid/");
  await p.addScriptTag({
    type: "module",
    content: output.find((f) => f.isEntry).code,
  });
  await p.waitForFunction(() => !!window.qa);
  await p.evaluate(() => window.qa.bootstrap());
  assert.deepEqual(calls.splice(0), ["plugins"]);
  const read = () =>
    p.evaluate(() => window.qa.listSuiteHistory().catch((e) => e.message));
  assert.deepEqual(await read(), { rows, issues: [] });
  assert.deepEqual(calls.splice(0), ["listSuiteHistory", "listSuiteRuns"]);
  oldFailure = "旧目录也不可读";
  assert.equal(await read(), oldFailure);
  assert.deepEqual(calls.splice(0), ["listSuiteHistory", "listSuiteRuns"]);
  oldFailure = undefined;
  const [issue] = JSON.parse(missing);
  for ([status, failure] of [
    [400, "记录目录读取失败"],
    [400, "未开放该操作"],
    [400, JSON.stringify([{ ...issue, path: ["args"] }])],
    [
      400,
      JSON.stringify([
        { ...issue, values: [...issue.values, "listSuiteHistory"] },
      ]),
    ],
    [503, missing],
  ]) {
    assert.equal(await read(), failure);
    assert.deepEqual(calls.splice(0), ["listSuiteHistory"]);
  }
  failure = undefined;
  assert.deepEqual(await read(), modern);
  assert.deepEqual(calls, ["listSuiteHistory"]);
});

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
  await p.getByRole("checkbox", { name: /层级选区与属性同步/ }).check();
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
