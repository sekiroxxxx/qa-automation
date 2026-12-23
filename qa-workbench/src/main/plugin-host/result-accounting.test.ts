import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AutomationRecord,
  PluginDescriptor,
} from "@qa/automation-contracts";
import { PluginHost } from "./index.js";
import { startRef } from "./start-ledger.js";
import {
  accountResults,
  confirmedScope,
  receiptSchema,
  sameConfirmedScope,
  validateGroupPlan,
} from "./result-accounting.js";

function sample(): AutomationRecord {
  const common = {
    pluginId: "fixture",
    chainId: "chain",
    requestId: "request",
  };
  const groups = ["B", "A"].map((groupId) => ({
    groupId,
    title: "组" + groupId,
    members: [
      {
        caseId: "shared",
        instanceId: "member-" + groupId,
        parameters: { enabled: groupId === "B" },
      },
    ],
  }));
  const items = groups.map((g) => ({
    id: "result-" + g.groupId,
    groupId: g.groupId,
    instanceId: g.members[0].instanceId,
    title: "检查" + g.groupId,
  }));
  return {
    kind: "qa-automation-record",
    schemaVersion: 1,
    plugin: { id: "fixture", name: "fixture", version: "1" },
    request: {
      ...common,
      title: "run",
      target: {},
      collection: {
        ...common,
        id: "set",
        title: "set",
        revision: "1",
        cases: [],
        groups,
      },
    },
    preview: {
      ...common,
      id: "preview",
      title: "preview",
      canStart: true,
      reason: "",
      selectedCount: 2,
      resolvedCount: 2,
      plannedSubmissions: 0,
      expectedItems: items,
      groups: groups.map((g) => ({
        ...g,
        status: "ready",
        plannedSubmissions: 0,
      })),
      items: items.map((i) => ({ ...i, status: "ready" })),
    },
    task: {
      ...common,
      id: "run",
      pluginVersion: "1",
      collectionId: "set",
      title: "run",
      startedAt: "2026-12-03",
      finishedAt: "2026-12-03",
      lifecycle: "finished",
      outcome: "passed",
      phase: { id: "done", label: "done" },
      counts: { total: 2, completed: 2 },
      requestedTarget: {},
      errors: [],
      groups: groups.map((g) => ({
        groupId: g.groupId,
        title: g.title,
        status: "passed",
      })),
      items: items.map((i) => ({
        ...i,
        caseId: "shared",
        target: "same",
        status: "passed",
        checks: [],
        nativeTasks: [],
        evidence: [],
      })),
    },
    cases: [
      {
        id: "shared",
        title: "shared",
        summary: "",
        revision: "1",
        parameters: {},
        defaults: {},
        steps: [],
      },
    ],
    logs: "retained-log",
    artifacts: [
      { id: "report", title: "report", kind: "report", path: "report.txt" },
    ],
  };
}

test("flat execution checks survive confirmation and archive replay, including false and zero", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "qa-flat-checks-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const options = {
    dataDirectory: join(root, "data"),
    outputDirectory: join(root, "out"),
    pluginsDirectory: join(root, "plugins"),
    nodePath: process.execPath,
  };
  const record = sample();
  const { request, preview, task } = record;
  request.collection.cases = request.collection.groups!.flatMap((group) => group.members);
  delete request.collection.groups;
  delete preview.groups;
  delete preview.expectedItems;
  delete task.groups;
  const checks = [
    { id: "native-build", title: "原生构建", required: true },
    { id: "value", title: "字段", required: true, expected: "由执行器判定" },
  ];
  preview.items = request.collection.cases.map(({ instanceId: id }) => ({
    id, title: id, status: "ready", verification: { checks },
  }));
  for (const [index, row] of task.items.entries()) {
    delete row.groupId;
    row.id = row.instanceId!;
    row.nativeTasks = [{ id: "native-" + index, state: "success" }];
    row.checks = [
      { id: "native-build", title: "原生构建", status: "passed", actual: "success" },
      { id: "value", title: "字段", status: "passed", expected: "由执行器判定", actual: index ? false : 0 },
    ];
  }
  const dir = join(options.pluginsDirectory, task.pluginId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "qa-plugin.json"), JSON.stringify({ id: task.pluginId, entry: "p.mjs" }));
  await writeFile(join(dir, "p.mjs"), `
    const record = ${JSON.stringify(record)};
    export function createPlugin() { return {
      describe: async () => ({ ...record.plugin, kind: "qa-automation-plugin", protocolVersion: 1,
        chains: [{ id: "chain", title: "", description: "", revision: "1", selectionMode: "cases",
          supportsGroupVerification: true, targetSchema: {}, targetDefaults: {}, cases: record.cases, presets: [] }] }),
      preview: async ({requestId}) => {
        const p = structuredClone(record.preview);
        if (requestId === "missing") delete p.items[0].verification;
        return {...p, requestId};
      },
      start: async () => record.task, list: async () => [], detail: async () => ({task:record.task, logs:""}),
      stop: async () => {}, shutdown: async () => {}
    } }`);
  const host = new PluginHost(options);
  assert.deepEqual((await host.load()).errors, []);
  await assert.rejects(host.preview(task.pluginId, { ...request, requestId: "missing" }), /验证清单/);
  const plan = await host.preview(task.pluginId, request);
  assert.equal((await host.start(task.pluginId, plan.id)).outcome, "passed");
  const original = await host.confirmedStart(startRef(plan));
  assert.deepEqual(original?.origin?.executions.map((e) => e.instanceId), task.items.map((i) => i.id));
  await host.shutdown();
  const ref = { pluginId: task.pluginId, taskId: task.id };
  const path = join(options.outputDirectory, task.pluginId, task.id);
  await mkdir(path, { recursive: true });
  const save = () => writeFile(join(path, "record.json"), JSON.stringify(record));
  await save();
  const reader = new PluginHost({ ...options, pluginsDirectory: join(root, "offline") });
  await reader.load();
  assert.equal((await reader.detail(ref)).task.outcome, "passed");
  task.items[0].nativeTasks[0].state = "failed";
  await save();
  const contradictory = await reader.detail(ref);
  assert.equal(contradictory.task.outcome, "unknown");
  assert.deepEqual(contradictory.task.items.map((i) => i.status), ["unknown", "passed"]);
  assert.match(contradictory.task.errors.join(), /原生任务状态与通过结论不一致/);
  assert.equal(contradictory.record?.task.outcome, "passed");
  task.items[0].nativeTasks[0].state = "success";
  delete task.items[0].checks[1].actual;
  await save();
  const incomplete = await reader.detail(ref);
  assert.equal(incomplete.task.outcome, "unknown");
  assert.deepEqual(incomplete.task.items.map((i) => i.status), ["unknown", "passed"]);
  assert.match(incomplete.task.errors.join(), /缺少实测值/);
  for (const item of preview.items) delete item.verification;
  await save();
  assert.match((await reader.detail(ref)).task.errors.join(), /确认的计划不一致/);
  await reader.shutdown();
});

test("a verification-capable manual preview must declare every runnable group", () => {
  const { request, preview } = sample();
  const check = () => validateGroupPlan(request, preview, undefined, true);
  validateGroupPlan(request, preview); // The legacy chain made no such promise.
  assert.throws(check, /缺少验证清单：B/);
  const verification = { checks: [{ id: "native-build", title: "原生构建", required: true }] };
  preview.groups![0].verification = verification;
  assert.throws(check, /缺少验证清单：A/);
  preview.canStart = false;
  check();
  preview.canStart = true;
  preview.groups![1].verification = verification;
  check();
});

test("only unique passing checks in the confirmed group satisfy its verification after a restart", () => {
  const { request, preview, task } = sample();
  const native = { id: "native-build", title: "原生构建", required: true };
  const field = { id: "md5", title: "MD5", required: true, expected: false };
  preview.groups![0].verification = {
    checks: [native, field, { id: "optional", title: "可选", required: false }],
    uncovered: ["未覆盖的内容"],
  };
  const frozen = confirmedScope(request, preview, false)!;
  const scope = receiptSchema.shape.scope.parse(JSON.parse(JSON.stringify(frozen)));
  assert.ok(sameConfirmedScope(frozen, scope));
  field.expected = true;
  assert.equal(sameConfirmedScope(frozen, confirmedScope(request, preview, false)), false);
  delete preview.groups![0].verification;
  assert.equal(sameConfirmedScope(scope, confirmedScope(request, preview, false)), false);
  const build = { id: native.id, title: native.title, status: "passed" as const, actual: "success" };
  const result = { id: field.id, title: field.title, status: "passed" as const, expected: false, actual: false };
  const [b, a] = task.groups!;
  b.checks = [result, build];
  b.nativeTasks = [{ id: "42", state: "success" }];
  assert.equal(accountResults(task, scope), task);
  task.items[0].status = "failed";
  assert.equal(accountResults(task, scope).outcome, "unknown");
  task.items[0].status = "passed";
  a.checks = [result]; // A different group or an item cannot fill the gap in B.
  task.items[0].checks = [result];
  for (const checks of [
    [build], [build, result, result], [build, { ...result, expected: true }],
    [build, { ...result, actual: undefined }],
    [build, { ...result, status: "failed" as const }],
    [build, { ...result, status: "skipped" as const }],
  ]) {
    b.checks = checks;
    const audited = accountResults(task, scope);
    assert.equal(audited.outcome, "unknown");
    assert.deepEqual(audited.groups!.map((g) => g.status), ["unknown", "passed"]);
    assert.match(audited.errors.join(), /组B.*MD5/);
    assert.equal(b.status, "passed");
    assert.equal(accountResults(task, scope, undefined, false), task);
  }
  task.outcome = b.status = "failed";
  assert.equal(accountResults(task, scope), task);
});

test("Creator CLI and host agree on primary and linked native evidence", async () => {
  const path = new URL(
    "../../../../plugins/creator-build/tests/cli-native-evidence.json",
    import.meta.url,
  );
  const samples = JSON.parse(await readFile(path, "utf8"));
  const native = { id: "native-build", title: "原生构建", expected: "success" };
  for (const sampleRow of samples) {
    const { request, preview, task } = sample();
    preview.plannedSubmissions = preview.groups![0].plannedSubmissions = 1;
    preview.groups![0].verification = { checks: [{ ...native, required: true }] };
    const group = task.groups![0];
    const { task: primary, linkedTasks = [], actual = "success", passes, name } = sampleRow;
    group.nativeTasks = primary ? [primary, ...linkedTasks] : [];
    group.checks = [{ ...native, status: "passed", actual }];
    const result = accountResults(task, confirmedScope(request, preview, false));
    assert.equal(result.outcome === "passed", passes, name);
    assert.equal(result.groups![0].status === "passed", passes, name);
    assert.equal(result.groups![1].status, "passed", name);
  }
});

test("a verified group must have its own consistent native task records", () => {
  const { request, preview, task } = sample();
  const native = { id: "native-build", title: "原生构建", expected: "success" };
  const group = task.groups![0];
  preview.groups![0].verification = { checks: [{ ...native, required: true }] };
  const scope = confirmedScope(request, preview, false);
  group.checks = [{ ...native, status: "passed", actual: "success" }];
  const successes = [{ id: "42", state: "success" }, { id: "43", state: "success" }];
  group.nativeTasks = successes;
  assert.equal(accountResults(task, scope), task);
  task.items[0].nativeTasks = successes; // Member records cannot complete a group.
  for (const nativeTasks of [
    undefined,
    [],
    [{ ...successes[0], id: "" }],
    [successes[0], successes[0]],
    [{ ...successes[0], state: "failed" }, successes[1]],
    [successes[0], { ...successes[1], state: "running" }],
  ]) {
    group.nativeTasks = nativeTasks;
    const audited = accountResults(task, scope);
    assert.equal(audited.outcome, "unknown");
    assert.deepEqual(audited.groups!.map((g) => g.status), ["unknown", "passed"]);
    assert.match(audited.errors.join(), /组B.*原生构建.*原生任务/);
    assert.equal(group.status, "passed");
    assert.equal(accountResults(task, scope, undefined, false), task);
  }
  group.nativeTasks = [{ id: "42", state: "failed" }];
  group.checks[0].actual = "failed";
  assert.match(accountResults(task, scope).errors.join(), /原生任务状态与通过结论不一致/);
  delete preview.groups![0].verification!.checks[0].expected;
  delete group.checks[0].expected;
  const withoutExpected = confirmedScope(request, preview, false);
  const failed = accountResults(task, withoutExpected);
  assert.equal(failed.outcome, "unknown");
  assert.match(failed.errors.join(), /原生任务状态与通过结论不一致/);
  group.nativeTasks = [{ id: "42", state: "passed" }];
  group.checks[0].actual = "passed";
  assert.equal(accountResults(task, withoutExpected), task);
  group.nativeTasks[0].state = "failed";
  delete preview.groups![0].verification;
  assert.equal(accountResults(task, confirmedScope(request, preview, false)), task);
});

test("a runnable grouped preview accounts for each selected member, independently of submission count", () => {
  const { request, preview } = sample();
  validateGroupPlan(request, preview);
  assert.throws(
    () =>
      validateGroupPlan(request, {
        ...preview,
        items: [{ ...preview.items[0], status: "blocked" }],
      }),
    /尚未就绪/,
  );
  assert.throws(
    () => validateGroupPlan(request, { ...preview, expectedItems: undefined }),
    /清单/,
  );
  assert.throws(
    () =>
      validateGroupPlan(request, {
        ...preview,
        expectedItems: preview.expectedItems!.slice(1),
      }),
    /漏掉/,
  );
  assert.throws(
    () =>
      validateGroupPlan(request, {
        ...preview,
        groups: [...preview.groups!].reverse(),
      }),
    /组合/,
  );
  assert.throws(
    () =>
      validateGroupPlan(request, {
        ...preview,
        expectedItems: preview.expectedItems!.map((i) => ({
          ...i,
          groupId: "A",
        })),
      }),
    /归属/,
  );
});

test("terminal reconciliation retains raw conclusions and identifies missing, duplicate, nonterminal and misbound rows", () => {
  const { request, preview, task } = sample(),
    scope = confirmedScope(request, preview, false);
  assert.equal(
    accountResults({ ...task, items: [...task.items].reverse() }, scope)
      .outcome,
    "passed",
  );
  for (const status of [
    "blocked",
    "skipped",
    "not-applicable",
    "failed",
    "stopped",
    "unknown",
  ] as const) {
    const withReport = {
      ...task,
      items: task.items.map((i) => ({ ...i, status })),
    };
    assert.equal(accountResults(withReport, scope), withReport);
  }
  const [b, a] = task.items;
  for (const groups of [
    [...task.groups!].reverse(),
    task.groups!.map((g) => ({ ...g, title: g.title + " changed" })),
    [...task.groups!, { ...task.groups![0], groupId: "extra" }],
  ])
    assert.equal(
      accountResults({ ...task, groups }, scope).phase.label,
      "结果不完整",
    );
  for (const rows of [
    [a],
    [a, a, b],
    [a, b, { ...b, id: "unexpected-id" }],
    [a, { ...b, status: "running" as const }],
    [a, { ...b, groupId: "A" }],
    [a, { ...b, instanceId: a.instanceId }],
    [a, { ...b, caseId: "another-definition" }],
  ]) {
    const projected = accountResults({ ...task, items: rows }, scope);
    assert.equal(projected.phase.label, "结果不完整");
    assert.equal(projected.outcome, "unknown");
    assert.equal(projected.items, rows);
    assert.ok(projected.errors.length);
  }
  const missingGroup = accountResults(
    { ...task, groups: task.groups!.slice(1), outcome: "failed" },
    scope,
  );
  assert.match(missingGroup.errors[0], /组B/);
  assert.equal(missingGroup.outcome, "failed");
  const live = { ...task, lifecycle: "running" as const, items: [] };
  assert.equal(accountResults(live, scope), live);
  assert.equal(task.errors.length, 0);
  assert.equal(task.outcome, "passed");
});

test("a confirmed grouped scope survives backend truncation, restart and plugin removal; list, start and detail agree", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "qa-confirmed-scope-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const options = {
    dataDirectory: join(root, "data"),
    outputDirectory: join(root, "out"),
    pluginsDirectory: join(root, "plugins"),
    nodePath: process.execPath,
  };
  const canonical = sample();
  const native = { id: "native-build", title: "原生构建", expected: "success" };
  canonical.preview.groups![1].verification = {
    checks: [{ ...native, required: true }],
  };
  canonical.task.groups![1].checks = [{ ...native, status: "passed", actual: "success" }];
  canonical.task.groups![1].nativeTasks = [{ id: "42", state: "success" }];
  const truncated = structuredClone(canonical),
    ref = { pluginId: "fixture", taskId: "run" };
  truncated.task.targetQueue = { itemsKey: "versions", itemIdKey: "versionId" };
  truncated.task.items.shift();
  truncated.task.groups!.shift();
  truncated.request.collection.groups!.shift();
  truncated.preview.groups!.shift();
  truncated.preview.expectedItems!.shift();
  truncated.preview.items.shift();
  const dir = join(options.pluginsDirectory, ref.pluginId);
  await mkdir(dir, { recursive: true });
  const descriptor: PluginDescriptor = {
    id: "fixture",
    version: "1",
    name: "fixture",
    kind: "qa-automation-plugin",
    protocolVersion: 1,
    chains: [
      {
        id: "chain",
        revision: "1",
        title: "",
        description: "",
        selectionMode: "cases",
        supportsExecutionGroups: true,
        targetSchema: {},
        targetDefaults: {},
        cases: canonical.cases,
        presets: [],
      },
    ],
  };
  await writeFile(
    join(dir, "qa-plugin.json"),
    JSON.stringify({ id: ref.pluginId, entry: "p.mjs" }),
  );
  await writeFile(
    join(dir, "p.mjs"),
    `const task=${JSON.stringify(truncated.task)}, preview=${JSON.stringify(canonical.preview)};export async function createPlugin(){return {describe:async()=>(${JSON.stringify(descriptor)}),preview:async()=>structuredClone(preview),start:async()=>structuredClone(task),list:async()=>[${JSON.stringify(canonical.task)}],detail:async()=>({task:${JSON.stringify(canonical.task)},record:${JSON.stringify({ ...canonical, task: truncated.task })},logs:"live"}),stop:async()=>{},shutdown:async()=>{}}}`,
  );
  const host = new PluginHost(options);
  assert.deepEqual((await host.load()).errors, []);
  const preview = await host.preview(ref.pluginId, canonical.request);
  preview.expectedItems!.splice(0); // Mutating the consumer's copy cannot shrink the receipt.
  const start = await host.start(ref.pluginId, preview.id);
  assert.equal(start.phase.label, "结果不完整");
  const liveDetail = await host.detail(ref);
  assert.equal(liveDetail.task.outcome, "unknown");
  assert.equal(liveDetail.task.items.length, 2);
  assert.equal(liveDetail.task.items[0].status, "passed");
  assert.equal(liveDetail.record?.task.items.length, 1);
  assert.equal(liveDetail.record?.task.outcome, "passed");
  assert.match(liveDetail.task.errors.join("；"), /随附归档结果不完整.*组B/);
  const listed = (await host.list()).tasks[0];
  assert.equal(listed.outcome, "unknown");
  assert.equal(listed.items.length, 2);
  assert.match(listed.errors.join("；"), /随附归档结果不完整.*组B/);
  const path = join(options.outputDirectory, ref.pluginId, ref.taskId);
  await mkdir(path, { recursive: true });
  const raw = JSON.stringify(truncated);
  await writeFile(join(path, "record.json"), raw);
  await writeFile(join(path, "task.json"), JSON.stringify(truncated.task));
  await writeFile(join(path, "report.txt"), "evidence");
  await host.shutdown();
  for (const pluginsDirectory of [
    options.pluginsDirectory,
    join(root, "empty"),
  ]) {
    const reader = new PluginHost({ ...options, pluginsDirectory });
    await reader.load();
    assert.equal((await reader.list()).tasks[0].phase.label, "结果不完整");
    const detail = await reader.detail(ref);
    assert.equal(detail.task.outcome, "unknown");
    assert.ok(detail.task.errors.some((e) => e.includes("组B")));
    assert.equal(detail.task.items[0].status, "passed");
    assert.equal(detail.record?.task.outcome, "passed");
    assert.equal(detail.logs, "retained-log");
    assert.equal(await reader.artifact(ref, "report"), "evidence");
    assert.equal(await readFile(join(path, "record.json"), "utf8"), raw);
    await reader.shutdown();
  }
  const onlyManifestChanged = structuredClone(canonical);
  onlyManifestChanged.preview.expectedItems!.shift();
  await writeFile(
    join(path, "record.json"),
    JSON.stringify(onlyManifestChanged),
  );
  const check = new PluginHost({
    ...options,
    pluginsDirectory: join(root, "empty"),
  });
  await check.load();
  const changed = await check.detail(ref);
  assert.equal(changed.record?.task.items.length, 2);
  assert.equal(changed.task.phase.label, "结果不完整");
  assert.match(changed.task.errors.join("；"), /归档/);
  const stripped = structuredClone(canonical);
  delete stripped.preview.groups![1].verification;
  delete stripped.task.groups![1].checks;
  await writeFile(join(path, "record.json"), JSON.stringify(stripped));
  const incomplete = await check.detail(ref);
  assert.equal(incomplete.task.outcome, "unknown");
  assert.match(incomplete.task.errors.join(), /原生构建.*缺少结果/);
  assert.equal(incomplete.record?.task.outcome, "passed");
  await assert.rejects(check.stop(ref), /未持有/);
  const tampered = structuredClone(canonical);
  tampered.task.items[0].caseId = "wrong-case-id";
  await writeFile(join(path, "record.json"), JSON.stringify(tampered));
  const wrong = await check.detail(ref);
  assert.equal(wrong.record?.task.items[0].caseId, "wrong-case-id");
  assert.match(wrong.task.errors.join("；"), /结果归属不一致/);
  await check.shutdown();
});

test("legacy ready member IDs can be reconciled without treating target queues or deferred ranges as case plans", () => {
  const { request, preview, task } = sample();
  const allMembers = request.collection.groups!.flatMap((g) => g.members);
  delete request.collection.groups;
  request.collection.cases = allMembers;
  delete preview.expectedItems;
  delete preview.groups;
  preview.items = allMembers.map((m) => ({
    id: m.instanceId,
    title: m.instanceId,
    status: "ready",
  }));
  const partial = { ...task, items: task.items.slice(0, 1) };
  assert.equal(
    accountResults(partial, confirmedScope(request, preview, false)).phase
      .label,
    "结果不完整",
  );
  assert.equal(
    accountResults(partial, confirmedScope(request, preview, true)),
    partial,
  );
  assert.equal(
    accountResults(
      partial,
      confirmedScope(request, { ...preview, resolvedCount: null }, false),
    ),
    partial,
  );
  const unrelatedLegacy = {
    ...partial,
    items: [{ ...partial.items[0], instanceId: undefined }],
  };
  assert.equal(
    accountResults(unrelatedLegacy, confirmedScope(request, preview, false)),
    unrelatedLegacy,
  );
});
