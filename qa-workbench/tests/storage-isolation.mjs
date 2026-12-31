// Opt-in after host-only compilation. No packaged application or product launch.
import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { caseTargetFixture } from "../../contracts/automation/tests/fixtures/case-targets.mjs";
import { previewPermits } from "../../plugins/creator-build/executor/application/preview-permits.mjs";
import { startRef } from "../dist-electron/main/plugin-host/start-ledger.js";
import { PluginHost } from "../dist-electron/main/plugin-host/index.js";
import { workbenchRuntime } from "../dist-electron/main/plugin-host/runtime.js";
import { SettingsStore } from "../dist-electron/main/settings.js";
import { treeDigest } from "../scripts/runtime-digest.mjs";

const id = "creator-build";
async function fixture(t, integrated = true) {
  const dir = await mkdtemp(join(tmpdir(), "qa-storage-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, "resources");
  const profile = join(dir, "profile");
  for (const path of [
    profile,
    ...["app", "plugins", "runtime"].map((name) => join(root, name)),
  ])
    await mkdir(path, { recursive: true });
  const app = join(root, "app");
  await writeFile(
    join(app, "build-info.json"),
    JSON.stringify({
      buildId: "fixture",
      ...(integrated && { deliveryKind: "integrated" }),
      applicationSha256: {},
      bundledPlugins: [{ id }],
    }),
  );
  const runtime = workbenchRuntime(app, integrated ? root : undefined);
  const defaults = {
    pluginsDirectory: join(root, "plugins"),
    nodePath: process.execPath,
  };
  const store = new SettingsStore(profile, defaults, runtime.storage);
  const host = async (settings) =>
    new PluginHost({
      ...settings,
      ...(await runtime.hostOptions(settings)),
      dataDirectory: join(profile, "plugins"),
    });
  return { dir, root, profile, runtime, store, host, defaults };
}

test("an installed root is not an output directory, even for a restored preference or import", async (t) => {
  const { dir, root, runtime, store, defaults, host } = await fixture(t);
  const before = await treeDigest(root);
  const alias = join(dir, "alias");
  await symlink(root, alias, "junction");
  const old = JSON.stringify({ outputDirectory: root, keep: 1 });
  await writeFile(store.file, old);
  const settings = await store.read();
  assert.equal(settings.outputDirectory, root);
  const current = await host(settings);
  await assert.rejects(
    current.importRecord(caseTargetFixture().record),
    /重叠/,
  );
  for (const outputDirectory of [root, alias, join(alias, "plugins", "new")])
    await assert.rejects(store.save({ ...defaults, outputDirectory }), /重叠/);
  await assert.rejects(
    store.saveEnvironment(settings, runtime.bundledEnvironment),
    /重叠/,
  );
  assert.equal(await readFile(store.file, "utf8"), old);
  assert.equal(await treeDigest(root), before);

  const external = join(dir, "external");
  await mkdir(external);
  const outside = await store.save({
    ...defaults,
    outputDirectory: root + "-data",
    pluginsDirectory: external,
  });
  assert.equal(
    (await runtime.hostOptions(outside)).bundledDirectory,
    undefined,
  );
  assert.ok(outside.outputDirectories.includes(root));
  await store.saveEnvironment(outside, runtime.bundledEnvironment);
  assert.equal(
    (await store.read()).pluginsDirectory,
    defaults.pluginsDirectory,
  );
  assert.equal(JSON.parse(await readFile(store.file, "utf8")).keep, 1);
  const legacy = join(dir, "legacy");
  assert.equal(
    workbenchRuntime(join(legacy, "app"), legacy).storage,
    undefined,
  );
});

test("only a loose runtime allows a sibling data folder inside its root", async (t) => {
  const { dir, root, runtime, store, defaults } = await fixture(t);
  const alias = join(dir, "alias");
  await symlink(root, alias, "junction");
  // CLI derives the root from app/ and gets no Electron resourcesPath.
  const cli = workbenchRuntime(join(root, "app")).storage;
  const before = await treeDigest(root);
  for (const base of [root, alias]) {
    const child = join(base, "qa-data", "sub");
    assert.throws(() => runtime.storage.userData(child), /重叠/);
    await assert.rejects(
      store.save({ ...defaults, outputDirectory: child }),
      /重叠/,
    );
    assert.throws(() => cli.data(join(child, "plugins"), [id]), /重叠/);
    assert.throws(() => cli.output(join(child, "automation"), [id]), /重叠/);
  }
  assert.equal(await treeDigest(root), before);
  await assert.rejects(readFile(store.file), { code: "ENOENT" });

  const loose = await fixture(t, false);
  const data = join(loose.root, "qa-data");
  loose.runtime.storage.userData(data);
  loose.runtime.storage.data(join(data, "plugins"), [id]);
  await loose.store.save({
    ...loose.defaults,
    outputDirectory: join(data, "automation"),
  });
  assert.throws(
    () => loose.runtime.storage.output(join(loose.root, "app", "out")),
    /重叠/,
  );
});

test("existing aliases with absent targets retain their physical destination", async (t) => {
  const { dir, root, runtime } = await fixture(t);
  const from = join(dir, "outside");
  await mkdir(from);
  const link = join(from, "pending");
  await symlink(join(root, "runtime", "future"), link, "junction");
  await assert.rejects(readFile(link), { code: "ENOENT" });
  assert.throws(() => runtime.storage.output(join(link, "out")), /重叠/);
  const good = join(from, "valid");
  await symlink(join(dir, "resources-other"), good, "junction");
  runtime.storage.output(join(good, "out"));
  if (process.platform !== "win32") {
    const relative = join(from, "relative");
    await symlink("../resources/app/new", relative);
    await symlink(join(root, "app"), join(from, "pivot"));
    await symlink("pivot/../runtime/missing", join(from, "nested"));
    assert.throws(() => runtime.storage.output(join(from, "nested")), /重叠/);
    await symlink(from, join(dir, "via"));
    assert.throws(
      () => runtime.storage.userData(join(dir, "via", "relative", "sub")),
      /重叠/,
    );
  }
});

test("Creator journals are checked at load and before later setup or confirmation writes", async (t) => {
  const { root, profile, runtime, store, host } = await fixture(t);
  const before = await treeDigest(root);
  const active = await host(store.defaultValues());
  const data = join(profile, "plugins", id);
  await mkdir(data, { recursive: true });
  const write = t.mock.fn(async () => ({ message: "unexpected" }));
  active.plugins.set(id, {
    setupAction: write,
    beginConfirmation: write,
    cancelConfirmation: write,
  });
  active.descriptors.push({
    id,
    chains: [{ id: "build", setupActions: [{ id: "createProject" }] }],
  });
  for (const name of [
    "creator-lifecycle",
    "project-creations",
    ".creator-starts",
  ]) {
    const link = join(data, name);
    await symlink(join(root, "runtime"), link, "junction");
    assert.throws(() => runtime.storage.userData(profile), /重叠/);
    assert.throws(() => active.checkStorage([id]), /重叠/);
    active.checkStorage(["pink-build"]);
    if (name === "project-creations")
      await assert.rejects(
        active.setupAction(id, {
          chainId: "build",
          actionId: "createProject",
          input: {},
        }),
        /重叠/,
      );
    await rm(link);
  }
  active.checkStorage([id]);
  assert.equal(write.mock.callCount(), 0);
  assert.equal(await treeDigest(root), before);
});

for (const mode of ["before", "during", "existing intent"]) {
  test("redirected Creator refusal directory: " + mode, async (t) => {
    const { root, profile, store, host } = await fixture(t);
    const active = await host(store.defaultValues());
    const dir = join(profile, "plugins", id);
    await mkdir(dir, { recursive: true });
    const link = () =>
      symlink(join(root, "runtime"), join(dir, ".creator-starts"), "junction");
    const { request, preview } = caseTargetFixture();
    preview.pluginId = request.collection.pluginId = id;
    const ref = startRef(preview);
    const context = { draftId: "draft", inputRev: 1 };
    const scope = { ...context, chainId: ref.chainId };
    const permits = previewPermits();
    permits.issue(permits.begin(request, scope), { plan: { preview } });
    const write = t.mock.fn();
    active.plugins.set(id, {
      beginConfirmation: write,
      cancelConfirmation: write,
      start: write,
      invalidateDraft: permits.invalidateDraft,
    });
    active.descriptors.push({
      id,
      version: "1",
      chains: [{ id: ref.chainId }],
    });
    active.previews.set(id + ":" + preview.id, { request, preview, context });
    if (mode === "existing intent")
      await active.ledger.begin(
        { request, preview, context },
        "1",
        "entry",
        dir,
        true,
      );
    if (mode !== "during") await link();
    t.mock.method(active.options, "verifyBundledPlugins", async () => {
      if (mode === "during") await link();
      throw Error("source mismatch");
    });
    const confirm = {
      ...scope,
      hostId: active.hostId,
      requestId: ref.requestId,
    };
    await assert.rejects(active.start(id, preview.id, confirm), /重叠/);
    assert.equal(write.mock.callCount(), 0);
    assert.throws(() => permits.consume(preview.id, ref.requestId), /失效/);
    const previous = mode === "existing intent";
    assert.equal(
      (await active.resolveStart(ref)).status,
      previous ? "unknown" : "not-accepted",
    );
    assert.deepEqual(await active.listPendingStarts(), previous ? [ref] : []);
    assert.equal(
      (await active.resolveStart({ ...ref, previewId: "other" })).status,
      "unknown",
    );
  });
}
