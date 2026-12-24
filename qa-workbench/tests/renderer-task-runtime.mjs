import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, writeFile, rm } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { caseTargetFixture } from "../../contracts/automation/tests/fixtures/case-targets.mjs";

import { hooks } from "./renderer-test-source.mjs";
const { TaskStarts } =
  await import("../src/renderer/features/automation/taskRuntime.ts");
const { TaskObserver } =
  await import("../src/renderer/features/automation/taskObserver.ts");
const { reportFacts, refOf, stageLabel, matchesBuildTarget } =
  await import("../src/renderer/features/automation/taskStatus.ts");
const { PluginHost } = await import("../src/main/plugin-host/index.ts");
const { renderToStaticMarkup } = await import("react-dom/server");
const { createElement } = await import("react");
const { TaskStages, ReportStatus } =
  await import("../src/renderer/features/automation/CreatorResults.tsx");
const { reportData, CreatorReport } =
  await import("../src/renderer/features/automation/CreatorReport.tsx");
globalThis.window = { addEventListener() {} };
const { confirmPreparations } =
  await import("../src/renderer/features/automation/buildReferences.ts");
delete globalThis.window;
hooks.deregister();

const scope = { chainId: "build", draftId: "main", inputRev: 1 };
function fixture() {
  const f = caseTargetFixture();
  const ref = refOf(f.task);
  const start = {
    pluginId: f.task.pluginId,
    chainId: f.task.chainId,
    requestId: f.task.requestId,
    previewId: f.preview.id,
  };
  const running = {
    ...f.task,
    lifecycle: "running",
    outcome: "running",
    finishedAt: undefined,
  };
  const host = {
    source: "live",
    canControl: true,
    hostId: "host",
    issues: [],
    archiveReadable: false,
    archiveVerified: false,
  };
  const action = { id: "handoff", targetId: "B", title: "交给 QA" };
  const live = {
    task: running,
    logs: "log",
    actions: [action],
    host,
    reportState: "pending",
  };
  const done = {
    task: f.task,
    logs: "end",
    record: { ...f.record, reportState: "final" },
    reportState: "final",
    archive: { status: "saved" },
    host: {
      ...host,
      source: "archive",
      canControl: false,
      archiveReadable: true,
      archiveVerified: true,
    },
  };
  return { ...f, ref, start, live, done, action };
}
const deferred = () => Promise.withResolvers();
const tick = () => new Promise((resolve) => setImmediate(resolve));
const bridgeFor = (f) => ({
  previewTask: async (pluginId, r) => ({
    ...f.preview,
    id: "p-" + r.requestId,
    requestId: r.requestId,
    pluginId,
    hostId: "host",
  }),
  startTask: async (pluginId, previewId, confirmation) => ({
    ...f.live.task,
    pluginId,
    requestId: confirmation.requestId,
  }),
  listTasks: async () => ({ tasks: [], errors: [] }),
  taskDetail: async () => f.live,
});

test("a newer preview revokes only its own draft, including late replies and B-C-B", async () => {
  const f = fixture(),
    gate = deferred(),
    base = bridgeFor(f);
  const bridge = {
    ...base,
    previewTask: async (p, r, c) => {
      if (r.requestId === "slow") await gate.promise;
      return base.previewTask(p, r, c);
    },
  };
  const starts = new TaskStarts(
    () => bridge,
    () => {},
  );
  const ask = (requestId, ctx = scope) =>
    starts.preview("sample", { ...f.request, requestId }, ctx);
  const p = ask("slow");
  await tick();
  const retry = await ask("independent", { ...scope, draftId: "retry" });
  const second = await ask("latest");
  gate.resolve();
  await assert.rejects(p, /失效/);
  await starts.invalidate("sample", scope);
  await assert.rejects(starts.start("sample", second), /失效/);
  assert.equal((await starts.start("sample", retry)).requestId, "independent");
  const third = await ask("third", { ...scope, inputRev: 3 });
  await starts.invalidate("sample", scope);
  assert.equal((await starts.start("sample", third)).requestId, "third");
});

test("confirmation consumes once before async save, freezes B, storage rejection never dispatches", async () => {
  const f = fixture(),
    gate = deferred(),
    calls = [],
    base = bridgeFor(f);
  const bridge = {
    ...base,
    startTask: async (...args) => {
      calls.push(args);
      return base.startTask(...args);
    },
  };
  const starts = new TaskStarts(
    () => bridge,
    () => {},
  );
  const plan = await starts.preview("sample", f.request, scope);
  const first = starts.start("sample", plan, () => gate.promise);
  await assert.rejects(starts.start("sample", plan), /失效/);
  const next = starts.preview(
    "sample",
    { ...f.request, requestId: "C" },
    { ...scope, inputRev: 2 },
  );
  assert.equal(calls.length, 0);
  gate.resolve();
  await first;
  assert.deepEqual(calls, [
    [
      "sample",
      plan.id,
      { hostId: "host", ...scope, requestId: f.request.requestId },
    ],
  ]);
  await assert.rejects(
    starts.start("sample", await next, async () => {
      throw Error("写入失败");
    }),
    /写入失败/,
  );
  assert.equal(calls.length, 1);
});

test("unknown, mismatched and imported replies never become authority or trigger another start", async () => {
  const f = fixture(),
    seen = [];
  let sends = 0;
  const bridge = {
    ...bridgeFor(f),
    startTask: async () => {
      sends++;
      throw Error("失联");
    },
    resolveStart: async (ref) => ({
      ...ref,
      status: "unknown",
      reason: "待确认",
    }),
  };
  const starts = new TaskStarts(
    () => bridge,
    (...args) => seen.push(args),
  );
  const plan = await starts.preview("sample", f.request, scope);
  await assert.rejects(starts.start("sample", plan), /启动待核对/);
  const ref = starts.snapshot()[0].ref;
  bridge.resolveStart = async () => ({
    ...ref,
    previewId: "wrong",
    status: "accepted",
    taskId: f.task.id,
  });
  await starts.check(ref);
  assert.match(starts.snapshot()[0].reason, /不一致/);
  bridge.resolveStart = async () => ({
    ...ref,
    status: "accepted",
    taskId: f.task.id,
  });
  bridge.taskDetail = async () => ({
    ...f.done,
    host: { ...f.done.host, source: "import" },
  });
  await starts.check(ref);
  assert.equal(seen.length, 0);
  bridge.taskDetail = async () => f.done;
  await starts.check(ref);
  assert.equal(starts.snapshot()[0].task.taskId, f.task.id);
  assert.equal(seen.length, 1);
  assert.equal(seen[0][1], false);
  assert.equal(sends, 1);
});

test("restart enumerates outstanding intents without a renderer journal; a sealed refusal ends reconciliation", async (t) => {
  const f = fixture();
  const bridge = {
    listPendingStarts: async () => [f.start],
    resolveStart: async (r) => ({
      ...r,
      status: "not-accepted",
      reason: "已拒收",
      sealed: true,
    }),
  };
  const starts = new TaskStarts(
    () => bridge,
    () => assert.fail(),
    () => {
      throw Error("本地存储不可用");
    },
  );
  t.after(starts.mount());
  await tick();
  assert.equal(starts.snapshot()[0].rejected, true);
  starts.dismiss(f.start);
  assert.equal(starts.snapshot().length, 0);
});

test("two views share one read; an old in-flight reply cannot reopen controls after an action", async (t) => {
  const f = fixture(),
    late = deferred(),
    mutate = deferred();
  let calls = 0,
    sends = 0;
  const bridge = {
    ...bridgeFor(f),
    taskDetail: async () =>
      ++calls === 2 ? late.promise : calls === 1 ? f.live : f.done,
    taskAction: async (ref, req, control) => {
      sends++;
      assert.deepEqual(ref, f.ref);
      assert.equal(req.targetId, "B");
      assert.equal(req.actionId, "handoff");
      assert.ok(req.requestId);
      assert.deepEqual(control, {
        hostId: "host",
        requestId: f.task.requestId,
      });
      await mutate.promise;
    },
  };
  const o = new TaskObserver(() => bridge);
  t.after(o.subscribe(f.ref, () => {}));
  t.after(o.subscribe(f.ref, () => {}));
  await o.refresh(f.ref);
  assert.equal(calls, 1);
  assert.equal(o.get(f.ref).canAct, true);
  const old = o.refresh(f.ref);
  const command = o.command(f.ref, f.action);
  await o.command(f.ref, f.action);
  assert.equal(o.get(f.ref).canAct, false);
  mutate.resolve();
  await command;
  late.resolve(f.live);
  await old;
  assert.equal(sends, 1);
  assert.equal(o.get(f.ref).detail.task.lifecycle, "finished");
  assert.equal(o.get(f.ref).canAct, false);
});

test("failed reads keep evidence but disable all stale actions; a reset fences the old host", async (t) => {
  const f = fixture(),
    bridge = bridgeFor(f),
    o = new TaskObserver(() => bridge);
  t.after(o.subscribe(f.ref, () => {}));
  await o.refresh(f.ref);
  bridge.taskDetail = async () => {
    throw Error("断开连接");
  };
  await o.refresh(f.ref);
  assert.equal(o.get(f.ref).detail.logs, "log");
  assert.equal(o.get(f.ref).canAct, false);
  assert.equal(o.get(f.ref).canStop, false);
  bridge.taskDetail = async () => ({
    ...f.live,
    task: { ...f.live.task, requestId: "unrelated" },
  });
  await o.refresh(f.ref);
  assert.match(o.get(f.ref).error, /不一致/);
  const late = deferred();
  bridge.taskDetail = () => late.promise;
  const p = o.refresh(f.ref);
  o.reset();
  late.resolve(f.live);
  await p;
  assert.equal(o.get(f.ref).detail, undefined);
});

test("delayed final archive remains watched past six queries, even with no visible page", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const kind of ["automatic", "manual", "queue"]) {
    const f = fixture();
    let count = 0,
      done = 0;
    const task = {
      ...f.task,
      chainId: kind === "queue" ? "connect" : "build",
      lifecycle: kind === "queue" ? "finished" : "unknown",
      outcome: kind === "queue" ? "passed" : "unknown",
      requestedTarget:
        kind === "automatic"
          ? { ...f.request.target, buildMode: "automatic" }
          : f.request.target,
    };
    const pending = {
      task,
      logs: "finishing",
      reportState: "pending",
      host: f.live.host,
    };
    const final = {
      ...f.done,
      task,
      record: {
        ...f.done.record,
        task,
        request: { ...f.request, chainId: task.chainId },
      },
    };
    const bridge = { taskDetail: async () => (++count > 8 ? final : pending) };
    const o = new TaskObserver(
      () => bridge,
      () => done++,
    );
    o.track(task, true);
    await tick();
    for (let step = 0; step < 8; step++) {
      t.mock.timers.tick(31000);
      await tick();
    }
    assert.equal(count, 9);
    assert.equal(done, 1);
    t.mock.timers.tick(120000);
    await tick();
    assert.equal(count, 9);
    o.reset();
  }
});

test("archive formation, write, verification and legacy PinK progress remain separate", () => {
  const { live, done, record } = fixture();
  const early = { ...live, record };
  assert.equal(reportFacts(early).verified, false);
  assert.equal(reportFacts(early).canReplay, false);
  assert.equal(reportFacts(done).verified, true);
  for (const sample of [
    { ...done, host: { ...done.host, archiveVerified: false } },
    { ...done, host: { ...done.host, source: "import" } },
    { ...done, host: { ...done.host, issues: ["来源不符"] } },
    { ...done, archive: { status: "writing" } },
    { ...done, archive: { status: "failed", reason: "磁盘已满" } },
  ]) {
    assert.equal(reportFacts(sample).verified, false);
    assert.equal(reportFacts(sample).canReplay, false);
  }
  const html = renderToStaticMarkup(
    createElement(ReportStatus, {
      detail: { ...done, archive: { status: "failed", reason: "磁盘已满" } },
      error: "",
      historical: false,
      refresh() {},
    }),
  );
  assert.match(html, /磁盘已满/);
  assert.match(html, /重新核对/);
  assert.doesNotMatch(html, /已保存并核对/);
});

test("a skipped round cannot acquire an execution checkmark by rendering a report", () => {
  const f = fixture();
  const task = {
    ...f.task,
    lifecycle: "unknown",
    outcome: "unknown",
    groups: [],
    items: [],
    actualTarget: {
      versionItems: [{ state: "skipped" }, { status: "skipped" }],
    },
  };
  assert.equal(stageLabel(task), "未派发");
  const html = renderToStaticMarkup(
    createElement(TaskStages, { detail: { task, logs: "" } }),
  );
  assert.match(html, /未派发/);
  assert.doesNotMatch(html, /执行构建|<svg/);
});

test("a stable revision is not a draft ID; changing the project binding cannot reattach the old task", () => {
  const f = fixture();
  const input = {
    task: f.task,
    targetItemId: "B",
    collectionId: "another-collection",
    draftId: "main",
    bindingRev: 1,
    detail: {
      ...f.done,
      host: {
        ...f.done.host,
        origin: {
          draftId: "main",
          targets: [{ targetItemId: "B", bindingRev: 1 }],
        },
      },
    },
  };
  assert(matchesBuildTarget(input));
  assert(!matchesBuildTarget({ ...input, bindingRev: 3 }));
  assert(!matchesBuildTarget({ ...input, draftId: "retry" }));
  assert(!matchesBuildTarget({ ...input, detail: undefined }));
});

for (const lost of ["host", "renderer"]) {
  test(
    "real PluginHost: reconcile a lost " +
      lost +
      " response, one plugin submission only",
    async (t) => {
      const root = await realpath(
        await mkdtemp(join(tmpdir(), "qa-renderer-start-")),
      );
      t.after(() => rm(root, { recursive: true, force: true }));
      const f = fixture(),
        dir = join(root, "plugins", "sample");
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, "qa-plugin.json"),
        JSON.stringify({ id: "sample", entry: "test.mjs" }),
      );
      const script = join(dir, "test.mjs");
      await writeFile(
        script,
        [
          "const f=" + JSON.stringify(f) + ";",
          "export let starts=0;",
          "export async function createPlugin(){return {",
          "describe:async()=>({...f.descriptor,chains:[{...f.descriptor.chains[0],supportsResolveStart:true}]}),",
          "prepareCases:async()=>f.prepare[0].result,preview:async()=>f.preview,",
          "start:async()=>{starts++;" +
            (lost === "host"
              ? 'throw Error("模拟执行器回执丢失")'
              : "return f.live.task") +
            "},",
          'resolveStart:async()=>({...f.start,status:"accepted",taskId:f.task.id}),',
          "list:async()=>starts?[f.live.task]:[],detail:async()=>f.live,stop:async()=>{},shutdown:async()=>{}",
          "}}",
        ].join("\n"),
      );
      const host = new PluginHost({
        pluginsDirectory: join(root, "plugins"),
        dataDirectory: join(root, "data"),
        outputDirectory: join(root, "runs"),
        nodePath: process.execPath,
      });
      const cat = await host.load();
      assert.deepEqual(cat.errors, []);
      const events = [];
      const starts = new TaskStarts(
        () => ({
          previewTask: host.preview.bind(host),
          startTask: async (...args) => {
            await host.start(...args);
            throw Error("模拟渲染层回执丢失");
          },
          resolveStart: host.resolveStart.bind(host),
          taskDetail: host.detail.bind(host),
        }),
        (task, local) => events.push([task.id, local]),
      );
      const plan = await starts.preview("sample", f.request, {
        ...scope,
        origin: {
          targets: ["A", "B"].map((targetItemId) => ({
            targetItemId,
            bindingRev: 0,
            ...(targetItemId === "B" && {
              stable: {
                familyId: "sample-set",
                revision: 2,
                title: "发布",
                adjusted: true,
              },
            }),
          })),
        },
      });
      const task = await starts.start("sample", plan);
      assert.equal(task.id, f.task.id);
      assert.deepEqual(events, [[f.task.id, false]]);
      await assert.rejects(starts.start("sample", plan), /失效/);
      const saved = await host.confirmedStart(f.start);
      assert.deepEqual(saved.request, f.request);
      assert.equal(saved.resolution.status, "accepted");
      assert.equal(saved.origin.targets[0].stable, undefined);
      assert.deepEqual(saved.origin.targets[1].stable, {
        familyId: "sample-set",
        revision: 2,
        title: "发布",
        adjusted: true,
      });
      assert.equal((await import(pathToFileURL(script).href)).starts, 1);
      await host.shutdown();
    },
  );
}

test("v1 finished with an attached record must keep polling until an independent archive read verifies it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture();
  const attached = {
    task: f.task,
    logs: "",
    record: f.record,
    host: { ...f.live.host, canControl: false },
  };
  const archived = { ...attached, host: f.done.host };
  let count = 0,
    cleared = 0;
  const o = new TaskObserver(
    () => ({ taskDetail: async () => (++count === 1 ? attached : archived) }),
    () => cleared++,
  );
  const off = o.subscribe(f.ref, () => {});
  t.after(() => {
    off();
    o.reset();
  });
  await o.refresh(f.ref);
  const first = reportFacts(o.get(f.ref).detail);
  assert(!first.canReplay && first.awaiting && !first.verified);
  assert.equal(cleared, 0);
  assert.equal(reportFacts({ ...attached, host: undefined }).canReplay, false);
  t.mock.timers.tick(900);
  await tick();
  const second = reportFacts(o.get(f.ref).detail);
  assert(second.canReplay && !second.awaiting && second.verified);
  assert.equal(count, 2);
  assert.equal(cleared, 1);
});

test("a lost retention reply is queried by operation ID only; stale history never grants controls", async (t) => {
  const f = fixture();
  const requestIds = [],
    queries = [];
  const task = { ...f.live.task, pluginId: "creator-build" };
  const action = {
    id: "retainSession",
    targetId: "B",
    title: "构建后保留窗口",
  };
  const ref = refOf(task);
  const detail = { ...f.live, task, actions: [action] };
  const bridge = {
    taskDetail: async () => detail,
    taskAction: async (r, op) => {
      requestIds.push(op.requestId);
      throw Error("丢回包");
    },
    plugins: async () => ({
      hostId: "host",
      plugins: [
        {
          id: task.pluginId,
          chains: [{ id: "build", setupActions: [{ id: "queryOperation" }] }],
        },
      ],
    }),
    setupAction: async (_, query, control) => {
      assert.equal(query.actionId, "queryOperation");
      assert.equal(control.requestId, task.requestId);
      queries.push(query.input.operationId);
      return { items: [{ values: { status: "unknown" } }] };
    },
  };
  const o = new TaskObserver(() => bridge);
  t.after(() => o.reset());
  o.track(task, true);
  await o.refresh(ref);
  await o.command(ref, action);
  assert.equal(requestIds.length, 1);
  assert.deepEqual(queries, requestIds);
  assert.equal(o.get(ref).canAct, false);
  assert.equal(o.get(ref).canStop, true);
  await o.command(ref, action);
  assert.equal(requestIds.length, 1);
  detail.host = { ...detail.host, source: "import", canControl: true };
  await o.refresh(ref);
  assert(!o.get(ref).canAct && !o.get(ref).canStop);
});

test("stop remains independent of an ordinary command; a late reply cannot undo stopping", async (t) => {
  const f = fixture(),
    gate = deferred();
  let stopped = 0;
  const bridge = {
    ...bridgeFor(f),
    taskAction: async () => gate.promise,
    stopTask: async () => {
      stopped++;
      bridge.taskDetail = async () => ({
        ...f.live,
        task: { ...f.live.task, lifecycle: "stopping" },
      });
    },
  };
  const o = new TaskObserver(() => bridge);
  t.after(() => o.reset());
  o.track(f.live.task, true);
  await o.refresh(f.ref);
  const command = o.command(f.ref, f.action);
  await o.command(f.ref);
  gate.resolve();
  await command;
  assert.equal(stopped, 1);
  assert.equal(o.get(f.ref).detail.task.lifecycle, "stopping");
  assert(!o.get(f.ref).canAct && !o.get(f.ref).canStop);
});

test("V4 confirmation protects only the checked targets, never management or in-flight references", () => {
  const { start } = fixture();
  const draft = {
    draftId: "main",
    preparationUses: ["A", "B", "C", "D"].map((targetItemId) => ({
      draftId: "main",
      targetItemId,
      requestId: "prep-" + targetItemId,
      bindingRev: 1,
      managementOnly: targetItemId === "C",
      awaitingResult: targetItemId === "D",
    })),
  };
  const consumed = confirmPreparations(draft, start, new Set(["B", "C", "D"]));
  assert.deepEqual(
    consumed.preparationUses.map((u) => u.confirmation),
    [undefined, start, undefined, undefined],
  );
  assert.equal(consumed.preparationUses.filter((u) => u.releaseId).length, 1);
  assert.ok(draft.preparationUses.every((u) => !u.confirmation));
});

test("V4 report preserves frozen parameters, source, order, absence and failure details, even with repeated titles", () => {
  const { done, request } = fixture();
  const detail = structuredClone(done);
  const task = detail.task;
  task.startedAt = "2026-01-01T01:01:01Z";
  task.finishedAt = "2026-01-01T01:02:15Z";
  task.groups = task.groups.filter((g) => g.targetItemId === "B");
  task.groups[0].status = "failed";
  const origin = {
    targets: [
      { targetItemId: "A" },
      {
        targetItemId: "B",
        stable: { familyId: "regression", title: "测试集", revision: 3 },
      },
    ],
  };
  request.collection.groups.forEach((g) => (g.title = "重复名称"));
  const data = reportData(detail, request, origin);
  assert.deepEqual(
    data.rows.map((r) => r.status),
    ["unknown", "failed"],
  );
  assert.match(data.rows[1].source, /测试集 · 修订 3/);
  assert.match(data.rows[1].reason, /未提供失败原因/);
  assert.match(data.rows[0].config, /关闭/);
  assert.equal(data.elapsed, "1 分 14 秒");
  assert.equal(data.counts.get("passed"), undefined);
  task.groups[0].reason = "<img src=x onerror=alert(1)>";
  const html = renderToStaticMarkup(
    createElement(CreatorReport, { detail, request, origin, error: "" }),
  );
  assert.match(html, /&lt;img/);
  assert.doesNotMatch(html, /<img|打开产物/);
  for (const status of ["skipped", "blocked", "pending", "unknown"]) {
    task.groups[0].status = status;
    task.lifecycle = "unknown";
    delete task.finishedAt;
    const data = reportData(detail, request, origin);
    assert.equal(
      data.rows[1].status,
      status === "pending" ? "unknown" : status,
    );
    assert.match(data.elapsed, /未完成/);
  }
});
