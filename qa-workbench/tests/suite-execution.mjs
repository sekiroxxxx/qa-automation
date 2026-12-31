// Opt-in, isolated copies only. Real adapters and plugin host, no desktop.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { PluginHost } from "../dist-electron/main/plugin-host/index.js";
import { suiteRequest } from "../dist-electron/domain/automation/suite.js";
import { SuiteRecords } from "../dist-electron/main/plugin-host/suite-record.js";
import { automationHandlers } from "../dist-electron/main/plugin-host/bridge.js";
import { PinkBuildExecutor } from "../../plugins/pink-build/dist/plugin/executor.js";
import {
  planSelection,
  runSelection,
} from "../../plugins/pink-editor/cases/selection-sync/index.mjs";

const read = async (path) => JSON.parse(await readFile(path, "utf8"));
test(
  "PinK editor → one Web submission, stop, lost reply and offline evidence",
  { timeout: 60000 },
  async (t) => {
    const root = await mkdtemp(join(import.meta.dirname, ".suite-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const pluginsDirectory = resolve(import.meta.dirname, "../../plugins");
    const options = {
      pluginsDirectory,
      outputDirectory: join(root, "automation"),
      dataDirectory: join(root, "plugins"),
      nodePath: process.execPath,
    };
    const projectPath = join(root, "project"),
      executable = join(root, "PinK.exe");
    await cp(
      join(
        pluginsDirectory,
        "pink-build/fixtures/failure-continuation/project",
      ),
      projectPath,
      { recursive: true },
    );
    await mkdir(join(root, "resources/app"), { recursive: true });
    await writeFile(executable, "not executable");
    await writeFile(
      join(root, "resources/app/product.json"),
      JSON.stringify({
        pinkVersion: "fixture",
        commit: "fixture",
        nameShort: "PinK",
      }),
    );
    const environment = {
      projectPath,
      executable,
      port: 9333,
      version: "fixture",
    };
    const sample = (name) =>
      resolve(import.meta.dirname, "../examples/pink-" + name + ".json");
    const suite = await read(sample("suite"));
    const input = (steps = suite.steps) => ({
      suite: structuredClone({ ...suite, steps }),
      environment,
      draftId: "draft",
      inputRev: 1,
      requestId: randomUUID(),
    });
    const command = (...args) =>
      JSON.parse(
        execFileSync(
          process.execPath,
          [
            resolve(import.meta.dirname, "../scripts/suite.mjs"),
            "--data",
            root,
            ...args,
          ],
          { encoding: "utf8" },
        ),
      );
    const cli = command(
      "--suite",
      sample("suite"),
      "--executable",
      executable,
      "--project",
      projectPath,
      "--port",
      "9333",
      "--version",
      "fixture",
    );
    assert.deepEqual(
      cli.steps.map((s) => s.preview.plannedSubmissions),
      [0, 1],
    );
    assert.ok(
      cli.steps.every((step) => step.request.target.version === "fixture"),
    );
    const instance = {
      executable,
      projectPath,
      port: 9333,
      pid: 444,
      startedAt: "fixture",
      windowId: 7,
    };
    let calls = 0,
      hold = false,
      abortBeforeSession,
      pause,
      entered;
    t.mock.module("../../plugins/pink-editor/cases/selection-sync/index.mjs", {
      namedExports: {
        planSelection,
        async runSelection(data) {
          const [light, camera] = data.plan.nodes;
          let current = camera;
          const view = () => ({
            nodeId: current.id,
            inspector: {
              nodeId: current.id,
              name: current.name,
              position: { y: current === camera ? 10 : 0, z: 23 },
            },
          });
          return runSelection(data, {
            async connect(args) {
              calls++;
              assert.equal(args.attachOnly, true);
              entered?.resolve(args.signal);
              if (pause) await pause.promise;
              if (abortBeforeSession) {
                const cause = args.signal.reason;
                assert.ok(args.signal.aborted);
                if (abortBeforeSession === "uncertain")
                  throw new AggregateError(
                    [cause, Error("cleanup failed")],
                    "cleanup unknown",
                    { cause },
                  );
                throw cause;
              }
              return {
                pid: 444,
                startedAt: "fixture",
                mode: "attached",
                identity: { executable, project: projectPath, windowId: 7 },
                async verify() {},
                page: {
                  mouse: {
                    async click(x) {
                      current = x === 1 ? light : camera;
                    },
                  },
                },
                async finish() {
                  if (hold) throw Error("release unknown");
                },
              };
            },
            async observe() {
              return {
                initial: view(),
                async read() {
                  return view();
                },
                async pointFor(_, to) {
                  return { x: to === light.id ? 1 : 2, y: 0 };
                },
              };
            },
          });
        },
      },
    });
    // Only the native GUI worker is replaced. Consume the actual compiled plan
    // and let the business adapter project the two field results and the group.
    const launches = [],
      responses = new Map();
    t.mock.method(
      PinkBuildExecutor.prototype,
      "start",
      async function (id, continuation, accept) {
        const dir = join(options.outputDirectory, "pink-build", id);
        const { request } = await read(join(dir, "request.json"));
        const doc = await read(join(dir, "cases.json"));
        assert.equal(doc.cases.length, 1);
        assert.equal(
          doc.cases[0].steps.filter((x) => x.op === "build.submit").length,
          1,
        );
        launches.push(continuation);
        await accept();
        const fields = (phase) =>
          ["debug", "md5Cache"].map((field) => ({
            field,
            phase,
            passed: true,
          }));
        const cases = [
          {
            caseId: doc.cases[0].caseId,
            platform: "web-desktop",
            outcome: "passed",
            status: "passed",
            restoration: "not-required",
            tasks: [{ taskId: id, state: "success", collected: true }],
            evidence: [],
            steps: [
              { stepId: "read", output: fields("readback") },
              { stepId: "queued", taskParameterChecks: fields("submission") },
              {
                stepId: "done",
                operation: "assert",
                outcome: "passed",
                taskParameterChecks: fields("terminal"),
                output: { taskId: id, state: "success", card: "passed" },
              },
            ],
          },
        ];
        const path = join(dir, "result.json");
        const result = {
          suite: { ...request.suite, taskId: id },
          continuation,
          cases,
          pink: { path: executable },
          project: projectPath,
          runtimeIdentity: { executable, project: projectPath, windowId: 7 },
          launch: { pid: 444, startedAt: "fixture", mode: "attached" },
          handoff: {
            instance,
            restoration: "retained",
            pending: false,
            released: true,
          },
        };
        const bytes = JSON.stringify(result);
        await writeFile(path, bytes);
        const progress = {
          phase: "finished",
          lifecycle: "finished",
          outcome: "passed",
          cases,
          summary: { total: 1, blocked: 0 },
          artifacts: { result: path },
        };
        responses.set(id, { logs: "", record: { progress, result } });
        return {
          id,
          startedAt: "start",
          finishedAt: "finish",
          preview: { executable, projectPath },
          progress,
          status: "finished",
          resultSha256: createHash("sha256").update(bytes).digest("hex"),
        };
      },
    );
    t.mock.method(PinkBuildExecutor.prototype, "detail", async (id) =>
      responses.get(id),
    );
    const host = new PluginHost(options);
    t.after(() => host.shutdown());
    const api = automationHandlers(() => host);
    assert.deepEqual(
      (await host.load(["pink-editor", "pink-build"])).errors,
      [],
    );
    async function end(id) {
      for (let i = 0; i < 200; i++) {
        const row = await api.suiteDetail(id);
        if (row.finishedAt) return row;
        await delay(25);
      }
      assert.fail("no suite termination");
    }
    async function run(data) {
      const plan = await api.previewSuite(data);
      assert.ok(plan.canStart);
      await assert.rejects(
        api.startSuite({ ...plan.confirmation, hostId: randomUUID() }),
      );
      const { runId } = await api.startSuite(plan.confirmation);
      assert.equal(runId, data.requestId);
      assert.deepEqual(await api.startSuite(plan.confirmation), { runId });
      return end(runId);
    }
    const stale = input();
    stale.suite.steps[0].collection.cases[0].caseRevision = "old";
    await assert.rejects(api.previewSuite(stale), /修订/);
    const editor = (await read(sample("editor-only"))).steps[0];
    const web = (await read(sample("web-only"))).steps[0];
    const legacy = host
      .catalog()
      .plugins.find((p) => p.id === editor.collection.pluginId);
    delete legacy.chains[0].targetSchema.properties.version;
    const oldInput = input([editor]);
    assert.throws(
      () => suiteRequest(oldInput, editor, legacy, randomUUID()),
      /不支持核验指定版本/,
    );
    const { version, ...withoutVersion } = environment;
    const noVersion = suiteRequest(
      { ...oldInput, environment: withoutVersion },
      editor,
      legacy,
      randomUUID(),
    );
    assert.equal(Object.hasOwn(noVersion.target, "version"), false);
    for (const steps of [[editor], [web], suite.steps]) {
      await assert.rejects(
        api.previewSuite({
          ...input(steps),
          environment: { ...environment, version: "wrong-install" },
        }),
        /版本/,
      );
    }
    await assert.rejects(
      api.previewSuite({
        ...input([editor]),
        environment: { ...environment, version: " " },
      }),
    );
    assert.equal(calls, 0);
    assert.equal(launches.length, 0);
    const staleDraft = { ...input([editor]), draftId: "revised" };
    const revoked = await api.previewSuite(staleDraft);
    await assert.rejects(
      api.previewSuite({ ...staleDraft, inputRev: 2, environment: {} }),
    );
    await assert.rejects(api.startSuite(revoked.confirmation));
    await assert.rejects(api.previewSuite(staleDraft));
    const old = await api.previewSuite(input([editor]));
    const repeated = await run(
      input([editor, { ...editor, stepId: "editor2", followStepId: "editor" }]),
    );
    assert.equal(
      repeated.outcome,
      "passed",
      JSON.stringify(repeated.steps.map((s) => [s.reason, s.issues])),
    );
    assert.notEqual(
      repeated.steps[0].taskRef.taskId,
      repeated.steps[1].taskRef.taskId,
    );
    await assert.rejects(api.startSuite(old.confirmation));
    const positive = await run(input());
    assert.equal(
      positive.outcome,
      "passed",
      JSON.stringify(positive.steps.map((s) => [s.reason, s.issues])),
    );
    assert.equal(positive.steps[0].task.items[0].checks.length, 9);
    assert.equal(positive.steps[1].task.items.length, 2);
    assert.deepEqual(launches, [
      {
        fromStepId: "editor",
        fromTaskId: positive.steps[0].taskRef.taskId,
        instance,
      },
    ]);
    const negative = input();
    negative.suite.steps[0].collection.cases[0].parameters.middleExpectedY = 999;
    const bad = await run(negative);
    assert.equal(bad.outcome, "failed");
    assert.ok(bad.steps.every((s) => s.safe && s.verified));
    assert.deepEqual(
      bad.steps[0].task.items[0].checks
        .filter((c) => c.status === "failed")
        .map((c) => c.id),
      ["step-2.position-y"],
    );
    assert.equal(bad.steps[1].originalOutcome, "passed");
    assert.equal(launches.length, 2);
    assert.equal((await run(input([web]))).outcome, "passed");
    assert.equal(launches[2], undefined);
    hold = true;
    const uncertain = await run(input());
    assert.equal(uncertain.steps[1].state, "blocked");
    assert.equal(launches.length, 3);
    hold = false;
    pause = Promise.withResolvers();
    entered = Promise.withResolvers();
    const stopPlan = await api.previewSuite(input());
    const { runId } = await api.startSuite(stopPlan.confirmation);
    const signal = await entered.promise;
    await assert.rejects(api.stopSuite(runId, randomUUID()));
    const observer = new PluginHost(options);
    const other = await observer.suites.detail(runId);
    assert.equal(other.canStop, false);
    assert.equal(other.outcome, "unknown");
    await observer.shutdown();
    await assert.rejects(
      api.previewSuite({ ...input([editor]), repeatOf: runId }),
    );
    await api.stopSuite(runId, host.hostId);
    for (let i = 0; i < 60 && !signal.aborted; i++) await delay(25);
    pause.resolve();
    pause = undefined;
    assert.equal(signal.aborted, true);
    const stopped = await end(runId);
    assert.equal(stopped.outcome, "stopped");
    assert.equal(stopped.steps[0].task.outcome, "stopped");
    assert.equal(stopped.steps[1].state, "not-run");
    assert.equal(launches.length, 3);
    // Cancellation before openPink hands out a session. Neither path has
    // authority to bind a follow-up, even when cleanup is fully proven.
    for (const kind of ["clean", "uncertain"]) {
      abortBeforeSession = kind;
      entered = Promise.withResolvers();
      pause = Promise.withResolvers();
      const original = await api.previewSuite(input());
      const { runId: id } = await api.startSuite(original.confirmation);
      const attaching = await entered.promise;
      await api.stopSuite(id, host.hostId);
      for (let i = 0; i < 60 && !attaching.aborted; i++) await delay(25);
      pause.resolve();
      pause = undefined;
      assert.equal(attaching.aborted, true);
      const ended = await end(id);
      abortBeforeSession = undefined;
      const expected = kind === "clean" ? "stopped" : "unknown";
      assert.equal(
        ended.outcome,
        expected,
        JSON.stringify(ended.steps[0].issues),
      );
      assert.equal(ended.stopRequested, true);
      const [first, next] = ended.steps;
      assert.equal(first.handoff?.instance, undefined);
      assert.equal(first.safe, false);
      assert.equal(first.handoff.pending, kind === "uncertain");
      assert.equal(first.handoff.released, kind === "clean");
      assert.equal(next.state, "not-run");
      assert.equal(next.taskRef, undefined);
      assert.equal(launches.length, 3);
      const proof = await read(join(first.directory, "selection/result.json"));
      assert.deepEqual(proof.actions, []);
      const reopened = new PluginHost(options);
      assert.equal((await reopened.suites.detail(id)).outcome, expected);
      await reopened.shutdown();
      const repeat = { ...input([editor]), repeatOf: id };
      if (kind === "clean") {
        assert.equal(first.verified, true);
        assert.equal(first.task.outcome, "stopped");
        const fresh = await run(repeat);
        assert.notEqual(fresh.runId, id);
        assert.equal(fresh.plan.input.repeatOf, id);
        assert.equal(fresh.outcome, "passed");
      } else {
        await assert.rejects(api.previewSuite(repeat), /待核对/);
      }
    }
    const realStart = host.start;
    const lost = t.mock.method(host, "start", async function (...args) {
      await realStart.apply(this, args);
      throw Error("reply lost");
    });
    const originalCalls = calls;
    const lostRun = await run(input([editor]));
    assert.equal(calls, originalCalls + 1);
    assert.equal(lostRun.outcome, "passed");
    lost.mock.restore();
    const unresolved = t.mock.method(host, "start", async () => {
      throw Error("no receipt");
    });
    const unconfirmed = await run(input([editor]));
    assert.equal(unconfirmed.outcome, "unknown");
    await assert.rejects(
      api.previewSuite({ ...input([editor]), repeatOf: unconfirmed.runId }),
    );
    unresolved.mock.restore();
    assert.equal(calls, originalCalls + 1);
    const save = SuiteRecords.prototype.save;
    const fail = t.mock.method(
      SuiteRecords.prototype,
      "save",
      async function (run, first) {
        if (run.stopRequested) throw Error("simulated write failure");
        return save.call(this, run, first);
      },
    );
    pause = Promise.withResolvers();
    entered = Promise.withResolvers();
    const closePlan = await api.previewSuite(input([editor]));
    const closingRun = await api.startSuite(closePlan.confirmation);
    await entered.promise;
    const shutdown = host.shutdown();
    pause.resolve();
    pause = undefined;
    await shutdown;
    fail.mock.restore();
    const retained = await api.suiteDetail(closingRun.runId);
    assert.equal(retained.outcome, "unknown");
    assert.match(retained.error, /写入失败/);
    const reader = new PluginHost(options);
    t.after(() => reader.shutdown());
    assert.equal(command("--view", positive.runId).outcome, "passed");
    assert.deepEqual(await reader.suites.start(positive.plan.confirmation), {
      runId: positive.runId,
    });
    await assert.rejects(reader.suites.stop(positive.runId, reader.hostId));
    const negativeFile = join(bad.steps[0].directory, "record.json");
    const negativeCopy = await read(negativeFile);
    negativeCopy.task.items[0].checks.splice(3, 1);
    await writeFile(negativeFile, JSON.stringify(negativeCopy));
    const damaged = await reader.suites.detail(bad.runId);
    assert.equal(damaged.outcome, "failed");
    assert.equal(damaged.steps[0].originalOutcome, "failed");
    assert.equal(damaged.steps[0].verified, false);
    assert.equal(damaged.steps[1].verified, true);
    const original = join(positive.steps[1].directory, "record.json");
    const before = await readFile(original, "utf8");
    const forged = JSON.parse(before);
    forged.task.requestId =
      forged.request.requestId =
      forged.preview.requestId =
        randomUUID();
    forged.task.outcome = "failed";
    await writeFile(original, JSON.stringify(forged));
    assert.equal(
      (await reader.suites.detail(positive.runId)).outcome,
      "unknown",
    );
    await writeFile(original, before);
    const badResult = join(bad.steps[1].directory, "result.json");
    const badResultBytes = await readFile(badResult);
    const positiveResult = join(positive.steps[1].directory, "result.json");
    const positiveBytes = await readFile(positiveResult);
    assert.equal(
      (await reader.suites.detail(bad.runId)).steps[1].verifiedResultArtifactId,
      "result",
    );
    await cp(badResult, positiveResult);
    assert.equal(
      (await reader.suites.detail(positive.runId)).steps[1].verified,
      false,
    );
    for (const bytes of [Buffer.from("{"), positiveBytes]) {
      await writeFile(badResult, bytes);
      const step = (await reader.suites.detail(bad.runId)).steps[1];
      assert.equal(step.verifiedResultArtifactId, undefined);
      assert.equal(step.originalOutcome, "passed");
    }
    await writeFile(badResult, badResultBytes);
    const records = new SuiteRecords(
      join(options.dataDirectory, ".suite-runs"),
    );
    const changed = await records.read(bad.runId);
    changed.steps[1].handoff.instance.windowId++;
    await records.save(changed);
    const mismatched = (await reader.suites.detail(bad.runId)).steps[1];
    assert.equal(mismatched.verifiedResultArtifactId, undefined);
    assert.equal(mismatched.originalOutcome, "passed");
    await rm(positiveResult);
    const missing = await reader.suites.detail(positive.runId);
    assert.equal(missing.outcome, "unknown");
    assert.equal(missing.steps[1].originalOutcome, "passed");
    assert.equal(missing.steps[1].verified, false);
    assert.equal(await readFile(original, "utf8"), before);
  },
);
