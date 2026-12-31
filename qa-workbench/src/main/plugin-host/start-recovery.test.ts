import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  writeFile,
  rm,
  readdir,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type StartRef } from "@qa/automation-contracts";
import { PluginHost } from "./index.js";
import { automationHandlers } from "./bridge.js";
import { rpcSchema } from "../../development/http.js";

const fixtures = await import(
  new URL(
    "../../../../contracts/automation/tests/fixtures/coordination.mjs",
    import.meta.url,
  ).href
);
async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "host-admission-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const options = {
    pluginsDirectory: join(root, "plugins"),
    dataDirectory: join(root, "data"),
    outputDirectory: join(root, "out"),
    nodePath: process.execPath,
  };
  const plugin = join(options.pluginsDirectory, "sample");
  await mkdir(plugin, { recursive: true });
  await writeFile(
    join(plugin, "qa-plugin.json"),
    JSON.stringify({ id: "sample", entry: "fixture.mjs" }),
  );
  const file = join(plugin, "fixture.mjs");
  await writeFile(
    file,
    `
 export let f={count:0,stops:0,calls:[],actions:[],tickets:new Map()};
 export const createPlugin=()=>({
  describe:()=>f.descriptor,
  async preview(request,scope){
    const id=f.previewOverride??"preview-"+request.requestId;
    const preview={...f.preview,id,requestId:request.requestId};
    f.tickets.set(id,{request,preview,scope});
    if(f.defer===request.requestId)await f.wait;
    return preview;
  },
  beginConfirmation(ref){f.pinned=ref.previewId},
  async cancelConfirmation(ref){f.cancelled=true;return f.cancel?.(ref)},
  invalidateDraft(scope){f.invalidated=scope},
  async start(id){
    f.count++;
    const {request,preview}=f.tickets.get(id);
    if(f.hang)await f.wait;
    const task={...structuredClone(f.task),id:"run-"+request.requestId,requestId:request.requestId};
    f.current=task;
    f.receipt={pluginId:"sample",chainId:"build",requestId:request.requestId,previewId:id,status:"accepted",taskId:task.id,targetUses:task.targetUses};
    f.record={...f.final,request,preview,task:{...f.final.task,id:task.id,requestId:request.requestId}};
    if(f.lost)throw Error("reply lost");
    return task;
  },
  resolveStart:async()=>{f.lookups=(f.lookups??0)+1;return f.receipt},
  list:async()=>f.current?[f.current]:[],
  detail:async()=>f.detail??{task:f.current,logs:"",reportState:"pending",archive:{status:"unknown"},actions:f.actions},
  prepareCases:async()=>f.prepared.result,
  setupAction:async({actionId,input})=>{
    f.calls.push(actionId);
    if(actionId==="querySession"&&f.queryFailure) throw Error("窗口探测失败");
    const ref=f.found.sessionRef??f.found.instanceRef;
    const values=actionId==="queryPreparation"?f.found:
      actionId==="querySession"?{...input,sessionRef:ref,status:"available",state:f.connectionState??"disconnected",control:"executor",targetItemId:"B",actions:f.allowed??[]}:
      actionId==="queryOperation"?f.operationResult:
      actionId==="closeSession"&&f.closeUnknown?{status:"unknown",requestId:input.requestId,reason:"原进程未退出"}:
      ["reconnectSession","unbindSession"].includes(actionId)?{status:actionId==="reconnectSession"?"connected":"unbound",requestId:input.requestId,targetItemId:input.targetItemId,sessionRef:ref}:
      actionId==="releaseSessionRef"?{...input,status:"released"}:{...input,status:"handed-off"};
    if(["reconnectSession","unbindSession","closeSession"].includes(actionId)) {
      f.operationResult=values;
      if(actionId==="unbindSession") f.found={requestId:input.ownerRequestId,targetItemId:input.targetItemId,status:"unknown",reason:"原绑定已解除"};
      if(f.loseOperationReply) throw Error("回报丢失");
    }
    return {message:actionId,items:[{title:"B",values}]};
  },
  taskAction:async(id,request)=>{f.calls.push(request.actionId)},
  stop:async()=>{f.stops++},shutdown:async()=>{}
 });`,
  );
  const { f } = await import(pathToFileURL(file).href);
  Object.assign(f, fixtures.queuedTargetFixture());
  const { first, found } = fixtures.preparationFixture();
  Object.assign(f, {
    prepared: first,
    found,
    final: fixtures.reportFixture().final,
  });
  for (const id of [
    "querySession",
    "handoffSession",
    "queryOperation",
    "retainSession",
    "reconnectSession",
    "unbindSession",
    "closeSession",
    "queryAndroidTools",
  ])
    f.descriptor.chains[0].setupActions.push({
      id,
      title: id,
      inputSchema: {},
    });
  let release!: () => void;
  f.wait = new Promise<void>((r) => (release = r));
  const host = new PluginHost(options);
  assert.deepEqual((await host.load()).errors, []);
  const api = automationHandlers(() => host);
  async function preview(requestId: string, draftId = "main", inputRev = 1) {
    const request = { ...structuredClone(f.request), requestId };
    const context = {
      draftId,
      inputRev,
      origin: {
        targets: [
          { targetItemId: "A", bindingRev: 0 },
          { targetItemId: "B", bindingRev: 1 },
        ],
        stable: { familyId: "regression", revision: 3 },
      },
    };
    const plan = await api.previewTask("sample", request, context);
    const confirm = {
      draftId,
      inputRev,
      hostId: host.hostId,
      chainId: "build",
      requestId,
    };
    const ref: StartRef = {
      pluginId: "sample",
      chainId: "build",
      requestId,
      previewId: plan.id,
    };
    return {
      confirm,
      ref,
      context,
      request,
      plan,
      start: () => api.startTask("sample", plan.id, confirm),
    };
  }
  return { host, api, preview, options, f, release };
}

test("R1/R7 scoped permits, delayed preview, edits after pin, and a single frozen dispatch", async (t) => {
  const { host, api, preview, f, release } = await fixture(t);
  f.defer = "slow";
  const slow = preview("slow");
  await new Promise((r) => setImmediate(r));
  const other = await preview("other", "retry");
  const fresh = await preview("fresh");
  release();
  await assert.rejects(slow, /过期/);
  const newer = await preview("newer");
  await assert.rejects(fresh.start(), /预览/);
  await assert.rejects(
    api.startTask("sample", newer.plan.id, {
      ...newer.confirm,
      hostId: "retired",
    }),
    /不一致/,
  );
  await assert.rejects(api.startTask("sample", newer.plan.id, undefined));
  newer.request.target.versionItems[1].projectPath = "/changed";
  newer.context.origin.stable.revision = 30;
  const starting = newer.start();
  assert.equal(f.pinned, newer.plan.id);
  const edit = api.invalidateDraft("sample", {
    chainId: "build",
    draftId: "main",
    inputRev: 2,
  });
  await assert.rejects(newer.start(), /预览/);
  const task = await starting;
  await edit;
  assert.equal(f.invalidated.inputRev, 2);
  assert.equal(f.count, 1);
  assert.equal(task.requestId, "newer");
  const saved = await api.confirmedStart(newer.ref);
  assert.deepEqual(saved?.request.target, f.request.target);
  assert.equal(saved?.origin?.stable?.revision, 3);
  assert.equal((await other.start()).requestId, "other");
  await assert.rejects(preview("late", "main", 1), /草稿已更新/);
  await host.shutdown();
});

test("R2: write failure cancels the pin before dispatch, and reused request IDs cannot start", async (t) => {
  const { host, preview, options, f } = await fixture(t);
  const p = await preview("blocked");
  const rejected = {
    ...p.ref,
    status: "not-accepted",
    sealed: true,
    reason: "封存",
  };
  f.cancel = () => rejected;
  await mkdir(options.dataDirectory, { recursive: true });
  await writeFile(join(options.dataDirectory, ".starts-v1"), "occupied");
  await assert.rejects(p.start(), /启动意图写入失败/);
  assert.equal(f.count, 0);
  assert.equal(f.cancelled, true);
  assert.deepEqual(await host.resolveStart(p.ref), rejected);
  await rm(join(options.dataDirectory, ".starts-v1"));
  assert.deepEqual(await host.resolveStart(p.ref), rejected);
  assert.deepEqual(await host.listPendingStarts(), []);
  assert.equal(
    (await host.resolveStart({ ...p.ref, previewId: "other" })).status,
    "unknown",
  );
  assert.equal(f.lookups, undefined);
  f.previewOverride = "other";
  await assert.rejects((await preview("blocked")).start(), /已登记/);
  assert.equal(f.count, 0);
  f.previewOverride = undefined;
  const ok = await preview("ok");
  await ok.start();
  await assert.rejects(preview("ok"), /重复使用预览编号/);
  f.previewOverride = "fresh-token";
  const duplicate = await preview("ok");
  f.cancel = () => ({ ...rejected, ...duplicate.ref });
  await assert.rejects(duplicate.start(), /已登记/);
  assert.equal((await host.resolveStart(duplicate.ref)).status, "unknown");
  assert.equal((await host.resolveStart(ok.ref)).status, "accepted");
  assert.equal(f.count, 1);
  await host.shutdown();
});

test("S3: after restart a conflicting draft cannot borrow an existing receipt even with identical start IDs", async (t) => {
  const { host, options, preview, f } = await fixture(t);
  const p = await preview("same");
  await p.start();
  await host.shutdown();
  const next = new PluginHost(options);
  await next.load();
  assert.equal((await next.resolveStart(p.ref)).status, "accepted");
  const context = { ...p.context, draftId: "other" };
  const plan = await next.preview("sample", p.request, context);
  f.cancel = () => ({
    ...p.ref,
    status: "not-accepted",
    sealed: true,
    reason: "封存",
  });
  await assert.rejects(
    next.start("sample", plan.id, {
      ...p.confirm,
      hostId: next.hostId,
      draftId: "other",
    }),
    /已登记/,
  );
  assert.equal((await next.resolveStart(p.ref)).status, "unknown");
  assert.equal(f.count, 1);
  await next.shutdown();
});

test("R2/S3: only a routed, sealed cancellation can resolve an unpublished intent", async (t) => {
  const { host, preview, options, f } = await fixture(t);
  await mkdir(options.dataDirectory, { recursive: true });
  await writeFile(join(options.dataDirectory, ".starts-v1"), "occupied");
  const sealed = { status: "not-accepted", sealed: true, reason: "封存" };
  for (const [id, conflict] of Object.entries({
    plugin: { pluginId: "other" },
    chain: { chainId: "connect" },
    request: { requestId: "other" },
    preview: { previewId: "other" },
    incomplete: { sealed: false },
    empty: { reason: " " },
  })) {
    const p = await preview(id);
    f.receipt = { ...p.ref, ...sealed };
    f.cancel = () => ({ ...f.receipt, ...conflict });
    await assert.rejects(p.start(), /未派发/);
    assert.equal((await host.resolveStart(p.ref)).status, "unknown");
  }
  const accepted = await preview("unexpected");
  f.cancel = () => ({ ...f.accepted, ...accepted.ref });
  await assert.rejects(accepted.start(), /未派发/);
  assert.equal((await host.resolveStart(accepted.ref)).status, "unknown");
  assert.equal(f.lookups, undefined);
  const conflicting = await preview("conflicting");
  f.cancel = () => ({ ...f.waiting, ...conflicting.ref });
  await assert.rejects(conflicting.start(), /未派发/);
  f.receipt = { ...f.accepted, ...conflicting.ref };
  assert.equal((await host.resolveStart(conflicting.ref)).status, "unknown");
  f.receipt = { ...conflicting.ref, ...sealed };
  assert.equal((await host.resolveStart(conflicting.ref)).status, "unknown");
  const lost = await preview("lost");
  f.cancel = () => {
    throw Error("lost");
  };
  await assert.rejects(lost.start(), /待核对/);
  f.receipt = { ...lost.ref, status: "unknown", reason: "无记录" };
  assert.equal((await host.resolveStart(lost.ref)).status, "unknown");
  f.receipt = { ...lost.ref, ...sealed };
  assert.deepEqual(await host.resolveStart(lost.ref), f.receipt);
  assert.equal(f.count, 0);
  await host.shutdown();
});

test("a built-in case replaced after preview cannot dispatch with cached provenance", async (t) => {
  const { host, preview, options, f } = await fixture(t);
  const p = await preview("replaced");
  f.cancel = () => ({
    ...p.ref,
    status: "not-accepted",
    sealed: true,
    reason: "确认未完成",
  });
  const cases = join(options.pluginsDirectory, "sample", "builtin-cases");
  await mkdir(cases);
  await writeFile(join(cases, "schema.json"), "{}");
  await assert.rejects(p.start(), /重启工作台/);
  const resolution = await host.resolveStart(p.ref);
  assert.equal(resolution.status, "not-accepted");
  assert.match(resolution.reason, /重启工作台/);
  assert.equal(f.count, 0);
  assert.deepEqual(await host.listPendingStarts(), []);
  await host.shutdown();
});

test("a pending intent cannot be resolved by a different build with the same entry and version", async (t) => {
  const { host, preview, options, f } = await fixture(t);
  const p = await preview("upgraded");
  f.lost = true;
  await assert.rejects(p.start(), /reply lost/);
  await host.shutdown();
  const dir = join(options.dataDirectory, ".starts-v1");
  const file = join(
    dir,
    (await readdir(dir)).find((n) => n.endsWith(".json"))!,
  );
  const intent = JSON.parse(await readFile(file, "utf8"));
  assert.equal(
    intent.pluginSource.codeDigest,
    host.catalog().sources.sample.codeDigest,
  );
  // Simulate an intent left by a previous build of the same version.
  intent.pluginSource.codeDigest = "0".repeat(64);
  await writeFile(file, JSON.stringify(intent));
  const next = new PluginHost(options);
  await next.load();
  assert.equal((await next.resolveStart(p.ref)).status, "unknown");
  assert.deepEqual(await next.listPendingStarts(), [p.ref]);
  assert.equal(f.lookups, undefined);
  assert.equal(f.count, 1);
  await next.shutdown();
});

test("S3: recover both lost replies by original ID across restart, never from a timeout or conflicting receipt", async (t) => {
  const { host, api, preview, options, f } = await fixture(t);
  const p = await preview("lost");
  f.lost = true;
  await assert.rejects(p.start(), /reply lost/);
  assert.deepEqual(await api.listPendingStarts(), [p.ref]);
  const original = f.receipt;
  f.receipt = { ...original, chainId: "connect" };
  assert.equal((await api.resolveStart(p.ref)).status, "unknown");
  f.receipt = { ...p.ref, status: "not-accepted", reason: "timeout" };
  assert.equal((await api.resolveStart(p.ref)).status, "unknown");
  f.receipt = original;
  await host.shutdown();
  const next = new PluginHost(options);
  await next.load();
  assert.deepEqual(await next.resolveStart(p.ref), original);
  assert.deepEqual(await next.resolveStart(p.ref), original);
  assert.equal(f.count, 1);
  assert.equal(
    (await next.confirmedStart(p.ref))?.origin?.taskId,
    original.taskId,
  );
  await assert.rejects(next.stop(original), /未持有/);
  await next.shutdown();
});

test("S1/S2: session operations require a current owner and a fresh permission", async (t) => {
  const { host, api, f } = await fixture(t);
  const { query, release } = fixtures.preparationFixture();
  const control = {
    hostId: host.hostId,
    requestId: f.prepared.request.requestId,
  };
  await assert.rejects(api.setupAction("sample", query, control), /未持有/);
  const p = await api.prepareCases("sample", f.prepared.request, {
    draftId: "main",
    inputRev: 1,
    bindingRev: 1,
  });
  assert.deepEqual(p.sessionRef, f.found.sessionRef);
  await api.setupAction("sample", query, control);
  await assert.rejects(
    api.setupAction("sample", release, { ...control, hostId: "stale" }),
    /失效/,
  );
  await assert.rejects(
    api.setupAction(
      "sample",
      { ...release, input: { ...release.input, referenceId: "forged" } },
      control,
    ),
    /未持有/,
  );
  const { referenceId, sessionId } = release.input;
  const handoff = {
    chainId: "build",
    actionId: "handoffSession",
    input: { referenceId, sessionId, requestId: "handoff" },
  };
  await assert.rejects(api.setupAction("sample", handoff, control), /未开放/);
  assert.equal(f.calls.includes("handoffSession"), false);
  f.allowed = ["handoffSession"];
  await api.setupAction("sample", handoff, control);
  assert.deepEqual(f.calls.slice(-2), ["querySession", "handoffSession"]);
  await api.setupAction("sample", release, control);
  await host.shutdown();
});

test("failed preparation instance is management-only; an unbind can settle even when the process is unreadable", async (t) => {
  const { host, api, f } = await fixture(t);
  const { query, release } = fixtures.preparationFixture();
  const { sessionRef, ...original } = f.prepared.result;
  f.prepared.result = {
    ...original,
    status: "failed",
    definitions: [],
    diagnostics: [{ status: "blocked", reason: "取例失败" }],
    instanceRef: sessionRef,
  };
  f.found = { ...query.input, status: "instance", instanceRef: sessionRef };
  const control = { hostId: host.hostId, requestId: original.requestId };
  const prepared = await api.prepareCases("sample", f.prepared.request, {
    draftId: "main",
    inputRev: 1,
    bindingRev: 1,
  });
  assert.deepEqual(prepared.instanceRef, sessionRef);
  assert.equal(prepared.sessionRef, undefined);
  const call = (
    actionId: string,
    extra = {},
    owner: { hostId: string; requestId: string } = control,
  ) =>
    api.setupAction(
      "sample",
      {
        chainId: "build",
        actionId,
        input: {
          sessionId: sessionRef.sessionId,
          referenceId: sessionRef.referenceId,
          ...extra,
        },
      },
      owner,
    );
  f.allowed = [
    "retainSession",
    "handoffSession",
    "queryAndroidTools",
    "reconnectSession",
    "unbindSession",
    "closeSession",
  ];
  assert.deepEqual((await call("querySession")).items?.[0].values.actions, [
    "reconnectSession",
    "unbindSession",
    "closeSession",
  ]);
  for (const action of [
    "retainSession",
    "handoffSession",
    "queryAndroidTools",
    "releaseSessionRef",
  ])
    await assert.rejects(call(action, { requestId: "deny" }), /仅开放/);
  await assert.rejects(
    call("querySession", {}, { ...control, hostId: "old-host" }),
    /失效/,
  );
  await assert.rejects(
    call("querySession", { referenceId: "forged" }),
    /未持有/,
  );
  f.found = { ...query.input, status: "found", sessionRef };
  await assert.rejects(api.setupAction("sample", query, control), /不能替换/);
  f.found = { ...query.input, status: "instance", instanceRef: sessionRef };
  assert.equal(
    (await call("reconnectSession", { requestId: "reconnect" })).items?.[0]
      .values.status,
    "connected",
  );
  f.closeUnknown = true;
  assert.equal(
    (await call("closeSession", { requestId: "close-original" })).items?.[0]
      .values.status,
    "unknown",
  );
  assert.deepEqual((await call("querySession")).items?.[0].values.actions, [
    "unbindSession",
  ]);
  await assert.rejects(
    call("closeSession", { requestId: "close-repeated" }),
    /不能重复/,
  );
  assert.equal(
    f.calls.filter((action: string) => action === "closeSession").length,
    1,
  );
  f.queryFailure = true;
  f.loseOperationReply = true;
  await assert.rejects(
    call("unbindSession", { requestId: "unbind" }),
    /回报丢失/,
  );
  assert.equal(f.calls.at(-1), "unbindSession");
  const lookup = {
    chainId: "build",
    actionId: "queryOperation",
    input: { operationId: "unbind" },
  };
  assert.equal(
    (await api.setupAction("sample", lookup, control)).items?.[0].values.status,
    "unbound",
  );
  assert.equal(
    (await api.setupAction("sample", query, control)).items?.[0].values.status,
    "unbound",
  );
  await assert.rejects(call("querySession"), /已解除/);
  await assert.rejects(api.setupAction("sample", release, control), /仅开放/);
  await host.shutdown();
});

test("binding revision invalidation denies stale commands and a verified successful unbind settles its old release", async (t) => {
  const { host, api, f } = await fixture(t);
  const { query, release } = fixtures.preparationFixture();
  const control = {
    hostId: host.hostId,
    requestId: f.prepared.request.requestId,
  };
  await api.prepareCases("sample", f.prepared.request, {
    draftId: "main",
    inputRev: 1,
    bindingRev: 1,
  });
  const oldRef = f.found.sessionRef;
  await api.invalidateDraft("sample", {
    chainId: "build",
    draftId: "main",
    inputRev: 2,
    origin: { targets: [{ targetItemId: "B", bindingRev: 2 }] },
  });
  const querySession = (owner = control, ref = oldRef) =>
    api.setupAction(
      "sample",
      {
        chainId: "build",
        actionId: "querySession",
        input: { sessionId: ref.sessionId, referenceId: ref.referenceId },
      },
      owner,
    );
  await assert.rejects(querySession(), /版本请求已变更/);
  assert.equal(
    (await api.setupAction("sample", query, control)).items?.[0].values.status,
    "found",
  );
  await api.setupAction("sample", release, control);
  const renewed = { ...oldRef, referenceId: "renewed" };
  f.prepared.request = { ...f.prepared.request, requestId: "renewed" };
  f.prepared.result = {
    ...f.prepared.result,
    requestId: "renewed",
    sessionRef: renewed,
  };
  f.found = {
    ...query.input,
    requestId: "renewed",
    status: "found",
    sessionRef: renewed,
  };
  const current = { ...control, requestId: "renewed" };
  await api.prepareCases("sample", f.prepared.request, {
    draftId: "main",
    inputRev: 3,
    bindingRev: 2,
  });
  f.queryFailure = true;
  const unbound = await api.setupAction(
    "sample",
    {
      chainId: "build",
      actionId: "unbindSession",
      input: {
        sessionId: renewed.sessionId,
        referenceId: renewed.referenceId,
        requestId: "unbind-renewed",
      },
    },
    current,
  );
  assert.equal(unbound.items?.[0].values.status, "unbound");
  const calls = f.calls.length;
  const released = await api.setupAction(
    "sample",
    {
      ...release,
      input: {
        ...release.input,
        preparationRequestId: "renewed",
        requestId: "release-renewed",
        referenceId: renewed.referenceId,
      },
    },
    current,
  );
  assert.equal(released.items?.[0].values.status, "released");
  assert.equal(f.calls.length, calls);
  await assert.rejects(querySession(current, renewed), /已解除/);
  await host.shutdown();
});

test("S4/R9: pending and failed archives retain intent, only verified disk facts retire it", async (t) => {
  const { host, api, f, preview, options } = await fixture(t);
  const p = await preview("done");
  const task = await p.start();
  const ref = { pluginId: "sample", taskId: task.id };
  const control = { hostId: host.hostId, requestId: task.requestId };
  const action = {
    requestId: "change",
    actionId: "retainSession",
    targetId: "B",
  };
  f.actions = [{ id: action.actionId, targetId: "B", title: "保留" }];
  await assert.rejects(
    api.taskAction(ref, action, undefined),
    /缺少本轮任务的控制凭据/,
  );
  await assert.rejects(api.stopTask(ref, undefined), /缺少本轮任务的控制凭据/);
  await api.taskAction(ref, action, control);
  f.actions = [];
  await assert.rejects(
    api.taskAction(ref, { ...action, requestId: "late" }, control),
    /未开放/,
  );
  await assert.rejects(
    api.stopTask(ref, { ...control, requestId: "old" }),
    /身份/,
  );
  assert.equal(f.stops, 0);
  f.detail = {
    task: f.record.task,
    record: f.record,
    logs: "",
    reportState: "final",
    archive: { status: "writing" },
  };
  assert.equal((await api.taskDetail(ref)).host?.archiveVerified, false);
  f.detail.archive = { status: "failed", reason: "disk full" };
  assert.equal((await api.taskDetail(ref)).archive?.status, "failed");
  assert.equal((await api.listPendingStarts()).length, 1);
  const dir = join(options.outputDirectory, ref.pluginId, ref.taskId);
  await mkdir(dir, { recursive: true });
  const bad = structuredClone(f.record);
  bad.request.collection.groups[0].members[0].parameters.compress = true;
  await writeFile(join(dir, "record.json"), JSON.stringify(bad));
  assert.equal((await api.taskDetail(ref)).host?.archiveVerified, false);
  assert.equal((await api.listPendingStarts()).length, 1);
  await writeFile(join(dir, "record.json"), JSON.stringify(f.record));
  const settled = await api.taskDetail(ref);
  assert.equal(settled.host?.archiveVerified, true);
  assert.equal(settled.host?.canControl, false);
  assert.equal(settled.archive?.status, "saved");
  assert.deepEqual(await api.listPendingStarts(), []);
  assert.equal((await api.confirmedStart(p.ref))?.origin?.stable?.revision, 3);
  const entries = join(options.dataDirectory, ".starts-v1");
  assert.equal(
    JSON.parse(
      await readFile(join(entries, (await readdir(entries))[0]), "utf8"),
    ).snapshot,
    undefined,
  );
  await host.shutdown();
  const offline = new PluginHost({
    ...options,
    pluginsDirectory: join(dir, "absent"),
  });
  await offline.load();
  assert.equal((await offline.detail(ref)).host?.origin?.stable?.revision, 3);
  await offline.shutdown();
});

test("the desktop automation handler names are accepted by the web development RPC", () => {
  for (const method of Object.keys(
    automationHandlers(() => {
      throw Error("read-only");
    }),
  ))
    assert.equal(rpcSchema.parse({ method, args: [] }).method, method);
  assert.equal(
    rpcSchema.safeParse({ method: "uncheckedLaunch", args: [] }).success,
    false,
  );
});

test("an interrupted origin write keeps the immutable input for repair without dispatch", async (t) => {
  const { api, preview, host, options, f } = await fixture(t);
  const dir = join(options.dataDirectory, ".task-origins-v1");
  await mkdir(options.dataDirectory, { recursive: true });
  await writeFile(dir, "occupied");
  const intent = await preview("recover");
  const acknowledged = await intent.start();
  assert.equal(acknowledged.requestId, "recover");
  assert.match(acknowledged.errors.join(" "), /正式来源待核对/);
  assert.equal(f.count, 1);
  assert.equal(
    (await api.confirmedStart(intent.ref))?.resolution.status,
    "unknown",
  );
  await rm(dir);
  f.receipt = undefined;
  const accepted = await api.resolveStart(intent.ref);
  assert.equal(accepted.status, "accepted");
  assert.equal(
    (await api.confirmedStart(intent.ref))?.origin?.requestId,
    "recover",
  );
  assert.equal(f.count, 1);
  await host.shutdown();
});

test("a sealed rejection ends an intent, an imported same-ID report cannot resolve it", async (t) => {
  const { api, preview, host, f } = await fixture(t);
  f.lost = true;
  const failed = await preview("rejected");
  await assert.rejects(failed.start(), /reply lost/);
  f.receipt = {
    ...failed.ref,
    status: "not-accepted",
    reason: "rejected",
    sealed: true,
  };
  assert.equal((await api.resolveStart(failed.ref)).status, "not-accepted");
  assert.deepEqual(await api.listPendingStarts(), []);
  const pending = await preview("import");
  await assert.rejects(pending.start(), /reply lost/);
  f.current = undefined;
  await host.importRecord(f.record);
  const result = await api.resolveStart(pending.ref);
  assert.equal(result.status, "unknown");
  const detail = await api.taskDetail({
    pluginId: "sample",
    taskId: f.receipt.taskId,
  });
  assert.equal(detail.host?.source, "import");
  assert.equal(detail.host?.canControl, false);
  assert.equal(detail.host?.origin, undefined);
  await host.shutdown();
});

test("settings changes reject active admissions and prevent new dispatch during replacement", async (t) => {
  const { host, preview, f, release } = await fixture(t);
  const run = await preview("busy");
  f.hang = true;
  const starting = run.start();
  await assert.rejects(
    host.changeSettings(async () => {}),
    /收尾/,
  );
  release();
  await starting;
  await assert.rejects(
    host.changeSettings(async () => {}),
    /收尾/,
  );
  assert.equal(f.count, 1);
  await host.shutdown();
  const quiet = await fixture(t);
  const permit = await quiet.preview("never");
  const change = quiet.host.changeSettings(async () => {
    await quiet.f.wait;
  });
  await assert.rejects(permit.start(), /切换或退出/);
  quiet.release();
  await change;
  assert.equal(quiet.f.count, 0);
});

test("settings recovery needs every pending source, even when the old plugin is unavailable", async (t) => {
  const { host, preview, options, f } = await fixture(t);
  f.lost = true;
  for (const id of ["first", "second"]) {
    const plan = await preview(id, id);
    await assert.rejects(plan.start(), /reply lost/);
  }
  await host.shutdown();
  const unavailable = new PluginHost({ ...options, pluginsDirectory: join(options.pluginsDirectory, "missing") });
  assert.equal((await unavailable.load()).plugins.length, 0);
  const refs = await unavailable.listPendingStarts();
  assert.equal(refs.length, 2);
  const dir = join(options.dataDirectory, ".starts-v1");
  const file = join(dir, (await readdir(dir)).filter((n) => n.endsWith(".json"))[1]);
  const original = JSON.parse(await readFile(file, "utf8"));
  const attempt = (overrides = {}) => unavailable.changeSettings(
    async () => "saved", "reload", async () => new PluginHost({ ...options, ...overrides }),
  );
  await assert.rejects(attempt({ outputDirectory: join(options.outputDirectory, "other") }), /核对原请求/);
  for (const mismatch of [
    { pluginSource: undefined },
    { pluginSource: { ...original.pluginSource, workbenchBuild: "previous" } },
    { pluginSource: { ...original.pluginSource, codeDigest: "0".repeat(64) } },
    { pluginVersion: "other" },
  ]) {
    await writeFile(file, JSON.stringify({ ...original, ...mismatch }));
    await assert.rejects(attempt(), /核对原请求/);
    unavailable.ready();
  }
  await writeFile(file, JSON.stringify(original));
  assert.equal(await attempt(), "saved");
  assert.deepEqual(await unavailable.listPendingStarts(), refs);
  assert.equal(f.count, 2);
  assert.equal(f.lookups, undefined);
});

test("an invalid edit and a reused live preview number invalidate stale permits", async (t) => {
  const { host, api, preview, f } = await fixture(t);
  const old = await preview("old");
  await assert.rejects(
    api.previewTask(
      "sample",
      {
        ...old.request,
        collection: { ...old.request.collection, pluginId: "other" },
      },
      old.context,
    ),
    /归属/,
  );
  await assert.rejects(old.start(), /预览/);
  const first = await preview("one");
  f.previewOverride = first.plan.id;
  await assert.rejects(preview("two", "retry"), /重复使用预览编号/);
  await assert.rejects(first.start(), /预览/);
  assert.equal(f.count, 0);
  await host.shutdown();
});

test("a finished lifecycle with writing or failed archive cannot authorize a settings change", async (t) => {
  const { host, api, preview, f, options } = await fixture(t);
  const p = await preview("pending");
  const task = await p.start();
  f.current = f.record.task;
  f.detail = {
    task: f.current,
    record: f.record,
    logs: "",
    reportState: "final",
    archive: { status: "writing" },
  };
  await assert.rejects(host.assertCanChangeSettings(), /收尾/);
  f.detail.archive = { status: "saved" };
  const ref = { pluginId: task.pluginId, taskId: task.id };
  const unverified = await api.taskDetail(ref);
  assert.equal(unverified.host?.archiveVerified, false);
  assert.equal(unverified.archive?.status, "unknown");
  const dir = join(options.outputDirectory, ref.pluginId, ref.taskId);
  await mkdir(dir, { recursive: true });
  const missing = { ...f.record };
  delete missing.reportState;
  await writeFile(join(dir, "record.json"), JSON.stringify(missing));
  await assert.rejects(host.assertCanChangeSettings(), /收尾/);
  await writeFile(join(dir, "record.json"), JSON.stringify(f.record));
  await host.assertCanChangeSettings();
  await host.shutdown();
});

test("a changed formal index is not a trusted source after cache cleanup", async (t) => {
  const { host, api, preview, f, options } = await fixture(t);
  const p = await preview("source");
  const task = await p.start();
  const ref = { pluginId: task.pluginId, taskId: task.id };
  const dir = join(options.outputDirectory, ref.pluginId, ref.taskId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "record.json"), JSON.stringify(f.record));
  assert.equal((await api.taskDetail(ref)).host?.origin?.stable?.revision, 3);
  const folder = join(options.dataDirectory, ".task-origins-v1");
  const file = join(folder, (await readdir(folder))[0]);
  const data = JSON.parse(await readFile(file, "utf8"));
  data.origin.stable.revision = 4;
  await writeFile(file, JSON.stringify(data));
  const conflict = await api.taskDetail(ref);
  assert.equal(conflict.host?.archiveVerified, false);
  assert.equal(conflict.host?.origin, undefined);
  assert.match(conflict.host!.issues.join(" "), /来源/);
  assert.deepEqual(conflict.record, f.record);
  await host.shutdown();
});

test("single-target session access requires one confirmed binding and a matching original task use", async (t) => {
  for (const fault of [
    "none",
    "missing-binding",
    "missing-use",
    "conflict",
    "ambiguous",
    "changed-reference",
    "missing-admission",
  ]) {
    const { f, api, host, options } = await fixture(t);
    const { request, preview, task, final } = f;
    const { versionItemId, ...target } = request.target.versionItems[1];
    const [member] = request.collection.groups[1].members;
    request.collection.cases = [member];
    delete request.collection.groups;
    request.definitions = request.targetDefinitions[1].definitions;
    delete request.targetDefinitions;
    request.target = target;
    Object.assign(preview, {
      selectedCount: 1,
      resolvedCount: 1,
      plannedSubmissions: 1,
      items: [{ id: member.instanceId, status: "ready", title: "B" }],
    });
    delete preview.groups;
    delete preview.expectedItems;
    final.cases = request.definitions;
    for (const row of [task, final.task]) {
      delete row.caseTargets;
      delete row.groups;
      row.requestedTarget = target;
      row.actualTarget = {};
      row.counts = { total: 1, completed: row === task ? 0 : 1 };
      row.items = [
        {
          id: member.instanceId,
          instanceId: member.instanceId,
          caseId: member.caseId,
          title: "B",
          target: "package",
          status: row === task ? "pending" : "passed",
          checks: [],
          nativeTasks: [],
          evidence: [],
        },
      ];
    }
    const use = {
      targetItemId: versionItemId,
      referenceId: "task-B",
      state: "registered",
    };
    if (fault === "missing-admission") delete task.targetUses;
    else task.targetUses = [use];
    const retained = { ...use, state: "released" };
    final.task.targetUses = [retained];
    if (fault === "missing-use") delete final.task.targetUses;
    if (fault === "conflict") retained.targetItemId = "C";
    if (fault === "ambiguous")
      final.task.targetUses.push({
        ...retained,
        targetItemId: "A",
        referenceId: "task-A",
      });
    if (fault === "changed-reference") retained.referenceId = "different";
    final.task.actualTarget.sessionRef = f.found.sessionRef;
    const context = {
      draftId: "direct",
      inputRev: 1,
      origin:
        fault === "missing-binding"
          ? undefined
          : { targets: [{ targetItemId: versionItemId, bindingRev: 1 }] },
    };
    const plan = await api.previewTask("sample", request, context);
    const { hostId } = host;
    const signed = {
      hostId,
      chainId: "build",
      requestId: request.requestId,
      draftId: "direct",
      inputRev: 1,
    };
    const run = await api.startTask("sample", plan.id, signed);
    const dir = join(options.outputDirectory, "sample", run.id);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "record.json"), JSON.stringify(f.record));
    const detail = await api.taskDetail({ pluginId: "sample", taskId: run.id });
    assert.deepEqual(detail.record?.request.definitions, request.definitions);
    assert.equal(detail.record?.request.targetDefinitions, undefined);
    assert.equal(detail.host?.canControl, false);
    const { sessionId, referenceId } = f.found.sessionRef;
    const query = () =>
      api.setupAction(
        "sample",
        {
          chainId: "build",
          actionId: "querySession",
          input: { sessionId, referenceId },
        },
        { hostId, requestId: request.requestId },
      );
    if (fault === "none") {
      assert.equal(detail.host?.archiveVerified, true);
      assert.equal((await query()).items?.[0].values.status, "available");
    } else {
      assert.equal(detail.host?.archiveVerified, false, fault);
      await assert.rejects(query(), /未持有/);
      assert.deepEqual(f.calls, []);
    }
    await host.shutdown();
  }
});
