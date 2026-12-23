import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { collectionMembers, requestSchema } from "@qa/automation-contracts";
import {
  chainRevision,
  definitionFor,
  preparePreview,
} from "../../plugins/creator-build/plugin/cases.mjs";
import { hooks } from "./renderer-test-source.mjs";

const {
  copyStableCase,
  saveStableCase,
  selectStableCase,
  sourceRows,
  stableBindingSchema,
  stableRevisions,
  withoutStableFamily,
} = await import("../src/domain/automation/stableCases.ts");
const { savedCollectionSchema } =
  await import("../src/domain/automation/collections.ts");
const { StateStore } = await import("../src/main/store.ts");
hooks.deregister();

test("static libraries use the caller's catalog, never an imported scope or a product whitelist", () => {
  const identity = {
    pluginId: "sample-fields",
    chainId: "inspect",
    revision: "1",
  };
  const field = {
    id: "field.debug",
    title: "调试",
    revision: "r2",
    summary: "",
    parameters: { properties: { value: { type: "boolean" } } },
    defaults: {},
    steps: [],
  };
  const scope = { ...identity, staticCases: [field] };
  const source = {
    scope,
    source: "静态目录",
    target: { version: "2.0" },
    collection: {
      ...identity,
      id: "same",
      title: "同名",
      cases: [
        { instanceId: "debug", caseId: field.id, parameters: { value: false } },
      ],
    },
  };
  const save = (input) =>
    saveStableCase(input, new Set(["debug"]), "同名", "检查器");
  const item = save(source);
  assert.equal(sourceRows(source, "检查器")[0].title, "检查器 2.0");
  assert.equal(item.collection.cases[0].caseRevision, field.revision);
  const forged = {
    ...item,
    scope,
    collection: { ...item.collection, staticCases: [field] },
  };
  assert.throws(() =>
    save({ ...source, scope: undefined, collection: forged.collection }),
  );
  const file = savedCollectionSchema.parse(forged);
  file.definitions[0].title = "文件自带目录";
  const copy = (destination) =>
    copyStableCase(file, destination, [item], "检查器", "文件导入");
  assert.throws(() => copy(identity), /目录/);
  assert.throws(() => copy({ ...scope, pluginId: "other-fields" }), /业务/);
  assert.throws(() => copy({ ...scope, chainId: "other" }), /业务/);
  assert.throws(() => copy({ ...scope, staticCases: [] }), /修订/);
  const imported = copy(scope);
  assert.equal(imported.definitions[0].title, field.title);
  assert.equal(imported.collection.cases[0].parameters.value, false);
});

// Compile outside either product's build directory. No app, project or user state.
async function pinkCatalog(root) {
  const plugin = join(import.meta.dirname, "../../plugins/pink-build");
  for (const name of [
    "package.json",
    "qa-plugin.json",
    "builtin-cases/schema.json",
    "builtin-cases/presentation.json",
  ])
    await cp(join(plugin, name), join(root, name));
  await symlink(
    join(plugin, "node_modules"),
    join(root, "node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  );
  execFileSync(process.execPath, [
    join(import.meta.dirname, "../node_modules/typescript/bin/tsc"),
    "--project",
    plugin,
    "--noCheck",
    "--outDir",
    join(root, "dist"),
  ]);
  const { createPlugin } = await import(
    pathToFileURL(join(root, "dist/plugin/index.js"))
  );
  const instance = await createPlugin({
    nodePath: process.execPath,
    dataDirectory: root,
    outputDirectory: root,
  });
  const { id, chains } = await instance.describe();
  const chain = chains.find((c) => c.id === "build");
  return {
    pluginId: id,
    chainId: chain.id,
    revision: chain.revision,
    staticCases: chain.cases,
  };
}

test("real PinK fields and Creator snapshots survive an independent library round trip", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "qa-stable-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pink = await pinkCatalog(root);
  const creator = {
    pluginId: "creator-build",
    chainId: "build",
    revision: chainRevision,
  };
  const definition = definitionFor(
    {
      platform: { categoryId: "native", platformId: "web-desktop" },
      title: "Web Desktop",
      steps: [],
      editableFields: [{ id: "md5", label: "MD5", control: "toggle" }],
    },
    { creatorVersion: "3.8.7", projectPath: "/private-project" },
  );
  const common = { id: "round", title: "同名", cases: [] };
  const fields = ["debug", "md5Cache"].map((name, i) => ({
    instanceId: name,
    caseId: "field." + name,
    parameters: { value: !!i },
  }));
  const group = { groupId: "same-group", title: "同名组" };
  const pinkSource = {
    scope: pink,
    source: "目录",
    target: { version: "test", executable: "/private-app" },
    collection: {
      ...common,
      pluginId: pink.pluginId,
      chainId: pink.chainId,
      revision: pink.revision,
      groups: [{ ...group, members: fields }],
    },
  };
  const creatorSource = {
    scope: creator,
    source: "取例",
    target: { version: "3.8.7" },
    definitions: [definition],
    collection: {
      ...common,
      ...creator,
      groups: [
        {
          ...group,
          scopeId: "web-desktop",
          members: [
            {
              instanceId: "debug",
              caseId: definition.id,
              caseRevision: definition.revision,
              parameters: { md5: false },
            },
          ],
        },
      ],
    },
  };
  const save = (source, previous) =>
    saveStableCase(
      source,
      new Set([group.groupId]),
      "同名",
      source.collection.pluginId,
      previous,
    );
  const a = save(creatorSource),
    b = save(pinkSource);
  b.collection.id = a.collection.id;
  b.stable.familyId = a.stable.familyId;
  assert.equal(
    stableBindingSchema.safeParse({ snapshot: b, changes: {} }).success,
    false,
  );
  assert.throws(() => save(pinkSource, a));
  assert.throws(() => save(creatorSource, b));
  assert.throws(() => save({ ...pinkSource, scope: undefined }), /业务/);
  assert.throws(() =>
    save({
      ...creatorSource,
      scope: { ...creator, staticCases: [definition] },
    }),
  );
  const missingRevision = structuredClone(creatorSource);
  delete missingRevision.collection.groups[0].members[0].caseRevision;
  assert.throws(() => save(missingRevision), /修订/);
  assert.equal(fields[0].caseRevision, undefined);
  const store = new StateStore(root);
  const state = await store.read();
  const entries = [a, b];
  for (const [source, first, other] of [
    [creatorSource, a, b],
    [pinkSource, b, a],
  ]) {
    const { scope } = source;
    const next = save({ ...source, base: first }, first);
    assert.equal(next.stable.revision, 2);
    assert.equal(next.stable.parentRevision, 1);
    assert.equal(next.stable.familyId, first.stable.familyId);
    assert.notEqual(next.collection.id, first.collection.id);
    const imported = savedCollectionSchema.parse(
      JSON.parse(JSON.stringify(next)),
    );
    const copy = copyStableCase(
      imported,
      scope,
      entries,
      first.pluginName,
      "文件导入",
    );
    assert.equal(copy.stable.revision, 1);
    assert.notEqual(copy.stable.familyId, first.stable.familyId);
    assert.notEqual(copy.collection.id, next.collection.id);
    assert.notEqual(
      copy.collection.groups[0].groupId,
      next.collection.groups[0].groupId,
    );
    assert.equal(copy.stable.groupSources[0].stable.revision, 2);
    assert.deepEqual(copy.stable.versions, first.stable.versions);
    assert.equal(copy.collection.title, "同名 · 副本 1");
    assert.throws(() =>
      copyStableCase(other, scope, entries, first.pluginName, "文件导入"),
    );
    const stale = { ...scope, revision: "different" };
    assert.throws(() => save({ ...source, scope: stale }, first), /修订/);
    const old = structuredClone(first);
    old.collection.revision = stale.revision;
    assert.throws(() => save(source, old), /修订/);
    assert.throws(
      () =>
        copyStableCase(imported, stale, entries, first.pluginName, "文件导入"),
      /修订/,
    );
    assert.throws(() => selectStableCase(first, stale), /修订/);
    assert.throws(() => selectStableCase(other, scope));
    const bad = structuredClone(imported);
    bad.collection.groups[0].members[0].caseRevision = "wrong";
    assert.throws(() => selectStableCase(bad, scope), /修订/);
    const edit = selectStableCase(copy, scope);
    edit.collection.groups[0].members[0].parameters = {};
    assert.deepEqual(
      collectionMembers(copy.collection)[0].parameters,
      collectionMembers(first.collection)[0].parameters,
    );
    assert.equal(first.stable.revision, 1);
    entries.push(next, copy);
  }
  await store.save(
    { ...state, automationCollections: entries },
    state.revision,
  );
  const restored = await new StateStore(root).read();
  const saved = restored.automationCollections;
  assert.deepEqual(saved, JSON.parse(JSON.stringify(entries)));
  assert.doesNotMatch(JSON.stringify(saved), /private-app|private-project/);
  const [original, staticEntry] = saved;
  const keep = withoutStableFamily(saved, original);
  assert.equal(stableRevisions(keep, undefined, creator).length, 1);
  assert.equal(stableRevisions(keep, undefined, pink).length, 3);
  assert.ok(keep.includes(staticEntry));
  const remaining = withoutStableFamily(keep, staticEntry);
  assert.equal(remaining.length, 2);
  const [dynamicCopy] = stableRevisions(remaining, undefined, creator);
  const [staticCopy] = stableRevisions(remaining, undefined, pink);
  assert.equal(dynamicCopy.stable.revision, 1);
  assert.equal(staticCopy.stable.revision, 1);
  await store.save(
    { ...restored, automationCollections: remaining },
    restored.revision,
  );
  assert.deepEqual((await store.read()).automationCollections, remaining);

  const request = (item, scope) => {
    const { collection, definitions } = selectStableCase(item, scope);
    return requestSchema.parse({
      collection,
      definitions,
      target: {},
      title: "同名",
      chainId: scope.chainId,
      requestId: "test",
    });
  };
  const dynamic = request(dynamicCopy, creator);
  const result = preparePreview(
    dynamic,
    { version: "3.8.7", platformIds: [] },
    () => () => assert.fail("no dispatch"),
  );
  assert.equal(result.preview.canStart, true, result.preview.reason);
  assert.equal(result.groups[0].selection.steps[0].target, false);
  const tampered = structuredClone(dynamic);
  tampered.definitions[0].title = "changed";
  assert.equal(
    preparePreview(tampered, { version: "3.8.7", platformIds: [] }).preview
      .canStart,
    false,
  );

  staticCopy.definitions[0].title = "untrusted";
  const pinned = request(staticCopy, pink);
  assert.notEqual(pinned.definitions[0].title, "untrusted");
  assert.deepEqual(
    collectionMembers(pinned.collection).map((m) => m.parameters.value),
    [false, true],
  );
  const { compileExecutionGroups } = await import(
    pathToFileURL(join(root, "dist/plugin/execution-groups.js"))
  );
  const catalog = JSON.parse(
    await readFile(join(root, "builtin-cases/schema.json"), "utf8"),
  );
  const compiled = compileExecutionGroups(
    pinned,
    ["web-desktop"],
    new Map(pink.staticCases.map((d) => [d.id, d])),
    catalog.targets,
    "build",
  );
  assert.equal(compiled.memberReasons.size, 0);
  assert.equal(compiled.cases.length, 1);
  assert.ok(
    compiled.cases[0].steps.some(
      (s) => s.op === "set" && s.field === "debug" && s.value === false,
    ),
  );
  const flat = saveStableCase(
    {
      ...pinkSource,
      collection: {
        ...pinkSource.collection,
        groups: undefined,
        cases: fields,
      },
    },
    new Set(fields.map((m) => m.instanceId)),
    "原始字段",
    "PinK",
  );
  assert.equal(flat.collection.groups, undefined);
  assert.equal(request(flat, pink).collection.cases.length, 2);
});
