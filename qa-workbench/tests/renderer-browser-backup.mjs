import assert from "node:assert/strict";
import { test } from "node:test";
import { caseTargetFixture } from "../../contracts/automation/tests/fixtures/case-targets.mjs";
import { hooks } from "./renderer-test-source.mjs";
const { browserBackup, parseBrowserBackup, checkedBrowserState } =
  await import("../src/renderer/browserBackup.ts");
const { emptyState } = await import("../src/shared/model.ts");
const { checkedState, personalBackup, backupSchema } =
  await import("../src/main/store.ts");
hooks.deregister();

const copy = (x) => JSON.parse(JSON.stringify(x));
function envelope(stable = true) {
  const state = emptyState();
  const project = { id: "project", name: "工程", description: "" };
  const environment = {
    id: "env",
    projectId: project.id,
    name: "环境",
    version: "",
    softwarePath: "",
    projectPath: "",
    materialsPath: "",
    notes: "",
  };
  state.projects = [project];
  state.environments = [environment];
  const attachments = [
    { id: "photo", name: "证据.png", path: "browser:photo" },
    { id: "empty", name: "空.txt", path: "browser:empty" },
  ];
  state.runs = [
    {
      id: "run",
      title: "手工检查",
      startedAt: "2026-12-16",
      conclusion: "",
      project,
      environment,
      source: { name: "来源", revision: "1", hash: "key", moduleId: "module" },
      items: [
        {
          id: "item",
          title: "检查",
          action: "点击",
          expected: "可见",
          status: "failed",
          reviews: [],
        },
      ],
      issues: [
        {
          id: "issue",
          itemId: "item",
          title: "问题",
          detail: "",
          createdAt: "2026-12-16",
          state: "open",
          resolution: "",
          bugLink: "",
          attachments,
          history: [],
        },
      ],
    },
  ];
  const f = caseTargetFixture(),
    group = f.request.collection.groups[0];
  delete group.targetItemId;
  const entry = {
    collection: {
      ...f.request.collection,
      pluginId: "creator-build",
      groups: [group],
    },
    definitions: f.request.targetDefinitions[0].definitions,
    pluginName: "Creator",
    target: {},
  };
  if (stable)
    entry.stable = {
      familyId: "suite",
      revision: 3,
      parentRevision: 1,
      source: "测试报告",
      taskId: "t",
      groupSources: [{ groupId: "g", targetItemId: "A" }],
    };
  state.automationCollections = [entry];
  return { state, files: { photo: "AAEC/w==", empty: "", orphan: "Zm9v" } };
}

for (const hasStable of [true, false]) {
  test(
    "offline and desktop use compatible " +
      (hasStable ? "stable v2" : "plain v1") +
      " envelopes",
    () => {
      const env = envelope(hasStable),
        original = structuredClone(env);
      const portable = browserBackup(env);
      assert.equal(portable.schemaVersion, hasStable ? 2 : 1);
      assert.equal(portable.state.schemaVersion, 2);
      assert.deepEqual(env, original);
      assert.deepEqual(copy(portable.files), {
        photo: env.files.photo,
        empty: "",
      });
      assert.deepEqual(
        portable.state.runs[0].issues[0].attachments.map((a) => a.path),
        ["", ""],
      );
      const parsed = backupSchema.parse(copy(portable));
      const desktop = checkedState(parsed.state);
      assert.deepEqual(
        desktop.automationCollections,
        original.state.automationCollections,
      );
      const restored = parseBrowserBackup(
        copy(personalBackup(desktop, parsed.files)),
      );
      assert.deepEqual(restored.state, original.state);
      assert.equal(
        restored.state.automationCollections[0].collection.groups[0].members[0]
          .parameters.compress,
        false,
      );
      assert.deepEqual(copy(browserBackup(restored)), copy(portable));
    },
  );
}
test("a v1 legacy stable backup upgrades safely; metadata loss or unsupported versions block restoration", () => {
  const portable = copy(browserBackup(envelope()));
  portable.schemaVersion = 1;
  const imported = parseBrowserBackup(portable);
  assert.equal(browserBackup(imported).schemaVersion, 2);
  const raw = structuredClone(portable.state);
  raw.automationCollections[0].stable.futureMetadata = { origin: "keep" };
  assert.throws(() => checkedBrowserState(raw), /修订/);
  assert.throws(
    () => browserBackup({ state: raw, files: portable.files }),
    /修订/,
  );
  assert.throws(() => parseBrowserBackup({ ...portable, state: raw }), /修订/);
  assert.throws(() => parseBrowserBackup({ ...portable, schemaVersion: 3 }));
  assert.throws(() => parseBrowserBackup({ ...portable, kind: "other" }));
});
test("attachment paths are never trusted; enforce decoded limits including zero bytes and padding", () => {
  const env = envelope();
  const portable = copy(browserBackup(env));
  portable.state.runs[0].issues[0].attachments[0].path = "/untrusted/path";
  assert.equal(
    parseBrowserBackup(portable).state.runs[0].issues[0].attachments[0].path,
    "browser:photo",
  );
  assert.equal(
    portable.state.runs[0].issues[0].attachments[0].path,
    "/untrusted/path",
  );
  delete env.files.photo;
  assert.throws(() => browserBackup(env), /缺少附件/);
  portable.files.photo = "X";
  assert.throws(() => parseBrowserBackup(portable), /编码/);
  const limit = 8 * 1024 * 1024;
  portable.files.photo = Buffer.alloc(limit).toString("base64");
  assert.equal(parseBrowserBackup(portable).files.photo, portable.files.photo);
  portable.files.photo = Buffer.alloc(limit + 1).toString("base64");
  assert.throws(() => parseBrowserBackup(portable), /8 MiB/);
});
