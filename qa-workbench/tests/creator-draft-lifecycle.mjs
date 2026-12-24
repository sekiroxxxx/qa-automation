import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { caseTargetFixture } from "../../contracts/automation/tests/fixtures/case-targets.mjs";
import { test } from "node:test";
// Resolve the renderer’s extensionless and NodeNext imports in Node 24 without a dev server.
const sourceRoot = new URL("../src/", import.meta.url).href;
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (
      specifier.startsWith(".") &&
      context.parentURL?.startsWith(sourceRoot)
    ) {
      const ts = new URL(
        specifier.replace(/\.js$/, "") + ".ts",
        context.parentURL,
      );
      if (existsSync(ts)) return { url: ts.href, shortCircuit: true };
    }
    return next(specifier, context);
  },
});
// Synthetic browser storage is private to this test process.
const mem = new Map();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (k) => mem.get(k) ?? null,
    setItem: (k, v) => mem.set(k, v),
  },
});
const persisted = new Map();
globalThis.indexedDB = {
  open() {
    const db = {
      transaction() {
        const result = {
          objectStore: () => ({
            openCursor() {
              const c = {};
              queueMicrotask(() => {
                c.onsuccess();
                result.oncomplete();
              });
              return c;
            },
            get(k) {
              const c = {};
              queueMicrotask(() => {
                c.result = persisted.get(k);
                c.onsuccess();
              });
              return c;
            },
            put(v, k) {
              persisted.set(k, structuredClone(v));
              queueMicrotask(() => result.oncomplete());
            },
          }),
          abort() {
            queueMicrotask(() => result.onabort());
          },
        };
        return result;
      },
    };
    const req = { result: db };
    queueMicrotask(() => req.onsuccess());
    return req;
  },
};
let resolvePrepare,
  called = 0;
globalThis.window = {
  addEventListener() {},
  qa: {
    async prepareCases(plugin, request) {
      called++;
      assert.equal(
        persisted.get("main").value.singleItem.attempt.requestId,
        request.requestId,
      );
      const { targetItemId, requestId } = request;
      return new Promise((resolve) => {
        resolvePrepare = () =>
          resolve({ ...f.prepare[0].result, targetItemId, requestId });
      });
    },
  },
};
const draft = await import("../src/renderer/draftStore.ts");
const { prepareBuildVersion } =
  await import("../src/renderer/features/automation/prepareBuildVersion.ts");
const {
  useProjectCreationJournal,
  matchesCreationTarget,
  matchesCreatedReceipt,
} = await import("../src/renderer/features/automation/projectCreation.ts");
const { addBuildVersions } =
  await import("../src/domain/automation/buildTargets.ts");
const { creationIsStale } =
  await import("../src/domain/automation/buildDraft.ts");
const {
  checkRetirements,
  confirmPreparations,
  lookupPreparationBinding,
  queryAndroidTools,
  retirePreparation,
} = await import("../src/renderer/features/automation/buildReferences.ts");
hooks.deregister();
const f = caseTargetFixture(),
  descriptor = f.task.caseTargets;
const initial = {
  draftId: "main",
  target: f.prepare[0].request.target,
  collection: {
    ...f.request.collection,
    pluginId: "creator-build",
    groups: [],
  },
};
test("W1/W4: a direct request survives promotion. A conflicted save cannot dispatch.", async () => {
  await draft.initializeDraftStore();
  const promise = prepareBuildVersion("main", initial, descriptor);
  await new Promise((r) => setImmediate(r));
  assert.equal(called, 1);
  const active = draft.readStoredDraft("main");
  await prepareBuildVersion("main", active, descriptor);
  assert.equal(called, 1);
  const promoted = addBuildVersions(active, descriptor, [
    f.prepare[1].request.target,
  ]);
  draft.writeStoredDraft("main", promoted);
  resolvePrepare();
  await promise;
  await draft.awaitDraftWrite("main");
  const after = persisted.get("main").value;
  assert.equal(after.targetDrafts[0].definitions[0].id, "package");
  assert.equal(
    after.targetDrafts[0].targetItemId,
    after.target.versionItems[0].versionItemId,
  );
  assert.equal(after.target.versionItems.length, 2);

  const dbEntry = persisted.get("main");
  dbEntry.revision += 1;
  const originalError = console.error;
  console.error = () => {};
  try {
    await assert.rejects(
      prepareBuildVersion(
        "main",
        after,
        descriptor,
        after.target.versionItems[0].versionItemId,
      ),
      /草稿/,
    );
  } finally {
    console.error = originalError;
  }
  assert.equal(called, 1);
  assert.equal(persisted.get("main"), dbEntry);
});
test("W3: replay navigation preserves a pending creation. A late response cannot unbind a receipt.", () => {
  const main = {
    draftId: "main",
    collection: initial.collection,
    target: f.request.target,
  };
  const saved = {
    roundId: "main",
    input: {
      requestId: "original",
      targetItemId: "B",
      template: "gi",
      projectName: "name",
      parentDirectory: "/sample",
      dashboardPath: "/sample/Dashboard",
      version: "3.8.7",
      creatorPath: "/sample/3",
    },
    originalProjectPath: "/sample/B",
    expectedProjectPath: "/sample/name",
    result: { status: "unknown", requestId: "original", reason: "lost" },
  };
  function render(owner) {
    let data;
    function App() {
      data = useProjectCreationJournal("qa-draft", owner);
      return null;
    }
    renderToStaticMarkup(createElement(App));
    return data;
  }
  render("main").record(saved);
  const replay = render("retry");
  assert.equal(replay.attempts.length, 0);
  replay.supersede(() => true);
  const again = render("main");
  assert.equal(again.attempts.length, 1);
  assert.equal(again.attempts[0].superseded, undefined);
  again.supersede((a) =>
    creationIsStale(main, descriptor, a, (t) => matchesCreationTarget(a, t)),
  );
  assert.equal(render("main").attempts[0].superseded, undefined);
  again.supersede(() => true);
  assert.ok(render("main").attempts[0].superseded);
  const created = {
    ...saved,
    result: {
      requestId: "original",
      targetItemId: "B",
      status: "created",
      projectPath: "/sample/name",
      version: "3.8.7",
      creationReceiptId: "receipt",
    },
  };
  const stale = render("main").record(created);
  assert.equal(stale.superseded, true);
  assert.equal(render("main").record(saved).result.status, "created");
  assert.throws(
    () =>
      render("main").record({
        ...created,
        result: { ...created.result, creationReceiptId: "other" },
      }),
    /回执/,
  );
  assert.equal(render("main").attempts[0].result.creationReceiptId, "receipt");
});

test("S2: replacing the draft detaches old references. An expired host does not block another release.", async () => {
  await draft.initializeDraftStore();
  const key = "build-round:creator-build:build:v2";
  const uses = ["old", "current"].map((hostId) => ({
    hostId,
    requestId: "read-" + hostId,
    targetItemId: "B",
    bindingRev: 1,
    draftId: "main",
  }));
  draft.writeStoredDraft(key, { ...initial, preparationUses: uses });
  await draft.awaitDraftWrite(key);
  draft.writeStoredDraft(key, { ...initial, draftId: "C" });
  await draft.awaitDraftWrite(key);
  const pending = draft.detachedPreparations(key);
  assert.equal(pending.length, 2);
  const releases = [];
  const previous = window.qa;
  window.qa = {
    plugins: async () => ({ hostId: "current" }),
    setupAction: async (plugin, request, control) => {
      assert.equal(plugin, "creator-build");
      assert.equal(control.requestId, "read-current");
      const { actionId, input } = request;
      if (actionId === "resolvePreparation")
        return {
          items: [
            {
              values: {
                ...input,
                status: "found",
                sessionRef: {
                  referenceId: "ref",
                  sessionId: "session",
                  observedAt: "2026-12-16T08:00:00Z",
                },
              },
            },
          ],
        };
      assert.equal(actionId, "releaseSessionRef");
      releases.push(input.requestId);
      const values =
        releases.length === 1
          ? { ...input, status: "unknown", reason: "lost" }
          : { ...input, status: "released" };
      return { items: [{ values }] };
    },
  };
  try {
    await assert.rejects(checkRetirements(key), /宿主/);
    assert.equal(draft.detachedPreparations(key).length, 2);
    await assert.rejects(checkRetirements(key), /宿主/);
    assert.deepEqual(releases, [pending[1].releaseId, pending[1].releaseId]);
    assert.deepEqual(draft.detachedPreparations(key), [pending[0]]);
    assert.equal(draft.readStoredDraft(key).draftId, "C");
  } finally {
    window.qa = previous;
  }
});

test("a failed Creator preparation preserves only management request metadata and never joins task confirmation", async () => {
  await draft.initializeDraftStore();
  const key = "instance-management-test";
  const ref = {
    referenceId: "management-only",
    sessionId: "window",
    observedAt: "2026-12-18T12:00:00Z",
  };
  const previous = window.qa;
  let originalRequest;
  let lookups = 0;
  window.qa = {
    plugins: async () => ({ hostId: "live" }),
    prepareCases: async (_plugin, request) => {
      originalRequest = request;
      return {
        targetItemId: request.targetItemId,
        requestId: request.requestId,
        hostId: "live",
        status: "failed",
        definitions: [],
        diagnostics: [{ status: "blocked", reason: "停止取例" }],
        instanceRef: ref,
      };
    },
    setupAction: async (_plugin, request, control) => {
      assert.equal(request.actionId, "resolvePreparation");
      assert.equal(control.requestId, originalRequest.requestId);
      lookups++;
      return {
        items: [
          {
            values: { ...request.input, status: "instance", instanceRef: ref },
          },
        ],
      };
    },
  };
  try {
    await prepareBuildVersion(key, initial, descriptor, undefined, {
      hostId: "live",
      automatic: false,
    });
    const saved = draft.readStoredDraft(key);
    assert.equal(saved.singleItem.attempt.status, "failed");
    const [use] = saved.preparationUses;
    assert.equal(use.managementOnly, true);
    assert.equal(use.awaitingResult, undefined);
    assert.equal(JSON.stringify(saved).includes(ref.referenceId), false);
    assert.deepEqual(
      (await lookupPreparationBinding(window.qa, use)).instanceRef,
      ref,
    );
    const confirmed = confirmPreparations(saved, {
      pluginId: "creator-build",
      chainId: "build",
      requestId: "task",
      previewId: "preview",
    });
    assert.deepEqual(confirmed.preparationUses, saved.preparationUses);
    await assert.rejects(queryAndroidTools(window.qa, use), /仅开放/);
    assert.equal(
      await retirePreparation(window.qa, { ...use, releaseId: "old" }),
      true,
    );
    assert.equal(lookups, 1);
  } finally {
    window.qa = previous;
  }
});

test("R2/S1/S3: failed intent to sealed receipt and original preparation release, including a late reply", async (t) => {
  const { mkdtemp, mkdir, realpath, writeFile, rm } =
    await import("node:fs/promises");
  const { join } = await import("node:path");
  const { pathToFileURL } = await import("node:url");
  const { tmpdir } = await import("node:os");
  const { preparationFixture, queuedTargetFixture } =
    await import("../../contracts/automation/tests/fixtures/coordination.mjs");
  const { hooks: source } = await import("./renderer-test-source.mjs");
  const { TaskStarts } =
    await import("../src/renderer/features/automation/taskRuntime.ts");
  const { PluginHost } = await import("../src/main/plugin-host/index.ts");
  const { automationHandlers } =
    await import("../src/main/plugin-host/bridge.ts");
  const { confirmPreparations, reconcilePreparations } =
    await import("../src/renderer/features/automation/buildReferences.ts");
  source.deregister();
  await draft.initializeDraftStore();
  const previous = window.qa;
  t.after(() => {
    window.qa = previous;
  });
  for (const late of [false, true]) {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "qa-cancellation-")),
    );
    const dir = join(root, "plugins", "creator");
    await mkdir(dir, { recursive: true });
    const pluginId = "creator-build";
    await writeFile(
      join(dir, "qa-plugin.json"),
      JSON.stringify({ id: pluginId, entry: "fixture.mjs" }),
    );
    const script = join(dir, "fixture.mjs");
    await writeFile(
      script,
      "export const plugin = {}; export const createPlugin = () => plugin;",
    );
    const { plugin } = await import(pathToFileURL(script).href);
    const q = queuedTargetFixture(),
      prep = preparationFixture();
    q.descriptor.id =
      q.request.collection.pluginId =
      q.preview.pluginId =
        pluginId;
    q.descriptor.chains[0].supportsGroupVerification = true;
    for (const group of q.preview.groups)
      group.verification = {
        checks: [{ id: "native-build", title: "原生构建", required: true }],
      };
    q.descriptor.chains[0].setupActions.push({
      id: "resolvePreparation",
      title: "核对",
      inputSchema: {},
    });
    const ref = { ...q.ref, pluginId };
    const releases = [];
    let sends = 0,
      sealed = !late;
    const receipt = () => ({ ...(sealed ? q.rejected : q.waiting), pluginId });
    Object.assign(plugin, {
      describe: () => q.descriptor,
      prepareCases: () => prep.first.result,
      invalidateDraft() {},
      preview: () => q.preview,
      beginConfirmation() {},
      cancelConfirmation: receipt,
      resolveStart: receipt,
      start() {
        sends++;
        throw Error("unexpected dispatch");
      },
      list: () => [],
      detail() {},
      stop() {},
      shutdown() {},
      setupAction({ actionId, input }) {
        if (actionId === "releaseSessionRef") releases.push(input);
        const values =
          actionId === "resolvePreparation"
            ? prep.found
            : { ...input, status: "released" };
        return { message: actionId, items: [{ title: "B", values }] };
      },
    });
    const host = new PluginHost({
      pluginsDirectory: join(root, "plugins"),
      dataDirectory: root,
      outputDirectory: join(root, "out"),
      nodePath: process.execPath,
    });
    t.after(async () => {
      await host.shutdown();
      await rm(root, { recursive: true, force: true });
    });
    const catalog = await host.load();
    assert.deepEqual(catalog.errors, []);
    window.qa = {
      ...automationHandlers(() => host),
      plugins: async () => catalog,
    };
    const scope = { draftId: "main", inputRev: 1 };
    await window.qa.prepareCases(pluginId, prep.first.request, {
      ...scope,
      bindingRev: 1,
    });
    const key = "build-round:creator-build:build:v2:creator-retry-" + late;
    const use = {
      draftId: "main",
      bindingRev: 1,
      hostId: host.hostId,
      ...prep.query.input,
    };
    const confirmed = confirmPreparations(
      { ...initial, preparationUses: [use] },
      ref,
    );
    const releaseId = confirmed.preparationUses[0].releaseId;
    let journal, cleanup;
    const starts = new TaskStarts(
      () => window.qa,
      () => assert.fail(),
      () => ({
        getItem: () => null,
        setItem: (_, data) => {
          journal = JSON.parse(data);
        },
      }),
    );
    const stop = starts.mount((result) => {
      cleanup = reconcilePreparations(result);
    });
    t.after(stop);
    const plan = await starts.preview(pluginId, q.request, {
      ...scope,
      chainId: "build",
    });
    await writeFile(join(root, ".starts-v1"), "occupied");
    const first = starts.start(pluginId, plan, async () => {
      assert.equal(draft.writeStoredDraft(key, confirmed), "");
      await draft.awaitDraftWrite(key);
    });
    await assert.rejects(starts.start(pluginId, plan), /失效/);
    await assert.rejects(first, late ? /启动待核对/ : /入口已封存/);
    if (late) {
      assert.deepEqual(journal, [ref]);
      assert.equal(cleanup, undefined);
      assert.deepEqual(releases, []);
      const replacement = {
        ...initial,
        draftId: "next",
        preparationUses: [{ ...use, draftId: "next", requestId: "new-prep" }],
      };
      draft.writeStoredDraft(key, replacement);
      await draft.awaitDraftWrite(key);
      assert.equal(draft.detachedPreparations(key)[0].releaseId, releaseId);
      // The manual lookup started before the final receipt. Its stale
      // answer must not swallow the follow-up or release the new draft.
      const resolve = window.qa.resolveStart;
      const queried = Promise.withResolvers();
      const delayed = Promise.withResolvers();
      window.qa.resolveStart = async (input) => {
        const reply = await resolve(input);
        queried.resolve();
        await delayed.promise;
        return reply;
      };
      const stale = assert.rejects(checkRetirements(key), /待核对/);
      await queried.promise;
      window.qa.resolveStart = resolve;
      sealed = true;
      await starts.check(ref);
      delayed.resolve();
      await stale;
    }
    assert.equal(starts.snapshot()[0].rejected, true);
    assert.deepEqual(journal, []);
    assert.ok(cleanup);
    await cleanup;
    assert.deepEqual(releases, [
      { ...prep.release.input, requestId: releaseId },
    ]);
    assert.deepEqual(draft.detachedPreparations(key), []);
    assert.deepEqual(
      draft.readStoredDraft(key).preparationUses.map((u) => u.requestId),
      late ? ["new-prep"] : [],
    );
    assert.equal(sends, 0);
    stop();
  }
});

test("first-time project creation matches empty projectPath and re-read receipts without allowing mid-creation retargeting", () => {
  const samples = [
    {
      name: "macOS",
      dashboardPath: "/Applications/CocosDashboard.app",
      creatorPath: "/Applications/Cocos/Creator/3.8.8/CocosCreator.app",
      parentDirectory: "/Users/qa/projects",
      createdPath: "/Users/qa/projects/creator-3-8-8",
      receiptReadPath: "/Users/qa/projects/creator-3-8-8",
      otherPath: "/Users/qa/projects/other",
    },
    {
      name: "Windows",
      dashboardPath: "D:\\CocosDashboard\\CocosDashboard.exe",
      creatorPath:
        "C:\\ProgramData\\cocos\\editors\\Creator\\3.8.8\\CocosCreator.exe",
      parentDirectory: "D:\\creator",
      createdPath: "D:\\creator\\creator-3-8-8",
      receiptReadPath: "d:/creator/creator-3-8-8/",
      otherPath: "D:\\creator\\other",
    },
  ];
  for (const sample of samples) {
    const baseTarget = {
      launchMode: "dashboard",
      dashboardPath: sample.dashboardPath,
      creatorPath: sample.creatorPath,
      version: "3.8.8",
    };
    const attempt = {
      roundId: "round-1",
      input: {
        dashboardPath: sample.dashboardPath,
        creatorPath: sample.creatorPath,
        version: "3.8.8",
        requestId: "req-1",
        template: "hello-world",
        parentDirectory: sample.parentDirectory,
        projectName: "creator-3-8-8",
      },
      originalProjectPath: "",
      expectedProjectPath: sample.createdPath,
      result: {
        requestId: "req-1",
        status: "created",
        creationReceiptId: "receipt-1",
        projectPath: sample.createdPath,
        version: "3.8.8",
      },
    };
    // Empty/missing projectPath matches first-time creation
    assert.equal(matchesCreationTarget(attempt, baseTarget), true, sample.name);
    assert.equal(
      matchesCreationTarget(attempt, { ...baseTarget, projectPath: "" }),
      true,
      sample.name,
    );
    // Receipt re-read matches even with originalProjectPath === ""
    assert.equal(
      matchesCreatedReceipt(attempt, {
        ...baseTarget,
        projectPath: sample.receiptReadPath,
        creationReceiptId: "receipt-1",
      }),
      true,
      sample.name,
    );
    // Changing to another project mid-creation must not match / overwrite
    assert.equal(
      matchesCreationTarget(attempt, {
        ...baseTarget,
        projectPath: sample.otherPath,
      }),
      false,
      sample.name,
    );
    // Starting from a non-empty project and clearing or changing it must not match
    const existingAttempt = {
      ...attempt,
      originalProjectPath: sample.createdPath,
    };
    assert.equal(
      matchesCreationTarget(existingAttempt, {
        ...baseTarget,
        projectPath: "",
      }),
      false,
      sample.name,
    );
    assert.equal(
      matchesCreationTarget(existingAttempt, {
        ...baseTarget,
        projectPath: sample.otherPath,
      }),
      false,
      sample.name,
    );
  }
});
