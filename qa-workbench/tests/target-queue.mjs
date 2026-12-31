// Generic queues remain a host capability. V4 exposes only Creator build.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  mkdtemp,
  mkdir,
  copyFile,
  writeFile,
  rename,
  rm,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PluginHost } from "../dist-electron/main/plugin-host/index.js";

test("target queue handoff, stale action rejection, and archive replay after plugin removal", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "qa-target-queue-"));
  const options = {
    pluginsDirectory: join(root, "plugins"),
    outputDirectory: join(root, "output"),
    dataDirectory: join(root, "data"),
    nodePath: process.execPath,
  };
  const pkgDir = join(options.pluginsDirectory, "sample");
  const pluginId = "sample-queue";
  const chainId = "verify";
  let host = new PluginHost(options);
  t.after(async () => {
    await host.shutdown();
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(pkgDir, { recursive: true });
  await writeFile(
    join(pkgDir, "qa-plugin.json"),
    JSON.stringify({ id: pluginId, entry: "plugin.mjs" }),
  );
  await copyFile(
    join(import.meta.dirname, "fixtures/target-queue.mjs"),
    join(pkgDir, "plugin.mjs"),
  );
  const { plugins, errors } = await host.load();
  assert.deepEqual(errors, []);
  const sample = await host.setupAction(pluginId, {
    chainId,
    actionId: "discover",
    input: {},
  });
  const rows = [
    ...plugins[0].chains[0].targetDefaults.destinations,
    sample.items[0].values,
  ]
    .map((row) => ({ ...row, rowId: crypto.randomUUID() }))
    .reverse();
  assert.deepEqual(
    rows.map((row) => row.label),
    ["B", "A"],
  );
  rows[0].label = "B 调整";
  const requestId = crypto.randomUUID();
  const preview = await host.preview(pluginId, {
    title: "样例接入",
    requestId,
    chainId,
    target: { destinations: rows },
    collection: {
      id: "queue",
      title: "队列",
      pluginId,
      chainId,
      revision: "1",
      cases: [],
    },
  });
  assert.equal(preview.canStart, true);
  assert.deepEqual(
    preview.items.map((item) => item.title),
    ["B 调整", "A"],
  );
  const task = await host.start(pluginId, preview.id);
  const ref = { pluginId, taskId: task.id };
  const {
    host: { hostId },
  } = await host.detail(ref);
  const act = (actionId, index) =>
    host.taskAction(
      ref,
      {
        requestId: crypto.randomUUID(),
        actionId,
        targetId: rows[index].rowId,
      },
      { hostId, requestId },
    );
  const states = async () =>
    (await host.detail(ref)).task.actualTarget.destinations.map(
      (row) => row.state,
    );
  await act("handoff", 0);
  assert.deepEqual(await states(), ["handed", "waiting"]);
  await act("continue", 0);
  assert.deepEqual(await states(), ["handed", "connected"]);
  await assert.rejects(act("close", 0), /过期|可用|未开放该项操作/);
  await act("close", 1);
  assert.deepEqual(await states(), ["handed", "closed"]);
  await host.shutdown();
  await rename(pkgDir, join(root, "removed-package"));
  host = new PluginHost(options);
  assert.deepEqual((await host.load()).plugins, []);
  assert.deepEqual(await states(), ["handed", "closed"]);
  const archived = await host.detail(ref);
  assert.equal(archived.host.source, "archive");
  assert.ok(!archived.actions?.length);
});
