// node --experimental-test-module-mocks tests/bundled-environment.mjs <trusted integrated resources>
// Compiled host + preload. Replace only Electron transport/window, never launch the product.
import assert from "node:assert/strict";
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
import { StartLedger } from "../dist-electron/main/plugin-host/start-ledger.js";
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
  await write(original);
  const { request, preview, ref } = queuedTargetFixture();
  const ledger = new StartLedger(join(data, "plugins"));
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
