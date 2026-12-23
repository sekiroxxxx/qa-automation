import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { caseTargetFixture } from "../../contracts/automation/tests/fixtures/case-targets.mjs";
import { hooks } from "./renderer-test-source.mjs";

globalThis.window = { qa: {}, addEventListener() {} };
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
await import("../src/renderer/App.tsx");
const { restoreCreatorRoute } =
  await import("../src/renderer/features/creator/CreatorApp.tsx");
trace.deregister();
const { creatorBuildChain } =
  await import("../src/renderer/features/automation/useWorkspace.tsx");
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
