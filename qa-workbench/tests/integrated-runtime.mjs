// Opt-in resource assembly in a fresh directory. No Electron, archive or product.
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
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { assembleRuntime } from "../scripts/stage-runtime.mjs";
import { verifyRuntimeFiles } from "../scripts/verify-runtime.mjs";
import { treeDigest } from "../scripts/runtime-digest.mjs";

const temp = await realpath(await mkdtemp(join(tmpdir(), "qa-integrated-")));
const read = async (path) => JSON.parse(await readFile(path, "utf8"));
const repo = resolve(import.meta.dirname, "../..");
const hosts = [];
try {
  const staging = join(temp, "staged");
  const root = join(temp, "移动后 resources");
  await mkdir(staging);
  const info = await assembleRuntime(join(temp, "source"), staging, {
    buildId: randomUUID(),
    baseCommit: null,
    executable: "fixture",
    signing: "fixture",
  });
  await rename(staging, root);
  const { node, buildId } = await verifyRuntimeFiles(root);
  const app = join(root, "app");
  assert.equal(info.deliveryKind, "integrated");
  assert.equal(info.buildId, buildId);
  assert.equal(
    (await read(join(app, "package.json"))).version,
    info.version.split(/[-+]/)[0],
  );
  const from = (name) =>
    import(
      pathToFileURL(join(app, "dist-electron/main/plugin-host", name + ".js"))
        .href
    );
  const { PluginHost } = await from("index");
  const { workbenchRuntime } = await from("runtime");
  const { SuiteRecords } = await from("suite-record");
  const { StartLedger } = await from("start-ledger");
  const runtime = workbenchRuntime(app, root);
  assert.equal(runtime.nodePath, node);
  assert.throws(() => runtime.storage.userData(root), /重叠/);
  const data = join(temp, "data");
  const plugins = join(root, "plugins");
  const dataDirectory = join(data, "plugins");
  async function discover(overrides = {}, current = runtime) {
    const preferences = {
      pluginsDirectory: plugins,
      nodePath: node,
      outputDirectory: join(data, "automation"),
      ...overrides,
    };
    const host = new PluginHost({
      ...preferences,
      dataDirectory,
      ...(await current.hostOptions(preferences)),
    });
    hosts.push(host);
    return host.load();
  }
  const desktop = await discover();
  assert.deepEqual(desktop.errors, []);
  assert.deepEqual(desktop.plugins.map((p) => p.id).sort(), [
    "creator-build",
    "pink-build",
    "pink-editor",
  ]);
  const project = join(temp, "project");
  await cp(
    join(repo, "plugins/pink-build/fixtures/failure-continuation/project"),
    project,
    { recursive: true },
  );
  const executable = join(temp, "PinK.exe");
  await writeFile(executable, "offline");
  await mkdir(join(temp, "resources/app"), { recursive: true });
  await writeFile(
    join(temp, "resources/app/product.json"),
    '{"pinkVersion":"fixture","nameShort":"PinK"}',
  );
  const preview = [
    "--suite",
    join(repo, "qa-workbench/examples/pink-editor-only.json"),
    "--executable",
    executable,
    "--project",
    project,
  ];
  function cli(args, status = 0) {
    const result = spawnSync(
      node,
      [join(app, "scripts/suite.mjs"), "--data", data, ...args],
      {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, PATH: "", NODE_OPTIONS: "", NODE_PATH: "" },
      },
    );
    assert.equal(result.status, status, result.stderr);
    return result;
  }
  const plan = JSON.parse(cli(preview).stdout);
  const pinned = desktop.sources["pink-editor"];
  assert.equal(pinned.bundled, true);
  assert.equal(pinned.workbenchBuild, buildId);
  assert.deepEqual(plan.steps[0].source, pinned);
  const local = await hosts[0].suites.preview({
    ...plan.input,
    requestId: randomUUID(),
  });
  assert.deepEqual(
    local.steps[0].preview.materials,
    plan.steps[0].preview.materials,
  );
  assert.deepEqual(
    local.steps[0].preview.expectedItems,
    plan.steps[0].preview.expectedItems,
  );
  const records = new SuiteRecords(join(dataDirectory, ".suite-runs"));
  await records.save(
    {
      plan,
      startedAt: new Date().toISOString(),
      stopRequested: false,
      steps: [{ stepId: "editor", state: "dispatching" }],
    },
    true,
  );
  const [{ request, preview: ticket, context, source, pluginVersion }] =
    plan.steps;
  await new StartLedger(dataDirectory).begin(
    { request, preview: ticket, context },
    pluginVersion,
    source.entry,
    join(data, "automation"),
    true,
    source,
  );
  console.log("desktop host and CLI", buildId, pinned.codeDigest);

  const stale = await discover({ nodePath: process.execPath });
  assert.equal(stale.plugins.length, 0);
  assert.match(stale.errors.join(" "), /配套的 Node/);
  const external = join(temp, "external");
  await cp(join(plugins, "pink-build"), join(external, "pink-build"), {
    recursive: true,
  });
  const selected = await discover({
    pluginsDirectory: external,
    nodePath: process.execPath,
  });
  assert.equal(selected.sources["pink-build"].bundled, false);
  const old = join(temp, "old", "app");
  await mkdir(old, { recursive: true });
  await writeFile(
    join(old, "build-info.json"),
    JSON.stringify({ buildId: "trial" }),
  );
  assert.equal(
    workbenchRuntime(old, join(temp, "old")).verifySelection,
    undefined,
  );
  console.log(
    "stale Node rejected, external selection identified, legacy package unchanged",
  );

  const peer = join(
    plugins,
    "pink-build/node_modules/playwright-core/package.json",
  );
  const original = await readFile(peer);
  await writeFile(peer, Buffer.concat([original, Buffer.from("\n")]));
  await assert.rejects(
    hosts[0].confirmSuiteSource("pink-editor", pinned.entry),
    /pink-build 的文件或依赖/,
  );
  assert.match(cli(preview, 1).stderr, /pink-build 的文件或依赖/);
  await writeFile(peer, original);
  const manifest = join(plugins, "pink-editor/qa-plugin.json");
  const originalManifest = await readFile(manifest);
  const descriptor = JSON.parse(originalManifest.toString("utf8"));
  descriptor.requires["pink-build"] = "incompatible";
  await writeFile(manifest, JSON.stringify(descriptor));
  const mismatch = await discover();
  assert.match(mismatch.errors.join(" "), /不配套/);
  assert.deepEqual(mismatch.plugins.map((p) => p.id).sort(), [
    "creator-build",
    "pink-build",
  ]);
  await writeFile(manifest, originalManifest);
  await rename(join(plugins, "pink-editor"), join(temp, "removed"));
  await assert.rejects(verifyRuntimeFiles(root), /缺失或混装/);
  assert.match(cli(preview, 1).stderr, /pink-editor/);
  const before = await treeDigest(data);
  for (const mode of ["--view", "--recover"]) {
    const result = cli([mode, plan.input.requestId], 1);
    if (mode === "--recover") assert.match(result.stderr, /保留原请求/);
    const history = JSON.parse(result.stdout);
    assert.equal(history.canStop, false);
    assert.equal(history.canRepeat, false);
    assert.equal(history.outcome, "unknown");
    assert.equal(history.steps[0].taskRef, undefined);
    assert.deepEqual(history.plan, plan);
  }
  assert.equal(await treeDigest(data), before);
  console.log(
    "mixed dependencies, incompatible and missing plugin rejected, pending history read-only",
  );
  await rename(join(temp, "removed"), join(plugins, "pink-editor"));
  await rename(join(app, "build-info.json"), join(temp, "removed-info"));
  await rename(join(root, "runtime"), join(temp, "removed-node"));
  const damaged = await discover({}, workbenchRuntime(app, root));
  assert.deepEqual(damaged.plugins, []);
  assert.match(damaged.errors.join(" "), /build-info.json/);
  console.log("no legacy fallback with both manifest and runtime missing");
} finally {
  for (const host of hosts) await host.shutdown();
  await rm(temp, { recursive: true, force: true });
}
