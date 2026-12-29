// Offline: use the real catalog and both preview entry points. No --run or desktop.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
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
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  portableSuite,
  suiteAdapterFor,
  suiteCapabilityProblem,
  suiteRequest,
} from "../dist-electron/domain/automation/suite.js";
import { PluginHost } from "../dist-electron/main/plugin-host/index.js";
import { automationHandlers } from "../dist-electron/main/plugin-host/bridge.js";
import { SuiteRecords } from "../dist-electron/main/plugin-host/suite-record.js";
import { StartLedger } from "../dist-electron/main/plugin-host/start-ledger.js";
import { startReceipts } from "../../plugins/pink-build/dist/connectors/step.js";

const root = resolve(import.meta.dirname, "../..");
const pluginsDirectory = join(root, "plugins");
const read = async (name) =>
  JSON.parse(
    await readFile(
      join(root, "qa-workbench/examples/pink-" + name + ".json"),
      "utf8",
    ),
  );

test("PinK suite adapters: identity, capabilities and pinned definitions", async (t) => {
  const data = await mkdtemp(join(tmpdir(), "suite-adapters-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  const host = new PluginHost({
    pluginsDirectory,
    dataDirectory: join(data, "plugins"),
    outputDirectory: join(data, "automation"),
    nodePath: process.execPath,
  });
  t.after(() => host.shutdown());
  const { plugins, errors } = await host.load(["pink-editor", "pink-build"]);
  assert.deepEqual(errors, []);
  const suite = portableSuite(await read("suite"));
  const [editor, build] = suite.steps;
  const env = { executable: join(data, "PinK"), projectPath: data, port: 9222 };
  const request = (step, plugin) =>
    suiteRequest(
      { suite, requestId: randomUUID(), environment: env },
      step,
      plugin,
      randomUUID(),
    );
  for (const step of [editor, build]) {
    const { pluginId, chainId } = step.collection;
    const adapter = suiteAdapterFor(pluginId, chainId);
    const plugin = plugins.find((p) => p.id === pluginId);
    const chain = plugin.chains.find((c) => c.id === chainId);
    assert.equal(suiteCapabilityProblem(adapter, plugin), undefined);
    assert.equal(suiteAdapterFor("other", chainId), undefined);
    assert.throws(() => request(step, { ...plugin, id: "other" }), /不匹配/);
    assert.throws(
      () => request(step, { ...plugin, chains: [chain, chain] }),
      /重复/,
    );
    assert.throws(
      () =>
        request(step, {
          ...plugin,
          chains: [{ ...chain, supportsResolveStart: false }],
        }),
      /受理/,
    );
    const wrong = {
      ...chain,
      supportsItemVerification: step === build,
      supportsPlatformVerification: step === editor,
    };
    assert.throws(() => request(step, { ...plugin, chains: [wrong] }), /核验/);
    const converted = request(step, plugin);
    assert.deepEqual(converted.target, { ...env, ...step.options });
    assert.equal(converted.suite.stepId, step.stepId);
    assert.equal(converted.definitions.length, step === editor ? 1 : 2);
  }
  const flat = structuredClone(build);
  flat.collection.cases = flat.collection.groups[0].members;
  delete flat.collection.groups;
  const platform = structuredClone(plugins.find((p) => p.id === "pink-build"));
  platform.chains[0].supportsExecutionGroups = false;
  assert.throws(() => request(build, platform), /编组/);
  assert.equal(request(flat, platform).collection.cases.length, 2);
});

test("workbench and suite CLI share v1 validation, modes and runtime selection", async (t) => {
  const data = await realpath(await mkdtemp(join(tmpdir(), "suite-adapters-")));
  t.after(() => rm(data, { recursive: true, force: true }));
  const projectPath = join(data, "project"),
    executable = join(data, "PinK.exe");
  await cp(
    join(pluginsDirectory, "pink-build/fixtures/failure-continuation/project"),
    projectPath,
    { recursive: true },
  );
  await mkdir(join(data, "resources/app"), { recursive: true });
  await writeFile(executable, "offline only");
  await writeFile(
    join(data, "resources/app/product.json"),
    JSON.stringify({
      pinkVersion: "fixture",
      commit: "fixture",
      nameShort: "PinK",
    }),
  );
  const host = new PluginHost({
    pluginsDirectory,
    dataDirectory: join(data, "plugins"),
    outputDirectory: join(data, "automation"),
    nodePath: process.execPath,
  });
  t.after(() => host.shutdown());
  const api = automationHandlers(() => host);
  assert.deepEqual((await host.load(["pink-editor", "pink-build"])).errors, []);
  const preview = (suite, bridge = api) =>
    bridge.previewSuite({
      draftId: "test",
      inputRev: 1,
      requestId: randomUUID(),
      suite,
      environment: { executable, projectPath, port: 9222 },
    });
  const file = join(data, "case.json");
  const run = (script, args) =>
    spawnSync(process.execPath, [script, "--data", data, ...args], {
      cwd: data,
      encoding: "utf8",
      env: { ...process.env, QA_PLUGINS_DIR: pluginsDirectory },
    });
  async function cli(suite, runtime = root) {
    await writeFile(file, JSON.stringify(suite));
    return run(join(root, "qa-workbench/scripts/suite.mjs"), [
      "--runtime-root",
      runtime,
      "--suite",
      file,
      "--executable",
      executable,
      "--project",
      projectPath,
    ]);
  }
  const combined = await read("suite");
  const config = await read("web-only");
  config.steps[0].options.mode = "configuration";
  for (const suite of [combined, config]) {
    const desktop = await preview(suite);
    const response = await cli(suite);
    assert.equal(response.status, 0, response.stderr);
    const plan = JSON.parse(response.stdout);
    const runtime = JSON.parse(response.stderr.split("\n")[0]);
    assert.equal(runtime.pluginsDirectory, pluginsDirectory);
    assert.equal(runtime.dataDirectory, data);
    assert.equal(plan.canStart, true);
    assert.deepEqual(
      plan.steps.map((s) => s.preview.plannedSubmissions),
      suite === combined ? [0, 1] : [0],
    );
    const scope = (p) =>
      p.steps.map(({ request, preview, source }) => ({
        target: request.target,
        definitions: request.definitions,
        expected: preview.expectedItems,
        source,
      }));
    assert.deepEqual(scope(plan), JSON.parse(JSON.stringify(scope(desktop))));
  }
  for (const [change, reason] of [
    [(s) => (s.collection.pluginId = "other"), /未登记/],
    [(s) => (s.collection.revision = "stale"), /修订/],
    [(s) => (s.collection.groups[0].members[0].caseRevision = "old"), /修订/],
    [(s) => (s.options.mode = "other"), /业务参数/],
    [(s) => (s.collection.extra = true), /未识别/],
    [
      (s) =>
        (s.collection.groups[0].members[0].parameters.path = "C:\\work\\x"),
      /本机路径/,
    ],
  ]) {
    const bad = structuredClone(combined);
    change(bad.steps[1]);
    await assert.rejects(
      preview(bad),
      (e) => e.message.includes("步骤 2") && reason.test(e.message),
    );
    const rejected = await cli(bad);
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /步骤 2/);
    assert.match(rejected.stderr, reason);
  }
  const missing = await cli(combined, join(data, "absent"));
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /步骤 1.*未加载执行器/);
  assert.deepEqual(await api.listSuiteRuns(), []);

  // External development catalog with no editor. The manifest ID differs
  // from the directory name. Installed layouts use tests/runtime-layout.mjs.
  const moved = join(data, "moved", "resources");
  const web = join(moved, "plugins", "pink-build-win64");
  const script = join(root, "qa-workbench/scripts/suite.mjs");
  for (const path of [
    "qa-plugin.json",
    "dist",
    "builtin-cases",
    "package.json",
    "node_modules/playwright-core",
    "node_modules/zod",
    "node_modules/@qa/automation-contracts/package.json",
    "node_modules/@qa/automation-contracts/dist",
  ])
    await cp(join(pluginsDirectory, "pink-build", path), join(web, path), {
      recursive: true,
    });
  await writeFile(file, JSON.stringify(await read("web-only")));
  const args = [
    "--suite",
    file,
    "--executable",
    executable,
    "--project",
    projectPath,
  ];
  const result = run(script, ["--runtime-root", moved, ...args]);
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout);
  const [{ request, preview: task, context, source, pluginVersion }] =
    plan.steps;
  assert.equal(task.plannedSubmissions, 1);
  assert.equal(source.entry, join(web, "dist/plugin/index.js"));
  assert.equal(source.bundled, false);

  const pluginData = join(data, "plugins");
  const runId = plan.input.requestId;
  const records = new SuiteRecords(join(pluginData, ".suite-runs"));
  await records.save(
    {
      plan,
      startedAt: new Date().toISOString(),
      stopRequested: false,
      steps: [{ stepId: request.suite.stepId, state: "dispatching" }],
    },
    true,
  );
  await new StartLedger(pluginData).begin(
    { request, preview: task, context },
    pluginVersion,
    source.entry,
    join(data, "automation"),
    true,
    source,
  );
  await startReceipts(
    join(pluginData, task.pluginId),
    task.pluginId,
    task.chainId,
  ).decline(task.requestId, task.id, "原请求已拒绝");
  const inspect = (mode) => {
    const result = run(script, ["--runtime-root", moved, mode, runId]);
    assert.equal(result.status, 1, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.canRepeat, false);
    assert.equal(report.plan.input.requestId, runId);
    return report.steps[0];
  };
  assert.equal(inspect("--view").state, "unknown");
  const alternate = web + "-other";
  await rename(web, alternate);
  assert.equal(inspect("--recover").state, "unknown");
  await rename(alternate, web);
  const resolved = inspect("--recover");
  assert.equal(resolved.state, "blocked");
  assert.equal(resolved.reason, "原请求已拒绝");
  assert.equal((await records.read(runId)).steps[0].state, "dispatching");
  const external = join(moved, "plugins");
  const pair = join(external, "pink-build");
  await cp(web, pair, { recursive: true });
  const editor = join(pluginsDirectory, "pink-editor");
  const pkg = JSON.parse(await readFile(join(editor, "package.json"), "utf8"));
  for (const path of ["package.json", ...pkg.files])
    await cp(join(editor, path), join(external, "pink-editor", path), {
      recursive: true,
    });
  const duplicate = new PluginHost({
    pluginsDirectory: external,
    dataDirectory: pluginData,
    outputDirectory: join(data, "automation"),
    nodePath: process.execPath,
  });
  t.after(() => duplicate.shutdown());
  const catalog = await duplicate.load();
  assert.deepEqual(
    catalog.plugins.map((p) => p.id),
    ["pink-editor"],
  );
  assert.equal(duplicate.catalog().sources["pink-build"], undefined);
  assert.match(catalog.errors.join(" "), /标识重复.*pink-build-win64/);
  const bridge = automationHandlers(() => duplicate);
  await assert.rejects(preview(combined, bridge), /步骤 2.*标识重复/);
  assert.equal(
    (await preview(await read("editor-only"), bridge)).canStart,
    true,
  );
  assert.equal(
    (await bridge.suiteDetail(runId)).steps[0].reason,
    "原请求已拒绝",
  );
  const conflict = run(script, ["--runtime-root", moved, ...args]);
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /步骤 1.*标识重复.*pink-build-win64/);
});
