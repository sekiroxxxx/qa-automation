import { test } from "node:test";
import assert from "node:assert/strict";
import {
  detachedOnReplace,
  draftStorageKey,
  loadDraftRows,
  type StoredDraft,
} from "./creatorDraftStorage.js";
import { buildDraftSchema } from "./buildDraft.js";
import { promoteBuildTarget } from "./buildTargets.js";

const root = "build-round:creator-build:build",
  main = root + ":v2";
const key = draftStorageKey(main);
const ref = { itemsKey: "versionItems", itemIdKey: "versionItemId" };
const collection = {
  id: "original",
  pluginId: "creator-build",
  chainId: "build",
  title: "原用例",
  revision: "1",
  cases: [],
  groups: [
    {
      groupId: "g",
      title: "同名组",
      scopeId: "web",
      members: [
        {
          instanceId: "m",
          caseId: "web",
          caseRevision: "r1",
          parameters: { md5: false },
        },
      ],
    },
  ],
};
const stable = {
  snapshot: {
    stable: { familyId: "family", revision: 7, source: "QA" },
    collection,
    target: {},
    definitions: [],
    pluginName: "Creator",
  },
  changes: { single: { collection, excluded: ["g"] } },
};
const direct = {
  target: {
    launchMode: "direct",
    creatorPath: "/creator",
    projectPath: "/project",
    version: "2.4.12",
    replaceAgcServiceConfig: true,
  },
  collection,
  excluded: ["g"],
  stable,
  creatorSettings: {
    defaultTemplate: "gi",
    projectRoot: "/projects",
    replaceAgcServiceConfig: false,
    previewScope: "stable",
  },
};
const saved = (value: unknown): StoredDraft => ({ value, revision: 5 });
const read = (rows: Map<string, StoredDraft>, owner = "now") =>
  loadDraftRows(rows, owner, (k, v) => rows.set(k, v));
test("W2/R7: replacing or clearing a draft preserves unresolved confirmations without restoring control", () => {
  const use = {
    draftId: "original",
    targetItemId: "B",
    bindingRev: 0,
    requestId: "prepare",
    hostId: "host",
    confirmation: {
      pluginId: "creator-build",
      chainId: "build",
      requestId: "start",
      previewId: "preview",
    },
  };
  const before = {
    ...direct,
    inputRev: 8,
    bindingRevisions: { B: 0 },
    preparationUses: [use],
  };
  const next = { ...direct, draftId: "other" };
  const retired = detachedOnReplace(main, before, next);
  assert.equal(retired.length, 1);
  assert.ok(retired[0].releaseId);
  assert.deepEqual(retired[0].confirmation, use.confirmation);
  assert.deepEqual(
    detachedOnReplace(main, before, { ...next, preparationUses: retired }),
    [],
  );
  assert.deepEqual(
    detachedOnReplace(main, { ...before, preparationUses: retired }, null),
    retired,
  );
  const rows = new Map([
    [key, { ...saved(null), detached: retired }],
    [main, saved(before)],
  ]);
  assert.deepEqual(read(rows).current.get(main)?.detached, retired);
  assert.equal(read(rows).current.get(main)?.value, null);
  const existing = read(new Map([[main, saved(before)]])).current.get(
    main,
  )?.value;
  assert.deepEqual(buildDraftSchema.parse(existing).preparationUses, [use]);
});
test("W1/W4: isolate V3 storage and retain an old single target through promotion", () => {
  const rows = new Map([[main, saved(structuredClone(direct))]]);
  const first = read(rows);
  assert.deepEqual([...first.invalid], []);
  const restored = buildDraftSchema.parse(first.current.get(main)?.value);
  assert.equal(restored.draftId, "original");
  assert.equal(restored.target.replaceAgcServiceConfig, undefined);
  assert.equal(restored.creatorSettings?.replaceAgcServiceConfig, false);
  assert.equal(restored.stable?.snapshot.stable.revision, 7);
  assert.deepEqual(restored.excluded, ["g"]);
  const id = restored.singleItem!.targetItemId;
  assert.ok(id);
  const promoted = promoteBuildTarget(restored, ref);
  assert.deepEqual(promoted.stable?.changes[id]?.excluded, ["g"]);
  assert.equal(
    promoted.stable?.changes[id]?.collection.groups?.[0].members[0].parameters
      .md5,
    false,
  );
  assert.notEqual(main, key);
  assert.deepEqual(rows.get(main), saved(direct));
  assert.deepEqual(rows.get(key)?.source, { key: main, revision: 5 });
  rows.set(main, saved({}));
  assert.deepEqual(read(rows).current.get(main)?.value, restored);
  rows.set(key, saved(null));
  rows.set(main, saved(direct));
  assert.equal(read(rows).current.get(main)?.value, null);
});
test("C4: retain an unconsumed same-window grant only on normal reload", () => {
  const rows = new Map([[key, { ...saved(direct), owner: "now" }]]);
  assert.deepEqual(read(rows).current.get(main)?.value, direct);
  const fresh = buildDraftSchema.parse(
    read(rows, "restarted").current.get(main)?.value,
  );
  assert.equal(fresh.target.replaceAgcServiceConfig, undefined);
  assert.equal(fresh.creatorSettings?.replaceAgcServiceConfig, false);
  assert.equal(
    draftStorageKey("build-round:pink-build:build"),
    "build-round:pink-build:build",
  );
});
test("W3: import the previous main queue and the active legacy retry separately", () => {
  const queue = {
    defaultTemplate: "gi",
    projectRoot: "/example",
    dashboardPath: "/dash",
    versionItems: [
      {
        launchMode: "dashboard",
        dashboardPath: "/dash",
        creatorPath: "/editor",
        version: "3.8.8",
        versionItemId: "B",
        projectPath: "/B",
        creationReceiptId: "receipt",
      },
    ],
  };
  const old = saved({
    activeRoundKey: "retry:t",
    rounds: {
      "/dash": { ...queue, id: "main" },
      "retry:t": { ...queue, id: "one" },
    },
  });
  const rows = new Map([[root + ":automatic", old]]);
  const first = read(rows);
  const prior = buildDraftSchema.parse(first.current.get(main)?.value);
  assert.equal(prior.collection.id, "main");
  const retry = buildDraftSchema.parse(
    first.current.get(main + ":creator-retry-one")?.value,
  );
  assert.equal(retry.creatorSettings?.retry, true);
  assert.equal(retry.draftId, "one");
  assert.equal(
    (retry.target.versionItems as { creationReceiptId: string }[])[0]
      .creationReceiptId,
    "receipt",
  );
  assert.equal(read(rows).current.size, 2);
  assert.equal(rows.size, 3);
});
test("W4: malformed or duplicate targets block fallback and never overwrite originals", () => {
  const row = { versionItemId: "same" };
  for (const value of [
    42,
    { ...direct, target: { versionItems: [row, row] } },
  ]) {
    const rows = new Map([
      [main, saved(value)],
      [root, saved(direct)],
    ]);
    const { current, invalid } = read(rows);
    assert(!current.has(main));
    assert(invalid.has(main));
    assert.equal(rows.size, 2);
    assert.equal(rows.get(main)?.value, value);
  }
});
test("W4: failed migration does not publish an in-memory success, retry is idempotent", () => {
  const rows = new Map([[main, saved(direct)]]);
  assert.throws(
    () =>
      loadDraftRows(rows, "now", () => {
        throw new Error("storage failure");
      }),
    /storage failure/,
  );
  assert.equal(rows.size, 1);
  const a = read(rows),
    b = read(rows);
  assert.deepEqual(a.current, b.current);
  assert.equal(rows.size, 2);
});

test("V4 validates slot ownership on reload and never silently widens a damaged selection", () => {
  const choice = { source: "config", checked: false, binding: stable };
  const draft = {
    ...direct,
    creatorSettings: {
      ...direct.creatorSettings,
      previewScope: "selected-groups",
    },
    stable: undefined,
    choices: { single: choice },
  };
  const valid = read(new Map([[key, saved(draft)]]));
  const current = buildDraftSchema.parse(valid.current.get(main)?.value);
  assert.equal(current.choices?.single.checked, false);
  assert.equal(current.choices?.single.binding?.snapshot.stable.revision, 7);
  assert.deepEqual(current.choices?.single.binding?.changes.single.excluded, [
    "g",
  ]);
  assert.equal(current.target.replaceAgcServiceConfig, undefined);
  for (const value of [
    { ...draft, choices: {} },
    { ...draft, choices: { wrong: choice } },
    {
      ...draft,
      choices: {
        single: {
          ...choice,
          binding: { ...stable, changes: { other: stable.changes.single } },
        },
      },
    },
    { ...draft, stable },
    {
      ...draft,
      creatorSettings: {
        ...draft.creatorSettings,
        previewScope: "all-platforms",
      },
    },
  ]) {
    const rows = new Map([
      [key, saved(value)],
      [main, saved(direct)],
    ]);
    const check = read(rows);
    assert.ok(check.invalid.has(main));
    assert.ok(!check.current.has(main));
    assert.equal(rows.get(key)?.value, value);
  }
});
