// Targeted offline inspection of a disposable copy. No product, start or recover calls.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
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
const bin = join(root, "runtime", process.platform === "win32" ? "node.exe" : "node");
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
  const result = spawnSync(node, args, { encoding: "utf8", cwd: tmp, env, maxBuffer: 8 * 1024 ** 2 });
  if (result.error) throw result.error;
  if (error) {
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, error);
  } else assert.equal(result.status, 0, result.stderr);
  return result;
}
const preview = (name, target = root) => [
  cli, "--runtime-root", target, "--data", data, "--suite", join(tmp, name + ".json"),
  "--executable", executable, "--project", project, "--port", "9222", "--version", "fixture",
];

async function checkLayout() {
  await cp(source, join(tmp, "original"), { recursive: true });
  await rename(join(tmp, "original"), root);
  const info = JSON.parse(run([verify]).stdout);
  console.log("安装核对", info);
  // Run this check from a different Node version to exercise an external host.
  if (nodeOnly) assert.notEqual(process.version, info.version, "请用不同版本 Node 模拟外部宿主");
  const { verifyRuntime } = await import(pathToFileURL(verify).href);
  const { workbenchRuntime } = await import(pathToFileURL(join(app, "dist-electron/main/plugin-host/runtime.js")).href);
  const desktop = await workbenchRuntime(app);
  const checkHost = () => desktop.verifySelection(root, desktop.nodePath, ["pink-editor"]);
  await checkHost();
  const options = { runtimeRoot: root, nodePath: bin, pluginIds: ["pink-editor"] };
  const hosted = await verifyRuntime(options);
  assert.equal(hosted.node, bin);
  assert.equal(hosted.version, info.version);
  assert.deepEqual(hosted.plugins, ["pink-editor", "pink-build"]);
  await assert.rejects(verifyRuntime({ ...options, nodePath: process.execPath }), /配套的 Node 运行时/);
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
  changed.bundledNode.sha256 = createHash("sha256").update(await readFile(bin)).digest("hex");
  changed.bundledNode.version = process.version;
  await writeFile(file, JSON.stringify(changed));
  await assert.rejects(checkHost(), /装配清单已变化/);
  await writeFile(file, bytes);
  await rm(bin);
  await rename(bin + ".original", bin);
  await checkHost();
  assert.equal((await verifyRuntime(options)).version, info.version);
  console.log("宿主", process.version, "配套 Node", hosted.version, "路径、版本、内容反例及回退通过");
  if (nodeOnly) return;
  const hostURL = pathToFileURL(join(app, "dist-electron/main/plugin-host/index.js"));
  const catalog = JSON.parse(run(["--input-type=module", "-e", `
    import { PluginHost } from ${JSON.stringify(hostURL.href)};
    const host = new PluginHost({ pluginsDirectory: process.argv[1], dataDirectory: process.argv[2],
      outputDirectory: process.argv[3], nodePath: process.execPath });
    try { console.log(JSON.stringify(await host.load())) } finally { await host.shutdown() }
  `, plugins, join(data,"plugins"), join(data,"automation")]).stdout);
  assert.deepEqual(catalog.errors, []);
  assert.deepEqual(catalog.plugins.map(p => p.id).sort(), info.plugins);
  for (const plugin of catalog.plugins) {
    const dir = join(plugins, plugin.id);
    const manifest = JSON.parse(await readFile(join(dir, "qa-plugin.json"), "utf8"));
    assert.equal(catalog.sources[plugin.id].entry, join(dir, manifest.entry));
    console.log(plugin.id, plugin.version, catalog.sources[plugin.id].codeDigest);
  }
  run([join(plugins, "creator-build/cli/index.mjs"), "--help"]);
  assert.equal(JSON.parse(run([join(plugins, "pink-build/dist/cli/index.js"), "describe", "-", data]).stdout).id, "pink-build");
  await cp(join(repo, "plugins/pink-build/fixtures/failure-continuation/project"), project, { recursive: true });
  await mkdir(join(tmp, "resources/app"), { recursive: true });
  await writeFile(executable, "offline file, not executable");
  await writeFile(join(tmp, "resources/app/product.json"), '{"pinkVersion":"fixture","nameShort":"PinK"}');
  for (const [name, submissions] of [["editor-only", [0]], ["web-only", [1]], ["suite", [0, 1]]]) {
    await cp(join(repo, "qa-workbench/examples/pink-" + name + ".json"), join(tmp, name + ".json"));
    const plan = JSON.parse(run(preview(name)).stdout);
    assert(plan.canStart);
    assert.deepEqual(plan.steps.map(s => s.preview.plannedSubmissions), submissions);
    for (const { source, preview, pluginVersion } of plan.steps) {
      assert.equal(source.workbenchBuild, info.buildId);
      assert.equal(source.codeDigest, catalog.sources[preview.pluginId].codeDigest);
      assert.equal(source.entry, catalog.sources[preview.pluginId].entry);
      assert.equal(pluginVersion, catalog.plugins.find(p => p.id === preview.pluginId).version);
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
  await writeFile(peer, JSON.stringify({ ...JSON.parse(pkg), version: "0.0.0" }));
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
  console.log("已核对跨目录、错误 Node、外部链接、空目录、缺插件、缺读取器、错版本、连接器同版替换与回退。无新增运行记录。");
}

try {
  await checkLayout();
} finally {
  await rm(tmp, { recursive: true, force: true });
}
