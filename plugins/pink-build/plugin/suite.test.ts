import assert from "node:assert/strict";
import { test } from "node:test";
import { join, resolve } from "node:path";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { requestSchema, type SuiteContinuation } from "@qa/automation-contracts";
import { createPlugin } from "./index.js";
import { PinkBuildExecutor } from "./executor.js";
import { hash } from "./internal/files.js";
import { verifyFollow } from "../connectors/step.js";

test("suite Web preview freezes its binding, one group and continuation rule without starting a worker", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pink-suite-plan-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executable = join(root, "PinK.exe"), projectPath = join(root, "project");
  await mkdir(join(root, "resources/app"), { recursive: true });
  await mkdir(projectPath);
  await writeFile(executable, "not executable");
  await writeFile(join(root, "resources/app/product.json"), '{"pinkVersion":"fixture"}');
  await writeFile(join(projectPath, "package.json"), "{}");
  const plugin = await createPlugin({ dataDirectory: root, outputDirectory: root, nodePath: process.execPath });
  t.after(() => plugin.shutdown?.());
  const chain = (await plugin.describe()).chains[0];
  const example = resolve(import.meta.dirname, "../../examples/web-desktop-build.json");
  const request = requestSchema.parse(JSON.parse(await readFile(example, "utf8")));
  Object.assign(request.target, { executable, projectPath, version: "fixture" });
  const original = await plugin.preview(request);
  assert.equal(original.plannedSubmissions, 1);
  request.target.port = 9456;
  request.suite = { runId: "run", stepId: "web", followStepId: "editor" };
  const members = request.collection.groups![0].members;
  request.definitions = members.map(m => chain.cases.find(c => c.id === m.caseId)!);
  for (const [i, m] of members.entries()) m.caseRevision = request.definitions[i].revision;
  const standalone = { ...request, suite: undefined };
  assert.equal((await plugin.preview(standalone)).plannedSubmissions, 1);
  // The v1 public request contract already requires the matching snapshot for a pinned member.
  assert.equal(requestSchema.safeParse({ ...standalone, definitions: undefined }).success, false);
  const first = await plugin.preview(request);
  const plan = JSON.parse(await readFile(join(root, first.id, "preview.json"), "utf8"));
  assert.equal(plan.startup.port, 9456);
  assert.deepEqual(plan.suite, { ...request.suite, taskId: first.id });
  assert.equal(plan.steps.cases.length, 1);
  assert.equal(first.plannedSubmissions, 1);
  assert.equal(first.expectedItems?.length, 2);
  assert.equal(first.materials?.find(m => m.id === "cases.json")?.sha256,
    hash(await readFile(join(root, first.id, "cases.json"))));
  const second = await plugin.preview(request);
  await plugin.discardPreview!(second.id);
  await assert.rejects(plugin.start(second.id), /预览/);
  const source: SuiteContinuation = { fromStepId: "other", fromTaskId: "previous",
    instance: { executable, projectPath, pid: 3, port: 9456, startedAt: "time", windowId: 1 } };
  assert.throws(() => verifyFollow(undefined, source));
  assert.throws(() => verifyFollow("editor", source));
  assert.throws(() => verifyFollow("editor", undefined));
  assert.doesNotThrow(() => verifyFollow("editor", { ...source, fromStepId: "editor" }));
  const competing = await plugin.preview({ ...request, requestId: "competing" });
  const altered = structuredClone(request);
  altered.definitions![0].title += " changed";
  await assert.rejects(plugin.preview(altered), /定义/);
  assert.equal((await plugin.resolveStart!(request.requestId, first.id)).status, "unknown");
  // Confirmed material changed, not an ambiguous native start. Check the
  // immutable refusal after reload with no real execution target available.
  await writeFile(join(projectPath, "package.json"), '{"changed":true}');
  const resume = { ...source, fromStepId: "editor" };
  await Promise.all([
    assert.rejects(plugin.start(first.id, resume), /重新预览/),
    assert.rejects(plugin.start(competing.id, resume), /未启动新任务/),
    assert.rejects(plugin.start(original.id), /未启动新任务/),
  ]);
  assert.equal((await plugin.resolveStart!(original.requestId, original.id)).status, "not-accepted");
  await assert.rejects(plugin.start(original.id), /请先生成.*计划/);
  assert.equal((await plugin.resolveStart!("competing", competing.id)).status, "not-accepted");
  await assert.rejects(plugin.start(competing.id, resume), /请先生成.*计划/);
  await assert.rejects(plugin.start(first.id, resume), /请先生成.*计划/);
  assert.deepEqual(await plugin.list(), []);
  const reader = await createPlugin({ dataDirectory: root, outputDirectory: root, nodePath: process.execPath });
  assert.equal((await reader.resolveStart!(request.requestId, first.id)).status, "not-accepted");
  await reader.shutdown?.();
  const noReceipt = await plugin.preview({ ...standalone, requestId: "unwritable" });
  await mkdir(join(root, "starts", noReceipt.id + ".json"));
  await assert.rejects(plugin.start(noReceipt.id));
  assert.equal((await plugin.resolveStart!("unwritable", noReceipt.id)).status, "unknown");
  const [failed] = await plugin.list();
  assert.equal(failed.lifecycle, "unknown");
  assert.match(failed.errors.join(" "), /未启动构建进程/);
});

// Reopen an already-ended native record. Same task path and unchanged public progress
// alone cannot establish that the underlying result still belongs to this run.
test("suite native result is bound to plan, final bytes and run ID", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pink-suite-record-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = "c60a5abd-ef08-4b89-bb65-b9176a19e556", dir = join(root, id);
  await mkdir(dir);
  const result = join(dir, "result.json");
  const progress = {
    kind: "pink-build-progress", schemaVersion: 1, runId: dir, sequence: 1, updatedAt: "end",
    lifecycle: "finished", phase: "finished", outcome: "failed",
    summary: { total: 0, completed: 0, pending: 0, running: 0, passed: 0, failed: 0,
      blocked: 0, stopped: 0, skipped: 0, notApplicable: 0 },
    cases: [], issues: { warnings: [] }, artifacts: { plan: "plan", result, report: "report" },
  };
  const raw = { kind: "pink-configuration-steps-result", schemaVersion: 2, runId: dir,
    planSha256: "original", progress };
  const inspect = async (bytes: string) => {
    await writeFile(result, bytes);
    await writeFile(join(dir, "session.json"), JSON.stringify({ id, status: "finished",
      preview: { title: "offline", planHash: "original" }, resultSha256: hash(bytes), progress }));
    return new PinkBuildExecutor(root, () => root);
  };
  const engine = await inspect(JSON.stringify(raw));
  assert.equal((await engine.detail(id)).record?.id, dir);
  await writeFile(result, JSON.stringify({ ...raw, cases: [] }));
  await assert.rejects(engine.detail(id), /变化/);
  await assert.rejects((await inspect(JSON.stringify({ ...raw, planSha256: "other" }))).detail(id), /执行计划/);
  await assert.rejects((await inspect(JSON.stringify({ ...raw, runId: "other" }))).detail(id), /同一轮/);
  await rm(result);
  await assert.rejects(engine.detail(id), /ENOENT/);
});
