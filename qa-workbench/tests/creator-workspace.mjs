import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { createElement } from "react";
import { renderToReadableStream, renderToStaticMarkup } from "react-dom/server";
import { caseTargetFixture } from "../../contracts/automation/tests/fixtures/case-targets.mjs";
import { hooks } from "./renderer-test-source.mjs";

globalThis.window = { qa: {}, addEventListener() {} };
// The renderer is client-only. For server rendering, read the same in-memory
// snapshots the client receives, without installing a second observer.
const react = JSON.stringify(import.meta.resolve("react"));
const serverReact =
  "data:text/javascript," +
  encodeURIComponent(`
  export * from ${react};
  import { useSyncExternalStore as useStore } from ${react};
  export function useSyncExternalStore(subscribe, get) {
    return useStore(subscribe, get, get);
  }
`);
// Server rendering skips the catalog effect. Supply its completed result
// while retaining the actual subscription, workspace and report components.
const serverWorkspace =
  "data:text/javascript," +
  encodeURIComponent(`
  import { useTaskWorkspace as useTasks } from "${new URL("../src/renderer/features/automation/useTaskWorkspace.ts", import.meta.url)}";
  export function useTaskWorkspace(...args) {
    return { ...useTasks(...args), ...window.qa.testCatalog };
  }
`);
const server = registerHooks({
  resolve(name, context, next) {
    if (
      name === "./useTaskWorkspace" &&
      context.parentURL?.endsWith("/useWorkspace.tsx")
    )
      return { url: serverWorkspace, shortCircuit: true };
    if (name === "react" && context.parentURL?.includes("/src/renderer/"))
      return { url: serverReact, shortCircuit: true };
    return next(name, context);
  },
});
// Capture the real, transpiled entry graph, including lazy imports that
// React won't resolve during Node-only rendering.
const modules = new Set();
const trace = registerHooks({
  load(url, context, next) {
    const result = next(url, context);
    if (url.includes("/src/renderer/")) {
      modules.add(url);
      for (const [, path] of result.source.matchAll(
        /import\(["']([^"']+)["']\)/g,
      ))
        modules.add(new URL(path, url).href);
    }
    return result;
  },
});
const { useTaskWorkspace } =
  await import("../src/renderer/features/automation/useTaskWorkspace.ts");
const taskModules = [...modules].join("\n");
const { taskObserver } =
  await import("../src/renderer/features/automation/taskRuntime.ts");
await import("../src/renderer/App.tsx");
const { restoreCreatorRoute } =
  await import("../src/renderer/features/creator/CreatorApp.tsx");
trace.deregister();
const { creatorBuildChain } =
  await import("../src/renderer/features/automation/useWorkspace.tsx");
const { CreatorBuildWorkspace } =
  await import("../src/renderer/features/creator/CreatorBuildWorkspace.tsx");
const { ExecutorRecovery } =
  await import("../src/renderer/features/creator/ExecutorRecovery.tsx");
const { CreatorStudio } =
  await import("../src/renderer/features/automation/BuildStudio.tsx");
const { PersonalDialogs } =
  await import("../src/renderer/features/automation/PersonalDialogs.tsx");
const { RunHistory } =
  await import("../src/renderer/features/creator/RunHistory.tsx");
const { CollectionSnapshot } =
  await import("../src/renderer/features/automation/CollectionSnapshot.tsx");
const { AutomationWorkspace } =
  await import("../src/renderer/features/automation/Workspace.tsx");
const { useBuildStudio } =
  await import("../src/renderer/features/automation/useBuildStudio.tsx");
const { PersonalBuildStudio } =
  await import("../src/renderer/features/automation/PersonalBuildStudio.tsx");
const { EnvironmentDialogs } =
  await import("../src/renderer/features/automation/EnvironmentDialogs.tsx");
const { initializeDraftStore } = await import("../src/renderer/draftStore.ts");
server.deregister();
hooks.deregister();

const draw = (component, props) =>
  renderToStaticMarkup(createElement(component, props));
const pluginId = "creator-build";
const chainId = "build";
const { descriptor, request, task } = caseTargetFixture();
const plugin = { ...descriptor, id: pluginId };
const collection = { ...request.collection, pluginId, chainId };
const personal = {
  collection: { ...collection, id: "old", title: "个人收藏条目" },
  target: {},
};
const stable = {
  collection: { ...collection, id: "stable", title: "已确认用例" },
  definitions: [],
  target: {},
  stable: { familyId: "family", revision: 1, source: "构建" },
};
const saved = [personal, stable];
const location = { pluginId, chainId, view: "editor", collectionId: "old" };
const entry = (automation) => ({ kind: "automation-entry", automation });

test("Creator ships the shared field editor and snapshot reader without other workspaces or personal panels", () => {
  const graph = [...modules].join("\n");
  assert.match(graph, /BuildStudioPanels\.tsx/);
  assert.match(graph, /CollectionSnapshot\.tsx/);
  assert.doesNotMatch(
    graph,
    /\/(?:manual\/|app\/Workbench|automation\/(?:Workspace\b|Personal\w+|CollectionEditor|CollectionLibrary|SavedRunPreparation|TaskContinuation|LegacyFields|LegacyTarget))/,
  );
  assert.equal(typeof AutomationWorkspace, "function");
});

test("only the Creator build chain with version preparation opens the studio", () => {
  const [chain] = plugin.chains;
  assert.equal(creatorBuildChain([plugin]), chain);
  assert.equal(creatorBuildChain([]), undefined);
  assert.equal(creatorBuildChain([{ ...plugin, id: "pink-build" }]), undefined);
  for (const patch of [
    { id: "connect" },
    { caseTargets: undefined },
    { supportsPrepareCases: undefined },
    { supportsPrepareCases: false },
    { targetQueue: chain.caseTargets },
  ]) {
    assert.equal(
      creatorBuildChain([{ ...plugin, chains: [{ ...chain, ...patch }] }]),
      undefined,
    );
  }
});

test("restoring an old personal editor or task return address preserves data and task version", () => {
  const before = structuredClone(saved);
  const previous = entry(location);
  const restored = restoreCreatorRoute(previous, saved);
  assert.equal(restored.automation.view, "round");
  assert.equal(restored.automation.studioPage, "work");
  assert.notEqual(restored.automation.collectionId, "old");
  const run = {
    kind: "automation-run",
    pluginId,
    id: "running",
    versionItemId: "B",
    back: previous,
  };
  const current = restoreCreatorRoute(run, saved);
  assert.equal(current.back.automation.view, "round");
  assert.equal(current.versionItemId, "B");
  assert.equal(current.id, run.id);
  assert.deepEqual(saved, before);
  for (const back of [
    entry({ ...location, collectionId: "stable" }),
    entry({
      ...location,
      view: "round",
      studioPage: "history",
      historyId: "stable",
    }),
  ]) {
    const page = { ...run, back };
    assert.deepEqual(restoreCreatorRoute(page, saved), page);
  }
  for (const old of [
    { view: "resume" },
    { ...location, pluginId: "pink-build" },
  ])
    assert.deepEqual(restoreCreatorRoute(entry(old), saved), {
      kind: "automation-entry",
    });
});

test("stable library and executor recovery hide personal rows while old records remain readable", () => {
  const record = {
    ...task,
    pluginId,
    chainId,
    collectionId: "old",
    title: "旧任务记录",
  };
  const library = draw(CreatorStudio, {
    parts: {
      shell: { creatorWorkflow: true, page: "library", tab: "edit" },
      studioDirectory: { page: "library" },
      studioLibrary: {
        saved,
        plugin,
        roundDraft: { collection },
        versionRows: [],
        targetDrafts: [],
      },
      collectionDialogs: { modal: "load" },
    },
  });
  assert.match(library, /data-v4="true"/);
  assert.match(library, /稳定用例库/);
  assert.doesNotMatch(library, /载入用例集合|导入集合文件/);
  const recovery = draw(ExecutorRecovery, {
    errors: [],
    tasks: [record],
    saved,
  });
  for (const html of [library, recovery]) {
    assert.match(html, /已确认用例/);
    assert.doesNotMatch(html, /个人收藏条目|个人集合|载入已有集合/);
  }
  const history = draw(RunHistory, {
    pluginId,
    chainId,
    tasks: [record],
    saved,
    historyId: "old",
  });
  for (const html of [history, recovery]) assert.match(html, /旧任务记录/);
  const snapshot = draw(CollectionSnapshot, { collection, definitions: [] });
  assert.match(snapshot, /compress/);
  assert.doesNotMatch(snapshot, /<button|<input/);
});

test("only a compatible Creator can save or replay a verified local report from history", async (t) => {
  const { record } = caseTargetFixture();
  record.plugin.id =
    record.task.pluginId =
    record.preview.pluginId =
    record.request.collection.pluginId =
      pluginId;
  record.task.outcome =
    record.task.groups[0].status =
    record.task.items[0].status =
      "failed";
  const reference = { pluginId, taskId: record.task.id };
  const host = {
    source: "archive",
    archiveReadable: true,
    archiveVerified: true,
    canControl: false,
    issues: [],
  };
  window.qa.taskDetail = async () => ({
    task: record.task,
    record,
    host,
    logs: "",
  });
  const unsubscribe = taskObserver.subscribe(reference, () => {});
  t.after(() => {
    unsubscribe();
    taskObserver.reset();
    delete window.qa.taskDetail;
    delete window.qa.testCatalog;
  });
  await taskObserver.refresh(reference);
  function history(plugins) {
    window.qa.testCatalog = { loaded: true, plugins };
    const html = draw(CreatorBuildWorkspace, {
      reference,
      historical: true,
      saved,
      save: assert.fail,
      navigate: assert.fail,
    });
    assert.match(html, /导出原始记录/);
    return html;
  }
  const writes = /保存为稳定用例|保存失败组|重新测试|重试失败项/;
  assert.doesNotMatch(history([]), writes);
  const incompatible = {
    ...plugin,
    chains: [{ ...plugin.chains[0], supportsPrepareCases: false }],
  };
  assert.doesNotMatch(history([incompatible]), writes);
  const current = {
    ...plugin,
    chains: [{ ...plugin.chains[0], supportsGroupVerification: true }],
  };
  const compatible = history([current]);
  assert.match(compatible, /保存为稳定用例/);
  assert.match(compatible, /保存失败组/);
  assert.match(compatible, /重新测试/);
  assert.match(compatible, /重试失败项/);
  for (const source of ["import", "last-known"]) {
    host.source = source;
    await taskObserver.refresh(reference);
    assert.doesNotMatch(history([current]), writes);
  }
});

test("the isolated PinK collection dialog still loads its own saved selections", () => {
  const pink = {
    ...personal,
    collection: {
      ...collection,
      pluginId: "pink-build",
      title: "PinK 个人集合",
    },
  };
  const html = draw(PersonalDialogs, {
    parts: {
      collectionDialogs: {
        modal: "load",
        plugin: { id: "pink-build" },
        chain: { id: chainId, presets: [] },
      },
      studioLibrary: { saved: [...saved, pink] },
      studioActions: {
        roundDraft: { collection: pink.collection, target: {} },
      },
    },
  });
  assert.match(html, /PinK 个人集合/);
  assert.match(html, /追加到本轮/);
  assert.doesNotMatch(html, /个人收藏条目|已确认用例/);
});

test("a non-build workspace reads only its tasks with no studio, drafts, or Creator UI", async (t) => {
  assert.match(taskModules, /taskObserver\.ts/);
  assert.doesNotMatch(
    taskModules,
    /\/creator\/|BuildStudio|buildStudio|TaskView|draftStore|buildReferences|buildReplay/,
  );
  const other = {
    ...task,
    id: "manual-review",
    pluginId: "review",
    chainId: "check",
    title: "待复核",
  };
  window.qa.listTasks = async () => ({
    tasks: [other, { ...task, pluginId }],
    errors: [],
  });
  t.after(() => {
    delete window.qa.listTasks;
    taskObserver.reset();
  });
  await taskObserver.refreshList();
  function TaskList() {
    const { tasks } = useTaskWorkspace(true, "review");
    return tasks.map((t) => t.title).join(",");
  }
  assert.equal(draw(TaskList), other.title);
  assert.equal(taskObserver.getList().tasks.length, 2);
});

// A fresh, empty in-memory draft store, with no access to a local profile.
async function emptyDraftStore() {
  globalThis.indexedDB = {
    open() {
      const db = {
        transaction() {
          const transaction = {
            objectStore: () => ({
              openCursor() {
                const cursor = {};
                queueMicrotask(() => {
                  cursor.onsuccess();
                  transaction.oncomplete();
                });
                return cursor;
              },
            }),
          };
          return transaction;
        },
      };
      const request = { result: db };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
  };
  try {
    await initializeDraftStore();
  } finally {
    delete globalThis.indexedDB;
  }
}

test("prepared PinK cases use the PinK program and never enter Creator setup or its version queue", async (t) => {
  await emptyDraftStore();
  const keys = [];
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem(key) {
        keys.push(key);
        return null;
      },
    },
  });
  const calls = [];
  window.qa.prepareCases = async (id, request) => {
    calls.push({ id, request });
    return { status: "failed", definitions: [], diagnostics: [] };
  };
  t.after(() => {
    delete globalThis.localStorage;
    delete window.qa.prepareCases;
  });
  const targetDefaults = {
    executable: "/fixture/PinK",
    projectPath: "/fixture/project",
    version: "1.0",
  };
  const chain = {
    ...plugin.chains[0],
    caseTargets: undefined,
    targetDefaults,
    cases: [],
  };
  const pink = { ...plugin, id: "pink-build", name: "PinK", chains: [chain] };
  const props = {
    plugin: pink,
    plugins: [pink],
    chain,
    visible: true,
    round: true,
    collectionId: "pink",
    saved: [],
    page: "work",
    tasks: [],
    tasksLoading: false,
  };
  let parts;
  function Probe(props) {
    parts = useBuildStudio(props);
    return createElement(EnvironmentDialogs, {
      ...parts.environmentDialogs,
      modal: "environment",
    });
  }
  const stream = await renderToReadableStream(createElement(Probe, props));
  const dialog = await new Response(stream).text();
  assert.match(dialog, /PinK 启动环境/);
  assert.equal(parts.studioInspector.envPath, targetDefaults.executable);
  assert.equal(parts.studioInspector.setup, undefined);
  assert.equal(parts.shell.creatorWorkflow, false);
  parts.legacyFields.fetchCases();
  assert.deepEqual(calls, [
    { id: pink.id, request: { chainId, target: targetDefaults } },
  ]);
  const html = draw(PersonalBuildStudio, props);
  assert.match(html, /接入并获取用例/);
  assert.doesNotMatch(html, /Creator|Dashboard|data-v4/);
  const definition = {
    ...request.targetDefinitions[0].definitions[0],
    title: "Web Desktop",
    source: {
      kind: "prepared",
      context: { projectPath: targetDefaults.projectPath },
    },
  };
  const prepared = draw(PersonalBuildStudio, {
    ...props,
    chain: { ...chain, cases: [definition] },
  });
  assert.match(prepared, /data-field-key="compress"/);
  assert.doesNotMatch(prepared, /Creator|Dashboard|data-v4/);
  const withTargets = {
    ...chain,
    caseTargets: task.caseTargets,
    supportsAutomaticBuild: true,
    targetDefaults: { ...targetDefaults, ...request.target },
  };
  draw(Probe, { ...props, chain: withTargets });
  assert.equal(parts.environmentDialogs.versionRows.length, 0);
  assert.equal(parts.shell.dashboardQueue, false);
  assert.equal(parts.studioActions.automaticAvailable, false);
  const staticPink = draw(PersonalBuildStudio, {
    ...props,
    chain: { ...chain, supportsPrepareCases: false },
  });
  assert.doesNotMatch(staticPink, /接入并获取用例|Creator|Dashboard|data-v4/);
  assert.ok(!keys.includes("qa.creator.launch-environment.v1"));

  const creatorChain = { ...withTargets, targetDefaults: request.target };
  draw(Probe, { ...props, chain: creatorChain, plugin, plugins: [plugin] });
  assert.equal(parts.shell.creatorWorkflow, true);
  assert.deepEqual(
    parts.environmentDialogs.versionRows.map((row) => row.id),
    ["A", "B"],
  );
  assert.equal(parts.environmentDialogs.creator, true);
  assert.ok(keys.includes("qa.creator.launch-environment.v1"));
});
