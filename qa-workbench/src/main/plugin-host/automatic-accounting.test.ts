import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { recordSchema } from "@qa/automation-contracts";
import { PluginHost } from "./index.js";
import {
  accountResults,
  confirmedScope,
  validateGroupPlan,
} from "./result-accounting.js";
const { automaticBuildFixture } = await import(
  new URL(
    "../../../../contracts/automation/tests/fixtures/automatic-build.mjs",
    import.meta.url,
  ).href
);

test("automatic preview freezes only the complete queue, template resolution and deferred rule", () => {
  const { request, preview, task } = recordSchema.parse(
    automaticBuildFixture().record,
  );
  const check = () => validateGroupPlan(request, preview, task.caseTargets);
  check();
  preview.automaticPlan!.targets.reverse();
  assert.throws(check, /顺序/);
  preview.automaticPlan!.targets.reverse();
  preview.plannedSubmissions = 0;
  assert.throws(check, /待发现/);
  preview.plannedSubmissions = null;
  const project = preview.automaticPlan!.targets[1].project;
  assert.equal(project.source, "template");
  if (project.source !== "template") return;
  project.template = "hello-world";
  assert.throws(check, /模板/);
  project.template = "gi";
  project.expectedProjectPath = "/fixture/outside/B";
  assert.throws(check, /根目录/);
  const rows = request.target.versionItems as Array<Record<string, unknown>>;
  delete rows[1].template;
  rows[1].projectPath = "/existing";
  preview.automaticPlan!.targets[1].project = {
    source: "existing",
    projectPath: "/existing",
  };
  check();
});
test("the frozen automatic rule rejects a missing whole manifest even in a self-consistent offline report", () => {
  const record = recordSchema.parse(automaticBuildFixture().record);
  const { request, preview, task } = record;
  const check = () => validateGroupPlan(request, preview, task.caseTargets, true);
  assert.throws(check, /自动预览.*验证清单/);
  preview.automaticPlan!.requiresGroupVerification = true;
  check();
  task.outcome = "passed";
  task.errors = [];
  const native = { id: "native-build", title: "原生构建" };
  for (const item of task.items) item.status = "passed";
  for (const row of task.groups!) {
    row.status = "passed";
    for (const nativeTask of row.nativeTasks!) nativeTask.state = "success";
    row.checks = [{ ...native, status: "passed", actual: "success" }];
  }
  for (const target of task.discoveries!)
    for (const platform of target.platforms)
      for (const group of platform.groups)
        group.verification = { checks: [{ ...native, required: true }] };
  const archived = recordSchema.parse(JSON.parse(JSON.stringify(record)));
  const scope = confirmedScope(request, archived.preview, false, task.caseTargets);
  assert.equal(accountResults(archived.task, scope), archived.task);
  const last = archived.task.groups!.at(-1)!;
  last.nativeTasks![0].state = "failed";
  const contradictory = accountResults(archived.task, scope);
  assert.equal(contradictory.outcome, "unknown");
  assert.equal(contradictory.groups!.at(-1)!.status, "unknown");
  assert.match(contradictory.errors.join(), /原生任务状态与通过结论不一致/);
  last.nativeTasks![0].state = "success";
  const group = archived.task.discoveries![1].platforms[0].groups[0];
  delete group.verification;
  const result = accountResults(archived.task, scope);
  assert.equal(result.outcome, "unknown");
  assert.equal(result.groups!.find((g) => g.groupId === group.groupId)?.status, "unknown");
  assert.match(result.errors.join(), /发现的组合缺少验证清单/);
  assert.match(accountResults(archived.task, scope, undefined, false).errors.join(), /验证清单/);
  delete archived.preview.automaticPlan!.requiresGroupVerification;
  const legacy = confirmedScope(request, archived.preview, false, task.caseTargets);
  assert.equal(accountResults(archived.task, legacy), archived.task);
});

test("discovery accounts for clear failure, interrupted discovery, skipped and late platforms", () => {
  const f = automaticBuildFixture();
  for (const raw of [f.record, f.interrupted]) {
    const { request, preview, task } = recordSchema.parse(raw);
    const scope = confirmedScope(request, preview, false, task.caseTargets);
    assert.equal(accountResults(task, scope), task);
  }
  const { request, preview, task } = recordSchema.parse(f.record);
  const scope = confirmedScope(request, preview, false, task.caseTargets);
  task.groups!.reverse();
  task.items.reverse();
  assert.equal(accountResults(task, scope), task);
  // The project was safely prepared but one platform could not produce any runnable case.
  task.discoveries![0].platforms.push({
    platformId: "unavailable",
    title: "受阻平台",
    groups: [],
    status: "blocked",
    reason: "缺少必要组件",
  });
  assert.equal(accountResults(task, scope), task);
  delete task.discoveries![0].platforms.at(-1)!.reason;
  assert.match(
    accountResults(task, scope).errors.join(" "),
    /未构建的平台缺少结论或原因/,
  );
  task.items[0].platformId = "wrong";
  assert.match(accountResults(task, scope).errors.join(" "), /结果归属不一致/);
  task.items.pop();
  assert.match(accountResults(task, scope).errors.join(" "), /缺少结果/);
  const interrupted = recordSchema.parse(f.interrupted).task;
  interrupted.discoveries![0].status = "interrupted";
  interrupted.discoveries![0].reason = "读取 Builder 中断";
  assert.equal(accountResults(interrupted, scope), interrupted);
  interrupted.discoveries![1].reason = "";
  assert.match(
    accountResults(interrupted, scope).errors.join(" "),
    /未完成发现/,
  );
});

test("an automatic archive with no registered groups cannot claim a passing run", () => {
  const { request, preview, task } = recordSchema.parse(
    automaticBuildFixture().record,
  );
  const scope = confirmedScope(request, preview, false, task.caseTargets);
  task.outcome = "passed";
  task.counts = { total: 0, completed: 0 };
  task.groups = [];
  task.items = [];
  task.errors = [];
  for (const discovery of task.discoveries!) discovery.platforms = [];
  const audited = accountResults(task, scope);
  assert.equal(audited.outcome, "unknown");
  assert.match(audited.errors.join(" "), /未登记任何构建组合/);
  assert.equal(task.outcome, "passed");
});

test("retry of the saved GI project keeps its receipt, and a native task has one owner per version", () => {
  const f = automaticBuildFixture();
  const { task } = recordSchema.parse(f.record);
  validateGroupPlan(f.retry.request, f.retry.preview, task.caseTargets);
  const scope = confirmedScope(
    f.retry.request,
    f.retry.preview,
    false,
    task.caseTargets,
  );
  const row = f.task.actualTarget.versionItems[1];
  const retryTask = {
    ...task,
    requestedTarget: f.retry.request.target,
    actualTarget: { versionItems: [row] },
    discoveries: task.discoveries!.slice(1),
    groups: task.groups!.filter((g) => g.targetItemId === "B"),
    items: task.items.filter((i) => i.targetItemId === "B"),
    outcome: "passed" as const,
    errors: [],
  };
  assert.equal(accountResults(retryTask, scope), retryTask);
  const group = retryTask.discoveries[0].platforms[0].groups[0];
  const native = { id: "native-build", title: "原生构建" };
  group.verification = { checks: [{ ...native, required: true }] };
  retryTask.groups[0].checks = [];
  const missing = accountResults(retryTask, scope);
  assert.equal(missing.outcome, "unknown");
  assert.match(missing.errors.join(), /原生构建.*缺少结果/);
  retryTask.groups[0].checks.push({ ...native, status: "passed", actual: "success" });
  retryTask.groups[0].nativeTasks![0].state = "success";
  assert.equal(accountResults(retryTask, scope), retryTask);
  row.creationReceiptId = "other";
  assert.match(
    accountResults(retryTask, scope).errors.join(" "),
    /重试使用的建项回执/,
  );
  const roundScope = confirmedScope(
    f.request,
    f.preview,
    false,
    task.caseTargets,
  );
  task.groups![1].nativeTasks![0].id = task.groups![0].nativeTasks![0].id;
  assert.match(
    accountResults(task, roundScope).errors.join(" "),
    /原生任务重复/,
  );
});

test("a single preview starts once, then the offline host checks sealed discovery, frozen rules and evidence", async (t) => {
  const f = automaticBuildFixture(),
    root = await mkdtemp(join(tmpdir(), "automatic-host-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const options = {
    pluginsDirectory: join(root, "plugins"),
    outputDirectory: join(root, "reports"),
    dataDirectory: join(root, "host"),
    nodePath: process.execPath,
  };
  const pluginDir = join(options.pluginsDirectory, "sample");
  const native = { id: "native-build", title: "原生构建" };
  f.task.discoveries[1].platforms[0].groups[0].verification = {
    checks: [{ ...native, required: true }],
  };
  f.task.groups.at(-1).checks = [{ ...native, status: "passed", actual: "success" }];
  f.task.groups.at(-1).nativeTasks[0].state = "success";
  await mkdir(pluginDir, { recursive: true });
  await writeFile(
    join(pluginDir, "qa-plugin.json"),
    JSON.stringify({ id: "sample", entry: "plugin.mjs" }),
  );
  await writeFile(join(pluginDir, "fixture.json"), JSON.stringify(f));
  await writeFile(
    join(pluginDir, "plugin.mjs"),
    `import {readFile} from "node:fs/promises";
    const f=JSON.parse(await readFile(new URL("./fixture.json",import.meta.url)));
    export function createPlugin(){return {describe:async()=>f.descriptor,preview:async()=>f.preview,
      start:async()=>({...f.task,lifecycle:"preparing",outcome:"pending",groups:[],items:[],discoveries:[]}),
      list:async()=>[],detail:async()=>({task:f.task,logs:""}),stop:async()=>{},shutdown:async()=>{}};}`,
  );
  const ref = { pluginId: "sample", taskId: f.task.id };
  const host = new PluginHost(options);
  assert.deepEqual((await host.load()).errors, []);
  const plan = await host.preview("sample", f.request);
  assert.equal(plan.resolvedCount, null);
  const started = await host.start("sample", plan.id);
  assert.equal(started.outcome, "pending");
  await assert.rejects(host.start("sample", plan.id), /预览/);
  await host.shutdown();

  const directory = join(options.outputDirectory, "sample", f.task.id);
  await mkdir(join(directory, "discovery"), { recursive: true });
  for (const row of f.task.discoveries)
    await writeFile(
      join(directory, "discovery", row.targetItemId + ".json"),
      JSON.stringify({
        ...row,
        taskId: f.task.id,
        requestId: f.request.requestId,
      }),
    );
  const file = join(directory, "record.json");
  await writeFile(file, JSON.stringify(f.record));
  const a = f.record.artifacts[0];
  await mkdir(join(directory, a.path, ".."), { recursive: true });
  await writeFile(join(directory, a.path), "original evidence");
  const reader = new PluginHost({
    ...options,
    pluginsDirectory: join(root, "absent"),
  });
  await reader.load();
  let detail = await reader.detail(ref);
  assert.deepEqual(detail.task, f.task);
  assert.equal(detail.actions, undefined);
  assert.equal(await reader.artifact(ref, a.id), "original evidence");

  const stripped = structuredClone(f.record);
  delete stripped.task.discoveries[1].platforms[0].groups[0].verification;
  await writeFile(file, JSON.stringify(stripped));
  assert.match((await reader.detail(ref)).task.errors.join(), /已登记的平台清单/);

  // Dropping both expected and reported rows from the final archive must not
  // redefine the already published pre-submission footprint.
  const trimmed = structuredClone(f.record);
  trimmed.task.discoveries[0].platforms.shift();
  trimmed.task.groups.shift();
  trimmed.task.items.shift();
  await writeFile(file, JSON.stringify(trimmed));
  detail = await reader.detail(ref);
  assert.match(detail.task.errors.join(" "), /已登记的平台清单/);
  assert.deepEqual(detail.record?.task.items, trimmed.task.items);
  assert.equal(await reader.artifact(ref, a.id), "original evidence");

  const changed = structuredClone(f.record);
  changed.preview.automaticPlan.groupingRevision = "changed";
  await writeFile(file, JSON.stringify(changed));
  assert.match(
    (await reader.detail(ref)).task.errors.join(" "),
    /确认的计划不一致/,
  );
  await writeFile(file, JSON.stringify(f.record));
  await reader.list("archive");
  await rm(join(directory, "discovery", "A.json"));
  assert.match(
    (await reader.list("archive")).tasks[0].errors.join(" "),
    /缺少提交前登记/,
  );
  await reader.shutdown();
});
