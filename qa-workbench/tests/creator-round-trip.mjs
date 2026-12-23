// No desktop or product. Preserve V4 creation, frozen input, revision and
// replay coverage across a real PluginHost with a synthetic two-version run.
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
import { PluginHost } from "../dist-electron/main/plugin-host/index.js";
import {
  replayGroups,
  replayRound,
} from "../dist-electron/domain/automation/buildReplay.js";
import { saveStableCase } from "../dist-electron/domain/automation/stableCases.js";
import { caseTargetFixture } from "../../contracts/automation/tests/fixtures/case-targets.mjs";

const root = await mkdtemp(join(tmpdir(), "qa-round-trip-"));
const pluginsDirectory = join(root, "plugins"),
  pluginId = "creator-build";
const folder = join(pluginsDirectory, pluginId);
const host = new PluginHost({
  pluginsDirectory,
  outputDirectory: join(root, "out"),
  dataDirectory: join(root, "data"),
  nodePath: process.execPath,
});
const log = (process.env.QA_VERSION_STUDIO_LOG = join(root, "calls.ndjson"));
const gate = (process.env.QA_VERSION_BUILD_GATE = join(root, "building"));
try {
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(folder, "qa-plugin.json"),
    JSON.stringify({ id: pluginId, entry: "plugin.mjs" }),
  );
  await copyFile(
    new URL(
      "../../contracts/automation/tests/fixtures/case-targets.mjs",
      import.meta.url,
    ),
    join(folder, "case-targets.mjs"),
  );
  await copyFile(
    new URL("./fixtures/creator-versions.mjs", import.meta.url),
    join(folder, "plugin.mjs"),
  );
  assert.deepEqual((await host.load()).errors, []);
  const { request } = caseTargetFixture();
  const setup = (actionId, input) =>
    host.setupAction(pluginId, { chainId: "build", actionId, input });
  const creation = {
    requestId: "creation",
    targetItemId: "B",
    parentDirectory: root,
    projectName: "sample",
    version: "3.8.7",
  };
  await assert.rejects(setup("createProject", creation), /模拟建项成功/);
  const lookup = await setup("getProjectCreationStatus", {
    requestId: creation.requestId,
  });
  assert.equal(lookup.items[0].values.projectPath, join(root, "sample"));
  request.collection.pluginId = pluginId;
  request.collection.title = "A 版回归";
  const preview = await host.preview(pluginId, request);
  assert.ok(preview.canStart);
  await writeFile(gate, "busy");
  const task = await host.start(pluginId, preview.id);
  const ref = { pluginId, taskId: task.id };
  assert.equal(task.lifecycle, "running");
  request.collection.groups[0].members[0].parameters.compress = true;
  request.target.versionItems.pop();
  await assert.rejects(host.start(pluginId, preview.id), /预览/);
  await rm(gate);
  await host.detail(ref);
  const { record, host: status } = await host.detail(ref);
  assert.ok(status.archiveVerified, status.issues.join());
  assert.deepEqual(status.origin.pluginSource, host.catalog().sources[pluginId]);
  assert.equal(record.task.outcome, "failed");
  const source = {
    ...record.request,
    descriptor: record.task.caseTargets,
    source: "双版本",
    failed: record.task.groups
      .filter((g) => g.status === "failed")
      .map((g) => g.groupId),
  };
  const stable = saveStableCase(
    source,
    new Set(["group-A"]),
    "压缩",
    "Creator",
  );
  assert.equal(
    stable.collection.groups[0].members[0].parameters.compress,
    false,
  );
  const revision = saveStableCase(
    source,
    new Set(["group-A"]),
    "压缩",
    "Creator",
    stable,
  );
  assert.equal(revision.stable.revision, 2);
  assert.equal(stable.stable.revision, 1);
  const round = replayRound(record);
  assert.deepEqual(
    round.target.versionItems.map((r) => r.version),
    ["2.4.12", "3.8.7"],
  );
  const retry = replayGroups(source, "failed");
  assert.deepEqual(
    retry.target.versionItems.map((r) => r.version),
    ["3.8.7"],
  );
  assert.equal(retry.collection.groups[0].members[0].parameters.format, "zip");
  const calls = (await readFile(log, "utf8"))
    .trim()
    .split("\n")
    .map(JSON.parse);
  assert.deepEqual(
    calls.map((c) => c.action),
    ["create", "lookup", "preview", "start"],
  );
  console.log("建项回执、冻结输入、双版本归档、修订和失败组复跑通过");
} finally {
  await host.shutdown();
  await rm(root, { force: true, recursive: true });
}
