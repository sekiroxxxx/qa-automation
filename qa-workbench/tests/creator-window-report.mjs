// Opt-in, offline. Use a temporary copy of the F736 two-round data directory
// for CREATOR_REPORT_ARCHIVE. Only the simulator below registers live uses.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";
import { build } from "vite";
import { caseTargetFixture } from "../../contracts/automation/tests/fixtures/case-targets.mjs";
import {
  describe,
  definitionFor,
} from "../../plugins/creator-build/plugin/cases.mjs";
import diagnostics from "../../plugins/creator-build/executor/core/evidence/builder-diagnostics.js";
import { collectEvidence } from "../../plugins/creator-build/plugin/diagnostics.mjs";
import { createPlugin } from "../../plugins/creator-build/plugin/index.mjs";
import { sessionActions } from "../../plugins/creator-build/plugin/session-actions.mjs";
import { CreatorSessions } from "../../plugins/creator-build/executor/session.mjs";
import verification from "../../plugins/creator-build/executor/core/evidence/artifact-verification.js";
import output from "../../plugins/creator-build/executor/core/evidence/build-output-path.js";
import { applyVerification } from "../../plugins/creator-build/plugin/results.mjs";
import "./renderer-test-source.mjs";

const { emptyState } = await import("../src/shared/model.ts");
const { PluginHost } = await import("../src/main/plugin-host/index.ts");
const { SessionAccess } =
  await import("../src/main/plugin-host/session-access.ts");
const pluginId = "creator-build";
const root = resolve(import.meta.dirname, "..");
const proof = process.env.CREATOR_REPORT_PROOF;

async function temp(t) {
  const dir = await realpath(
    await mkdtemp(join(tmpdir(), "qa-creator-report-")),
  );
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// Build the actual renderer in memory. The bridge has no product, build,
// filesystem or start commands. Requests never leave the browser fixture.
async function render(t, dir, reports, descriptor, setupAction) {
  const { output } = await build({
    root,
    configFile: false,
    cacheDir: join(dir, "cache"),
    logLevel: "error",
    build: { write: false },
  });
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PINK_UI_BROWSER,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1190, height: 840 },
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  page.setDefaultTimeout(6000);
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
  let active;
  const lookup = (id) =>
    active?.task.id === id ? active : reports.find((r) => r.task.id === id);
  await page.exposeFunction("lookup", lookup);
  await page.exposeFunction("list", () => ({
    tasks: reports.map((r) => lookup(r.task.id).task),
    errors: [],
  }));
  await page.exposeFunction("catalog", () => ({
    plugins: [descriptor],
    hostId: reports[0].host.hostId,
    errors: [],
  }));
  await page.exposeFunction("setup", setupAction);
  await page.addInitScript((state) => {
    window.qa = {
      bootstrap: async () => ({ state, dataPath: "offline" }),
      listTasks: window.list,
      listPendingStarts: async () => [],
      listSuiteRuns: async () => [],
      taskDetail: ({ taskId }) => window.lookup(taskId),
      plugins: window.catalog,
      setupAction: window.setup,
    };
    // A saved current-task route stores task and selected version IDs only.
    const url = new URL(location.href);
    const id = url.searchParams.get("task");
    if (id || url.searchParams.has("work")) {
      const back = {
        kind: "automation-entry",
        automation: {
          view: "round",
          pluginId: "creator-build",
          chainId: "build",
          collectionId: "round",
          studioPage: "work",
        },
      };
      localStorage.setItem(
        "qa.workbench.locations.v1",
        JSON.stringify({
          active: "automatic",
          manual: { kind: "manual-entry" },
          automatic: id
            ? {
                kind: "automation-run",
                pluginId: "creator-build",
                id,
                versionItemId: url.searchParams.get("item") || "",
                back,
              }
            : back,
        }),
      );
    }
  }, emptyState());
  const open = async (detail, item = "") => {
    await page.goto(
      "https://renderer.invalid/index.html?task=" +
        detail.task.id +
        "&item=" +
        item,
    );
    await page.locator(".v4-report").waitFor();
  };
  const button = (name) => page.getByRole("button", { name, exact: true });
  // Enter through the public progress button. A restored route is never a
  // substitute for a live task. The next poll receives the terminal report.
  const current = async (detail, item = "", leaveDuringBuild = false) => {
    const task = structuredClone(detail.task);
    delete task.finishedAt;
    delete task.actualTarget;
    Object.assign(task, {
      lifecycle: "running",
      outcome: "running",
      phase: { id: "executing", label: "离线执行中" },
    });
    active = {
      task,
      reportState: "pending",
      host: {
        ...detail.host,
        issues: [],
        source: "live",
        canControl: true,
        archiveVerified: false,
        archiveReadable: false,
      },
    };
    await page.goto("https://renderer.invalid/index.html?work");
    await button("查看运行进度").click();
    await button("停止后续执行").waitFor();
    if (item) {
      const index = task.requestedTarget.versionItems.findIndex(
        (v) => v.versionItemId === item,
      );
      await page.locator(".build-version-list li > button").nth(index).click();
    }
    if (leaveDuringBuild) {
      await nav("运行记录");
      await button("查看运行进度").waitFor();
      assert.equal(await button("返回本轮报告").count(), 0);
    }
    active = undefined;
    if (leaveDuringBuild) await button("返回本轮报告").waitFor();
    else await page.locator(".v4-report").waitFor();
  };
  const nav = (name) =>
    page
      .getByRole("navigation", { name: "Creator 测试" })
      .getByRole("button", { name, exact: true })
      .click();
  const windowInfo = page.getByRole("region", { name: "本轮版本窗口" });
  const version = (text) =>
    page
      .locator(".build-version-list li > button")
      .filter({ hasText: text })
      .click();
  const shot = async (name) => {
    const overflow = await page
      .locator(
        ".version-window-report,.v4-report,.studio-result-layout,.v4-head",
      )
      .evaluateAll((nodes) =>
        nodes
          .filter((n) => n.scrollWidth > n.clientWidth + 1)
          .map((n) => n.className),
      );
    assert.deepEqual(overflow, []);
    if (!proof) return;
    await mkdir(proof, { recursive: true });
    await page.screenshot({ path: join(proof, name + ".png") });
  };
  return { page, open, current, button, nav, windowInfo, version, shot };
}

test(
  "Creator report · original two rounds, absent reference and history",
  {
    skip: !process.env.CREATOR_REPORT_ARCHIVE,
    timeout: 45000,
  },
  async (t) => {
    const dir = await temp(t);
    for (const tree of ["plugins", "automation"])
      await cp(
        join(process.env.CREATOR_REPORT_ARCHIVE, tree),
        join(dir, tree),
        { recursive: true },
      );
    const host = new PluginHost({
      pluginsDirectory: join(dir, "no-plugins"),
      dataDirectory: join(dir, "plugins"),
      outputDirectory: join(dir, "automation"),
      nodePath: process.execPath,
      compactOnRead: false,
    });
    t.after(() => host.shutdown());
    const reports = [];
    for (const task of (await host.list("archive")).tasks)
      reports.push(await host.detail({ pluginId, taskId: task.id }));
    reports.sort((a, b) => a.task.startedAt.localeCompare(b.task.startedAt));
    assert.equal(reports.length, 2);
    const [one, two] = reports;
    for (const report of reports) assert.ok(report.host.archiveVerified);
    const b = (report) =>
      report.task.actualTarget.versionItems.find(
        (v) => v.actualVersion === "3.8.7",
      );
    assert.equal(b(one).pid, b(two).pid);
    assert.ok(b(one).sessionRef);
    assert.equal(b(two).sessionRef, undefined);
    const descriptor = describe("offline");
    const chain = descriptor.chains[0];
    chain.supportsSessionRefs = true;
    chain.setupActions.push({ id: "querySession" });
    const restarted = new SessionAccess(one.host.hostId);
    const calls = [];
    const { page, open, current, button, nav, windowInfo, version, shot } =
      await render(t, dir, reports, descriptor, (plugin, request, context) => {
        calls.push(request.actionId);
        return restarted.invoke(
          plugin,
          request,
          context,
          () => {
            calls.push("unexpected plugin access");
            throw Error("not registered");
          },
          true,
        );
      });
    await current(two, b(two).versionItemId);
    await windowInfo.getByText(/未取得本轮/).waitFor();
    assert.match(await windowInfo.innerText(), /输入事件.*未发出关闭请求/);
    assert.equal(await button("查询现场").count(), 0);
    assert.match(await page.locator(".v4-report").innerText(), /未覆盖.*md5/);
    await windowInfo.scrollIntoViewIfNeeded();
    await shot("old-r2-no-reference");
    await nav("运行记录");
    await page.locator(".run-row").first().click();
    await page.getByText(/历史回看 · 只读/).waitFor();
    await version("3.8.7");
    await windowInfo.getByText(/只读回看/).waitFor();
    assert.equal(await button("查询现场").count(), 0);
    assert.deepEqual(calls, []);
    await open(one, b(one).versionItemId);
    await windowInfo.getByText(/只读回看/).waitFor();
    assert.deepEqual(calls, []);
    await current(one, b(one).versionItemId);
    await windowInfo.getByText(/未取得实时操作/).waitFor();
    assert.match(await windowInfo.innerText(), /未持有对应现场或请求引用/);
    assert.equal(await button("关闭此窗口").count(), 0);
    assert.deepEqual(calls, ["querySession"]);
    await windowInfo.scrollIntoViewIfNeeded();
    await shot("old-r1-reopened");
  },
);

function sample(dir, id, hostId) {
  const { record } = caseTargetFixture();
  const { task, request, preview } = record;
  task.id = id;
  record.plugin.id =
    task.pluginId =
    request.collection.pluginId =
    preview.pluginId =
      pluginId;
  request.requestId = preview.requestId = task.requestId = randomUUID();
  record.reportState = "final";
  const origin = {
    pluginId,
    taskId: id,
    chainId: "build",
    requestId: task.requestId,
    previewId: preview.id,
  };
  for (const v of task.requestedTarget.versionItems) {
    v.version = v.versionItemId === "A" ? "3.8.8" : "3.8.7";
    v.creatorPath = join(dir, v.version, "Creator");
    v.projectPath = join(dir, "Project-" + v.versionItemId);
    v.launchMode = "direct";
    delete v.dashboardPath;
    Object.assign(
      task.actualTarget.versionItems.find(
        (row) => row.versionItemId === v.versionItemId,
      ),
      { actualVersion: v.version, projectPath: v.projectPath },
    );
  }
  return {
    task,
    record,
    reportState: "final",
    archive: { status: "saved" },
    host: {
      hostId,
      source: "archive",
      issues: [],
      archiveVerified: true,
      archiveReadable: true,
      canControl: false,
      origin,
    },
  };
}

function simulatedWindows() {
  const handles = new Map();
  let closeCalls = 0;
  // Real settlement and host reference checks. Only the editor handle and
  // interaction observations are synthetic. Never open a native process.
  const sessions = new CreatorSessions({
    async dashboard() {
      throw Error("no Dashboard");
    },
    processList: async () => [],
    assertIdle: async () => {},
    inspectPreparationWindow: async (s) => ({
      automationOwned: true,
      humanEditing: s.version === "3.8.7",
      loginPending: false,
      safeToClose: s.version === "3.8.8",
      reasons: s.version === "3.8.7" ? ["input-observed"] : [],
    }),
    direct(input) {
      const { version, projectPath } = input;
      assert.ok(!handles.has(version));
      let state = "connected";
      const handle = {
        version,
        project: projectPath,
        pid: 100 + handles.size,
        status: () => ({
          actualVersion: version,
          projectPath,
          state,
          processState: "running",
          pid: handle.pid,
        }),
        connect() {
          state = "connected";
        },
        checkProcess: () => "running",
        disconnect() {
          state = "disconnected";
          return handle.status();
        },
        close() {
          closeCalls++;
          throw Error("unexpected native close");
        },
      };
      handles.set(version, handle);
      return handle;
    },
  });
  return {
    sessions,
    handles,
    get closeCalls() {
      return closeCalls;
    },
  };
}

test(
  "Creator report · protected instance, late query, lost refusal and changed process",
  { timeout: 45000 },
  async (t) => {
    const dir = await temp(t),
      hostId = randomUUID();
    const calls = [];
    const simulated = simulatedWindows();
    const { sessions, handles } = simulated;
    const actions = sessionActions(sessions, { exclusive: (fn) => fn() });
    const descriptor = describe("offline");
    const chain = descriptor.chains[0];
    chain.supportsSessionRefs = true;
    chain.setupActions.push(...actions.descriptors);
    const access = new SessionAccess(hostId);
    const reports = ["one", "two"].map((id) => sample(dir, id, hostId));
    const targets = reports[0].task.requestedTarget.versionItems.map(
      (target) => ({ targetItemId: target.versionItemId, target }),
    );
    for (const { target, targetItemId } of targets) {
      await mkdir(target.projectPath);
      const requestId = "prepare-" + targetItemId;
      await sessions.lifecycle.run(
        requestId,
        async () => {
          await sessions.acquire(target, "prepare", {
            requestId,
            targetItemId,
          });
          await sessions.release();
        },
        { kind: "prepare" },
      );
    }
    const settled = [];
    for (const { task } of reports) {
      const owner = { taskId: task.id, requestId: task.requestId };
      sessions.registerTaskTargets({ ...owner, targets });
      const admitted = sessions.taskTargetUses(owner);
      for (const { target, targetItemId } of targets) {
        const use = { ...owner, targetItemId };
        const handle = await sessions.acquire(target, task.id, use);
        const retention = await sessions.settleTaskTarget(use);
        sessions.finishTaskTarget(use);
        const row = task.actualTarget.versionItems.find(
          (v) => v.versionItemId === targetItemId,
        );
        Object.assign(row, {
          retention,
          sessionRef: retention.sessionRef,
          cleanupState: "retained",
          sessionState: handle.status().state,
          processState: "running",
          pid: handle.pid,
        });
        if (targetItemId === "B") settled.push(retention);
      }
      task.targetUses = sessions.taskTargetUses(owner);
      access.observe(
        task,
        targets.map((t) => t.targetItemId),
        admitted,
      );
    }
    assert.equal(handles.size, 2);
    assert.equal(
      settled[0].sessionRef.sessionId,
      settled[1].sessionRef.sessionId,
    );
    assert.notEqual(
      settled[0].sessionRef.referenceId,
      settled[1].sessionRef.referenceId,
    );
    assert.ok(!sessions.registry.liveReference(settled[0].sessionRef));
    const gate = Promise.withResolvers(),
      started = Promise.withResolvers();
    let delay = false;
    reports[0].task.title = "旧轮";
    reports[1].task.title = "当前轮";
    const { page, open, current, nav, button, windowInfo, version, shot } =
      await render(
        t,
        dir,
        reports,
        descriptor,
        async (plugin, request, context) => {
          calls.push({
            action: request.actionId,
            input: request.input,
            context,
          });
          const result = await access.invoke(
            plugin,
            request,
            context,
            (r) => actions.perform(r.actionId, r.input),
            true,
          );
          if (delay && request.actionId === "querySession") {
            delay = false;
            started.resolve();
            await gate.promise;
          }
          if (request.actionId === "closeSession") {
            assert.equal(result.items[0].values.status, "blocked");
            throw Error("simulated lost receipt");
          }
          return result;
        },
      );
    await current(reports[0], "B");
    await windowInfo.getByText(/未取得实时操作/).waitFor();
    assert.equal(await button("关闭此窗口").count(), 0);
    await open(reports[0], "B");
    await windowInfo.getByText(/只读回看/).waitFor();
    await nav("运行记录");
    await page.locator(".run-row").first().waitFor();
    assert.equal(await button("返回本轮报告").count(), 0);

    // A did not retain a window. B has a legitimate reference, even though
    // the operator left for history while A was still selected.
    const first = reports[1].task.actualTarget.versionItems.find(
      (v) => v.versionItemId === "A",
    );
    const savedFirst = structuredClone(first);
    delete first.sessionRef;
    delete first.retention;
    first.cleanupState = "closed";
    const beforeBackground = calls.length;
    await current(reports[1], "A", true);
    assert.equal(calls.length, beforeBackground);
    await shot("completed-in-history");
    await button("返回本轮报告").click();
    await button("关闭此窗口").waitFor();
    assert.match(await windowInfo.innerText(), /3.8.7.*Project-B/);
    assert.equal(
      calls.at(-1).input.referenceId,
      settled[1].sessionRef.referenceId,
    );
    await windowInfo.scrollIntoViewIfNeeded();
    await shot("second-only-return");
    await current(reports[1], "A");
    assert.equal(await button("查询现场").count(), 0);
    await nav("运行记录");
    await button("返回本轮报告").click();
    await button("关闭此窗口").waitFor();
    assert.match(await windowInfo.innerText(), /3.8.7.*Project-B/);
    Object.assign(first, savedFirst);
    await current(reports[1], "B");
    await button("关闭此窗口").waitFor();
    assert.match(await windowInfo.innerText(), /3.8.7.*Project-B/);
    assert.match(await windowInfo.innerText(), /输入事件.*未发出关闭请求/);
    assert.equal(calls.at(-1).context.requestId, reports[1].task.requestId);
    assert.equal(
      calls.at(-1).input.referenceId,
      settled[1].sessionRef.referenceId,
    );
    await windowInfo.scrollIntoViewIfNeeded();
    await shot("protected-r2");
    const beforeHistory = calls.length;
    await page.setViewportSize({ width: 960, height: 680 });
    await nav("运行记录");
    await page.locator(".run-row").filter({ hasText: "旧轮" }).click();
    await page.getByText(/历史回看 · 只读/).waitFor();
    await version("3.8.8");
    assert.equal(await button("查询现场").count(), 0);
    assert.equal(calls.length, beforeHistory);
    await shot("compare-history");
    await button("返回本轮报告").click();
    await button("关闭此窗口").waitFor();
    assert.match(await windowInfo.innerText(), /3.8.7.*Project-B/);
    assert.equal(calls.length, beforeHistory + 1);
    assert.equal(
      calls.at(-1).input.referenceId,
      settled[1].sessionRef.referenceId,
    );
    await windowInfo.scrollIntoViewIfNeeded();
    await shot("return-current");
    await page.setViewportSize({ width: 1190, height: 840 });
    delay = true;
    await button("查询现场").click();
    await started.promise;
    await version("3.8.8");
    await button("关闭此窗口").waitFor();
    gate.resolve();
    await page.evaluate(
      () =>
        new Promise((r) =>
          requestAnimationFrame(() => requestAnimationFrame(r)),
        ),
    );
    assert.match(await windowInfo.innerText(), /3.8.8.*Project-A/);
    assert.doesNotMatch(await windowInfo.innerText(), /输入事件/);
    await version("3.8.7");
    await button("关闭此窗口").click();
    await button("核对原操作").waitFor();
    await button("测试集合").click();
    await button("Creator 构建").click();
    await button("核对原操作").waitFor();
    await nav("运行记录");
    await button("返回本轮报告").click();
    await windowInfo.getByText(/关闭前检查未通过/).waitFor();
    await shot("protected-refusal");
    const attempts = calls.filter((c) => c.action === "closeSession");
    assert.equal(attempts.length, 1);
    assert.equal(
      attempts[0].input.referenceId,
      settled[1].sessionRef.referenceId,
    );
    assert.equal(calls.at(-1).action, "queryOperation");
    assert.equal(calls.at(-1).input.operationId, attempts[0].input.requestId);
    assert.equal(simulated.closeCalls, 0);
    await nav("测试工作区");
    handles.get("3.8.7").pid += 100;
    await button("返回本轮报告").click();
    await windowInfo.getByText(/仅可解除本次绑定/).waitFor();
    assert.equal(await button("关闭此窗口").count(), 0);
    assert.equal(await button("重新接入").count(), 0);
    await page.setViewportSize({ width: 960, height: 680 });
    await windowInfo.scrollIntoViewIfNeeded();
    await shot("identity-changed");
    reports[1].host.archiveVerified = false;
    await current(reports[1], "A");
    await button("关闭此窗口").waitFor();
    await page.evaluate(() => {
      window.qa.taskDetail = async () => {
        throw Error("临时读取失败");
      };
    });
    await button("重新核对").click();
    await windowInfo.getByText(/归属待核对/).waitFor();
    assert.doesNotMatch(await windowInfo.innerText(), /未取得本轮/);
    assert.equal(await button("关闭此窗口").count(), 0);
    await windowInfo.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await shot("detail-error");
    reports[1].host.archiveVerified = true;
    chain.supportsSessionRefs = false;
    await current(reports[1], "A");
    await windowInfo.getByText(/未提供窗口查询能力/).waitFor();
    assert.equal(await button("查询现场").count(), 0);
    if (proof)
      await writeFile(
        join(proof, "session-calls.json"),
        JSON.stringify(
          { settled, calls, closeCalls: simulated.closeCalls },
          null,
          2,
        ),
      );
  },
);

// The V4 direct starter has a single draft binding, even after preparing
// the version. Use the real request, admission, settlement and host checks.
// Only the editor and Builder interactions are simulated.
test(
  "Creator report · direct starter preserves one confirmed binding",
  { timeout: 45000 },
  async (t) => {
    const { advanceDraft, effectiveInput } =
      await import("../src/domain/automation/buildPlan.ts");
    const { changeBuildTarget, prepareTarget, receivePreparation } =
      await import("../src/domain/automation/buildTargets.ts");
    const { explicitWorkspace } =
      await import("../src/domain/automation/versionChoices.ts");
    const dir = await temp(t);
    const target = {
      launchMode: "direct",
      version: "3.8.7",
      creatorPath: join(dir, "Creator"),
      projectPath: join(dir, "Single"),
    };
    await mkdir(target.creatorPath);
    await mkdir(target.projectPath);
    const identity = {
      creatorVersion: target.version,
      projectPath: target.projectPath,
    };
    const platform = { categoryId: "web", platformId: "web-desktop" };
    const simulator = simulatedWindows();
    const plugin = createPlugin(
      { dataDirectory: join(dir, "data"), outputDirectory: join(dir, "tasks") },
      {
        sessions: simulator.sessions,
        prepare: async () => ({
          identity,
          status: "passed",
          buildSubmitted: false,
          cases: [
            { platform, title: "Web Desktop", steps: [], editableFields: [] },
          ],
        }),
        makeExecution: () => async () => ({
          identity,
          status: "blocked",
          buildSubmitted: false,
          error: "离线样本，无原生提交",
        }),
      },
    );
    const descriptor = await plugin.describe();
    const { caseTargets, revision } = descriptor.chains[0];
    const draftId = "work";
    const empty = {
      draftId,
      collection: {
        id: "direct",
        title: "直启单版本",
        pluginId,
        chainId: "build",
        revision,
        cases: [],
        groups: [],
      },
      target: {},
    };
    const changed = advanceDraft(
      empty,
      changeBuildTarget(empty, caseTargets, undefined, target),
      caseTargets,
      true,
    );
    const { started, request: take } = prepareTarget(
      changed,
      caseTargets,
      undefined,
      randomUUID(),
    );
    const { targetItemId } = take;
    const prepared = await plugin.prepareCases(take, {
      draftId,
      inputRev: changed.inputRev,
      bindingRev: changed.bindingRevisions[targetItemId],
    });
    assert.ok(prepared.sessionRef, JSON.stringify(prepared.diagnostics));
    const received = receivePreparation(started, caseTargets, prepared);
    const draft = explicitWorkspace(
      changeBuildTarget(received, caseTargets, undefined, {
        ...target,
        retainAfterBuild: true,
      }),
      caseTargets,
    );
    const [definition] = draft.definitions;
    draft.collection.groups.push({
      groupId: "group",
      title: "Web Desktop",
      scopeId: platform.platformId,
      members: [
        {
          instanceId: randomUUID(),
          caseId: definition.id,
          caseRevision: definition.revision,
          parameters: { useCurrentConfiguration: true },
        },
      ],
    });
    const { request, origin, issues } = effectiveInput(
      draft,
      caseTargets,
      "selected-groups",
    );
    assert.deepEqual(issues, []);
    assert.equal(request.target.versionItems, undefined);
    assert.equal(request.definitions.length, 1);
    assert.equal(request.targetDefinitions, undefined);
    assert.deepEqual(
      origin.targets.map((r) => r.targetItemId),
      [targetItemId],
    );
    const preview = await plugin.preview(request, {
      draftId,
      inputRev: draft.inputRev,
      origin,
    });
    assert.ok(preview.canStart, preview.reason);
    const admission = await plugin.start(preview.id);
    let report;
    for (let n = 0; n < 200; n++) {
      report = await plugin.detail(admission.id);
      if (report.archive?.status === "saved") break;
      await delay(10);
    }
    const { task } = report;
    assert.equal(report.archive?.status, "saved", JSON.stringify(task.errors));
    assert.equal(task.caseTargets, undefined);
    assert.equal(task.targetUses.length, 1);
    assert.ok(task.actualTarget.sessionRef, JSON.stringify(task.actualTarget));
    assert.notEqual(
      task.actualTarget.sessionRef.referenceId,
      prepared.sessionRef.referenceId,
    );
    const hostId = randomUUID();
    const access = new SessionAccess(hostId);
    access.observe(
      task,
      origin.targets.map((r) => r.targetItemId),
      admission.targetUses,
    );
    report.host = {
      hostId,
      source: "archive",
      archiveVerified: true,
      archiveReadable: true,
      canControl: false,
      issues: [],
      origin: {
        ...origin,
        draftId,
        taskId: task.id,
        pluginId,
        chainId: "build",
        requestId: task.requestId,
        previewId: preview.id,
      },
    };
    const calls = [];
    const { open, current, button, windowInfo, nav, page, shot } = await render(
      t,
      dir,
      [report],
      descriptor,
      async (id, req, context) => {
        if (req.actionId === "queryLifecycle")
          return { ...(await plugin.setupAction(req)), hostId };
        calls.push({ req, context });
        return access.invoke(
          id,
          req,
          context,
          (r) => plugin.setupAction(r),
          true,
        );
      },
    );
    await current(report);
    if (proof) {
      await mkdir(proof, { recursive: true });
      await writeFile(
        join(proof, "direct-shape.json"),
        JSON.stringify(
          {
            take,
            prepared,
            request,
            origin,
            admission,
            task,
            windowRegions: await windowInfo.count(),
          },
          null,
          2,
        ),
      );
      if (!(await windowInfo.count())) await shot("direct-missing");
    }
    assert.equal(await windowInfo.count(), 1);
    await button("关闭此窗口").waitFor();
    assert.match(await windowInfo.innerText(), /3.8.7.*Single/);
    assert.equal(
      calls[0].req.input.referenceId,
      task.actualTarget.sessionRef.referenceId,
    );
    assert.equal(calls[0].context.requestId, task.requestId);
    await windowInfo.scrollIntoViewIfNeeded();
    await shot("direct-current");
    await nav("运行记录");
    await page.locator(".run-row").first().click();
    await page.getByText(/历史回看 · 只读/).waitFor();
    assert.equal(await button("查询现场").count(), 0);
    await button("返回本轮报告").click();
    await button("关闭此窗口").waitFor();
    assert.equal(calls.length, 2);
    assert.equal(
      calls.at(-1).req.input.referenceId,
      task.actualTarget.sessionRef.referenceId,
    );
    await open(report);
    await windowInfo.getByText(/只读回看/).waitFor();
    assert.equal(await button("关闭此窗口").count(), 0);
    await nav("测试工作区");
    await page.locator(".creator-studio").waitFor();
    assert.equal(await button("返回本轮报告").count(), 0);
    const original = structuredClone(report);
    for (const invalidate of [
      (r) => delete r.host.origin.draftId,
      (r) =>
        r.host.origin.targets.push({ targetItemId: "other", bindingRev: 0 }),
      (r) => (r.task.targetUses[0].targetItemId = "other"),
      (r) => r.task.targetUses.push(r.task.targetUses[0]),
      (r) => (r.task.actualTarget.versionItemId = "other"),
      (r) => (r.task.actualTarget.actualVersion = "3.8.8"),
      (r) =>
        Object.assign(r.task.targetUses[0], {
          state: "connected",
          sessionId: "different",
        }),
      (r) => r.host.issues.push("回报不一致"),
    ]) {
      Object.assign(report, structuredClone(original));
      invalidate(report);
      await current(report);
      await windowInfo.getByText(/归属待核对/).waitFor();
      assert.equal(await button("查询现场").count(), 0);
      assert.equal(await button("关闭此窗口").count(), 0);
    }
    assert.deepEqual(
      calls.map((c) => c.req.actionId),
      ["querySession", "querySession"],
    );
    assert.equal(simulator.closeCalls, 0);
  },
);

// Exercise the installed Creator rule with local files. No platform rules
// are copied into the report and no previous task is reclassified.
async function artifactReport(dir, mode) {
  const detail = sample(dir, "output-" + mode, "read-only");
  const { task, record } = detail;
  const enabled = mode !== "off";
  const project = join(dir, mode),
    platformId = "web-desktop",
    outputPath = join(project, "build", platformId);
  await mkdir(project);
  if (mode === "template") {
    await mkdir(join(project, "build-templates", platformId), {
      recursive: true,
    });
    await writeFile(
      join(project, "build-templates", platformId, "index.ejs"),
      "custom",
    );
  }
  const version = enabled ? "3.8.7" : "3.8.8";
  const selected = task.requestedTarget.versionItems.find(
    (v) => v.version === version,
  );
  const member = record.request.collection.groups.find(
    (g) => g.targetItemId === selected.versionItemId,
  ).members[0];
  const bucket = record.request.targetDefinitions.find(
    (d) => d.targetItemId === selected.versionItemId,
  );
  const platform = { categoryId: "web", platformId };
  const identity = { creatorVersion: version, projectPath: project };
  const definition = definitionFor(
    {
      platform,
      title: "Web Desktop",
      steps: [],
      editableFields: [{ id: "md5", label: "MD5 缓存", control: "toggle" }],
    },
    identity,
  );
  bucket.definitions = [definition];
  Object.assign(member, {
    caseId: definition.id,
    caseRevision: definition.revision,
    parameters: { md5: enabled },
  });
  const group = task.groups.find(
    (g) => g.targetItemId === selected.versionItemId,
  );
  const expected = { md5Cache: enabled };
  const plan = verification.verificationFor(version, {
    platform,
    steps: [{ purpose: "md5", target: enabled }],
  });
  const planned = record.preview.groups.find(
    (g) => g.groupId === group.groupId,
  );
  planned.verification = plan;
  const before = output.captureArtifacts(
    project,
    { outputPath, platformId, expected },
    version,
  );
  await mkdir(outputPath, { recursive: true });
  const script = enabled && mode !== "wrong" ? "index.098f6.js" : "index.js";
  await writeFile(
    join(outputPath, "index.html"),
    '<!doctype html><html><head><title>Web</title></head><body><script>System.import("./' +
      script +
      '").catch(function(err) { console.error(err); })</script></body></html>',
  );
  if (mode !== "missing") await writeFile(join(outputPath, script), "test");
  const native = {
    id: "42",
    state: "success",
    outputPath,
    builderPlatform: platformId,
    parameters: expected,
    artifactDebug: mode === "debug",
  };
  const receipt = { ...native, state: "running" };
  const artifactCheck = output.checkBuildArtifact(
    project,
    native,
    before,
    plan,
    receipt,
  );
  group.checks = [];
  const row = {
    platform,
    task: native,
    artifactCheck,
    configuration: { saved: expected },
    submission: { status: "submitted", receipt },
  };
  row.checks = verification.evaluateChecks(plan, native, artifactCheck, row);
  const failed = verification.requiredFailure(plan, row.checks);
  if (failed) {
    row.outcome = group.status = failed.status;
    row.reason = group.reason = failed.reason;
    const report = { identity, execution: { cases: [row] } };
    report.diagnostics = diagnostics.builderDiagnostics(report);
    collectEvidence({ task }, report, {
      groupId: group.groupId,
      targetItemId: group.targetItemId,
    });
  }
  if (mode === "unreported")
    row.checks = row.checks.filter(
      (c) => c.id !== verification.webDesktopMd5Id,
    );
  applyVerification(group, row, plan);
  const result = group.checks.find(
    (c) => c.id === verification.webDesktopMd5Id,
  );
  assert.ok(plan.checks.find((c) => c.id === result.id).required);
  if (mode === "legacy") {
    group.checks.push({
      id: "optional",
      title: "补充检查",
      status: "skipped",
      reason: "该项不适用",
    });
    const other = task.groups.find((g) => g !== group);
    other.status = "skipped";
    other.nativeTasks = [];
    task.items.find((i) => i.targetItemId === other.targetItemId).status =
      "skipped";
  }
  task.outcome = group.status;
  task.actualTarget.versionItems.find(
    (v) => v.versionItemId === selected.versionItemId,
  ).outcome = group.status;
  return {
    detail,
    result,
    plan,
    group,
    selected,
    identity,
    row,
    definition,
    member,
  };
}

test(
  "Creator report · direct missing artifact uses the single frozen target",
  { timeout: 30000 },
  async (t) => {
    const dir = await temp(t);
    const {
      identity,
      row,
      definition,
      member,
      detail: multi,
    } = await artifactReport(dir, "missing");
    const report = {
      identity,
      execution: { status: "finished", cases: [row] },
      tasks: { idle: true, newNativeIds: [row.task.id] },
      status: "partial",
      buildSubmitted: true,
    };
    report.diagnostics = diagnostics.builderDiagnostics(report);
    const simulator = simulatedWindows();
    const plugin = createPlugin(
      { dataDirectory: join(dir, "data"), outputDirectory: join(dir, "tasks") },
      {
        sessions: simulator.sessions,
        makeExecution: () => async () => report,
      },
    );
    const target = {
      launchMode: "direct",
      version: identity.creatorVersion,
      projectPath: identity.projectPath,
      creatorPath: join(dir, "Creator"),
    };
    await mkdir(target.creatorPath);
    const targetItemId = randomUUID();
    const origin = { targets: [{ targetItemId, bindingRev: 0 }] };
    const request = {
      requestId: randomUUID(),
      title: "直启缺件",
      chainId: "build",
      target,
      definitions: [definition],
      collection: {
        id: "single",
        title: "直启缺件",
        chainId: "build",
        pluginId,
        revision: "1",
        cases: [],
        groups: [
          {
            groupId: "group",
            title: "Web Desktop",
            scopeId: row.platform.platformId,
            members: [member],
          },
        ],
      },
    };
    const draftId = "direct-missing";
    const preview = await plugin.preview(request, {
      draftId,
      inputRev: 1,
      origin,
    });
    assert.ok(preview.canStart, preview.reason);
    const admission = await plugin.start(preview.id);
    let detail;
    for (let n = 0; n < 200; n++) {
      detail = await plugin.detail(admission.id);
      if (detail.archive?.status === "saved") break;
      await delay(10);
    }
    assert.equal(detail.archive?.status, "saved");
    const { task } = detail;
    assert.equal(task.caseTargets, undefined);
    assert.equal(task.groups[0].targetItemId, undefined);
    assert.equal(task.groups[0].reason, "BUILD_ARTIFACT_MISSING");
    assert.equal(task.outcome, "failed");
    assert.equal(task.diagnostics[0].targetItemId, targetItemId);
    assert.equal(task.targetUses[0].targetItemId, targetItemId);
    detail.host = {
      ...multi.host,
      origin: {
        ...origin,
        draftId,
        pluginId,
        chainId: "build",
        taskId: task.id,
        requestId: task.requestId,
        previewId: preview.id,
      },
    };
    const { open, page, shot, nav, button } = await render(
      t,
      dir,
      [detail],
      describe("offline"),
      () => {
        throw Error("no live host");
      },
    );
    await open(detail);
    const result = page.locator(".v4-report tbody");
    const summary = await result.innerText();
    if (proof) {
      await shot("direct-artifact");
      await writeFile(
        join(proof, "direct-artifact.json"),
        JSON.stringify({ task, origin, summary }, null, 2),
      );
    }
    assert.match(summary, /失败/);
    assert.match(summary, /缺少必需的入口文件/);
    assert.doesNotMatch(summary, /BUILD_ARTIFACT_MISSING/);
    await result.getByRole("button", { name: "详情" }).click();
    assert.match(await result.innerText(), /BUILD_ARTIFACT_MISSING/);
    await nav("运行记录");
    await page.locator(".run-row").first().click();
    await page.getByText(/历史回看 · 只读/).waitFor();
    assert.match(await result.innerText(), /缺少必需的入口文件/);
    assert.equal(await button("查询现场").count(), 0);
    const { reportData } =
      await import("../src/renderer/features/automation/CreatorReport.tsx");
    const reasons = (d) =>
      reportData(d, d.record.request, d.host.origin).rows.map((r) => r.reason);
    for (const invalidate of [
      (d) => delete d.host.origin.targets,
      (d) =>
        d.host.origin.targets.push({ targetItemId: "other", bindingRev: 0 }),
      (d) => (d.task.targetUses[0].targetItemId = "other"),
      (d) =>
        d.task.targetUses.push({
          targetItemId: "another",
          state: "released",
          referenceId: "other",
        }),
      (d) => (d.task.diagnostics[0].targetItemId = "other"),
      (d) => (d.task.diagnostics[0].groupId = "other"),
      (d) => (d.task.actualTarget.versionItemId = "other"),
      (d) => d.host.issues.push("unverified"),
      (d) =>
        Object.assign(d.host, { source: "last-known", archiveVerified: false }),
    ]) {
      const copy = structuredClone(detail);
      invalidate(copy);
      assert.deepEqual(reasons(copy), ["BUILD_ARTIFACT_MISSING"]);
    }
    multi.task.diagnostics[0].targetItemId = "A";
    assert.ok(reasons(multi).includes("BUILD_ARTIFACT_MISSING"));
    assert.doesNotMatch(reasons(multi).join(" "), /缺少必需的入口文件/);
  },
);

test(
  "Creator report · actual artifact verdicts, exclusions and a skipped check",
  { timeout: 45000 },
  async (t) => {
    const dir = await temp(t);
    const cases = new Map();
    for (const mode of [
      "on",
      "off",
      "wrong",
      "missing",
      "unreported",
      "template",
      "debug",
      "legacy",
    ])
      cases.set(mode, await artifactReport(dir, mode));
    const { page, open, shot, button } = await render(
      t,
      dir,
      [...cases.values()].map((c) => c.detail),
      describe("offline"),
      () => {
        throw Error("read only");
      },
    );
    for (const [mode, { detail, result, plan, group, selected }] of cases) {
      await open(detail, selected.versionItemId);
      const rows = page.locator(".v4-report tbody");
      const row = rows.filter({ hasText: selected.version });
      const summary = await row.innerText();
      for (const line of plan.uncovered ?? [])
        assert.ok(summary.includes(line));
      if (mode === "template" || mode === "debug") {
        assert.equal(await row.locator(".v4-verdict").innerText(), "通过");
        assert.ok(
          summary.includes(result.actual) && summary.includes(result.reason),
        );
        await shot("summary-" + mode);
      }
      if (mode === "missing") {
        assert.ok(summary.includes(result.title));
        assert.match(summary, /缺少必需的入口文件/);
        assert.doesNotMatch(summary, /BUILD_ARTIFACT_MISSING/);
        await shot("summary-missing");
      }
      await row.getByRole("button", { name: "详情" }).click();
      const text = await row.innerText();
      for (const line of plan.uncovered ?? []) assert.ok(text.includes(line));
      assert.ok(text.includes(result.title));
      assert.doesNotMatch(text, /未派发/);
      if (["wrong", "missing", "unreported"].includes(mode)) {
        assert.equal(result.status, "failed");
        assert.equal(group.status, "failed");
        assert.ok(text.includes(result.reason));
        assert.match(text, /失败/);
        if (mode === "wrong") assert.match(text, /预期 开启 · 实际 关闭/);
        if (mode === "unreported") assert.match(result.reason, /未回报必需/);
        if (mode === "missing")
          assert.match(result.reason, /BUILD_ARTIFACT_MISSING/);
      } else {
        assert.equal(result.status, "passed");
        assert.equal(group.status, "passed");
        if (mode === "template" || mode === "debug") {
          assert.match(text, /实际 不适用.*未核对入口脚本 MD5/);
          assert.ok(text.includes(result.reason));
          const wait = page.waitForEvent("download");
          await button("导出报告").click();
          const html = await readFile(await (await wait).path(), "utf8");
          assert.ok(
            html.includes(result.actual) && html.includes(result.reason),
          );
        } else if (mode === "legacy") {
          assert.match(text, /补充检查 · 未核对 · 该项不适用/);
          assert.match(
            await rows.filter({ hasText: "3.8.8" }).innerText(),
            /未派发/,
          );
        } else {
          assert.equal(result.actual, mode === "on");
          assert.ok(
            text.includes(
              mode === "on" ? "预期 开启 · 实际 开启" : "预期 关闭 · 实际 关闭",
            ),
          );
        }
      }
      if (proof) {
        await row
          .getByText(result.title, { exact: false })
          .last()
          .scrollIntoViewIfNeeded();
        await shot("content-" + mode);
        await writeFile(
          join(proof, "content-" + mode + ".json"),
          JSON.stringify({ plan, group, summary, text }, null, 2),
        );
      }
    }
  },
);

test(
  "Creator report · active progress from work and history have different authority",
  { timeout: 30000 },
  async (t) => {
    const dir = await temp(t);
    const done = sample(dir, "done", "current"),
      active = sample(dir, "active", "current");
    delete active.record;
    delete active.archive;
    delete active.task.finishedAt;
    Object.assign(active.task, {
      lifecycle: "running",
      outcome: "running",
      phase: { id: "executing", label: "离线任务执行中" },
    });
    Object.assign(active.host, {
      source: "live",
      canControl: true,
      archiveVerified: false,
      archiveReadable: false,
    });
    active.reportState = "pending";
    active.actions = [
      { id: "retainSession", title: "保留此版本窗口", targetId: "A" },
    ];
    const { page, open, nav, button, shot } = await render(
      t,
      dir,
      [done, active],
      describe("offline"),
      () => {
        throw Error("no session");
      },
    );
    await open(done);
    await nav("运行记录");
    await button("查看运行进度").click();
    await page.getByText(/历史回看 · 只读/).waitFor();
    assert.equal(await button("停止后续执行").count(), 0);
    assert.equal(await button("保留此版本窗口").count(), 0);
    await shot("progress-from-history");
    await nav("测试工作区");
    await button("查看运行进度").click();
    await button("停止后续执行").waitFor();
    assert.ok(await button("停止后续执行").isEnabled());
    await shot("progress-from-work");
    // Delay only this isolated bridge's action receipt. The current task
    // stays mounted and can still be stopped while actions are locked.
    const receipt = Promise.withResolvers(),
      calls = [];
    await page.exposeFunction("delayedReceipt", async (...args) => {
      calls.push(args);
      await receipt.promise;
    });
    await page.evaluate(() => {
      window.qa.taskAction = window.delayedReceipt;
    });
    await button("保留此版本窗口").click();
    await button("保留此版本窗口").waitFor({ state: "hidden" });
    assert.ok(await button("停止后续执行").isEnabled());
    await shot("pending-version-action");
    receipt.resolve();
    await button("保留此版本窗口").waitFor();
    assert.equal(calls.length, 1);
    assert.equal(calls[0][1].targetId, "A");
    assert.equal(calls[0][2].requestId, active.task.requestId);
  },
);

// Isolated renderer with the host's real session guard. The editor is a
// receipt fixture, and each scenario gets a fresh host-side registration.
test(
  "Creator report · retained version navigation",
  { timeout: 45000 },
  async (t) => {
    const dir = await temp(t),
      hostId = randomUUID();
    const access = new SessionAccess(hostId);
    const descriptor = describe("offline");
    const chain = descriptor.chains[0];
    const actions = ["closeSession", "handoffSession"];
    chain.supportsSessionRefs = true;
    chain.setupActions.push(
      ...["querySession", ...actions].map((id) => ({ id })),
    );
    const runs = [
      "history",
      "close",
      "handoff",
      "last",
      "default",
      "retry",
    ].map((id) => sample(dir, id, hostId));
    const [old, close, handoff, last, attention, retry] = runs;
    const calls = [],
      receipts = [];
    for (const { task, host } of runs) {
      task.title = task.id;
      const rows = task.actualTarget.versionItems;
      task.targetUses = rows.map(({ versionItemId: targetItemId }) => ({
        targetItemId,
        state: "released",
        referenceId: randomUUID(),
      }));
      host.origin.targets = task.targetUses.map(({ targetItemId }) => ({
        targetItemId,
        bindingRev: 0,
      }));
      for (const row of rows) {
        if (task.id === "last" && row.versionItemId === "B") continue;
        Object.assign(row, {
          cleanupState: "retained",
          processState: "running",
          sessionState: "disconnected",
          sessionRef: {
            sessionId: randomUUID(),
            referenceId: randomUUID(),
            observedAt: new Date().toISOString(),
          },
        });
      }
      // Automatic mode can give a safely retained version an unknown verdict.
      if (task === attention.task) {
        task.requestedTarget.buildMode = "automatic";
        const b = rows.find((r) => r.versionItemId === "B");
        b.status = b.outcome = task.outcome = "unknown";
      }
      if (task !== old.task)
        access.observe(
          task,
          ["A", "B"],
          task.targetUses.map((u) => ({ ...u, state: "registered" })),
        );
    }
    let failNext = false;
    const { page, open, current, button, windowInfo, nav, version, shot } =
      await render(t, dir, runs, descriptor, async (plugin, req, ctx) => {
        const { task } = runs.find((r) => r.task.requestId === ctx.requestId);
        const row = task.actualTarget.versionItems.find(
          (r) => r.sessionRef?.referenceId === req.input.referenceId,
        );
        calls.push([task.id, req.actionId, row.versionItemId]);
        if (failNext && req.actionId === "querySession") {
          failNext = false;
          throw Error("临时查询失败");
        }
        return access.invoke(
          plugin,
          req,
          ctx,
          async ({ actionId, input }) => {
            const values = {
              targetItemId: input.targetItemId,
              sessionRef: row.sessionRef,
              state: "disconnected",
              processState: "running",
              status: "available",
              control: "executor",
              actions,
            };
            if (actionId !== "querySession") {
              receipts.push([task.id, actionId, input.targetItemId]);
              const closed = actionId === "closeSession";
              Object.assign(values, {
                requestId: input.requestId,
                status: closed ? "closed" : "handed-off",
                state: closed ? "closed" : "handed-off",
                processState: closed ? "closed" : "running",
                actions: [],
              });
            }
            return { items: [{ title: "模拟回执", values }] };
          },
          true,
        );
      });
    const seen = [];
    const selected = async () => {
      const label = await page
        .locator('.build-version-list button[aria-pressed="true"]')
        .innerText();
      assert.match(label, /3\.8\.[78]/);
      return label.includes("3.8.7") ? "B" : "A";
    };
    const compare = async (name) => {
      await nav("运行记录");
      const count = calls.length;
      await page.locator(".run-row").filter({ hasText: "history" }).click();
      await page.getByText(/历史回看 · 只读/).waitFor();
      assert.equal(await button("查询现场").count(), 0);
      assert.equal(calls.length, count);
      const back = button("返回本轮报告");
      await shot(name + "-history");
      if (!(await back.count())) {
        seen.push([name, null, false]);
        return;
      }
      await back.click();
      await windowInfo
        .getByText(/未接入 Creator|未取得实时操作|窗口已关闭|已交给 QA/)
        .waitFor();
      seen.push([
        name,
        await selected(),
        (await button("关闭此窗口").count()) === 1,
      ]);
      await windowInfo.scrollIntoViewIfNeeded();
      await shot(name + "-returned");
    };
    await current(close, "A");
    await button("关闭此窗口").click();
    await windowInfo.getByText(/窗口已关闭/).waitFor();
    await compare("close");
    await current(handoff, "B");
    await button("交给 QA").click();
    await windowInfo.getByText(/已交给 QA/).waitFor();
    await version("3.8.8");
    await button("关闭此窗口").waitFor();
    await version("3.8.7");
    await compare("handoff");
    await current(last, "A");
    await button("关闭此窗口").click();
    await windowInfo.getByText(/窗口已关闭/).waitFor();
    await version("3.8.7");
    await compare("last");
    await current(attention);
    await button("关闭此窗口").waitFor();
    assert.equal(await selected(), "B");
    await compare("default");
    failNext = true;
    await current(retry, "B");
    await windowInfo.getByText(/临时查询失败/).waitFor();
    await compare("retry");
    const count = calls.length;
    await open(retry, "B");
    await windowInfo.getByText(/只读回看/).waitFor();
    await nav("运行记录");
    await page.locator(".run-row").first().waitFor();
    assert.equal(await button("返回本轮报告").count(), 0);
    assert.equal(calls.length, count);
    if (proof)
      await writeFile(
        join(proof, "navigation.json"),
        JSON.stringify({ seen, calls, receipts }, null, 2),
      );
    assert.deepEqual(seen, [
      ["close", "B", true],
      ["handoff", "A", true],
      ["last", null, false],
      ["default", "B", true],
      ["retry", "B", true],
    ]);
    for (const [id, action, target] of receipts) {
      const index = calls.findIndex(
        ([task, op]) => task === id && op === action,
      );
      assert.ok(index >= 0);
      assert.ok(
        !calls
          .slice(index + 1)
          .some(([task, , item]) => task === id && item === target),
        "An ended target was queried again",
      );
    }
    assert.deepEqual(receipts, [
      ["close", "closeSession", "A"],
      ["handoff", "handoffSession", "B"],
      ["last", "closeSession", "A"],
    ]);
  },
);
