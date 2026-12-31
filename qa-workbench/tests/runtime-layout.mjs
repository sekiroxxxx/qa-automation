// Targeted offline inspection of a disposable copy. No product, start or recover calls.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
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

const nodeOnly = process.argv.length === 4 && process.argv[3] === "--node-only";
if (process.argv.length !== 3 && !nodeOnly)
  throw Error("请传入 stage-runtime.mjs 生成的运行根目录 [--node-only]");
const source = resolve(process.argv[2]);
await readFile(join(source, "app/build-info.json"));
const repo = resolve(import.meta.dirname, "../..");
const tmp = await realpath(await mkdtemp(join(tmpdir(), "qa-layout-")));
const root = join(tmp, "已移动 resources");
const bin = join(
  root,
  "runtime",
  process.platform === "win32" ? "node.exe" : "node",
);
const app = join(root, "app");
const cli = join(app, "scripts/suite.mjs");
const verify = join(app, "scripts/verify-runtime.mjs");
const data = join(tmp, "data");
const executable = join(tmp, "PinK.exe");
const project = join(tmp, "project");
const plugins = join(root, "plugins");
const env = { ...process.env, PATH: "" };
delete env.NODE_PATH;
delete env.NODE_OPTIONS;

function run(args, error, node = bin) {
  const result = spawnSync(node, args, {
    encoding: "utf8",
    cwd: tmp,
    env,
    maxBuffer: 8 * 1024 ** 2,
  });
  if (result.error) throw result.error;
  if (error) {
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, error);
  } else assert.equal(result.status, 0, result.stderr);
  return result;
}
const preview = (name, target = root) => [
  cli,
  "--runtime-root",
  target,
  "--data",
  data,
  "--suite",
  join(tmp, name + ".json"),
  "--executable",
  executable,
  "--project",
  project,
  "--port",
  "9222",
  "--version",
  "fixture",
];

async function checkLayout() {
  await cp(source, join(tmp, "original"), { recursive: true });
  await rename(join(tmp, "original"), root);
  const info = JSON.parse(run([verify]).stdout);
  console.log("安装核对", info);
  // Run this check from a different Node version to exercise an external host.
  if (nodeOnly)
    assert.notEqual(
      process.version,
      info.version,
      "请用不同版本 Node 模拟外部宿主",
    );
  const { verifyRuntime } = await import(pathToFileURL(verify).href);
  const { workbenchRuntime } = await import(
    pathToFileURL(join(app, "dist-electron/main/plugin-host/runtime.js")).href
  );
  const desktop = await workbenchRuntime(app);
  const checkHost = () =>
    desktop.verifySelection(root, desktop.nodePath, ["pink-editor"]);
  await checkHost();
  const options = {
    runtimeRoot: root,
    nodePath: bin,
    pluginIds: ["pink-editor"],
  };
  const hosted = await verifyRuntime(options);
  assert.equal(hosted.node, bin);
  assert.equal(hosted.version, info.version);
  assert.deepEqual(hosted.plugins, ["pink-editor", "pink-build"]);
  await assert.rejects(
    verifyRuntime({ ...options, nodePath: process.execPath }),
    /配套的 Node 运行时/,
  );
  const file = join(app, "build-info.json");
  const bytes = await readFile(file);
  const changed = JSON.parse(bytes);
  changed.bundledNode.version = "v0.0.0";
  await writeFile(file, JSON.stringify(changed));
  run([verify], /配套的 Node 版本与装配清单不匹配/);
  await assert.rejects(checkHost(), /装配清单已变化/);
  await writeFile(file, bytes);
  await rename(bin, bin + ".original");
  await writeFile(bin, "not a program");
  await assert.rejects(verifyRuntime(options), /配套的 Node 运行时/);
  // Even if the replacement's digest and manifest agree, use the host's
  // original manifest. Do not probe the new file as a program.
  changed.bundledNode.sha256 = createHash("sha256")
    .update(await readFile(bin))
    .digest("hex");
  changed.bundledNode.version = process.version;
  await writeFile(file, JSON.stringify(changed));
  await assert.rejects(checkHost(), /装配清单已变化/);
  await writeFile(file, bytes);
  await rm(bin);
  await rename(bin + ".original", bin);
  await checkHost();
  assert.equal((await verifyRuntime(options)).version, info.version);
  console.log(
    "宿主",
    process.version,
    "配套 Node",
    hosted.version,
    "路径、版本、内容反例及回退通过",
  );
  if (nodeOnly) return;
  const hostURL = pathToFileURL(
    join(app, "dist-electron/main/plugin-host/index.js"),
  );
  const catalog = JSON.parse(
    run([
      "--input-type=module",
      "-e",
      `
    import { PluginHost } from ${JSON.stringify(hostURL.href)};
    const host = new PluginHost({ pluginsDirectory: process.argv[1], dataDirectory: process.argv[2],
      outputDirectory: process.argv[3], nodePath: process.execPath });
    try { console.log(JSON.stringify(await host.load())) } finally { await host.shutdown() }
  `,
      plugins,
      join(data, "plugins"),
      join(data, "automation"),
    ]).stdout,
  );
  assert.deepEqual(catalog.errors, []);
  assert.deepEqual(catalog.plugins.map((p) => p.id).sort(), info.plugins);
  for (const plugin of catalog.plugins) {
    const dir = join(plugins, plugin.id);
    const manifest = JSON.parse(
      await readFile(join(dir, "qa-plugin.json"), "utf8"),
    );
    assert.equal(catalog.sources[plugin.id].entry, join(dir, manifest.entry));
    console.log(
      plugin.id,
      plugin.version,
      catalog.sources[plugin.id].codeDigest,
    );
  }
  run([join(plugins, "creator-build/cli/index.mjs"), "--help"]);
  assert.equal(
    JSON.parse(
      run([
        join(plugins, "pink-build/dist/cli/index.js"),
        "describe",
        "-",
        data,
      ]).stdout,
    ).id,
    "pink-build",
  );
  await cp(
    join(repo, "plugins/pink-build/fixtures/failure-continuation/project"),
    project,
    { recursive: true },
  );
  await mkdir(join(tmp, "resources/app"), { recursive: true });
  await writeFile(executable, "offline file, not executable");
  await writeFile(
    join(tmp, "resources/app/product.json"),
    '{"pinkVersion":"fixture","nameShort":"PinK"}',
  );
  for (const [name, submissions] of [
    ["editor-only", [0]],
    ["web-only", [1]],
    ["suite", [0, 1]],
  ]) {
    await cp(
      join(repo, "qa-workbench/examples/pink-" + name + ".json"),
      join(tmp, name + ".json"),
    );
    const plan = JSON.parse(run(preview(name)).stdout);
    assert(plan.canStart);
    assert.deepEqual(
      plan.steps.map((s) => s.preview.plannedSubmissions),
      submissions,
    );
    for (const { source, preview, pluginVersion } of plan.steps) {
      assert.equal(source.workbenchBuild, info.buildId);
      assert.equal(
        source.codeDigest,
        catalog.sources[preview.pluginId].codeDigest,
      );
      assert.equal(source.entry, catalog.sources[preview.pluginId].entry);
      assert.equal(
        pluginVersion,
        catalog.plugins.find((p) => p.id === preview.pluginId).version,
      );
    }
    console.log(name, submissions);
  }
  const empty = join(tmp, "empty");
  await mkdir(join(empty, "plugins"), { recursive: true });
  run(preview("suite", empty), /运行根目录与集合命令不匹配/);
  run(preview("web-only"), /配套的 Node/, process.execPath);
  await rename(plugins, join(tmp, "external"));
  await symlink(join(tmp, "external"), plugins, "junction");
  run([verify], /外部链接/);
  await rm(plugins);
  await mkdir(plugins);
  run(preview("suite"), /pink-editor/);
  assert.deepEqual(JSON.parse(run([cli, "--data", data, "--list"]).stdout), []);
  await rm(plugins, { recursive: true });
  await rename(join(tmp, "external"), plugins);
  await rename(join(plugins, "creator-build"), join(tmp, "creator-build"));
  run([verify], /缺失或混装/);
  assert(JSON.parse(run(preview("web-only")).stdout).canStart);
  await rename(join(tmp, "creator-build"), join(plugins, "creator-build"));
  const reader = join(plugins, "pink-editor/shared/scene-panels.mjs");
  await rename(reader, reader + ".bak");
  run(preview("editor-only"), /scene-panels/);
  await rename(reader + ".bak", reader);
  const peer = join(plugins, "pink-build/package.json");
  const pkg = await readFile(peer);
  await writeFile(
    peer,
    JSON.stringify({ ...JSON.parse(pkg), version: "0.0.0" }),
  );
  run(preview("editor-only"), /pink-build 的标识、入口或版本/);
  await writeFile(peer, pkg);
  const connector = join(plugins, "pink-build/dist/connectors/session.js");
  const original = await readFile(connector);
  await writeFile(connector, Buffer.concat([original, Buffer.from("\n")]));
  run(preview("editor-only"), /pink-build 的文件或依赖/);
  run(preview("web-only"), /pink-build 的文件或依赖/);
  run([verify], /pink-build/);
  await writeFile(connector, original);
  run([verify]);
  assert.deepEqual(JSON.parse(run([cli, "--data", data, "--list"]).stdout), []);
  assert(JSON.parse(run(preview("suite")).stdout).canStart);
  const hosts = [];
  const from = (path) => import(pathToFileURL(join(root, path)).href);
  const { SettingsStore } = await from("app/dist-electron/main/settings.js");
  const { PluginHost } = await from(
    "app/dist-electron/main/plugin-host/index.js",
  );
  const { StartLedger } = await from(
    "app/dist-electron/main/plugin-host/start-ledger.js",
  );
  const { SuiteRecords } = await from(
    "app/dist-electron/main/plugin-host/suite-record.js",
  );
  const { startReceipts } = await from(
    "plugins/pink-build/dist/connectors/step.js",
  );
  const runCli = (dir, args, expected = 0, runtimeNode = bin) => {
    const result = spawnSync(runtimeNode, [cli, "--data", dir, ...args], {
      cwd: root,
      encoding: "utf8",
      env,
      maxBuffer: 8 * 1024 ** 2,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, expected, result.stderr);
    return result;
  };
  const webArgs = [
    "--suite",
    join(repo, "qa-workbench/examples/pink-web-only.json"),
    "--executable",
    executable,
    "--project",
    project,
  ];
  try {
    const desktopHost = async (choice = {}) => {
      const preferences = {
        pluginsDirectory: desktop.pluginsDirectory,
        nodePath: desktop.nodePath,
        outputDirectory: join(data, "automation"),
        ...choice,
      };
      const host = new PluginHost({
        ...preferences,
        ...(await desktop.hostOptions(preferences)),
        dataDirectory: join(data, "plugins"),
      });
      hosts.push(host);
      return host.load();
    };
    assert.equal(desktop.workbenchBuild, info.buildId);
    assert.equal(desktop.nodePath, bin);
    assert.equal(desktop.pluginsDirectory, plugins);
    const desktopCatalog = await desktopHost();
    assert.deepEqual(desktopCatalog.errors, []);
    assert.equal(desktopCatalog.sources["pink-editor"].bundled, true);
    const webPlan = JSON.parse(runCli(data, webArgs).stdout);
    const [{ request, preview: webPreview, context, source, pluginVersion }] =
      webPlan.steps;
    assert.equal(source.workbenchBuild, info.buildId);
    assert.deepEqual(desktopCatalog.sources["pink-build"], source);

    // Dependency outside entry fingerprint tampered while idle or between steps.
    const dependency = join(
      plugins,
      "pink-build/node_modules/playwright-core/package.json",
    );
    const depBytes = await readFile(dependency);
    await writeFile(dependency, Buffer.concat([depBytes, Buffer.from("\n")]));
    await assert.rejects(
      hosts[0].suites.preview({ ...webPlan.input, requestId: randomUUID() }),
      /步骤 1.*pink-build 的文件或依赖/,
    );
    await assert.rejects(
      hosts[0].confirmSuiteSource(webPreview.pluginId, source.entry),
      /pink-build 的文件或依赖/,
    );
    await writeFile(dependency, depBytes);
    await hosts[0].confirmSuiteSource(webPreview.pluginId, source.entry);

    // Wrong Node and external plugin selection.
    const otherNode = await desktopHost({ nodePath: process.execPath });
    assert.match(otherNode.errors.join(" "), /配套的 Node/);
    assert.equal(otherNode.plugins.length, 0);
    const externalDir = join(tmp, "external-selected");
    await cp(join(plugins, "pink-build"), join(externalDir, "pink-build"), {
      recursive: true,
    });
    const selected = await desktopHost({
      pluginsDirectory: externalDir,
      nodePath: process.execPath,
    });
    assert.equal(selected.sources["pink-build"].bundled, false);
    assert.equal(
      selected.sources["pink-build"].entry,
      join(
        externalDir,
        "pink-build",
        info.bundledPlugins.find((p) => p.id === "pink-build").entry,
      ),
    );
    await rename(reader, reader + ".bak");
    const partial = await desktopHost();
    assert.match(partial.errors.join(" "), /pink-editor/);
    assert.deepEqual(
      partial.plugins.map((p) => p.id),
      desktopCatalog.plugins
        .map((p) => p.id)
        .filter((id) => id !== "pink-editor"),
    );
    await rename(reader + ".bak", reader);

    // Data/output overlap guards via junction aliases.
    const alias = join(tmp, "alias");
    await symlink(plugins, alias, "junction");
    assert.throws(() => desktop.storage.userData(root), /QA_DATA_DIR/);
    assert.throws(
      () => desktop.storage.userData(join(alias, "new")),
      /QA_DATA_DIR/,
    );
    desktop.storage.userData(data);
    const attachmentRoot = join(tmp, "linked-attachments");
    await mkdir(attachmentRoot);
    await symlink(app, join(attachmentRoot, "attachments"), "junction");
    assert.throws(
      () => desktop.storage.userData(attachmentRoot),
      /attachments/,
    );
    const scopes = join(tmp, "linked-scopes");
    await mkdir(join(scopes, "plugins/.confirmed-scopes"), { recursive: true });
    await symlink(
      plugins,
      join(scopes, "plugins/.confirmed-scopes/pink-build"),
      "junction",
    );
    assert.throws(() => desktop.storage.userData(scopes), /confirmed-scopes/);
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
    ]) {
      assert.match(runCli(dir, webArgs, 1).stderr, /--data 与安装输入目录重叠/);
    }
    assert.deepEqual(JSON.parse(runCli(".", ["--list"]).stdout), []);
    assert.equal(
      JSON.parse(runCli(join(root, "qa-data"), webArgs).stdout).canStart,
      true,
    );

    // Pre-existing overlapping outputDirectory and recovery across buildId / removed plugins.
    const runId = webPlan.input.requestId;
    const state = join(data, "plugins");
    const runs = new SuiteRecords(join(state, ".suite-runs"));
    await runs.save(
      {
        plan: webPlan,
        startedAt: new Date().toISOString(),
        stopRequested: false,
        steps: [{ stepId: request.suite.stepId, state: "dispatching" }],
      },
      true,
    );
    await new StartLedger(state).begin(
      { request, preview: webPreview, context },
      pluginVersion,
      source.entry,
      join(data, "automation"),
      true,
      source,
    );
    await startReceipts(
      join(state, webPreview.pluginId),
      webPreview.pluginId,
      webPreview.chainId,
    ).decline(webPreview.requestId, webPreview.id, "原请求已明确拒绝");
    const defaults = { pluginsDirectory: plugins, nodePath: bin };
    const store = new SettingsStore(data, defaults, desktop.storage);
    const badOutput = JSON.stringify({ outputDirectory: plugins });
    await writeFile(store.file, badOutput);
    const stored = await store.read();
    assert.equal(stored.outputDirectory, plugins);
    const disabled = await desktopHost(stored);
    assert.equal(disabled.plugins.length, 0);
    assert.match(disabled.errors.join(" "), /测试输出目录与安装输入目录重叠/);
    assert.equal(
      (await hosts.at(-1).suites.detail(runId)).plan.input.requestId,
      runId,
    );
    await assert.rejects(
      store.save({ ...defaults, outputDirectory: join(alias, "new") }),
      /测试输出目录/,
    );
    await assert.rejects(realpath(join(plugins, "new")), { code: "ENOENT" });
    assert.equal(await readFile(store.file, "utf8"), badOutput);
    const custom = join(tmp, "independent-output");
    const corrected = await store.save({
      ...defaults,
      outputDirectory: custom,
    });
    assert.ok(corrected.outputDirectories.includes(plugins));
    assert.deepEqual((await desktopHost(corrected)).errors, []);
    const active = hosts.at(-1);
    const next = () =>
      active.suites.preview({ ...webPlan.input, requestId: randomUUID() });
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
    await desktop.verifySelection(root, bin, ["pink-build"]);

    const verifier = join(app, "scripts/verify-runtime.mjs");
    await rename(file, file + ".bak");
    await rename(verifier, verifier + ".bak");
    const damaged = workbenchRuntime(app);
    await assert.rejects(
      damaged.verifySelection(root, bin, ["pink-build"]),
      /build-info/,
    );
    assert.match(runCli(data, webArgs, 1).stderr, /build-info/);
    const fromSource = spawnSync(
      process.execPath,
      [
        join(repo, "qa-workbench/scripts/suite.mjs"),
        "--runtime-root",
        root,
        "--data",
        plugins,
        ...webArgs,
      ],
      { encoding: "utf8" },
    );
    assert.equal(fromSource.status, 1, fromSource.stderr);
    assert.match(fromSource.stderr, /配套的 Node/);
    await assert.rejects(realpath(join(plugins, "automation")), {
      code: "ENOENT",
    });
    await rename(verifier + ".bak", verifier);
    await rename(file + ".bak", file);
    const dev = join(tmp, "src", "app");
    await mkdir(dev, { recursive: true });
    assert.equal(workbenchRuntime(dev).storage, undefined);
    const integrated = workbenchRuntime(app, root);
    assert.ok(integrated.storage);
    assert.throws(() => integrated.storage.userData(root), /QA_DATA_DIR/);
    assert.throws(() => integrated.storage.output(root), /测试输出目录/);
    const legacy = join(tmp, "legacy", "app");
    await mkdir(legacy, { recursive: true });
    await writeFile(
      join(legacy, "build-info.json"),
      JSON.stringify({ buildId: "trial" }),
    );
    const legacyRuntime = workbenchRuntime(legacy, join(tmp, "legacy"));
    assert.equal(legacyRuntime.storage, undefined);
    assert.equal(legacyRuntime.verifySelection, undefined);
    const recover = () => {
      const report = JSON.parse(runCli(data, ["--recover", runId], 1).stdout);
      assert.equal(report.canRepeat, false);
      return report.steps[0];
    };
    const replacement = JSON.stringify({ ...info, buildId: randomUUID() });
    await writeFile(file, replacement);
    assert.equal(recover().state, "unknown");
    await writeFile(file, bytes);
    assert.equal(recover().reason, "原请求已明确拒绝");
    await writeFile(file, replacement);
    await rename(plugins, join(tmp, "removed-plugins"));
    assert.equal(recover().reason, "原请求已明确拒绝");
    assert.equal(
      JSON.parse(runCli(data, ["--view", runId], 1).stdout).steps[0].state,
      "blocked",
    );
    assert.equal((await runs.read(runId)).steps[0].state, "dispatching");
  } finally {
    await Promise.all(hosts.map((host) => host.shutdown()));
  }
  console.log(
    "已核对跨目录、错误 Node、外部链接、空目录、缺插件、缺读取器、错版本、连接器/依赖同版替换、数据隔离、输出目录与装配更换回退。",
  );
}

try {
  await checkLayout();
} finally {
  await rm(tmp, { recursive: true, force: true });
}
