// Opt-in offline history check. Prepare local editor and Web previews only.
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { runInNewContext } from "node:vm";
import { rpcSchema } from "../dist-electron/development/http.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  writeFile,
  rm,
  symlink,
  rename,
  readdir,
  truncate,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { PluginHost } from "../dist-electron/main/plugin-host/index.js";
import { automationHandlers } from "../dist-electron/main/plugin-host/bridge.js";
import { SuiteRecords } from "../dist-electron/main/plugin-host/suite-record.js";
import {
  digest,
  StartLedger,
} from "../dist-electron/main/plugin-host/start-ledger.js";
const workbench = resolve(import.meta.dirname, "..");
const pluginsDirectory = resolve(workbench, "../plugins");

test("one bad archive cannot hide valid or pending PinK runs", async (t) => {
  const data = await mkdtemp(join(tmpdir(), "qa-history-fixture-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  const dataDirectory = join(data, "plugins");
  const outputDirectory = join(data, "automation");
  const directory = join(dataDirectory, ".suite-runs");
  const writer = new PluginHost({
    pluginsDirectory,
    dataDirectory,
    outputDirectory,
    nodePath: process.execPath,
  });
  const reader = new PluginHost({
    pluginsDirectory: join(data, "no-plugins"),
    dataDirectory,
    outputDirectory,
    nodePath: process.execPath,
  });
  t.after(() => Promise.all([writer.shutdown(), reader.shutdown()]));
  const api = automationHandlers(() => reader);
  const records = new SuiteRecords(directory);
  const path = (id) => join(directory, id + ".json");
  const projectPath = join(data, "project"),
    executable = join(data, "PinK.exe");
  await cp(
    join(pluginsDirectory, "pink-build/fixtures/failure-continuation/project"),
    projectPath,
    { recursive: true },
  );
  await mkdir(join(data, "resources/app"), { recursive: true });
  await writeFile(executable, "not executable");
  await writeFile(
    join(data, "resources/app/product.json"),
    JSON.stringify({
      pinkVersion: "fixture",
      commit: "fixture",
      nameShort: "PinK",
    }),
  );
  const suite = JSON.parse(
    await readFile(join(workbench, "examples/pink-editor-only.json"), "utf8"),
  );
  assert.deepEqual(
    (await writer.load(["pink-editor", "pink-build"])).errors,
    [],
  );
  assert.deepEqual((await reader.load()).plugins, []);
  const make = async (
    title,
    startedAt = "2026-01-01T00:00:00.000Z",
    selection = suite,
  ) => {
    const requestId = randomUUID();
    const plan = await writer.suites.preview({
      suite: { ...selection, title },
      requestId,
      draftId: requestId,
      inputRev: 1,
      environment: { executable, projectPath, port: 9222 },
    });
    assert.equal(plan.canStart, true);
    return {
      plan,
      startedAt,
      finishedAt: "2026-01-01T00:05:00.000Z",
      stopRequested: true,
      steps: plan.input.suite.steps.map(({ stepId }) => ({
        stepId,
        state: "not-run",
      })),
    };
  };

  const history = () => api.listSuiteHistory();
  const cli = (...args) =>
    spawnSync(
      process.execPath,
      [join(workbench, "scripts/suite.mjs"), "--data", data, ...args],
      { encoding: "utf8", cwd: data },
    );
  const listCLI = () => cli("--list");
  assert.deepEqual(await history(), { rows: [], issues: [] });
  await assert.rejects(readdir(directory), { code: "ENOENT" });

  const stopped = await make("旧版已停止");
  const stoppedId = stopped.plan.input.requestId;
  assert.equal(stopped.plan.input.environment.version, undefined);
  // Keep the old envelope and inputs as saved. The reader has no plugins.
  await mkdir(directory, { recursive: true });
  await writeFile(
    path(stoppedId),
    JSON.stringify({ run: stopped, checksum: digest(stopped) }),
  );
  const pending = await make("原请求待核对", "2026-01-01T00:04:00.000Z");
  delete pending.finishedAt;
  pending.stopRequested = false;
  pending.steps[0].state = "dispatching";
  const pendingId = pending.plan.input.requestId;
  await records.save(pending, true);
  const [{ request, preview, context, source, pluginVersion }] =
    pending.plan.steps;
  await new StartLedger(dataDirectory).begin(
    { request, preview, context },
    pluginVersion,
    source.entry,
    outputDirectory,
    true,
    source,
  );
  const intents = await api.listPendingStarts();
  assert.equal(intents.length, 1);
  // An unresolved start may legitimately have no linked task.
  pending.steps[0].state = "unknown";
  await records.save(pending);
  assert.equal((await api.suiteDetail(pendingId)).canRepeat, false);
  pending.steps[0].state = "dispatching";
  await records.save(pending);
  const before = await api.listSuiteRuns();
  assert.deepEqual(
    before.map((r) => r.runId),
    [pendingId, stoppedId],
  );
  assert.deepEqual(await history(), { rows: before, issues: [] });
  const clean = listCLI();
  assert.equal(clean.status, 0, clean.stderr);
  assert.deepEqual(
    JSON.parse(clean.stdout),
    JSON.parse(JSON.stringify(before)),
  );
  assert.doesNotMatch(clean.stderr, /列表已跳过/);

  const bad = await make("未验证的标题");
  const badId = bad.plan.input.requestId;
  const original = JSON.stringify({ run: bad, checksum: digest(bad) });
  await writeFile(path(badId), original);
  assert.equal((await history()).rows.length, 3);
  const prefix = original.split("未验证的标题")[0] + "未验证的标题";
  await truncate(path(badId), Buffer.byteLength(prefix));
  const unreadable = new Map([[badId + ".json", /JSON/]]);
  async function corrupt(text, reason, name = randomUUID() + ".json") {
    await writeFile(join(directory, name), text);
    unreadable.set(name, reason);
  }
  const changed = await make("解析器会剥离的字段");
  const checksum = digest(changed);
  changed.steps[0].unrecognized = "不能先剥离再校验";
  await corrupt(
    JSON.stringify({ run: changed, checksum }),
    /校验/,
    changed.plan.input.requestId + ".json",
  );
  await corrupt(original, /身份/);
  await corrupt("{}", /格式/, "not-a-run.json");
  const shapeId = randomUUID();
  await corrupt(
    JSON.stringify({ run: {}, checksum: digest({}) }),
    /格式/,
    shapeId + ".json",
  );
  const mismatched = await make("内部归属错误");
  mismatched.steps[0].stepId = "different";
  await records.save(mismatched, true);
  unreadable.set(mismatched.plan.input.requestId + ".json", /身份/);
  const broken = await make("计划摘要错误");
  broken.plan.input.suite.title = "重写的标题";
  await records.save(broken, true);
  unreadable.set(broken.plan.input.requestId + ".json", /校验/);
  const foreign = await make("错误的子任务");
  foreign.steps[0].taskRef = { pluginId: "pink-build", taskId: randomUUID() };
  await records.save(foreign, true);
  unreadable.set(foreign.plan.input.requestId + ".json", /身份/);
  // Both digests are valid. Only the relationship between the fields is wrong.
  const inconsistent = [];
  for (const field of ["finished", "executable", "projectPath", "port"]) {
    const run = await make(field);
    const { input, steps, confirmation } = run.plan;
    if (field === "finished") run.steps[0].state = "finished";
    else {
      steps[0].request.target[field] =
        field === "port"
          ? input.environment.port + 1
          : input.environment[field] + ".other";
    }
    confirmation.digest = digest({ input, steps });
    await records.save(run, true);
    unreadable.set(input.requestId + ".json", /身份/);
    inconsistent.push(input.requestId);
  }
  // Use the same valid two-step plan throughout. Recompute the envelope on
  // every save: an internally contradictory receipt must still be rejected.
  const pair = await make(
    "续接",
    undefined,
    JSON.parse(
      await readFile(join(workbench, "examples/pink-suite.json"), "utf8"),
    ),
  );
  const pairId = pair.plan.input.requestId;
  await records.save(pair, true);
  assert.equal((await api.suiteDetail(pairId)).outcome, "stopped");
  const [first, second] = pair.steps;
  const instance = {
    ...pair.plan.input.environment,
    pid: 44,
    startedAt: "fixture",
    windowId: 3,
  };
  Object.assign(first, {
    state: "finished",
    taskRef: { pluginId: "pink-editor", taskId: randomUUID() },
    originalOutcome: "passed",
    recordDigest: digest("first"),
    handoff: {
      instance,
      pending: false,
      released: true,
      restoration: "restored",
    },
  });
  pair.stopRequested = false;
  Object.assign(second, {
    state: "finished",
    taskRef: { pluginId: "pink-build", taskId: randomUUID() },
    originalOutcome: "passed",
    recordDigest: digest("second"),
    handoff: {
      instance,
      pending: false,
      released: true,
      restoration: "retained",
    },
    continuation: {
      fromStepId: first.stepId,
      fromTaskId: first.taskRef.taskId,
      instance,
    },
  });
  await records.save(pair);
  assert.deepEqual(
    await records.read(pairId),
    JSON.parse(JSON.stringify(pair)),
  );
  // The suite itself is intact. Missing task evidence must remain a report.
  for (const action of ["--view", "--recover"]) {
    const missing = cli(action, pairId);
    assert.equal(missing.status, 1);
    const report = JSON.parse(missing.stdout);
    assert.equal(report.outcome, "unknown");
    assert.equal(report.steps[0].originalOutcome, "passed");
    assert.ok(report.steps[0].issues.length);
  }
  const link = second.continuation;
  delete second.continuation;
  await records.save(pair);
  await assert.rejects(api.suiteDetail(pairId), /身份/);
  second.continuation = link;
  second.continuation.instance = { ...instance, windowId: 4 };
  await records.save(pair);
  await assert.rejects(api.suiteDetail(pairId), /身份/);
  second.continuation.instance = instance;
  second.continuation.fromTaskId = randomUUID();
  await records.save(pair);
  unreadable.set(pairId + ".json", /身份/);
  const fakeDirectory = randomUUID() + ".json";
  await mkdir(join(directory, fakeDirectory));
  unreadable.set(fakeDirectory, /普通文件/);
  if (process.platform !== "win32") {
    const linked = await make("其他目录");
    const name = linked.plan.input.requestId + ".json";
    const external = join(data, "external.json");
    await writeFile(
      external,
      JSON.stringify({ run: linked, checksum: digest(linked) }),
    );
    await symlink(external, join(directory, name));
    unreadable.set(name, /普通文件/);
  }
  await writeFile(join(directory, "scratch.json.tmp"), "{");
  const bytes = async () =>
    Promise.all(
      (await readdir(directory))
        .sort()
        .map(async (file) => [
          file,
          file === fakeDirectory
            ? "directory"
            : await readFile(join(directory, file), "utf8"),
        ]),
    );
  const frozen = await bytes();
  const result = await history();
  assert.deepEqual(result.rows, before);
  const mixed = listCLI();
  assert.equal(mixed.status, 0, mixed.stderr);
  assert.equal(mixed.stdout, clean.stdout);
  assert.doesNotMatch(mixed.stderr, /未验证的标题/);
  assert.deepEqual(await api.listSuiteRuns(), before);
  assert.equal(result.issues.length, unreadable.size);
  for (const issue of result.issues) {
    assert.deepEqual(Object.keys(issue).sort(), ["fileName", "reason"]);
    assert.match(issue.reason, unreadable.get(issue.fileName));
    assert.ok(
      mixed.stderr.includes(
        `列表已跳过 "${issue.fileName}"（${issue.reason}）`,
      ),
    );
    const runId = issue.fileName.slice(0, -5);
    await assert.rejects(api.suiteDetail(runId));
    await assert.rejects(api.stopSuite(runId, reader.hostId), /无权/);
  }
  const intact = await api.suiteDetail(stoppedId);
  assert.equal(intact.outcome, "stopped");
  assert.equal(intact.canStop, false);
  assert.equal(intact.canRepeat, true);
  const unknown = await api.suiteDetail(pendingId);
  assert.equal(unknown.outcome, "unknown");
  assert.equal(unknown.canRepeat, false);
  assert.equal(unknown.canStop, false);
  for (const action of ["--view", "--recover"]) {
    for (const id of [badId, shapeId, pairId, changed.plan.input.requestId]) {
      const out = cli(action, id);
      assert.equal(out.status, 1);
      assert.equal(out.stdout, "");
      assert.equal(out.stderr.trim().split("\n").length, 1);
      assert.ok(out.stderr.includes(id + ".json"));
      assert.match(out.stderr, unreadable.get(id + ".json"));
      assert.match(out.stderr, /保留原文件.*勿重新发起/);
      assert.doesNotMatch(
        out.stderr,
        /未验证的标题|SyntaxError|ZodError|\bat |file:\/\/|runtimeRoot|pink-editor/,
      );
    }
    for (const [id, outcome] of [
      [stoppedId, "stopped"],
      [pendingId, "unknown"],
    ]) {
      const out = cli(action, id);
      assert.equal(out.status, 1);
      const report = JSON.parse(out.stdout);
      assert.equal(report.runId, id);
      assert.equal(report.outcome, outcome);
      assert.equal(report.canStop, false);
      if (id === pendingId) assert.equal(report.canRepeat, false);
      assert.doesNotMatch(out.stderr, /无法核对运行记录/);
    }
  }
  const dispatch = t.mock.method(writer, "start", () =>
    assert.fail("unexpected plugin dispatch"),
  );
  await assert.rejects(writer.suites.start(bad.plan.confirmation));
  for (const id of [
    badId,
    changed.plan.input.requestId,
    mismatched.plan.input.requestId,
    broken.plan.input.requestId,
    foreign.plan.input.requestId,
    ...inconsistent,
    pairId,
    pendingId,
  ]) {
    await assert.rejects(
      writer.suites.preview({
        ...stopped.plan.input,
        requestId: randomUUID(),
        repeatOf: id,
      }),
    );
  }
  assert.equal(dispatch.mock.callCount(), 0);
  assert.deepEqual(await api.listPendingStarts(), intents);

  // Exercise the real preload and development allowlist without Electron or a server.
  let desktop;
  runInNewContext(
    await readFile(join(workbench, "dist-electron/preload/index.cjs"), "utf8"),
    {
      exports: {},
      require(name) {
        assert.equal(name, "electron");
        return {
          contextBridge: {
            exposeInMainWorld(key, value) {
              assert.equal(key, "qa");
              desktop = value;
            },
          },
          ipcRenderer: {
            async invoke(channel, ...args) {
              assert.ok(channel.startsWith("qa:"));
              return { ok: true, value: await api[channel.slice(3)](...args) };
            },
          },
        };
      },
    },
  );
  assert.deepEqual(await desktop.listSuiteHistory(), result);
  assert.deepEqual(await desktop.listSuiteRuns(), before);
  const rpc = rpcSchema.parse({ method: "listSuiteHistory", args: [] });
  assert.deepEqual(await api[rpc.method](...rpc.args), result);
  assert.deepEqual(await bytes(), frozen);

  await rename(directory, directory + ".original");
  await writeFile(directory, "invalid directory");
  await assert.rejects(history);
  await assert.rejects(api.listSuiteRuns());
  const failed = listCLI();
  assert.notEqual(failed.status, 0);
  assert.equal(failed.stdout, "");
  for (const action of ["--view", "--recover"]) {
    const out = cli(action, stoppedId);
    assert.notEqual(out.status, 0);
    assert.match(out.stderr, /ENOTDIR|ENOENT/);
    assert.doesNotMatch(out.stderr, /无法核对运行记录/);
  }
  await rm(directory);
  if (process.platform !== "win32") {
    await symlink(join(data, "missing-target"), directory);
    await assert.rejects(history, { code: "ENOENT" });
    await rm(directory);
  }
  await mkdir(directory);
  await writeFile(path(badId), "{");
  const allBad = listCLI();
  assert.equal(allBad.status, 0, allBad.stderr);
  assert.deepEqual(JSON.parse(allBad.stdout), []);
  assert.ok(allBad.stderr.includes(badId + ".json"));
  assert.match(allBad.stderr, /列表已跳过.*JSON/);
  assert.deepEqual(await api.listSuiteRuns(), []);
  assert.equal((await history()).issues.length, 1);
  await rm(directory, { recursive: true });
  await rename(directory + ".original", directory);
  assert.deepEqual(await bytes(), frozen);
});
