// Opt-in: node qa-workbench/tests/suite-runtime.mjs <staged resources>
// Exercise the desktop's actual resolver and host without Electron. Never start a task.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

if (process.argv.length !== 3) throw Error("请传入本版内部运行根目录");
const tmp = await realpath(await mkdtemp(join(tmpdir(), "suite-runtime-")));
const repo = resolve(import.meta.dirname, "../..");
const root = join(tmp, "移动后的 resources");
const app = join(root, "app");
const node = join(
  root,
  "runtime",
  process.platform === "win32" ? "node.exe" : "node",
);
const plugins = join(root, "plugins");
const data = join(tmp, "data");
const project = join(tmp, "project");
const executable = join(tmp, "PinK.exe");
const info = join(app, "build-info.json");
const hosts = [];
try {
  await cp(resolve(process.argv[2]), join(tmp, "copy"), { recursive: true });
  await rename(join(tmp, "copy"), root);
  await cp(
    join(repo, "plugins/pink-build/fixtures/failure-continuation/project"),
    project,
    { recursive: true },
  );
  await mkdir(join(tmp, "resources/app"), { recursive: true });
  await writeFile(
    join(tmp, "resources/app/product.json"),
    '{"pinkVersion":"fixture","nameShort":"PinK"}',
  );
  await writeFile(executable, "offline only");
  const script = join(app, "scripts/suite.mjs");
  function cli(dir, args, expected = 0) {
    const result = spawnSync(node, [script, "--data", dir, ...args], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, PATH: "", NODE_OPTIONS: "", NODE_PATH: "" },
      maxBuffer: 8 * 1024 * 1024,
    });
    assert.equal(result.status, expected, result.stderr);
    return result;
  }
  const web = [
    "--suite",
    join(repo, "qa-workbench/examples/pink-web-only.json"),
    "--executable",
    executable,
    "--project",
    project,
  ];
  const from = (path) => import(pathToFileURL(join(root, path)).href);
  const module = (name) =>
    from("app/dist-electron/main/plugin-host/" + name + ".js");
  const { workbenchRuntime } = await module("runtime");
  const { SettingsStore } = await from("app/dist-electron/main/settings.js");
  const { PluginHost } = await module("index");
  const { StartLedger } = await module("start-ledger");
  const { SuiteRecords } = await module("suite-record");
  const { startReceipts } = await from(
    "plugins/pink-build/dist/connectors/step.js",
  );
  const runtime = await workbenchRuntime(app);
  const initial = await readFile(info, "utf8");
  const original = JSON.parse(initial);
  assert.equal(runtime.workbenchBuild, original.buildId);
  assert.equal(runtime.nodePath, node);
  assert.equal(runtime.pluginsDirectory, plugins);
  const desktop = async (choice = {}) => {
    const preferences = {
      pluginsDirectory: runtime.pluginsDirectory,
      nodePath: runtime.nodePath,
      outputDirectory: join(data, "automation"),
      ...choice,
    };
    const host = new PluginHost({
      ...preferences,
      ...(await runtime.hostOptions(preferences)),
      dataDirectory: join(data, "plugins"),
    });
    hosts.push(host);
    return host.load();
  };
  const catalog = await desktop();
  assert.deepEqual(catalog.errors, []);
  assert.equal(catalog.sources["pink-editor"].bundled, true);
  const plan = JSON.parse(cli(data, web).stdout);
  const [{ request, preview, context, source, pluginVersion }] = plan.steps;
  assert.equal(source.workbenchBuild, original.buildId);
  assert.deepEqual(catalog.sources["pink-build"], source);
  // A dependency outside the entry fingerprint can change while the desktop
  // is idle, or between two steps. Neither check needs to start a task.
  const dependency = join(
    plugins,
    "pink-build/node_modules/playwright-core/package.json",
  );
  const bytes = await readFile(dependency);
  await writeFile(dependency, Buffer.concat([bytes, Buffer.from("\n")]));
  await assert.rejects(
    hosts[0].suites.preview({ ...plan.input, requestId: randomUUID() }),
    /步骤 1.*pink-build 的文件或依赖/,
  );
  await assert.rejects(
    hosts[0].confirmSuiteSource(preview.pluginId, source.entry),
    /pink-build 的文件或依赖/,
  );
  await writeFile(dependency, bytes);
  await hosts[0].confirmSuiteSource(preview.pluginId, source.entry);
  const other = await desktop({ nodePath: process.execPath });
  assert.match(other.errors.join(" "), /配套的 Node/);
  assert.equal(other.plugins.length, 0);
  const external = join(tmp, "external");
  await cp(join(plugins, "pink-build"), join(external, "pink-build"), {
    recursive: true,
  });
  const selected = await desktop({
    pluginsDirectory: external,
    nodePath: process.execPath,
  });
  assert.equal(selected.sources["pink-build"].bundled, false);
  assert.equal(
    selected.sources["pink-build"].entry,
    join(
      external,
      "pink-build",
      original.bundledPlugins.find((p) => p.id === "pink-build").entry,
    ),
  );
  const reader = join(plugins, "pink-editor/shared/scene-panels.mjs");
  await rename(reader, reader + ".bak");
  const partial = await desktop();
  assert.match(partial.errors.join(" "), /pink-editor/);
  assert.deepEqual(
    partial.plugins.map((p) => p.id),
    catalog.plugins.map((p) => p.id).filter((id) => id !== "pink-editor"),
  );
  await rename(reader + ".bak", reader);

  const alias = join(tmp, "alias");
  await symlink(plugins, alias, "junction");
  assert.throws(() => runtime.storage.userData(root), /QA_DATA_DIR/);
  assert.throws(
    () => runtime.storage.userData(join(alias, "new")),
    /QA_DATA_DIR/,
  );
  runtime.storage.userData(data);
  const attachmentRoot = join(tmp, "linked-attachments");
  await mkdir(attachmentRoot);
  await symlink(app, join(attachmentRoot, "attachments"), "junction");
  assert.throws(() => runtime.storage.userData(attachmentRoot), /attachments/);
  const scopes = join(tmp, "linked-scopes");
  await mkdir(join(scopes, "plugins/.confirmed-scopes"), { recursive: true });
  await symlink(
    plugins,
    join(scopes, "plugins/.confirmed-scopes/pink-build"),
    "junction",
  );
  assert.throws(() => runtime.storage.userData(scopes), /confirmed-scopes/);
  const linked = join(tmp, "data-with-linked-receipts");
  const receipts = join(linked, "plugins", "pink-build");
  await mkdir(receipts, { recursive: true });
  await symlink(
    join(plugins, "pink-build"),
    join(receipts, "starts"),
    "junction",
  );
  for (const dir of [
    ".",
    linked,
    scopes,
    join(app, "missing"),
    join(root, "runtime"),
    join(alias, "new"),
  ])
    assert.match(cli(dir, web, 1).stderr, /--data 与安装输入目录重叠/);
  assert.deepEqual(JSON.parse(cli(".", ["--list"]).stdout), []);
  assert.equal(
    JSON.parse(cli(join(root, "qa-data"), web).stdout).canStart,
    true,
  );

  const id = plan.input.requestId;
  const state = join(data, "plugins");
  const runs = new SuiteRecords(join(state, ".suite-runs"));
  await runs.save(
    {
      plan,
      startedAt: new Date().toISOString(),
      stopRequested: false,
      steps: [{ stepId: request.suite.stepId, state: "dispatching" }],
    },
    true,
  );
  await new StartLedger(state).begin(
    { request, preview, context },
    pluginVersion,
    source.entry,
    join(data, "automation"),
    true,
    source,
  );
  await startReceipts(
    join(state, preview.pluginId),
    preview.pluginId,
    preview.chainId,
  ).decline(preview.requestId, preview.id, "原请求已明确拒绝");
  // A pre-existing preference must be visible for correction. The broken host
  // can still read the original run but must not instantiate a writer there.
  const defaults = { pluginsDirectory: plugins, nodePath: node };
  const store = new SettingsStore(data, defaults, runtime.storage);
  const badOutput = JSON.stringify({ outputDirectory: plugins });
  await writeFile(store.file, badOutput);
  const stored = await store.read();
  assert.equal(stored.outputDirectory, plugins);
  const disabled = await desktop(stored);
  assert.equal(disabled.plugins.length, 0);
  assert.match(disabled.errors.join(" "), /测试输出目录与安装输入目录重叠/);
  assert.equal((await hosts.at(-1).suites.detail(id)).plan.input.requestId, id);
  await assert.rejects(
    store.save({ ...defaults, outputDirectory: join(alias, "new") }),
    /测试输出目录/,
  );
  await assert.rejects(realpath(join(plugins, "new")), { code: "ENOENT" });
  assert.equal(await readFile(store.file, "utf8"), badOutput);
  const custom = join(tmp, "independent-output");
  const corrected = await store.save({ ...defaults, outputDirectory: custom });
  assert.ok(corrected.outputDirectories.includes(plugins));
  assert.deepEqual((await desktop(corrected)).errors, []);
  const active = hosts.at(-1);
  const next = () =>
    active.suites.preview({ ...plan.input, requestId: randomUUID() });
  // The output can be redirected after loading. Hit the exact Web location.
  const webOut = join(custom, "pink-build");
  await symlink(join(plugins, "pink-build"), webOut, "junction");
  await assert.rejects(next(), /步骤 1.*测试输出目录/);
  await rm(webOut);
  const safe = await next();
  assert.equal(safe.canStart, true);
  assert.ok(
    JSON.parse(
      await readFile(
        join(webOut, safe.steps[0].preview.id, "cases.json"),
        "utf8",
      ),
    ),
  );
  await runtime.verifySelection(root, node, ["pink-build"]);

  const verifier = join(app, "scripts/verify-runtime.mjs");
  await rename(info, info + ".bak");
  await rename(verifier, verifier + ".bak");
  const damaged = workbenchRuntime(app);
  await assert.rejects(
    damaged.verifySelection(root, node, ["pink-build"]),
    /build-info/,
  );
  assert.match(cli(data, web, 1).stderr, /build-info/);
  const fromSource = spawnSync(
    process.execPath,
    [
      join(repo, "qa-workbench/scripts/suite.mjs"),
      "--runtime-root",
      root,
      "--data",
      plugins,
      ...web,
    ],
    { encoding: "utf8" },
  );
  assert.equal(fromSource.status, 1, fromSource.stderr);
  assert.match(fromSource.stderr, /配套的 Node/);
  await assert.rejects(realpath(join(plugins, "automation")), {
    code: "ENOENT",
  });
  await rename(verifier + ".bak", verifier);
  await rename(info + ".bak", info);
  const dev = join(tmp, "src", "app");
  await mkdir(dev, { recursive: true });
  assert.equal(workbenchRuntime(dev).storage, undefined);
  assert.equal(workbenchRuntime(app, root).storage, undefined);
  const recover = () => {
    const report = JSON.parse(cli(data, ["--recover", id], 1).stdout);
    assert.equal(report.canRepeat, false);
    return report.steps[0];
  };
  const replacement = JSON.stringify({ ...original, buildId: randomUUID() });
  await writeFile(info, replacement);
  assert.equal(recover().state, "unknown");
  await writeFile(info, initial);
  assert.equal(recover().reason, "原请求已明确拒绝");
  await writeFile(info, replacement);
  await rename(plugins, join(tmp, "removed"));
  assert.equal(recover().reason, "原请求已明确拒绝");
  assert.equal(
    JSON.parse(cli(data, ["--view", id], 1).stdout).steps[0].state,
    "blocked",
  );
  assert.equal((await runs.read(id)).steps[0].state, "dispatching");
  console.log(
    "桌面与 CLI 来源一致，外置选择、错 Node、局部缺件、数据隔离及装配更换后的原请求核对通过",
  );
} finally {
  await Promise.all(hosts.map((host) => host.shutdown()));
  await rm(tmp, { recursive: true, force: true });
}
