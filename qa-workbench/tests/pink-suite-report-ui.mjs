// Opt-in replay. PINK_REPORT_ARCHIVE points to the six-run desktop data
// directory. Only the two archive trees are copied, never the browser profile.
// Uses an already-built host, no plugins, product, or task-control bridge.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { chromium } from "playwright-core";
import { build } from "vite";

const archive = process.env.PINK_REPORT_ARCHIVE;
const root = resolve(import.meta.dirname, "..");
const proof = process.env.PINK_UI_PROOF;

test(
  "PinK · archived suite report first screen and evidence identity",
  {
    skip: !archive,
    timeout: 60000,
  },
  async (t) => {
    const { PluginHost } =
      await import("../dist-electron/main/plugin-host/index.js");
    const { emptyState } = await import("../dist-electron/shared/model.js");
    const tmp = await mkdtemp(join(tmpdir(), "pink-archived-reports-"));
    t.after(() => rm(tmp, { recursive: true, force: true }));
    for (const tree of ["plugins", "automation"]) {
      await cp(join(archive, tree), join(tmp, tree), { recursive: true });
    }
    const host = new PluginHost({
      pluginsDirectory: join(tmp, "no-plugins"),
      dataDirectory: join(tmp, "plugins"),
      outputDirectory: join(tmp, "automation"),
      nodePath: process.execPath,
    });
    t.after(() => host.shutdown());
    const list = await host.suites.list();
    const reports = await Promise.all(
      list.map((r) => host.suites.detail(r.runId)),
    );
    const single = (outcome) =>
      reports.find(
        (r) => r.steps.length === 1 && r.steps[0].originalOutcome === outcome,
      );
    const early = single("failed"),
      covered = single("blocked"),
      success = single("passed");
    const combined = (outcome) =>
      reports.find(
        (r) => r.steps.length === 2 && r.steps[0].originalOutcome === outcome,
      );
    const stoppedRun = combined("stopped");
    assert.ok(early?.steps[0].verifiedResultArtifactId);
    assert.equal(early.steps[0].verified, false);
    assert.equal(early.canRepeat, false);
    assert.equal(covered.steps[0].verified, true);
    assert.equal(covered.canRepeat, true);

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
      viewport: { width: 1320, height: 829 },
    });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.setDefaultTimeout(6000);
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      const file = output.find((v) => v.fileName === url.pathname.slice(1));
      if (url.hostname !== "renderer.invalid" || !file) return route.abort();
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

    // Only synthetic responses below vary. A real file replacing the one read
    // by suiteDetail is also checked against the old, unchanged digest.
    let fault = "";
    let changedText;
    let release;
    let reads = 0;
    await page.exposeFunction("suiteDetailOffline", async (id) => {
      const report = structuredClone(reports.find((r) => r.runId === id));
      if (id === stoppedRun.runId && ["waiting", "unknown"].includes(fault)) {
        report.steps[1] = {
          ...report.steps[1],
          state: fault,
          reason: undefined,
        };
        report.canRepeat = false;
        report.outcome = fault === "waiting" ? "running" : "unknown";
        if (fault === "waiting") delete report.finishedAt;
      }
      const row = report.steps[0];
      if (id === early.runId && fault === "unmarked")
        delete row.verifiedResultArtifactId;
      if (
        id === early.runId &&
        [
          "wrong-run",
          "wrong-step",
          "wrong-task",
          "multiple",
          "pending",
          "attempted",
        ].includes(fault)
      ) {
        const file = row.artifacts.find(
          (f) => f.id === row.verifiedResultArtifactId,
        );
        const result = JSON.parse(await host.artifact(row.taskRef, file.id));
        if (fault === "wrong-run") result.suite.runId = covered.runId;
        if (fault === "wrong-step") result.suite.stepId = "other-step";
        if (fault === "wrong-task")
          result.suite.taskId = covered.steps[0].taskRef.taskId;
        if (fault === "multiple")
          result.groups = [{ taskIds: [] }, { taskIds: [] }];
        if (fault === "pending") result.taskMayStillBeRunning = true;
        if (fault === "attempted") result.buildAttempted = true;
        changedText = JSON.stringify(result);
        file.sha256 = createHash("sha256").update(changedText).digest("hex");
      }
      return report;
    });
    await page.exposeFunction("artifactOffline", async (ref, id) => {
      reads++;
      if (ref.taskId === covered.steps[0].taskRef.taskId) {
        if (fault === "verified-missing") throw Error("原件不可读");
        if (fault === "verified-replaced")
          return (await host.artifact(ref, id)) + " ";
      }
      if (ref.taskId === early.steps[0].taskRef.taskId) {
        if (fault === "missing") throw Error("原件不可读");
        if (fault === "replaced") return (await host.artifact(ref, id)) + " ";
        if (fault === "slow")
          await new Promise((resolve) => (release = resolve));
        if (changedText) return changedText;
      }
      return host.artifact(ref, id);
    });
    await page.addInitScript(
      ({ list, state }) => {
        window.qa = {
          bootstrap: async () => ({ state, dataPath: "offline" }),
          plugins: async () => ({ plugins: [], errors: [] }),
          listTasks: async () => ({ tasks: [], errors: [] }),
          listPendingStarts: async () => [],
          listSuiteRuns: async () => list,
          suiteDetail: window.suiteDetailOffline,
          readArtifact: async (ref, id) => {
            const value = await window.artifactOffline(ref, id);
            window.lastRead = ref.taskId;
            return value;
          },
        };
      },
      { list, state: emptyState() },
    );
    await page.goto("https://renderer.invalid/index.html");
    await page
      .getByRole("button", { name: "PinK 运行记录", exact: true })
      .click();
    const overview = page.locator(".ps-overview");
    const button = (name) => page.getByRole("button", { name, exact: true });
    async function open(report, expect) {
      const key = report.runId.slice(0, 8);
      await page.locator(".ps-item").filter({ hasText: key }).click();
      await page
        .locator(".ps-plan")
        .getByText(report.runId, { exact: false })
        .first()
        .waitFor();
      await overview.getByText(expect, { exact: false }).first().waitFor();
      assert.equal(await button("停止整轮").count(), 0);
      assert.equal(await button("创建复验").count(), report.canRepeat ? 1 : 0);
      return overview.innerText();
    }
    async function shot(name) {
      const fits = await overview.evaluate(
        (el) =>
          el.scrollWidth <= el.clientWidth + 1 &&
          el.scrollHeight <= el.clientHeight + 1 &&
          el.getBoundingClientRect().bottom < window.innerHeight,
      );
      assert.equal(fits, true);
      if (!proof) return;
      await mkdir(proof, { recursive: true });
      await page.screenshot({
        path: join(proof, name + ".png"),
        mask: [page.locator(".ps-target p").last()],
        maskColor: "#454545",
      });
    }
    const a = await open(early, "实际提交 0 次");
    assert.match(a, /执行器已受理/);
    assert.match(a, /构建入口中存在未归属配置页，保留原页面/);
    assert.match(a, /调试模式、MD5 缓存未执行/);
    assert.match(a, /原判失败/);
    assert.match(a, /未改变 · 已释放/);
    assert.match(a, /证据不完整/);
    assert.doesNotMatch(a, /member\./);
    await shot("05-web-no-dispatch");
    const b = await open(covered, "实际提交 0 次");
    assert.match(b, /构建按钮被工作台遮挡，未发出点击/);
    assert.match(b, /调试模式、MD5 缓存的配置回读通过/);
    assert.match(b, /原判受阻/);
    assert.match(b, /保留配置 · 已释放/);
    assert.match(b, /无未决操作 · 归档证据已核对/);
    assert.doesNotMatch(b, /无法确认现场收尾/);
    await shot("06-blocked");
    assert.match(await open(success, "实际提交 1 次"), /原判通过/);
    await open(combined("passed"), "实际提交 1 次");
    assert.match(
      await open(combined("failed"), "实际提交 1 次"),
      /本地位置 Y · 预期 999，实际 10/,
    );
    const stopped = await open(stoppedRun, "未派发");
    assert.match(stopped, /原判已停止/);
    assert.doesNotMatch(stopped, /执行器已受理|实际提交/);
    const web = page.locator(".ps-plan-step").nth(1);
    await overview.getByRole("button").nth(1).click();
    const detail = await web.innerText();
    assert.match(detail, /派发状态\s*未派发/);
    assert.match(detail, /已停止后续派发/);
    assert.match(detail, /现场\s*不适用\s*证据\s*不适用/);
    assert.match(detail, /原计划\s*PinK 构建/);
    assert.doesNotMatch(detail, /待核对|将提交真实构建|任务原判|现场与证据/);
    assert.equal(await button("确认并执行").count(), 0);
    await shot("11-not-dispatched-detail");
    await web.getByText(/原计划预览、修订/).click();
    await web.getByText(/预览说明.*将提交真实构建/).waitFor();

    // Neither a missing task reference nor a missing handoff proves non-dispatch.
    for (const state of ["waiting", "unknown"]) {
      await open(success, "实际提交 1 次");
      fault = state;
      await open(
        { ...stoppedRun, canRepeat: false },
        state === "waiting" ? "等待派发" : "待核对",
      );
      const verdict = await web.locator(".ps-verdict").innerText();
      assert.match(verdict, /现场\s*待核对\s*证据\s*待核对/);
      assert.doesNotMatch(verdict, /不适用|未派发/);
    }

    for (const mode of [
      "unmarked",
      "missing",
      "replaced",
      "wrong-run",
      "wrong-step",
      "wrong-task",
      "multiple",
      "pending",
      "attempted",
    ]) {
      fault = mode;
      changedText = undefined;
      const before = reads;
      const text = await open(early, "实际提交次数待核对");
      if (mode === "unmarked") assert.equal(reads, before);
      assert.doesNotMatch(text, /实际提交 0 次|未归属配置页/);
      await open(covered, "实际提交 0 次");
    }
    for (const mode of ["verified-missing", "verified-replaced"]) {
      fault = mode;
      changedText = undefined;
      await open(success, "实际提交 1 次");
      const text = await open(covered, "实际提交次数待核对");
      assert.match(text, /原判受阻/);
      assert.match(text, /归档证据已核对/);
      assert.match(text, /本次读取无法核实/);
      assert.doesNotMatch(text, /实际提交 \d+ 次|未发出点击/);
    }
    fault = "slow";
    changedText = undefined;
    await open(early, "正在核对原件");
    await open(covered, "实际提交 0 次");
    assert.equal(typeof release, "function");
    release();
    await page.waitForFunction(
      (id) => window.lastRead === id,
      early.steps[0].taskRef.taskId,
    );
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );
    assert.match(await overview.innerText(), /遮挡/);
    assert.doesNotMatch(await overview.innerText(), /未归属配置页/);
    assert.deepEqual(errors, []);
  },
);
