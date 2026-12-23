// Whole-platform runs can still be restored from older drafts. Check the
// host contract directly without resurrecting the retired V3 navigation.
import assert from "node:assert/strict";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { automaticBuildFixture } from "../../contracts/automation/tests/fixtures/automatic-build.mjs";
import { PluginHost } from "../dist-electron/main/plugin-host/index.js";

const root = await mkdtemp(join(tmpdir(), "qa-automatic-"));
const pluginsDirectory = join(root, "plugins");
const pluginId = "creator-build";
const folder = join(pluginsDirectory, pluginId);
const host = new PluginHost({
  pluginsDirectory,
  outputDirectory: join(root, "output"),
  dataDirectory: join(root, "data"),
  nodePath: process.execPath,
});
process.env.QA_AUTO_STUDIO_LOG = join(root, "calls.ndjson");
process.env.QA_AUTO_STUDIO_MODE = join(root, "mode");
process.env.QA_AUTO_STUDIO_GATE = join(root, "gate");
try {
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(folder, "qa-plugin.json"),
    JSON.stringify({ id: pluginId, entry: "plugin.mjs" }),
  );
  await copyFile(
    new URL(
      "../../contracts/automation/tests/fixtures/automatic-build.mjs",
      import.meta.url,
    ),
    join(folder, "automatic-build.mjs"),
  );
  await copyFile(
    new URL("./fixtures/creator-automatic-build.mjs", import.meta.url),
    join(folder, "plugin.mjs"),
  );
  assert.deepEqual((await host.load()).errors, []);
  const run = async (mode) => {
    await writeFile(process.env.QA_AUTO_STUDIO_MODE, mode);
    const { request } = automaticBuildFixture();
    request.collection.pluginId = pluginId;
    request.requestId = crypto.randomUUID();
    request.target.projectRoot = root;
    const plan = await host.preview(pluginId, request);
    if (mode === "bad-template") {
      assert.equal(plan.canStart, false);
      await assert.rejects(host.start(pluginId, plan.id), /更换工程模板/);
      return;
    }
    assert.equal(plan.canStart, true);
    assert.equal(plan.plannedSubmissions, null);
    assert.deepEqual(
      plan.automaticPlan.targets.map((t) => t.targetItemId),
      ["A", "B"],
    );
    const task = await host.start(pluginId, plan.id);
    const ref = { pluginId, taskId: task.id };
    const detail = await host.detail(ref);
    assert.equal(detail.task.requestId, request.requestId);
    assert.notEqual(detail.task.outcome, "passed");
    return detail.task;
  };
  await run("bad-template");
  const complete = await run("complete");
  assert.equal(complete.outcome, "failed");
  assert.ok(
    complete.discoveries
      .find((t) => t.targetItemId === "A")
      .platforms.some((p) => p.status === "blocked"),
  );
  assert.ok(
    complete.groups.some(
      (g) => g.status === "failed" && g.targetItemId === "A",
    ),
  );
  const agc = await run("agc-checks");
  assert.equal(
    agc.groups.filter((g) =>
      g.checks?.some((c) => c.id === "agc.service-config"),
    ).length,
    2,
  );
  for (const mode of [
    "launch-failed",
    "stopped-after-creation",
    "interrupted",
  ]) {
    const task = await run(mode);
    const pending = task.discoveries.find((t) => t.targetItemId === "B");
    assert.notEqual(pending.status, "complete");
    assert.ok(
      !task.groups.some((g) => g.targetItemId === "B" && g.status === "passed"),
    );
  }
  const calls = (await readFile(process.env.QA_AUTO_STUDIO_LOG, "utf8"))
    .trim()
    .split("\n")
    .map(JSON.parse);
  assert.equal(calls.filter((c) => c.action === "prepareCases").length, 0);
  assert.equal(calls.filter((c) => c.action === "start").length, 5);
  console.log("自动发现、模板受阻、AGC、停止及中断结果通过");
} finally {
  await host.shutdown();
  await rm(root, { recursive: true, force: true });
}
