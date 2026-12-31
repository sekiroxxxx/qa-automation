// node --experimental-test-module-mocks tests/bundled-environment.mjs <trusted integrated resources>
// Compiled host + preload. Replace only Electron transport/window, never launch the product.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { queuedTargetFixture } from "../../contracts/automation/tests/fixtures/coordination.mjs";
import { StartLedger, startRef } from "../dist-electron/main/plugin-host/start-ledger.js";
import { PluginHost } from "../dist-electron/main/plugin-host/index.js";
import { treeDigest } from "../scripts/runtime-digest.mjs";
import { verifyRuntimeFiles } from "../scripts/verify-runtime.mjs";

test("confirmed paired environment, next boot only", async (t) => {
  assert.ok(process.argv[2], "请提供可信集成包的运行根目录");
  const temp = await realpath(await mkdtemp(join(tmpdir(), "qa-environment-")));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, "配套 resources");
  for (const name of ["app", "runtime", "plugins"])
    await cp(join(resolve(process.argv[2]), name), join(root, name), {
      recursive: true,
    });
  const { node, buildId } = await verifyRuntimeFiles(root);
  const plugins = join(root, "plugins");
  const target = { pluginsDirectory: plugins, nodePath: node, buildId };
  const external = join(temp, "external");
  await cp(join(plugins, "creator-build"), join(external, "creator-build"), {
    recursive: true,
  });
  const data = join(temp, "data");
  await mkdir(data);
  const file = join(data, "settings-v2.json");
  const output = join(temp, "custom");
  const original = {
    pluginsDirectory: external,
    nodePath: process.execPath,
    outputDirectory: output,
    outputDirectories: [join(temp, "history")],
    retained: { key: true },
  };
  const write = (value) => writeFile(file, JSON.stringify(value));
  const read = () => readFile(file, "utf8");
  const marker = join(data, "personal-v3.json");
  await writeFile(marker, "untouched");
  process.env.QA_DATA_DIR = data;
  process.env.QA_AUTOMATION_NODE = original.nodePath;
  process.env.QA_PLUGINS_DIR = external;
  process.resourcesPath = root;

  let current;
  class Window extends EventEmitter {
    constructor(options) {
      super();
      current.preload = options.webPreferences.preload;
      current.sender = this.webContents = {
        mainFrame: {},
        session: { setPermissionRequestHandler() {} },
        on() {},
        setWindowOpenHandler() {},
      };
    }
    removeMenu() {}
    async loadFile() {}
  }
  t.mock.module("electron", {
    namedExports: {
      app: {
        isPackaged: true,
        getAppPath: () => join(process.resourcesPath, "app"),
        setName() {},
        getPath: () => data,
        setPath() {},
        requestSingleInstanceLock: () => true,
        whenReady: async () => {},
        quit() {},
        on(name) {
          if (name === "window-all-closed") current.ready.resolve();
        },
      },
      BrowserWindow: Window,
      Menu: { setApplicationMenu() {} },
      shell: {},
      dialog: {
        showErrorBox(_, msg) {
          current.ready.reject(Error(msg));
        },
      },
      ipcMain: {
        handle(name, fn) {
          current.handlers.set(name, fn);
        },
      },
    },
  });
  let generation = 0;
  async function boot() {
    current = { handlers: new Map(), ready: Promise.withResolvers() };
    await import("../dist-electron/main/index.js?environment=" + ++generation);
    await current.ready.promise;
    const { sender, handlers, preload } = current;
    let api;
    const electron = {
      contextBridge: {
        exposeInMainWorld(_, value) {
          api = value;
        },
      },
      ipcRenderer: {
        invoke: async (key, ...args) =>
          structuredClone(
            await handlers.get(key)(
              { sender, senderFrame: sender.mainFrame },
              ...structuredClone(args),
            ),
          ),
      },
    };
    runInNewContext(await readFile(preload, "utf8"), {
      exports: {},
      require: () => electron,
    });
    return api;
  }
  await write(original);
  const normal = await boot();
  const settings = await normal.getSettings();
  assert.deepEqual(settings.bundledEnvironment, target);
  assert.equal(settings.nodePath, original.nodePath);
  const loaded = await normal.plugins();
  assert.equal(loaded.sources["creator-build"].bundled, false);
  const confirm = { confirmed: true, settings };
  const before = await read();
  await assert.rejects(
    normal.useBundledEnvironment({ confirmed: false, settings }),
    /确认/,
  );
  await assert.rejects(
    normal.useBundledEnvironment({
      ...confirm,
      settings: { ...settings, nodePath: node },
    }),
    /确认/,
  );
  assert.equal(await read(), before);
  const moved = join(temp, "missing");
  await rename(node, moved);
  await assert.rejects(normal.useBundledEnvironment(confirm), /核验失败/);
  await rename(moved, node);
  await mkdir(join(plugins, "extra"));
  await assert.rejects(normal.useBundledEnvironment(confirm), /混装/);
  await rm(join(plugins, "extra"), { recursive: true });
  assert.equal(await read(), before);
  await write({ ...original, nodePath: "changed" });
  await assert.rejects(normal.useBundledEnvironment(confirm), /原设置已变化/);
  assert.equal(JSON.parse(await read()).nodePath, "changed");
  await write(original);
  await normal.useBundledEnvironment(confirm);
  assert.deepEqual(JSON.parse(await read()), {
    ...original,
    pluginsDirectory: plugins,
    nodePath: node,
  });
  assert.deepEqual(await normal.plugins(), loaded);
  assert.equal((await normal.getSettings()).restartRequired, true);
  await assert.rejects(normal.saveSettings({}), /重新打开/);
  const next = await boot();
  const fresh = await next.getSettings();
  assert.equal(fresh.nodePath, node);
  assert.equal(fresh.pluginsDirectory, plugins);
  const catalog = await next.plugins();
  assert.notEqual(catalog.hostId, loaded.hostId);
  assert.deepEqual(catalog.errors, []);
  for (const id of ["creator-build", "pink-editor", "pink-build"]) {
    assert.equal(catalog.sources[id].bundled, true);
    assert.equal(catalog.sources[id].workbenchBuild, buildId);
  }
  t.diagnostic(JSON.stringify({ buildId, sources: catalog.sources }));

  for (const oldNode of [process.execPath, join(temp, "deleted")]) {
    await write({ ...original, pluginsDirectory: plugins, nodePath: oldNode });
    const failed = await boot();
    assert.equal((await failed.plugins()).plugins.length, 0);
    const old = await failed.getSettings();
    assert.equal(old.nodePath, oldNode);
    await failed.useBundledEnvironment({ confirmed: true, settings: old });
    assert.equal(JSON.parse(await read()).nodePath, node);
  }
  const ledger = new StartLedger(join(data, "plugins"));
  await t.test("a delayed PinK receipt survives recovery from the Creator error page", async () => {
    // PinK is present but Creator isn't. The manual picker retains the current Node.
    const pink = join(temp, "pink-only");
    for (const id of ["pink-editor", "pink-build"])
      await cp(join(plugins, id), join(pink, id), { recursive: true });
    const manual = async (api, pluginsDirectory, override) => api.saveSettings({
      pluginsDirectory,
      nodePath: override ?? (await api.getSettings()).nodePath,
      outputDirectory: output,
    });
    const paired = async (api) => api.useBundledEnvironment({
      confirmed: true, settings: await api.getSettings(),
    });
    const executable = join(temp, "PinK.exe");
    await writeFile(executable, "metadata only");
    await mkdir(join(temp, "resources/app"), { recursive: true });
    await writeFile(join(temp, "resources/app/product.json"),
      JSON.stringify({ nameShort: "PinK", pinkVersion: "fixture", commit: "fixture" }));
    const projectPath = join(temp, "project");
    await cp(resolve(import.meta.dirname, "../../plugins/pink-build/fixtures/failure-continuation/project"),
      projectPath, { recursive: true });
    const suite = JSON.parse(await readFile(new URL("../examples/pink-editor-only.json", import.meta.url), "utf8"));
    const pendingEditor = async (api) => {
      const plan = await api.previewSuite({
        requestId: randomUUID(), draftId: "editor", inputRev: 1, suite,
        environment: { executable, projectPath, port: 9333, version: "fixture" },
      });
      assert.ok(plan.canStart);
      const { request, preview, context, source, pluginVersion } = plan.steps[0];
      // Persist the point just before acknowledgment. No plugin start is sent.
      await ledger.begin({ request, preview, context }, pluginVersion, source.entry, output, true, source);
      return startRef(preview);
    };
    const lateRefusal = async (api, ref) => {
      const dir = join(data, "plugins", ref.pluginId, "starts");
      await mkdir(dir, { recursive: true });
      const receipt = { ...ref, status: "not-accepted", sealed: true, reason: "declined" };
      await writeFile(join(dir, ref.previewId + ".json"), JSON.stringify(receipt), { flag: "wx" });
      assert.deepEqual(await api.resolveStart(ref), receipt);
      assert.deepEqual(await api.resolveStart(ref), receipt);
    };

    await write({ ...original, pluginsDirectory: pink, nodePath: node });
    const ref = await pendingEditor(await boot());
    const reopened = await boot();
    const current = await reopened.plugins();
    assert.ok(!current.sources["creator-build"]);
    const saved = await read();
    await assert.rejects(paired(reopened), /核对原请求/);
    await assert.rejects(manual(reopened, plugins), /核对原请求/);
    assert.equal(await read(), saved);
    assert.deepEqual(await reopened.plugins(), current);
    assert.deepEqual(await reopened.listPendingStarts(), [ref]);

    // Simulate a machine whose old preference already points elsewhere.
    await write({ ...original, pluginsDirectory: moved, nodePath: node });
    const missing = await boot();
    assert.equal((await missing.resolveStart(ref)).status, "unknown");
    await manual(missing, pink);
    assert.deepEqual(await missing.listPendingStarts(), [ref]);
    await lateRefusal(missing, ref);
    await manual(missing, plugins);
    assert.ok((await missing.plugins()).sources["creator-build"].bundled);

    // Conversely a bundled original with stale Node settings needs the paired restore.
    const bundled = await pendingEditor(missing);
    await write({ ...original, pluginsDirectory: plugins, nodePath: moved });
    await paired(await boot());
    const restored = await boot();
    await lateRefusal(restored, bundled);
    assert.deepEqual(await restored.listPendingStarts(), []);

    // An empty override is an IPC input. The Creator picker sends the current path.
    await write({ ...original, pluginsDirectory: pink });
    const prior = await pendingEditor(await boot());
    await write({ ...original, pluginsDirectory: moved });
    const sameDefault = await boot();
    const effective = await manual(sameDefault, pink, "");
    assert.equal(JSON.parse(await read()).nodePath, "");
    assert.equal(effective.nodePath, original.nodePath);
    assert.deepEqual(await (await boot()).getSettings(), await sameDefault.getSettings());
    await lateRefusal(sameDefault, prior);

    const legacyNode = join(temp, "legacy-node");
    await cp(node, legacyNode);
    await write({ ...original, pluginsDirectory: pink, nodePath: legacyNode });
    const stale = await pendingEditor(await boot());
    await write({ ...original, pluginsDirectory: moved, nodePath: legacyNode });
    const otherDefault = await boot();
    const unchanged = await read();
    await assert.rejects(manual(otherDefault, pink, ""), /核对原请求/);
    assert.equal(await read(), unchanged);

    // A missing Node cannot be silently replaced by a different runtime.
    const offline = join(temp, "node-offline");
    await rename(legacyNode, offline);
    const invalid = await boot();
    const oldSettings = await read();
    await assert.rejects(manual(invalid, pink), /Node.js/);
    await assert.rejects(paired(invalid), /核对原请求/);
    assert.equal(await read(), oldSettings);
    assert.deepEqual(await invalid.listPendingStarts(), [stale]);
    await rename(offline, legacyNode);
    await manual(invalid, pink);
    assert.equal((await invalid.getSettings()).nodePath, legacyNode);
    await lateRefusal(invalid, stale);
  });
  await write(original);
  const { request, preview, ref } = queuedTargetFixture();
  await ledger.begin({ request, preview }, "1", external, output, true);
  const pending = await boot();
  const starts = await pending.listPendingStarts();
  assert.deepEqual(starts, [ref]);
  const snapshot = await treeDigest(data);
  await assert.rejects(pending.useBundledEnvironment(confirm), /核对原请求/);
  assert.equal(await treeDigest(data), snapshot);
  const host = new PluginHost({
    ...original,
    dataDirectory: join(temp, "busy"),
  });
  t.mock.getter(host.suites, "busy", () => true);
  await assert.rejects(
    host.changeSettings(async () => assert.fail(), "restart"),
    /收尾/,
  );
  host.ready();

  // A rejection before the first write can leave only an in-memory receipt.
  const { descriptor, waiting, rejected } = queuedTargetFixture();
  let receipt = waiting;
  const noStart = new PluginHost({
    ...original,
    dataDirectory: join(temp, "no-start"),
  });
  noStart.plugins.set(ref.pluginId, {
    cancelConfirmation: async () => receipt,
    resolveStart: async () => receipt,
    list: async () => [],
    start: () => assert.fail("unexpected dispatch"),
  });
  noStart.descriptors.push(descriptor);
  noStart.sources.set(ref.pluginId, { entry: join(temp, "absent.mjs") });
  noStart.previews.set(ref.pluginId + ":" + preview.id, { request, preview });
  await assert.rejects(noStart.start(ref.pluginId, preview.id), /执行器来源/);
  assert.deepEqual(await noStart.listPendingStarts(), []);
  assert.equal((await noStart.resolveStart(ref)).status, "unknown");
  const attempt = () => noStart.changeSettings(async () => "saved", "restart");
  await assert.rejects(attempt(), /核对原请求/);
  receipt = rejected;
  assert.equal((await noStart.resolveStart(ref)).status, "not-accepted");
  assert.equal(await attempt(), "saved");
  // A reported end time alone doesn't settle a live handoff. No artifact is
  // consulted to decide if a completed, released operation is still pending.
  const handoff = { released: false, pending: true, restoration: "unknown" };
  const row = { taskRef: { pluginId: "sample", taskId: "T" }, handoff };
  t.mock.method(noStart.suites.records, "history", async (visit) =>
    visit({
      plan: {
        confirmation: { hostId: noStart.hostId },
        input: { requestId: "original" },
      },
      steps: [row],
      finishedAt: "finished",
    }),
  );
  await assert.rejects(attempt(), /original/);
  handoff.pending = false;
  handoff.released = true;
  await assert.rejects(attempt(), /original/);
  handoff.restoration = "restored";
  assert.equal(await attempt(), "saved");
  const gate = Promise.withResolvers();
  const scan = t.mock.method(noStart, "listPendingStarts", () => gate.promise);
  const saving = attempt();
  assert.equal(scan.mock.callCount(), 1);
  assert.throws(() => noStart.ready(), /正在切换/);
  gate.resolve([]);
  assert.equal(await saving, "saved");
  noStart.ready();

  process.resourcesPath = join(temp, "standalone");
  const standalone = await boot();
  assert.equal((await standalone.getSettings()).bundledEnvironment, undefined);
  await assert.rejects(standalone.useBundledEnvironment(confirm), /未提供/);
  assert.equal(await readFile(marker, "utf8"), "untouched");
  assert.equal(await read(), before);
});
