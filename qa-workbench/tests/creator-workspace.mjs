import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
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
const historyImports = [];
const traceHistory = registerHooks({
  load(url, context, next) {
    if (url.includes("/src/renderer/")) historyImports.push(url);
    return next(url, context);
  },
});
const { RunHistory } =
  await import("../src/renderer/features/automation/RunHistory.tsx");
traceHistory.deregister();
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
for (const url of historyImports) modules.add(url);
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
const { reportSource } =
  await import("../src/renderer/features/automation/stableSources.ts");
const { CollectionSnapshot } =
  await import("../src/renderer/features/automation/CollectionSnapshot.tsx");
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
});

test("RunHistory loads without pulling in the Creator workspace or editor", () => {
  const graph = historyImports.join("\n");
  assert.match(graph, /automation\/RunHistory\.tsx/);
  assert.doesNotMatch(
    graph,
    /\/creator\/|\/automation\/(?:Creator|BuildStudio\.tsx|useBuildStudio\.tsx)/,
  );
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

test("a Creator report selects only its exact saved revision even when foreign IDs come first", () => {
  const creatorScope = { pluginId: "creator-build", chainId: "build" };
  const pinkScope = { pluginId: "pink-build", chainId: "build" };
  const connectScope = { ...creatorScope, chainId: "connect" };
  const rev = { familyId: "family", revision: 2, source: "构建" };
  const entryFor = (scope) => ({
    collection: { ...request.collection, ...scope, id: "same", title: "回归" },
    stable: rev,
    definitions: [],
    target: {},
  });
  const local = entryFor(creatorScope);
  const foreign = [entryFor(pinkScope), entryFor(connectScope)];
  const detail = {
    task: { ...task, ...creatorScope },
    record: {
      request: {
        ...request,
        collection: { ...request.collection, ...creatorScope },
      },
    },
    host: {
      origin: {
        ...creatorScope,
        requestId: task.requestId,
        taskId: task.id,
        targets: [
          { targetItemId: "A", stable: { ...rev, collectionId: "same" } },
        ],
      },
    },
  };
  const unrelated = [
    ...foreign,
    { ...local, stable: { ...rev, familyId: "another" } },
    { ...local, stable: { ...rev, revision: 3 } },
  ];
  assert.equal(reportSource(detail, "A", [...unrelated, local]).base, local);
  assert.equal(reportSource(detail, "A", unrelated).base, undefined);
  assert.equal(reportSource(detail, "B", [local]).base, undefined);
  for (const scope of [pinkScope, connectScope]) {
    const mismatch = structuredClone(detail);
    Object.assign(mismatch.record.request.collection, scope);
    assert.equal(reportSource(mismatch, "A", [local]), undefined);
    const foreignOrigin = structuredClone(detail);
    Object.assign(foreignOrigin.host.origin, scope);
    assert.equal(reportSource(foreignOrigin, "A", [local]), undefined);
  }
  const legacy = structuredClone(detail);
  legacy.host.origin.stable = rev;
  delete legacy.host.origin.targets;
  const original = { ...local, collection: detail.record.request.collection };
  assert.equal(reportSource(legacy, "A", [original]).base, original);
});

test("stable library, recovery and history hide personal and foreign rows while snapshot stays read-only", () => {
  const record = {
    ...task,
    pluginId,
    chainId,
    collectionId: "old",
    title: "旧任务记录",
  };
  const library = draw(CreatorStudio, {
    parts: {
      shell: { creatorWorkflow: true, page: "library", tab: "edit", draft: {} },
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
  const foreignOther = {
    ...task,
    pluginId,
    chainId,
    collectionId: "same",
    title: "外部记录",
  };
  const foreignSaved = [
    {
      ...stable,
      collection: {
        ...collection,
        pluginId: "pink-build",
        chainId: "build",
        id: "same",
      },
    },
    {
      ...stable,
      collection: { ...collection, pluginId, chainId: "connect", id: "same" },
    },
  ];
  const localStable = { ...stable, collection: { ...collection, id: "same" } };
  for (const scope of [
    { pluginId: "pink-build", chainId: "build" },
    { pluginId, chainId: "connect" },
  ]) {
    const emptyScoped = draw(RunHistory, {
      ...scope,
      saved: [localStable],
      tasks: [foreignOther],
      historyId: "same",
      tasksLoading: false,
    });
    assert.match(emptyScoped, /当前范围还没有运行记录/);
    assert.doesNotMatch(emptyScoped, /正在读取/);
    const own = { ...foreignOther, ...scope, title: "本业务记录" };
    const scopedHistory = draw(RunHistory, {
      ...scope,
      saved: [localStable],
      tasks: [foreignOther, own],
      historyId: "same",
      tasksLoading: false,
    });
    assert.match(scopedHistory, /本业务记录/);
    assert.doesNotMatch(scopedHistory, /外部记录/);
  }
  const foreignOnlyCreator = draw(RunHistory, {
    pluginId,
    chainId,
    saved: foreignSaved,
    tasks: [{ ...task, pluginId, chainId }],
    historyId: "same",
    tasksLoading: false,
  });
  assert.match(foreignOnlyCreator, /还没有运行记录/);
  assert.doesNotMatch(foreignOnlyCreator, /正在读取/);
  assert.match(
    draw(RunHistory, {
      pluginId,
      chainId,
      saved: [localStable],
      tasks: [],
      historyId: "same",
      tasksLoading: true,
    }),
    /正在读取/,
  );
  assert.match(
    draw(RunHistory, {
      pluginId,
      chainId,
      saved: [localStable],
      tasks: [{ ...task, pluginId, chainId }],
      historyId: "same",
      tasksLoading: false,
    }),
    /正在读取/,
  );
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
