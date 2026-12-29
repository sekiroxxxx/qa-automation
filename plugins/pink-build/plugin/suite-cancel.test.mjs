import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ExecutionStop } from "../dist/executor/execution-stop.js";
import { PinkBuildExecutor } from "../dist/plugin/executor.js";

const read = async file => JSON.parse(await readFile(file, "utf8"));

// Exercise the real startup/cleanup and adapter mapping, never a product process.
test("Web stop before obtaining a session distinguishes cleanup failures", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pink-cancel-")));
  const key = process.platform === "win32" ? "USERPROFILE" : "HOME";
  const original = process.env[key];
  process.env[key] = root;
  t.after(async () => {
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
    await rm(root, { recursive: true, force: true });
  });
  const executable = join(root, "PinK.exe"), projectPath = join(root, "project");
  await mkdir(join(root, "resources/app"), { recursive: true });
  await mkdir(projectPath);
  await writeFile(executable, "offline only");
  await writeFile(join(root, "resources/app/product.json"), '{"pinkVersion":"fixture","nameShort":"PinK"}');
  await writeFile(join(projectPath, "package.json"), "{}");

  let scenario, control, calls = 0, polls = 0;
  const api = await import("../dist/connectors/index.js");
  const { readPinkProduct } = await import("../dist/connectors/pink-installation.js");
  t.mock.module("../dist/connectors/index.js", { namedExports: {
    ...api,
    async openPink({ signal, expectedInstallation, onLaunch }) {
      calls++;
      if (scenario.startsWith("routing")) {
        const identity = { windowId: 1, executable, project: projectPath };
        const launch = { pid: 111, startedAt: "start", mode: "attached" };
        onLaunch(launch);
        return { ...launch, identity, async verify() { return identity; },
          page: {
            async evaluate() { return []; },
            getByRole() {
              return { async evaluateAll() {
                polls++;
                if (scenario === "routing-failed") {
                  control.request("SIGINT");
                  throw Error("independent route failure");
                }
                setImmediate(() => control.request("SIGINT"));
                return [];
              } };
            },
          },
          async finish(settled) {
            assert.equal(settled, true);
            if (scenario === "routing-cleanup") throw Error("disconnect unknown");
          },
        };
      }
      if (scenario === "before-attach" || scenario === "after-attach") {
        const resolved = await api.resolvePinkInstallation(executable);
        await writeFile(resolved.productFile, '{"pinkVersion":"changed","nameShort":"PinK"}');
        if (scenario === "before-attach")
          await readPinkProduct(resolved, expectedInstallation);
        const launch = { pid: 111, startedAt: "start", mode: "attached" };
        onLaunch(launch);
        return { ...launch, identity: { windowId: 1, executable, project: projectPath },
          async finish(settled) { assert.equal(settled, true); } };
      }
      control.request("SIGINT");
      if (scenario === "cleanup")
        throw new AggregateError([signal.reason, Error("未断开")], "清理失败", { cause: signal.reason });
      if (scenario === "other") throw Error("无法确认连接");
      throw signal.reason;
    },
  } });
  const { configurationStepsLaunchPlan, runConfigurationStepsFromStartup, verifyConfigurationStepsPlan } =
    await import("../dist/executor/configuration-steps-startup.js");
  const { loadNativeCases } = await import("../dist/executor/native-case-contract.js");
  const { createPlugin } = await import("../dist/plugin/index.js");
  const plugin = await createPlugin({ dataDirectory: root, outputDirectory: root, nodePath: process.execPath });
  t.after(() => plugin.shutdown());
  const chain = (await plugin.describe()).chains[0];
  const request = await read(resolve(import.meta.dirname, "../examples/web-desktop-build.json"));
  Object.assign(request.target, { executable, projectPath, version: "fixture", port: 9222 });
  const members = request.collection.groups[0].members;
  for (const m of members) m.caseRevision = chain.revision;
  request.definitions = members.map(m => chain.cases.find(c => c.id === m.caseId));
  request.suite = { runId: "offline", stepId: "web" };

  let raw;
  // Replace the spawn boundary, retaining the sealed native preview and terminal result.
  t.mock.method(PinkBuildExecutor.prototype, "start", async (id, _source, accept) => {
    await accept();
    const file = join(root, id, "preview.json");
    const plan = await read(file);
    const loaded = await loadNativeCases(join(root, id, "cases.json"), { project: projectPath });
    control = new ExecutionStop();
    if (scenario === "before") control.request("SIGINT");
    if (scenario === "worker")
      await writeFile(join(root, "resources/app/product.json"), '{"pinkVersion":"changed","nameShort":"PinK"}');
    const current = await configurationStepsLaunchPlan(loaded, { ...plan.startup, suite: plan.suite });
    if (scenario === "worker") {
      await assert.rejects(verifyConfigurationStepsPlan(file, current), /安装/);
      const wrongPort = await configurationStepsLaunchPlan(loaded, { ...plan.startup, port: 9555, suite: plan.suite });
      await assert.rejects(verifyConfigurationStepsPlan(file, wrongPort), /启动条件/);
    }
    const { directory } = await runConfigurationStepsFromStartup(loaded, current, control, undefined, file);
    const bytes = await readFile(join(directory, "result.json"));
    raw = JSON.parse(bytes.toString());
    assert.equal(raw.planSha256, plan.integrity.sha256);
    return { id, status: "finished", startedAt: raw.startedAt, finishedAt: raw.finishedAt,
      preview: { executable, projectPath }, progress: raw.progress,
      resultSha256: createHash("sha256").update(bytes).digest("hex") };
  });
  t.mock.method(PinkBuildExecutor.prototype, "detail", async () => ({
    logs: "", record: { result: raw, progress: raw.progress },
  }));
  t.mock.method(console, "log", () => {});
  for (scenario of ["before", "during", "cleanup", "other"]) {
    const count = calls;
    const preview = await plugin.preview({ ...request, requestId: scenario });
    const task = await plugin.start(preview.id);
    const clean = ["before", "during"].includes(scenario);
    assert.equal(calls - count, scenario === "before" ? 0 : 1);
    assert.equal(raw.stopped, true);
    assert.equal(raw.buildAttempted, false);
    assert.equal(raw.buildSubmitted, false);
    assert.equal(task.outcome, clean ? "stopped" : "unknown");
    assert.deepEqual(task.handoff, raw.handoff);
    assert.equal(task.handoff.pending, !clean);
    assert.equal(task.handoff.released, clean);
    assert.equal(task.handoff.instance, undefined);
    assert.equal(task.handoff.restoration, clean ? "unchanged" : "unknown");
  }
  for (scenario of ["routing", "routing-cleanup", "routing-failed"]) {
    const count = polls;
    const preview = await plugin.preview({ ...request, requestId: scenario });
    const task = await plugin.start(preview.id);
    assert.equal(polls - count, 1);
    assert.equal(raw.stopped, true);
    assert.equal(raw.progress.summary.stopped, 0);
    assert.equal(raw.progress.summary.skipped, raw.progress.summary.total);
    assert.equal(raw.buildAttempted, false);
    assert.equal(raw.buildSubmitted, false);
    assert.equal(task.handoff.instance.windowId, 1);
    assert.equal(task.handoff.pending, scenario === "routing-cleanup");
    assert.equal(task.handoff.released, scenario !== "routing-cleanup");
    assert.equal(task.outcome, scenario === "routing" ? "stopped" :
      scenario === "routing-cleanup" ? "unknown" : "failed");
  }
  for (scenario of ["worker", "before-attach", "after-attach"]) {
    const count = calls;
    await writeFile(join(root, "resources/app/product.json"), '{"pinkVersion":"fixture","nameShort":"PinK"}');
    const preview = await plugin.preview({ ...request, requestId: scenario });
    const task = await plugin.start(preview.id);
    assert.equal(calls - count, scenario === "worker" ? 0 : 1);
    assert.equal(task.outcome, "blocked");
    assert.equal(task.actualTarget.software.version, "changed");
    assert.equal(Boolean(task.handoff.instance), scenario === "after-attach");
    assert.equal(task.handoff.pending, false);
    assert.equal(raw.buildAttempted, false);
    assert.equal(raw.buildSubmitted, false);
  }
});
