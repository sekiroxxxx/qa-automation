import assert from "node:assert/strict";
import { test } from "node:test";
import {
  requestSchema,
  type CaseDefinition,
  type Collection,
} from "@qa/automation-contracts";
import { savedCollectionSchema } from "./collections.js";
import {
  latestStableCases,
  saveStableCase,
  stableBindingSchema,
  stablePreview,
  stableRevisions,
  stableVersion,
  stableSelection,
  withoutStableFamily,
  type CaseSource,
} from "./stableCases.js";

const definition: CaseDefinition = {
  id: "web",
  title: "Web",
  revision: "d1",
  summary: "",
  defaults: {},
  parameters: { properties: { md5: { type: "boolean" } } },
  steps: [],
  groupScopes: [{ id: "web", title: "Web" }],
  source: {
    kind: "prepared",
    context: {
      platform: { categoryId: "native", platformId: "web" },
      creatorVersion: "3.8.7",
      projectPath: "/old",
    },
  },
};
const descriptor = { itemsKey: "versionItems", itemIdKey: "versionItemId" };
const a = {
  version: "3.8.7",
  creatorPath: "/Creator",
  versionItemId: "A",
  projectPath: "/A",
  agcServiceConfigPath: "/material",
  replaceAgcServiceConfig: true,
};
const b = {
  version: "3.8.8",
  creatorPath: "/CreatorNext",
  versionItemId: "B",
  projectPath: "/B",
};
const groups = [false, true].map((md5, i) => ({
  groupId: "g" + i,
  title: "同名组",
  scopeId: "web",
  members: [
    {
      instanceId: "m" + i,
      caseId: "web",
      caseRevision: "d1",
      parameters: { md5 },
    },
  ],
}));
const collection: Collection = {
  id: "round",
  title: "测试",
  chainId: "build",
  pluginId: "creator-build",
  revision: "r1",
  cases: [],
  groups,
};
const input: CaseSource = {
  source: "运行报告",
  taskId: "t1",
  collection,
  target: a,
  definitions: [definition],
};
const saved = () =>
  saveStableCase(input, new Set(["g1", "g0"]), "回归", "Creator");
test("stable revisions and family removal are scoped to Creator build, including replay snapshots", () => {
  const first = saved();
  const latest = saveStableCase(
    input,
    new Set(["g0"]),
    "回归",
    "Creator",
    first,
  );
  const other = saved();
  const foreign = [
    { ...first, collection: { ...first.collection, pluginId: "pink-build" } },
    { ...first, collection: { ...first.collection, chainId: "connect" } },
    { ...first, stable: undefined },
  ];
  const library = [...foreign, first, other, latest];
  const revisions = stableRevisions(library, first);
  assert.deepEqual(revisions, [latest, first, other]);
  assert.deepEqual(latestStableCases(revisions), [latest, other]);
  const kept = withoutStableFamily(library, first);
  assert.deepEqual(stableRevisions(kept, latest), [latest, other]);
  assert.deepEqual(kept, [...foreign, other]);
  assert.deepEqual(library, [...foreign, first, other, latest]);
});

test("a matching family ID cannot join revisions across plugins or chains", () => {
  const first = saved();
  const pink = {
    ...first,
    collection: { ...first.collection, pluginId: "pink-build" },
    stable: { ...first.stable, revision: 9 },
  };
  const connect = {
    ...pink,
    collection: { ...first.collection, chainId: "connect" },
  };
  assert.deepEqual(latestStableCases([pink, first, connect]), [
    pink,
    first,
    connect,
  ]);
  for (const foreign of [pink, connect]) {
    const ids = new Set(["g0"]);
    assert.throws(() => saveStableCase(input, ids, "回归", "Creator", foreign));
    const source = { ...input, base: foreign };
    assert.throws(() => saveStableCase(source, ids, "回归", "Creator", first));
  }
});

test("portable snapshots retain order, explicit false and source without project, grants or installations", () => {
  const snapshot = savedCollectionSchema.parse(
    JSON.parse(JSON.stringify(saved())),
  );
  assert.equal(snapshot.stable?.taskId, "t1");
  assert.equal(snapshot.stable?.revision, 1);
  assert.deepEqual(snapshot.target, {});
  assert.deepEqual(
    snapshot.collection.groups?.map((g) => g.members[0].parameters.md5),
    [false, true],
  );
  assert.doesNotMatch(
    JSON.stringify(snapshot),
    /\/old|\/Creator|\/material|replaceAgc|\/A/,
  );
  assert.equal(snapshot.collection.groups?.[0].targetItemId, undefined);
  const first = saved(),
    next = saveStableCase(input, new Set(["g0"]), "回归", "Creator", first);
  assert.equal(next.stable.familyId, first.stable.familyId);
  assert.notEqual(next.collection.id, first.collection.id);
  assert.equal(next.stable.revision, 2);
  assert.equal(first.collection.groups?.length, 2);
});
test("cross-version save turns two assigned groups into two portable groups per target", () => {
  const target = { versionItems: [a, b] };
  const original = requestSchema.parse({
    requestId: "original",
    chainId: "build",
    title: "原分配",
    target,
    collection: {
      ...collection,
      groups: groups.map((group, i) => ({
        ...group,
        targetItemId: target.versionItems[i].versionItemId,
      })),
    },
    targetDefinitions: target.versionItems.map(({ versionItemId }) => ({
      targetItemId: versionItemId,
      definitions: [definition],
    })),
  });
  const snapshot = saveStableCase(
    { ...original, descriptor, source: "报告" },
    new Set(["g0", "g1"]),
    "两版回归",
    "Creator",
  );
  const expanded = stablePreview({ snapshot, changes: {} }, target, descriptor);
  const assignments = (c: Collection) =>
    c.groups!.map((g) => [
      g.targetItemId,
      g.title,
      g.members[0].parameters.md5,
    ]);
  assert.deepEqual(assignments(original.collection), [
    ["A", "同名组", false],
    ["B", "同名组", true],
  ]);
  assert.deepEqual(assignments(expanded.collection), [
    ["A", "同名组", false],
    ["A", "同名组", true],
    ["B", "同名组", false],
    ["B", "同名组", true],
  ]);
  assert.equal(expanded.originalGroups.size, 4);
  assert.equal(new Set(expanded.originalGroups.values()).size, 2);
});

test("one binding, distinct targets, isolated edits and exact return links after reorder", () => {
  const source = saved(),
    binding = stableBindingSchema.parse({ snapshot: source, changes: {} });
  const local = structuredClone(stableVersion(binding, "B"));
  const id = local.collection.groups![0].groupId;
  local.excluded.push(id);
  binding.changes.B = local;
  assert.equal(stableSelection(binding, "A").groups.length, 2);
  const target = { versionItems: [b, a] };
  const p = stablePreview(binding, target, descriptor);
  const plan = requestSchema.parse({
    target,
    requestId: "plan",
    title: "复用",
    chainId: "build",
    collection: p.collection,
    targetDefinitions: p.targetDefinitions,
  });
  assert.deepEqual(
    plan.collection.groups?.map((g) => g.targetItemId),
    ["B", "A", "A"],
  );
  assert.deepEqual(
    plan.collection.groups?.map((g) => g.members[0].parameters.md5),
    [true, false, true],
  );
  assert.equal(p.originalGroups.get(plan.collection.groups![1].groupId), id);
  assert.equal(new Set(plan.collection.groups?.map((g) => g.groupId)).size, 3);
  assert.equal(
    new Set(plan.collection.groups?.map((g) => g.members[0].instanceId)).size,
    3,
  );
  assert.deepEqual(plan.target, target);
  assert.equal(plan.targetDefinitions?.length, 2);
  const one = stablePreview(binding, b);
  assert.equal(one.targetDefinitions, undefined);
  assert.equal(one.definitions?.[0].revision, "d1");
  assert.equal(one.collection.groups?.length, 2);
  assert.throws(
    () =>
      stablePreview(
        binding,
        { versionItems: [{ ...b, projectPath: "" }] },
        descriptor,
      ),
    /工程/,
  );
});
test("reject incomplete snapshots, incompatible revisions and legacy local configuration paths", () => {
  const ids = new Set(["g0", "g1"]);
  assert.throws(
    () => saveStableCase({ ...input, definitions: [] }, ids, "x", "Creator"),
    /定义/,
  );
  const fixture = structuredClone(collection);
  fixture.groups![0].members[0].parameters[
    "packages.huawei-agc.serviceConfigPath"
  ] = "/local";
  assert.throws(
    () =>
      saveStableCase({ ...input, collection: fixture }, ids, "x", "Creator"),
    /AGC/,
  );
  const multi = structuredClone(collection);
  multi.groups![0].targetItemId = "A";
  multi.groups![1].targetItemId = "B";
  multi.groups![1].members[0].caseRevision = "d2";
  const source = {
    ...input,
    collection: multi,
    descriptor,
    target: { versionItems: [a, b] },
    targetDefinitions: [
      { targetItemId: "A", definitions: [definition] },
      { targetItemId: "B", definitions: [{ ...definition, revision: "d2" }] },
    ],
  };
  assert.throws(
    () => saveStableCase(source, ids, "x", "Creator"),
    /不同的字段修订/,
  );
  const failed = saveStableCase(source, new Set(["g1"]), "问题回归", "Creator");
  assert.equal(failed.definitions[0].revision, "d2");
  assert.equal(failed.collection.groups![0].targetItemId, undefined);
});
