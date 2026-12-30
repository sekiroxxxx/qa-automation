import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { hooks } from "./renderer-test-source.mjs";
import { CreatorSessions } from "../../plugins/creator-build/executor/session.mjs";
import { sessionActions } from "../../plugins/creator-build/plugin/session-actions.mjs";

// Drive only the inspector's effect by hand. Its child tree uses real React SSR.
let rendering = false, state, effect;
mock.module("react", { exports: {
  ...React,
  useState: value => rendering ? [state, next => { state = next; }] : React.useState(value),
  useEffect: (run, deps) => { if (rendering) effect = run; else React.useEffect(run, deps); },
} });
globalThis.window = { qa: {}, addEventListener() {} };
const { PluginHost } = await import("../src/main/plugin-host/index.ts");
const { StudioInspector } = await import("../src/renderer/features/automation/StudioInspector.tsx");
const { lookupPreparationBinding, lookupPreparationNotice } =
  await import("../src/renderer/features/automation/buildReferences.ts");
hooks.deregister();

test("Creator retirement is visible for A alone through the host and inspector after B succeeds", async t => {
  const root = await mkdtemp(join(tmpdir(), "creator-receipt-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const host = new PluginHost({ dataDirectory: root, outputDirectory: root, pluginsDirectory: root, nodePath: process.execPath });
  const id = "creator-build";
  const calls = [];
  let nextPid = 10;
  const sessions = new CreatorSessions({
    assertIdle() {},
    direct(input) {
      const pid = ++nextPid;
      let state = "connected";
      return {
        version: input.version, project: input.projectPath,
        status: () => ({ state, pid, actualVersion: input.version, projectPath: input.projectPath, processState: "running" }),
        connect() { state = "connected"; },
        disconnect() { state = "disconnected"; return this.status(); },
        inspectWindow() { return { automationOwned: true, safeToClose: false, reasons: ["modified"] }; },
        close() { calls.push("unexpected quit"); throw new Error("unexpected quit"); },
      };
    },
  });
  const actions = sessionActions(sessions, { exclusive: run => run() });
  // Register the real session actions, replacing only product startup and case reading.
  host.descriptors.push({ id, chains: [{ id: "build", setupActions: actions.descriptors,
    supportsPrepareCases: true, caseTargets: { itemsKey: "versionItems", itemIdKey: "versionItemId" } }] });
  host.plugins.set(id, {
    async prepareCases({ targetItemId, requestId, target }, scope) {
      const input = { ...scope, requestId, targetItemId, target };
      await sessions.beginPreparation(input);
      const handle = await sessions.acquire(target, "prep", input);
      const failed = targetItemId === "D";
      const { sessionRef } = sessions.completePreparation(input, failed ? undefined : handle);
      await sessions.release();
      if (failed) return { status: "failed", diagnostics: [{ status: "blocked", reason: "取例失败" }],
        definitions: [], requestId, targetItemId };
      return { status: "ready", diagnostics: [], definitions: [], sessionRef, requestId, targetItemId };
    },
    setupAction({ actionId, input }) {
      calls.push(actionId);
      return actions.perform(actionId, input);
    },
  });
  window.qa = { plugins: async () => ({ hostId: host.hostId }), setupAction: host.setupAction.bind(host) };
  const identity = key => ({ requestId: "read-" + key, targetItemId: key, hostId: host.hostId });
  const target = key => ({ launchMode: "direct", version: "3.8.8", creatorPath: join(root, "Creator"), projectPath: join(root, key) });
  async function prepare(key) {
    await mkdir(target(key).projectPath);
    const { requestId, targetItemId } = identity(key);
    return host.prepareCases(id, { chainId: "build", requestId, targetItemId, target: target(key) },
      { draftId: "draft", bindingRev: 1, inputRev: key === "A" ? 1 : 2 });
  }
  const a = await prepare("A"), b = await prepare("B");
  await Promise.all(sessions.retiring);
  assert.equal(b.status, "ready");
  assert.ok(sessions.registry.liveReference(b.sessionRef));
  assert.equal(sessions.registry.liveReference(a.sessionRef), undefined);
  const inspect = (key, bindingNotice, activeUse) => {
    rendering = true;
    const tree = StudioInspector({ bindingNotice, activeUse, visible: true, showInspector: true, showingScene: true,
      envPath: "test", receiptHost: host.hostId, target: target(key), roundDraft: { collection: { id: "test" } },
      bucket: { targetItemId: key, attempt: { requestId: identity(key).requestId, status: "ready" } }, tasks: [] });
    rendering = false;
    return renderToStaticMarkup(tree);
  };
  const flush = () => new Promise(resolve => setImmediate(resolve));
  inspect("A");
  const cancel = effect();
  await flush();
  assert.match(inspect("A"), /未保存.*未发出关闭请求.*保留原窗口/);
  assert.doesNotMatch(inspect("B"), /未保存|关闭此窗口/);
  cancel();
  const late = effect();
  late();
  await flush();
  assert.equal(state, undefined);
  assert.deepEqual(calls, ["queryPreparation", "queryPreparation"]);

  // An explicit release acknowledged by this host must still mask all handles.
  const { referenceId, sessionId } = a.sessionRef;
  const owner = { hostId: host.hostId, requestId: "read-A" };
  const input = { referenceId, sessionId, requestId: "unbind-A" };
  await host.sessions.invoke(id, { chainId: "build", actionId: "unbindSession", input }, owner,
    async () => ({ message: "已解除", items: [{ title: "解除", values: { requestId: input.requestId,
      targetItemId: "A", status: "unbound", sessionRef: a.sessionRef } }] }), true);
  const binding = await lookupPreparationBinding(window.qa, identity("A"));
  assert.deepEqual(binding, { status: "unbound", requestId: "read-A", targetItemId: "A" });
  assert.match(await lookupPreparationNotice(window.qa, identity("A")), /绑定已解除.*未保存.*未发出关闭请求/);
  inspect("A", { requestId: "read-A", ended: true, note: "本次现场绑定已解除。" });
  effect();
  await flush();
  assert.match(inspect("A"), /绑定已解除.*未保存.*未发出关闭请求/);
  for (const note of ["原 Creator 窗口已关闭。", "原窗口已交给 QA。"]) {
    const html = inspect("A", { requestId: "read-A", note });
    assert.ok(html.includes(note));
    assert.doesNotMatch(html, /未保存|未发出关闭请求/);
  }
  assert.equal(await lookupPreparationNotice(window.qa, identity("B")), undefined);
  await assert.rejects(lookupPreparationNotice(window.qa, { ...identity("A"), targetItemId: "B" }), /未持有/);
  await assert.rejects(lookupPreparationNotice(window.qa, { ...identity("A"), hostId: "stale" }), /宿主已更换/);
  await assert.rejects(host.setupAction(id, { chainId: "build", actionId: "closeSession",
    input: { referenceId, sessionId, requestId: "no-quit" } }, owner), /原现场已解除/);
  assert.ok(sessions.registry.liveReference(b.sessionRef));
  // After a failed next read the renderer can still hold the old use.
  await prepare("C");
  assert.equal((await prepare("D")).status, "failed");
  await Promise.all(sessions.retiring);
  assert.equal(await lookupPreparationNotice(window.qa, identity("D")), undefined);
  inspect("C", undefined, identity("C"));
  effect();
  await flush();
  assert.match(inspect("C", undefined, identity("C")), /未保存.*未发出关闭请求/);
  assert.ok(calls.every(call => ["queryPreparation", "resolvePreparation"].includes(call)));
});
