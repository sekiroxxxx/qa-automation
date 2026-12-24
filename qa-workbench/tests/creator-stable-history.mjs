import { registerHooks } from "node:module";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { caseTargetFixture } from "../../contracts/automation/tests/fixtures/case-targets.mjs";
import { hooks } from "./renderer-test-source.mjs";

globalThis.window = { qa: {}, addEventListener() {} };
const personalImports = [];
const trace = registerHooks({
  load(url, context, next) {
    if (url.includes("/src/renderer/")) personalImports.push(url);
    return next(url, context);
  },
});
await import("../src/renderer/features/automation/PersonalBuildStudio.tsx");
trace.deregister();
test("the personal panel can load history without loading the Creator workspace or editor", () => {
  const graph = personalImports.join("\n");
  assert.match(graph, /automation\/RunHistory\.tsx/);
  assert.doesNotMatch(
    graph,
    /\/creator\/|\/automation\/(?:Creator|BuildStudio\.tsx|useBuildStudio\.tsx)/,
  );
});

const { RunHistory } =
  await import("../src/renderer/features/automation/RunHistory.tsx");
const { reportSource } =
  await import("../src/renderer/features/automation/stableSources.ts");
hooks.deregister();

const { request, task } = caseTargetFixture();
const creator = { pluginId: "creator-build", chainId: "build" };
const pink = { pluginId: "pink-build", chainId: "build" };
const connect = { ...creator, chainId: "connect" };
const stable = { familyId: "family", revision: 2, source: "构建" };
const entry = (scope) => ({
  collection: { ...request.collection, ...scope, id: "same", title: "回归" },
  stable,
  definitions: [],
  target: {},
});
const local = entry(creator);
const foreign = [entry(pink), entry(connect)];
const history = (scope, saved, tasks = [], tasksLoading = false) =>
  renderToStaticMarkup(
    createElement(RunHistory, {
      ...scope,
      saved,
      tasks,
      historyId: "same",
      tasksLoading,
    }),
  );

test("empty history does not wait for another business's stable revision", () => {
  const other = {
    ...task,
    ...creator,
    collectionId: "same",
    title: "外部记录",
  };
  for (const scope of [pink, connect]) {
    const empty = history(scope, [local], [other]);
    assert.match(empty, /当前范围还没有运行记录/);
    const own = { ...other, ...scope, title: "本业务记录" };
    const records = history(scope, [local], [other, own]);
    assert.match(records, /本业务记录/);
    assert.doesNotMatch(records, /外部记录/);
  }
  assert.match(
    history(creator, foreign, [{ ...task, ...creator }]),
    /还没有运行记录/,
  );
  assert.match(history(creator, [local]), /还没有运行记录/);
  assert.match(history(creator, [local], [], true), /正在读取/);
  assert.match(
    history(creator, [local], [{ ...task, ...creator }]),
    /正在读取/,
  );
});

test("a Creator report selects only its exact saved revision even when foreign IDs come first", () => {
  const detail = {
    task: { ...task, ...creator },
    record: {
      request: {
        ...request,
        collection: { ...request.collection, ...creator },
      },
    },
    host: {
      origin: {
        ...creator,
        requestId: task.requestId,
        taskId: task.id,
        targets: [
          { targetItemId: "A", stable: { ...stable, collectionId: "same" } },
        ],
      },
    },
  };
  const unrelated = [
    ...foreign,
    { ...local, stable: { ...stable, familyId: "another" } },
    { ...local, stable: { ...stable, revision: 3 } },
  ];
  assert.equal(reportSource(detail, "A", [...unrelated, local]).base, local);
  assert.equal(reportSource(detail, "A", unrelated).base, undefined);
  assert.equal(reportSource(detail, "B", [local]).base, undefined);
  for (const scope of [pink, connect]) {
    const mismatch = structuredClone(detail);
    Object.assign(mismatch.record.request.collection, scope);
    assert.equal(reportSource(mismatch, "A", [local]), undefined);
    const foreignOrigin = structuredClone(detail);
    Object.assign(foreignOrigin.host.origin, scope);
    assert.equal(reportSource(foreignOrigin, "A", [local]), undefined);
  }
  const legacy = structuredClone(detail);
  legacy.host.origin.stable = stable;
  delete legacy.host.origin.targets;
  const original = { ...local, collection: detail.record.request.collection };
  assert.equal(reportSource(legacy, "A", [original]).base, original);
});
