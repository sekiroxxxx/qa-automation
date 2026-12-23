import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { recordSchema } from "@qa/automation-contracts";
import { savedCollectionSchema } from "../../domain/automation/collections.js";
import { emptyState, validateState } from "../../shared/model.js";
import {
  StateStore,
  serializeState,
  checkedState,
  backupSchema,
  personalBackup,
} from "../store.js";
import { PluginHost } from "./index.js";
import { confirmedScope } from "./result-accounting.js";
import { assertStableRoundTrip } from "./stable-round-trip.js";

const { startRecoveryFixture, reportFixture, discoveryReuseFixture } =
  await import(
    new URL(
      "../../../../contracts/automation/tests/fixtures/coordination.mjs",
      import.meta.url,
    ).href
  );

async function isolated(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "qa-contract-compat-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return {
    nodePath: process.execPath,
    pluginsDirectory: join(root, "no-plugins"),
    dataDirectory: join(root, "data"),
    outputDirectory: join(root, "out"),
  };
}

test("S3: importing a matching ID never acquires control, including after restart", async (t) => {
  const options = await isolated(t);
  const { imported, origin } = startRecoveryFixture();
  const ref = { pluginId: origin.pluginId, taskId: origin.taskId };
  const host = new PluginHost(options);
  await host.importRecord(imported.record);
  await assert.rejects(host.importRecord(imported.record), /已有同编号/);
  await host.shutdown();
  const reader = new PluginHost(options);
  await reader.load();
  const detail = await reader.detail(ref);
  assert.deepEqual(detail.record, imported.record);
  assert.equal(detail.host?.source, "import");
  assert.equal(detail.host?.archiveVerified, false);
  assert.equal(detail.actions?.length ?? 0, 0);
  await assert.rejects(reader.stop(ref), /未持有/);
  await reader.shutdown();
});

test("S4: a pluginless host can read old and new archives and does not claim in-flight work", async (t) => {
  const { legacy, progress, final, uncertain, queue } = reportFixture();
  for (const raw of [legacy, progress, final, uncertain, queue]) {
    const options = await isolated(t);
    const ref = { pluginId: raw.plugin.id, taskId: raw.task.id };
    const directory = join(options.outputDirectory, ref.pluginId, ref.taskId);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "record.json"), JSON.stringify(raw));
    const host = new PluginHost(options);
    await host.load();
    const detail = await host.detail(ref);
    assert.deepEqual(detail.record, raw);
    assert.equal(
      detail.task.lifecycle,
      raw === progress ? "unknown" : raw.task.lifecycle,
    );
    assert.equal(detail.actions?.length ?? 0, 0);
    await host.shutdown();
  }
});

test("R9: the origin index can be checked against a detached record, never the current collection", async (t) => {
  const { origin, intent, imported } = startRecoveryFixture();
  const record = recordSchema.parse(imported.record);
  const scope = confirmedScope(
    intent.request,
    intent.preview,
    false,
    record.task.caseTargets,
  );
  assert.ok(scope?.requestDigest);
  const options = await isolated(t);
  const file = join(options.dataDirectory, "origin.json");
  await mkdir(options.dataDirectory);
  await writeFile(
    file,
    JSON.stringify({ ...origin, requestDigest: scope.requestDigest }),
  );
  // Reopen only the formal sources. No plugin, transient cache or user library.
  const index = JSON.parse(await readFile(file, "utf8"));
  const archived = confirmedScope(
    record.request,
    record.preview,
    false,
    record.task.caseTargets,
  );
  assert.equal(archived?.requestDigest, index.requestDigest);
  assert.equal(index.pluginId, record.plugin.id);
  assert.equal(index.chainId, record.task.chainId);
  assert.equal(index.taskId, record.task.id);
  assert.equal(index.requestId, record.request.requestId);
  assert.equal(index.previewId, record.preview.id);
  assert.deepEqual(index.stable, { familyId: "regression", revision: 3 });
  for (const member of index.members) {
    const result = record.task.items.find(
      (item) => item.id === member.executionItemId,
    );
    assert.equal(result?.targetItemId, member.targetItemId);
    assert.equal(result?.groupId, member.groupId);
    assert.equal(result?.instanceId, member.instanceId);
  }
  assert.equal("stable" in record.request.collection, false);
  record.request.collection.groups![0].members[0].parameters.compress = true;
  assert.notEqual(
    confirmedScope(
      record.request,
      record.preview,
      false,
      record.task.caseTargets,
    )?.requestDigest,
    index.requestDigest,
  );
});

test("S5: replacing a definition with another target's same-named case fails disk reconciliation", async (t) => {
  const options = await isolated(t);
  const { record, checkpoints, substituted } = discoveryReuseFixture();
  const ref = { pluginId: record.plugin.id, taskId: record.task.id };
  const directory = join(options.outputDirectory, ref.pluginId, ref.taskId);
  await mkdir(join(directory, "discovery"), { recursive: true });
  for (const row of checkpoints) {
    await writeFile(
      join(directory, "discovery", row.targetItemId + ".json"),
      JSON.stringify(row),
    );
  }
  const file = join(directory, "record.json");
  await writeFile(file, JSON.stringify(record));
  const host = new PluginHost(options);
  await host.load();
  assert.deepEqual((await host.detail(ref)).task, record.task);
  await writeFile(file, JSON.stringify(substituted));
  const report = await host.detail(ref);
  assert.match(report.task.errors.join(" "), /已登记的平台清单.*A/);
  assert.deepEqual(report.record, substituted);
  await host.shutdown();
});

test("a version-2 round trip must retain stable provenance as well as explicit false before replacing data", async (t) => {
  const { dataDirectory } = await isolated(t);
  const { imported, origin } = startRecoveryFixture();
  const { request } = recordSchema.parse(imported.record);
  const group = request.collection.groups![0];
  const entry = {
    collection: {
      ...request.collection,
      pluginId: "creator-build",
      id: "personal",
      groups: [{ ...group }],
    },
    pluginName: "Creator",
    definitions: request.targetDefinitions![0].definitions,
    target: {},
    stable: {
      ...origin.stable,
      source: "报告另存",
      taskId: origin.taskId,
      groupSources: [
        { groupId: group.groupId, targetItemId: group.targetItemId },
      ],
    },
  };
  delete entry.collection.groups[0].targetItemId;
  const store = new StateStore(dataDirectory);
  const saved = await store.save(
    { ...emptyState(), automationCollections: [entry] },
    0,
  );
  const backup = JSON.stringify(personalBackup(await store.read(), {}));
  const parsed = backupSchema.parse(JSON.parse(backup));
  assert.equal(parsed.schemaVersion, 2);
  const restored = checkedState(parsed.state);
  assert.equal(personalBackup(emptyState(), {}).schemaVersion, 1);
  assert.deepEqual(
    checkedState(backupSchema.parse({ ...parsed, schemaVersion: 1 }).state),
    restored,
  );
  const forward = JSON.parse(backup).state;
  forward.automationCollections[0].stable.unrecognized = true;
  assert.throws(() => checkedState(forward), /不能覆盖原数据/);
  assert.deepEqual(restored.automationCollections, [entry]);

  // Model the 339b4ff reader on a copy. The check deliberately runs before
  // any write and compares raw source data, not two already-stripped objects.
  const legacy = savedCollectionSchema.omit({ stable: true });
  const projected = JSON.parse(
    serializeState({
      ...restored,
      automationCollections: restored.automationCollections.map((c) =>
        legacy.parse(c),
      ),
    }),
  );
  const old = projected.automationCollections[0];
  assert.equal(projected.schemaVersion, saved.schemaVersion);
  assert.equal(old.collection.groups[0].members[0].parameters.compress, false);
  assert.equal(old.stable, undefined);
  const upgradeRoot = (await isolated(t)).dataDirectory;
  const legacyPath = join(upgradeRoot, "personal-v2.json");
  await mkdir(upgradeRoot);
  await writeFile(legacyPath, serializeState(saved));
  const upgrade = new StateStore(upgradeRoot);
  assert.deepEqual(await upgrade.read(), saved);
  assert.deepEqual(await readFile(legacyPath, "utf8"), serializeState(saved));
  const modern = JSON.parse(await readFile(upgrade.file, "utf8"));
  assert.equal(modern.schemaVersion, 3);
  assert.throws(() => validateState(modern));
  // A rollback can still edit its own original, never the only copy of V3.
  await writeFile(legacyPath, serializeState(projected));
  assert.deepEqual(await new StateStore(upgradeRoot).read(), saved);
  await writeFile(upgrade.file, "broken");
  await assert.rejects(new StateStore(upgradeRoot).read(), /原文件已保留/);
  assert.equal(await readFile(upgrade.file, "utf8"), "broken");
  const bytes = await readFile(store.file);
  const writeIfLossless = async (next: typeof saved) => {
    assertStableRoundTrip(
      JSON.parse(bytes.toString()),
      JSON.parse(serializeState(next)),
    );
    await store.save(next, saved.revision);
  };
  await assert.rejects(
    writeIfLossless(projected),
    /稳定修订或来源与原数据不一致/,
  );
  const changed = structuredClone(restored);
  changed.automationCollections[0].collection.groups![0].members[0].parameters.compress = true;
  await assert.rejects(
    writeIfLossless(changed),
    /稳定修订或来源与原数据不一致/,
  );
  assert.deepEqual(await readFile(store.file), bytes);
  await writeIfLossless(restored);
  assert.deepEqual(
    (await new StateStore(dataDirectory).read()).automationCollections,
    [entry],
  );
});

test("source evidence is tied to the loaded code, not a directory label or semver", async (t) => {
  const options = await isolated(t);
  const dir = join(options.pluginsDirectory, "sample");
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "qa-plugin.json"),
    JSON.stringify({ id: "sample", entry: "index.mjs" }),
  );
  const code = `export function createPlugin() {
    return { describe:()=>({kind:"qa-automation-plugin",protocolVersion:1,id:"sample",name:"Sample",version:"1",chains:[{id:"build",title:"Build",description:"",revision:"1",selectionMode:"cases",targetSchema:{type:"object"},targetDefaults:{},cases:[],presets:[]}]}),
    preview(){},start(){},list(){return []},detail(){},stop(){},shutdown(){}};
  }`;
  await writeFile(join(dir, "index.mjs"), code);
  const external = new PluginHost(options);
  const catalog = await external.load();
  assert.deepEqual(catalog.errors, []);
  assert.equal(catalog.sources.sample.bundled, false);
  assert.match(catalog.sources.sample.codeDigest, /^[a-f0-9]{64}$/);
  await external.shutdown();
  const bundled = new PluginHost({
    ...options,
    bundledDirectory: options.pluginsDirectory,
  });
  assert.deepEqual((await bundled.load()).sources.sample, {
    ...catalog.sources.sample,
    bundled: true,
  });
  await bundled.shutdown();
  await writeFile(join(dir, "index.mjs"), code + "\n// replaced");
  const changed = new PluginHost(options);
  const blocked = await changed.load();
  assert.equal(blocked.plugins.length, 0);
  assert.match(blocked.errors.join(" "), /重启工作台/);
  await changed.shutdown();
});
