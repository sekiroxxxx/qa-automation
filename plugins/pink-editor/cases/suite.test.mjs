import test from "node:test";
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { planSelection, runSelection } from "./selection-sync/index.mjs";

// Drive only the plugin contract. No process, workspace or input to a desktop.
test("suite observations pin definitions, isolate previews and recover admission", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pink-editor-suite-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = { outputDirectory: join(root, "out"), dataDirectory: join(root, "data") };
  const target = { executable: join(root, "offline"), port: 9444, projectPath: join(root, "project") };
  const fixture = resolve(import.meta.dirname, "../../pink-build/fixtures/failure-continuation/project");
  await cp(fixture, target.projectPath, { recursive: true });
  let current = 1, loseRelease = false, connections = 0, fault, entered, clicks = 0;
  const productFile = join(root, "resources/app/product.json");
  const nodes = [
    { id: "c0y6F5f+pAvI805TdmxIjx", name: "Main Light", y: 0 },
    { id: "c9DMICJLFO5IeO07EPon7U", name: "Main Camera", y: 10 },
  ];
  function read() {
    const { id, name, y } = nodes[current];
    return { nodeId: id, inspector: { nodeId: id, name, position: { y } } };
  }
  const deps = {
    async connect({ continuation, attachOnly, signal, pink }) {
      connections++;
      assert.equal(attachOnly, true);
      if (connections === 2) assert.equal(continuation.instance.pid, 12);
      if (entered) {
        entered.resolve();
        if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
        if (fault === "cleanup")
          throw new AggregateError([signal.reason, Error("未断开")], "清理失败", { cause: signal.reason });
        if (fault === "other") throw Error("断开情况不明");
        throw signal.reason;
      }
      if (fault === "replace") await writeFile(productFile, '{"nameShort":"PinK","pinkVersion":"new"}');
      return { mode: "attached", pid: 12, startedAt: "start",
        identity: { executable: pink, project: target.projectPath, windowId: 7 },
        async verify() {}, page: { mouse: { async click(x) { clicks++; current = x; } } },
        async finish() { if (loseRelease) throw Error("模拟释放失联"); },
      };
    },
    async observe() {
      return { initial: read(), read: async () => read(),
        pointFor: async (_, to) => ({ x: nodes.findIndex(n => n.id === to), y: 1 }) };
    },
  };
  t.mock.module("./selection-sync/index.mjs", {
    namedExports: { planSelection, async runSelection(input) {
      const file = join(input.outputDirectory, "selection/result.json");
      if (fault === "write") await mkdir(file, { recursive: true });
      const result = await runSelection(input, deps);
      if (fault === "window" || fault === "scene") {
        const report = JSON.parse(await readFile(file, "utf8"));
        if (fault === "window") report.handoff.instance.windowId++;
        else report.plan.hashes.scene = "wrong";
        await writeFile(file, JSON.stringify(report));
      }
      return result;
    } },
  });
  const { createPlugin } = await import("../index.mjs");
  const plugin = await createPlugin(context);
  t.after(() => plugin.shutdown());
  const [chain] = (await plugin.describe()).chains;
  const [def] = chain.cases;
  const input = {
    title: def.title, chainId: chain.id, requestId: "editor-request",
    suite: { runId: "round", stepId: "editor" }, definitions: [def], target,
    collection: { id: "pair", title: "pair", pluginId: "pink-editor", chainId: chain.id,
      revision: chain.revision, cases: ["first", "second"].map((instanceId, i) => ({
        instanceId, caseId: def.id, caseRevision: def.revision, parameters: i ? {} : { middleExpectedY: 999 },
      })) },
  };
  const legacy = structuredClone(input);
  delete legacy.suite;
  delete legacy.definitions;
  legacy.collection.cases = [legacy.collection.cases[1]];
  delete legacy.collection.cases[0].caseRevision;
  const old = await plugin.preview(legacy);
  assert.equal(old.materials.length, 2);
  plugin.discardPreview(old.id);
  target.executable = join(root, "PinK.exe");
  await mkdir(join(root, "resources/app"), { recursive: true });
  await writeFile(target.executable, "offline only");
  const product = JSON.stringify({ nameShort: "PinK", pinkVersion: "fixture", commit: "a" });
  await writeFile(productFile, product);
  const defaultRequest = structuredClone(input);
  defaultRequest.collection.cases.shift();
  const noVersion = await plugin.preview(defaultRequest);
  assert.ok(noVersion.materials.some(m => m.id === "product.json"));
  await writeFile(productFile, product.replace("fixture", "changed"));
  await assert.rejects(plugin.start(noVersion.id), /重新预览/);
  assert.equal(connections, 0);
  assert.equal(clicks, 0);
  await writeFile(productFile, product);
  const first = await plugin.preview(input);
  const unpinned = structuredClone(input);
  unpinned.definitions[0].title += " substituted";
  await assert.rejects(plugin.preview(unpinned), /定义/);
  const second = await plugin.preview({ ...input, requestId: "unrelated" });
  plugin.discardPreview(second.id);
  await assert.rejects(plugin.start(second.id), /预览无效/);
  assert.equal(connections, 0);
  assert.equal(first.materials.length, 3);
  async function run(plan, requestId, competing) {
    const started = plugin.start(plan.id);
    if (competing) {
      await assert.rejects(plugin.start(competing.id), /尚未收尾/);
      assert.equal((await plugin.resolveStart("competing", competing.id)).status, "not-accepted");
      await assert.rejects(plugin.start(competing.id), /预览无效/);
    }
    const task = await started;
    if (entered) {
      await entered.promise;
      await plugin.stop(task.id);
    }
    await assert.rejects(plugin.start(plan.id));
    const reader = await createPlugin(context);
    const receipt = await reader.resolveStart(requestId, plan.id);
    assert.equal(receipt.taskId, task.id);
    assert.equal((await reader.resolveStart("different", plan.id)).status, "unknown");
    await reader.shutdown();
    let detail;
    do { await delay(5); detail = await plugin.detail(task.id); } while (detail.reportState === "pending");
    return detail;
  }
  const competing = await plugin.preview({ ...input, requestId: "competing" });
  const { task, record } = await run(first, input.requestId, competing);
  assert.equal(task.outcome, "failed");
  assert.deepEqual(task.items.map(i => i.status), ["failed", "passed"]);
  assert.deepEqual(task.items[0].checks.filter(c => c.status !== "passed").map(c => c.id), ["step-2.position-y"]);
  assert.equal(task.handoff.released, true);
  assert.equal(task.handoff.restoration, "restored");
  assert.equal(current, 1);
  assert.equal(new Set(record.artifacts.map(a => a.path)).size, 2);
  for (const [i, artifact] of record.artifacts.entries()) {
    assert.equal(artifact.required, true);
    const report = JSON.parse(await readFile(join(root, "out", task.id, artifact.path), "utf8"));
    assert.equal(report.instanceId, task.items[i].instanceId);
  }
  loseRelease = true;
  const third = await plugin.preview({ ...input, requestId: "release" });
  const result = await run(third, "release");
  assert.equal(result.task.outcome, "unknown");
  assert.equal(result.task.handoff.pending, true);
  assert.equal(result.task.items[1].status, "skipped");
  assert.equal(connections, 3);
  loseRelease = false;
  for (fault of ["write", "window", "scene"]) {
    const count = connections;
    const damaged = await run(await plugin.preview({ ...input, requestId: fault }), fault);
    assert.equal(connections, count + 1);
    assert.equal(damaged.task.outcome, "unknown");
    assert.equal(damaged.task.handoff.pending, false);
    assert.equal(damaged.task.handoff.released, true);
    assert.equal(damaged.task.handoff.restoration, "restored");
    assert.equal(damaged.task.items[0].evidence.length, 0);
    assert.equal(damaged.task.items[1].status, "skipped");
    assert.ok(damaged.task.items[1].evidence[0].path.includes("not-run"));
  }
  const noReceipt = await plugin.preview({ ...input, requestId: "unwritable" });
  await mkdir(join(context.dataDirectory, "starts", noReceipt.id + ".json"));
  await assert.rejects(plugin.start(noReceipt.id));
  assert.equal((await plugin.resolveStart("unwritable", noReceipt.id)).status, "unknown");
  assert.deepEqual(await plugin.list(), []);
  const stale = await plugin.preview({ ...input, requestId: "stale" });
  const before = connections;
  const file = join(target.projectPath, "assets/selfcheck.scene");
  await writeFile(file, await readFile(file, "utf8") + "\n");
  await assert.rejects(plugin.start(stale.id), /材料/);
  await assert.rejects(plugin.start(stale.id), /预览无效/);
  assert.equal((await plugin.resolveStart("stale", stale.id)).status, "not-accepted");
  assert.equal(connections, before);

  fault = undefined;
  assert.equal(chain.targetSchema.properties.version.type, "string");
  const single = structuredClone(input);
  single.collection.cases.shift();
  single.target.version = "wrong";
  await assert.rejects(plugin.preview(single), /wrong.*fixture/);
  single.target.version = "fixture";
  const changed = await plugin.preview(single);
  await writeFile(productFile, product.replace('"a"', '"b"'));
  await assert.rejects(plugin.start(changed.id), /重新预览/);
  assert.equal(connections, before);
  const currentPlan = await plugin.preview(single);
  const ok = await run(currentPlan, single.requestId);
  assert.equal(ok.task.outcome, "passed");
  assert.equal(ok.task.actualTarget.software.version, "fixture");
  assert.equal(ok.task.actualTarget.software.commit, "b");
  assert.equal(currentPlan.materials.find(m => m.id === "product.json").sha256,
    ok.task.actualTarget.software.sha256);
  const originalClicks = clicks;
  fault = "replace";
  const replaced = await run(await plugin.preview(single), single.requestId);
  assert.equal(replaced.task.outcome, "blocked");
  assert.equal(replaced.task.actualTarget.software.version, "new");
  await writeFile(productFile, product);
  for (fault of ["cancel", "cleanup", "other"]) {
    entered = Promise.withResolvers();
    const stopped = await run(await plugin.preview(single), single.requestId);
    const clean = fault === "cancel";
    assert.equal(stopped.task.handoff.pending, !clean);
    assert.equal(stopped.task.handoff.released, clean);
    assert.equal(stopped.task.handoff.restoration, clean ? "unchanged" : "unknown");
    assert.equal(stopped.task.handoff.instance, undefined);
    if (clean) assert.equal(stopped.task.outcome, "stopped");
    if (fault === "cleanup") assert.equal(stopped.task.outcome, "unknown");
  }
  assert.equal(clicks, originalClicks);
});
