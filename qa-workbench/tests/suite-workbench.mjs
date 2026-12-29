// Opt-in integration: use the compiled desktop entry and preload. Replace
// only the native window/IPC transport and the editor connection. No desktop.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  readFile,
  writeFile,
  chmod,
  stat,
  mkdir,
  realpath,
  symlink,
  cp,
  mkdtemp,
  rm,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { suiteStartRejection } from "../dist-electron/shared/suite.js";
import { automationHandlers } from "../dist-electron/main/plugin-host/bridge.js";
import { PluginHost } from "../dist-electron/main/plugin-host/index.js";
import { SuiteRecords } from "../dist-electron/main/plugin-host/suite-record.js";
import {
  planSelection,
  runSelection,
} from "../../plugins/pink-editor/cases/selection-sync/index.mjs";

const root = resolve(import.meta.dirname, "..");
const sample = async (name) =>
  JSON.parse(
    await readFile(join(root, "examples/pink-" + name + ".json"), "utf8"),
  );
const methods = [
  "previewSuite",
  "startSuite",
  "listSuiteRuns",
  "suiteDetail",
  "stopSuite",
];

// Optional offline replay. Supply the desktop data root and two archived Web
// run IDs (failed before configuration, then blocked after readback).
const replay = process.env.QA_SUITE_REPLAY_DIR;
if (replay)
  test("archived result identity and step completeness", async (t) => {
    const temp = await mkdtemp(join(root, "tests/.suite-workbench-"));
    t.after(() => rm(temp, { recursive: true, force: true }));
    const copy = (path) =>
      cp(join(replay, path), join(temp, path), {
        recursive: true,
        dereference: true,
      });
    for (const name of [
      ".suite-runs",
      ".starts-v1",
      ".task-origins-v1",
      ".confirmed-scopes",
    ])
      await copy(join("plugins", name));
    const host = new PluginHost({
      pluginsDirectory: join(temp, "empty"),
      dataDirectory: join(temp, "plugins"),
      outputDirectory: join(temp, "automation"),
      nodePath: process.execPath,
    });
    t.after(() => host.shutdown());
    const api = automationHandlers(() => host);
    const records = new SuiteRecords(join(temp, "plugins/.suite-runs"));
    const [failed, blocked] = process.env.QA_SUITE_REPLAY_IDS.split(",");
    const results = [];
    for (const id of [failed, blocked]) {
      const before = await records.read(id);
      const { pluginId, taskId } = before.steps[0].taskRef;
      assert.equal(pluginId, "pink-build");
      assert.match(taskId, /^[\da-f-]{36}$/);
      await copy(join("automation", pluginId, taskId));
      const report = await api.suiteDetail(id);
      const [step] = report.steps;
      assert.equal(report.outcome, id === failed ? "failed" : "blocked");
      assert.equal(step.originalOutcome, report.outcome);
      assert.equal(step.verified, id === blocked);
      assert.equal(step.safe, false);
      assert.equal(report.canRepeat, id === blocked);
      assert.equal(report.canStop, false);
      assert.equal(step.verifiedResultArtifactId, "result");
      const file = step.artifacts.find((a) => a.id === "result");
      const content = await host.artifact(step.taskRef, file.id);
      assert.equal(
        createHash("sha256").update(content).digest("hex"),
        file.sha256,
      );
      results.push(join(step.directory, file.path));
      assert.deepEqual(await records.read(id), before);
    }
    const [first, second] = results;
    const original = await readFile(first);
    for (const bytes of [Buffer.from("{"), await readFile(second)]) {
      await writeFile(first, bytes);
      const report = await api.suiteDetail(failed);
      assert.equal(report.steps[0].verifiedResultArtifactId, undefined);
      assert.equal(report.steps[0].originalOutcome, "failed");
      assert.equal(report.canRepeat, false);
      assert.equal(report.canStop, false);
    }
    await writeFile(first, original);
    const changed = await records.read(failed);
    changed.steps[0].handoff.instance.windowId++;
    await records.save(changed);
    const [step] = (await api.suiteDetail(failed)).steps;
    assert.equal(step.verifiedResultArtifactId, undefined);
    assert.equal(step.originalOutcome, "failed");
  });

test(
  "desktop and live host: PinK package binding, confirmed steps, stop and read-only replay",
  { timeout: 30000 },
  async (t) => {
    const temp = await realpath(
      await mkdtemp(join(root, "tests/.suite-workbench-")),
    );
    t.after(() => rm(temp, { force: true, recursive: true }));
    // Electron supplies this even in an unpackaged development process.
    const originalResources = Object.getOwnPropertyDescriptor(
      process,
      "resourcesPath",
    );
    Object.defineProperty(process, "resourcesPath", {
      value: temp,
      configurable: true,
    });
    t.after(() => {
      if (originalResources)
        Object.defineProperty(process, "resourcesPath", originalResources);
      else delete process.resourcesPath;
    });
    const data = join(temp, "state"),
      project = join(temp, "project"),
      projectPath = join(temp, "selected");
    await cp(
      resolve(
        root,
        "../plugins/pink-build/fixtures/failure-continuation/project",
      ),
      project,
      { recursive: true },
    );
    await symlink(project, projectPath, "junction");
    // Non-launchable local fixture with a real Mac bundle layout.
    const mac = process.platform === "darwin";
    const bundle = join(temp, "Fixture.app");
    const executable = mac
      ? join(bundle, "Contents/MacOS/PinK")
      : join(temp, "PinK.exe");
    const resources = mac
      ? join(bundle, "Contents/Resources/app")
      : join(temp, "resources/app");
    if (mac) {
      await mkdir(join(bundle, "Contents/MacOS"), { recursive: true });
      await writeFile(
        join(bundle, "Contents/Info.plist"),
        '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>PinK</string></dict></plist>',
      );
    }
    await mkdir(resources, { recursive: true });
    await writeFile(
      join(resources, "product.json"),
      JSON.stringify({ nameShort: "PinK", pinkVersion: "fixture" }),
    );
    await writeFile(executable, "offline fixture only", { mode: 0o700 });
    const selected = mac ? bundle : executable;
    let started = 0;
    const connecting = Promise.withResolvers();
    t.mock.module("../../plugins/pink-editor/cases/selection-sync/index.mjs", {
      namedExports: {
        planSelection,
        runSelection: (input) =>
          runSelection(input, {
            async connect({ signal, pink, project: bound }) {
              started++;
              assert.equal(pink, executable);
              assert.equal(bound, project);
              connecting.resolve();
              if (!signal.aborted)
                await new Promise((done) =>
                  signal.addEventListener("abort", done, { once: true }),
                );
              throw signal.reason;
            },
          }),
      },
    });
    let current;
    const app = {
      isPackaged: false,
      getAppPath: () => root,
      getPath: () => data,
      setPath() {},
      setName() {},
      requestSingleInstanceLock: () => true,
      whenReady: async () => {},
      on(name) {
        if (name === "window-all-closed") current.ready.resolve();
      },
      quit() {},
    };
    class Window extends EventEmitter {
      constructor(options) {
        super();
        current.window = this;
        current.preload = options.webPreferences.preload;
        this.webContents = {
          mainFrame: {},
          session: { setPermissionRequestHandler() {} },
          setWindowOpenHandler() {},
          on() {},
          executeJavaScript: async () => true,
        };
      }
      removeMenu() {
        current.menus.push("window");
      }
      async loadFile() {}
      close() {
        this.emit("close", { preventDefault() {} });
      }
      destroy() {
        current.closed.resolve();
      }
    }
    t.mock.module("electron", {
      namedExports: {
        app,
        BrowserWindow: Window,
        Menu: {
          setApplicationMenu(menu) {
            current.menus.push(menu);
          },
        },
        shell: {},
        dialog: {
          showOpenDialog: async () => ({ filePaths: [selected] }),
          showErrorBox(_, msg) {
            current.ready.reject(Error(msg));
            current.closed.reject(Error(msg));
          },
        },
        ipcMain: {
          handle: (method, handler) => current.handlers.set(method, handler),
        },
      },
    });
    const bridge = async () => {
      let api;
      const sender = current.window.webContents;
      const electron = {
        contextBridge: {
          exposeInMainWorld(name, value) {
            assert.equal(name, "qa");
            api = value;
          },
        },
        ipcRenderer: {
          invoke: async (name, ...args) =>
            structuredClone(
              await current.handlers.get(name)(
                { sender, senderFrame: sender.mainFrame },
                ...structuredClone(args),
              ),
            ),
        },
      };
      runInNewContext(await readFile(current.preload, "utf8"), {
        exports: {},
        require(name) {
          assert.equal(name, "electron");
          return electron;
        },
      });
      return api;
    };
    const connection = join(temp, "web.json");
    async function boot(plugins, web = false) {
      current = {
        menus: [],
        handlers: new Map(),
        ready: Promise.withResolvers(),
        closed: Promise.withResolvers(),
      };
      if (plugins) process.env.QA_PLUGINS_DIR = plugins;
      else delete process.env.QA_PLUGINS_DIR;
      process.env.QA_WEB_DEV_SERVICE = web ? "1" : "0";
      process.env.QA_WEB_BRIDGE_INFO = connection;
      process.env.QA_DATA_DIR = data;
      process.env.QA_AUTOMATION_NODE = process.execPath;
      delete process.env.QA_DEV_URL;
      await import("../dist-electron/main/index.js?test=" + randomUUID());
      await current.ready.promise;
      assert.deepEqual(
        current.menus,
        process.platform === "win32" ? [null, "window"] : [],
      );
      return bridge();
    }
    const close = async () => {
      current.window.close();
      await current.closed.promise;
    };
    t.after(async () => {
      if (current?.window && current.web) await close();
    });
    const api = await boot();
    for (const m of methods) assert.equal(typeof api[m], "function");
    const catalog = await api.plugins();
    assert.deepEqual(catalog.errors, []);
    assert.deepEqual(catalog.plugins.map((p) => p.id).sort(), [
      "creator-build",
      "pink-build",
      "pink-editor",
    ]);
    const suite = await sample("suite");
    const input = (selection = suite) => ({
      draftId: "main",
      inputRev: 1,
      requestId: randomUUID(),
      suite: selection,
      environment: {
        executable: selected,
        projectPath,
        port: 9222,
        version: "fixture",
      },
    });
    if (mac) {
      const redirected = join(temp, "Redirect.app");
      await mkdir(join(redirected, "Contents/MacOS"), { recursive: true });
      await cp(
        join(bundle, "Contents/Info.plist"),
        join(redirected, "Contents/Info.plist"),
      );
      await symlink(executable, join(redirected, "Contents/MacOS/PinK"));
      for (const path of [
        redirected,
        join(redirected, "Contents/MacOS/PinK"),
      ]) {
        const invalid = input();
        invalid.environment.executable = path;
        await assert.rejects(api.previewSuite(invalid), /安装包内/);
      }
    }
    const draft = input();
    draft.environment.executable = await api.pickPath("editor");
    const preview = await api.previewSuite(draft);
    assert.equal(preview.input.environment.executable, executable);
    assert.equal(preview.input.environment.projectPath, project);
    assert.equal(draft.environment.executable, selected);
    assert.deepEqual(
      preview.steps.map((s) => s.preview.plannedSubmissions),
      [0, 1],
    );
    assert.ok(
      preview.steps.every(
        (s) =>
          s.request.target.executable === executable &&
          s.request.target.projectPath === project,
      ),
    );
    const portable = join(temp, "export.json");
    await writeFile(portable, JSON.stringify(preview.input.suite));
    const cli = JSON.parse(
      execFileSync(
        process.execPath,
        [
          join(root, "scripts/suite.mjs"),
          "--suite",
          portable,
          "--executable",
          selected,
          "--project",
          projectPath,
          "--data",
          join(temp, "cli"),
          "--version",
          "fixture",
        ],
        { encoding: "utf8" },
      ),
    );
    assert.deepEqual(cli.input.suite, preview.input.suite);
    assert.deepEqual(cli.input.environment, preview.input.environment);
    assert.notEqual(cli.confirmation.hostId, preview.confirmation.hostId);
    await assert.rejects(
      api.startSuite(cli.confirmation),
      (e) => !suiteStartRejection(e),
    );
    const selection = await sample("editor-only");
    const stopPlan = await api.previewSuite(input());
    await assert.rejects(
      api.startSuite(preview.confirmation),
      (e) => !!suiteStartRejection(e),
    );
    const { runId } = await api.startSuite(stopPlan.confirmation);
    await connecting.promise;
    const otherPage = await bridge();
    const busy = await otherPage.previewSuite(input(selection));
    await assert.rejects(
      otherPage.startSuite(busy.confirmation),
      (e) => !!suiteStartRejection(e),
    );
    assert.equal((await otherPage.listSuiteRuns())[0].runId, runId);
    const live = await otherPage.suiteDetail(runId);
    assert.equal(live.canStop, true);
    assert.equal(live.canRepeat, false);
    assert.ok(live.repeatBlockedReason);
    await assert.rejects(otherPage.stopSuite(runId, randomUUID()));
    await otherPage.stopSuite(runId, live.hostId);
    let detail;
    for (let i = 0; i < 100; i++) {
      detail = await api.suiteDetail(runId);
      if (detail.finishedAt) break;
      await delay(25);
    }
    assert.equal(detail.outcome, "stopped");
    assert.equal(detail.canStop, false);
    assert.equal(detail.canRepeat, true);
    assert.equal(detail.repeatBlockedReason, undefined);
    assert.equal(detail.steps[0].verified, true);
    assert.equal(detail.steps[1].state, "not-run");
    assert.equal(detail.steps[1].taskRef, undefined);
    await assert.rejects(
      api.startSuite(busy.confirmation),
      (e) => !!suiteStartRejection(e),
    );
    assert.equal(started, 1);
    await close();
    // Keep the real Creator entry without copying an installed plugin or changing preferences.
    const standalone = join(temp, "creator-only", "creator-build");
    await mkdir(standalone, { recursive: true });
    await writeFile(
      join(standalone, "qa-plugin.json"),
      JSON.stringify({ id: "creator-build", entry: "index.mjs" }),
    );
    const creator = pathToFileURL(
      resolve(root, "../plugins/creator-build/plugin/index.mjs"),
    ).href;
    await writeFile(
      join(standalone, "index.mjs"),
      "export { createPlugin } from " + JSON.stringify(creator),
    );
    const onlyCreator = await boot(join(temp, "creator-only"));
    assert.deepEqual(
      (await onlyCreator.plugins()).plugins.map((p) => p.id),
      ["creator-build"],
    );
    assert.equal((await onlyCreator.suiteDetail(runId)).canStop, false);
    await close();
    const missing = await boot(join(temp, "no-plugins"));
    assert.equal((await missing.plugins()).plugins.length, 0);
    const archived = await missing.suiteDetail(runId);
    assert.equal(archived.steps[0].verified, true);
    assert.equal(archived.canStop, false);
    await assert.rejects(missing.stopSuite(runId, live.hostId));
    await assert.rejects(
      missing.previewSuite(input(selection)),
      /未加载执行器/,
    );
    await close();

    // Exercise the other menu branch with no plugins and no native windows.
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    try {
      Object.defineProperty(process, "platform", {
        value: process.platform === "win32" ? "darwin" : "win32",
      });
      await boot(join(temp, "no-plugins"));
      await close();
    } finally {
      Object.defineProperty(process, "platform", platform);
    }

    // Authenticate against a real loopback-only development service.
    await boot(undefined, true);
    current.web = true;
    const { port, token } = JSON.parse(await readFile(connection, "utf8"));
    async function rpc(method, ...args) {
      const response = await fetch("http://127.0.0.1:" + port + "/rpc", {
        method: "POST",
        headers: {
          authorization: "Bearer " + token,
          origin: "http://127.0.0.1:5187",
          "content-type": "application/json",
        },
        body: JSON.stringify({ method, args }),
      });
      const reply = await response.json();
      if (!reply.ok) throw Error(reply.error);
      return reply.value;
    }
    try {
      assert.deepEqual(
        (await rpc("plugins")).plugins.map((p) => p.id).sort(),
        catalog.plugins.map((p) => p.id).sort(),
      );
      assert.equal((await rpc("listSuiteRuns"))[0].runId, runId);
      const settled = await rpc("suiteDetail", runId);
      assert.equal(settled.canStop, false);
      assert.equal(settled.canRepeat, true);
      assert.equal(settled.repeatBlockedReason, undefined);
      await assert.rejects(rpc("stopSuite", runId, live.hostId));
      const repeat = await rpc("previewSuite", {
        ...input(selection),
        repeatOf: runId,
      });
      assert.equal(repeat.input.repeatOf, runId);
      assert.equal(repeat.steps.length, 1);
      await rpc("previewSuite", input(selection));
      await assert.rejects(
        rpc("startSuite", repeat.confirmation),
        (e) => !!suiteStartRejection(e),
      );
      const previewRepeat = () =>
        rpc("previewSuite", {
          ...input(selection),
          draftId: "before-loss",
          repeatOf: runId,
        });
      const beforeLoss = await previewRepeat();
      // Simulate an interrupted write in the isolated suite journal. The
      // original child and receipt are still readable after a host restart.
      const records = new SuiteRecords(join(data, "plugins/.suite-runs"));
      const original = await records.read(runId);
      const pending = structuredClone(original);
      const step = pending.steps[0];
      pending.steps[0] = { stepId: step.stepId, state: "unknown" };
      await records.save(pending);
      const checkPending = async (state) => {
        const result = await rpc("suiteDetail", runId);
        assert.equal(result.steps[0].state, state);
        assert.equal(result.canRepeat, false);
        assert.match(result.repeatBlockedReason, /待核对/);
        assert.equal(result.canStop, false);
        await assert.rejects(
          rpc("previewSuite", { ...input(selection), repeatOf: runId }),
          (e) => e.message === result.repeatBlockedReason,
        );
        assert.deepEqual(await records.read(runId), pending);
        assert.equal(started, 1);
        return result;
      };
      const recovered = await checkPending("finished");
      assert.equal(recovered.steps[0].verified, true);
      assert.deepEqual(recovered.steps[0].taskRef, step.taskRef);
      // A projected result or a plain error is not a definitive start refusal.
      assert.equal(
        suiteStartRejection(Error(recovered.repeatBlockedReason)),
        undefined,
      );
      const expectRevoked = () =>
        assert.rejects(rpc("startSuite", beforeLoss.confirmation), (e) =>
          suiteStartRejection(e)?.endsWith(recovered.repeatBlockedReason),
        );
      await expectRevoked();
      assert.equal((await rpc("listSuiteRuns")).length, 1);

      // A later sealed refusal likewise changes only the displayed state.
      t.mock.method(PluginHost.prototype, "resolveStart", async (ref) => ({
        ...ref,
        status: "not-accepted",
        sealed: true,
        reason: "未受理",
      }));
      await checkPending("blocked");

      // Even a late duplicate after recovery must not acquire a fresh permit.
      await records.save(original);
      await expectRevoked();
      assert.equal((await rpc("suiteDetail", runId)).canRepeat, true);
      const lostSource = await previewRepeat();
      const journal = (id) => join(data, "plugins/.suite-runs", id + ".json");
      await rm(journal(runId));
      await assert.rejects(rpc("startSuite", lostSource.confirmation), (e) =>
        suiteStartRejection(e)?.includes("无法读取原轮记录"),
      );
      await records.save(original);
      await assert.rejects(
        rpc("startSuite", lostSource.confirmation),
        (e) => !!suiteStartRejection(e),
      );

      const switching = await previewRepeat();
      t.mock.method(
        PluginHost.prototype,
        "ready",
        () => {
          throw Error("host switching");
        },
        { times: 1 },
      );
      await assert.rejects(rpc("startSuite", switching.confirmation), (e) =>
        suiteStartRejection(e)?.includes("宿主正在切换"),
      );

      // A conflicting id, unreadable new request or uncertain first write
      // must keep the UI watching the original request, even after a retry.
      const uncertain = (confirmation) =>
        assert.rejects(
          rpc("startSuite", confirmation),
          (e) => suiteStartRejection(e) === undefined,
        );
      assert.deepEqual(await rpc("startSuite", original.plan.confirmation), {
        runId,
      });
      await uncertain({ ...original.plan.confirmation, planId: randomUUID() });
      const fresh = await previewRepeat();
      assert.equal(fresh.canStart, true);
      await writeFile(journal(fresh.confirmation.requestId), "broken");
      await uncertain(fresh.confirmation);
      await rm(journal(fresh.confirmation.requestId));
      const retry = await previewRepeat();
      const write = t.mock.method(SuiteRecords.prototype, "save", async () => {
        throw Error("simulated journal failure");
      });
      await uncertain(retry.confirmation);
      assert.equal(write.mock.callCount(), 1);
      write.mock.restore();
      await uncertain(retry.confirmation);

      // Exercise real temp-file creation failure in the disposable journal.
      // Read-only directory permissions don't exclude root or Windows.
      if (process.platform !== "win32" && process.getuid() !== 0) {
        const collision = await previewRepeat();
        const occupied = journal(collision.confirmation.requestId);
        await symlink(join(temp, "absent"), occupied);
        const dir = join(data, "plugins/.suite-runs");
        const mode = (await stat(dir)).mode & 0o777;
        const refused = (confirmation) =>
          assert.rejects(rpc("startSuite", confirmation), (e) =>
            suiteStartRejection(e)?.includes("无法写入启动记录"),
          );
        await chmod(dir, 0o555);
        let denied;
        try {
          await uncertain(collision.confirmation);
          denied = (await previewRepeat()).confirmation;
          await refused(denied);
        } finally {
          await chmod(dir, mode);
          await rm(occupied);
        }
        await assert.rejects(records.read(denied.requestId), {
          code: "ENOENT",
        });
        await refused(denied);
        await uncertain({ ...denied, planId: randomUUID() });
      }
      assert.equal((await rpc("listSuiteRuns")).length, 1);
      assert.equal(started, 1);

      // Publish the real record, then lose the reply. A duplicate resolves
      // the same request without dispatching or treating it as refused.
      const published = (await previewRepeat()).confirmation;
      const save = SuiteRecords.prototype.save;
      const lost = t.mock.method(
        SuiteRecords.prototype,
        "save",
        async function (run, first) {
          await save.call(this, run, first);
          throw Error("simulated failure after publication");
        },
      );
      await uncertain(published);
      lost.mock.restore();
      const partial = await rpc("suiteDetail", published.requestId);
      assert.deepEqual(partial.plan.confirmation, published);
      assert.equal(partial.outcome, "unknown");
      assert.equal(partial.canRepeat, false);
      assert.deepEqual(await rpc("startSuite", published), {
        runId: published.requestId,
      });
      assert.equal((await rpc("listSuiteRuns")).length, 2);
      assert.equal(started, 1);
    } finally {
      current.web = false;
      await close();
    }
  },
);
