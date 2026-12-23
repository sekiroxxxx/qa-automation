import assert from "node:assert/strict";
import { test } from "node:test";
import { automaticBuildFixture } from "./fixtures/automatic-build.mjs";
import {
  recordSchema,
  pluginSchema,
  previewSchema,
  requestSchema,
  discoveryCheckpointSchema,
  verificationSchema,
} from "../dist/index.js";

test("verification is optional in old discoveries and requires unique checks including native build", () => {
  const { record } = automaticBuildFixture();
  const group = record.task.discoveries[0].platforms[0].groups[0];
  const native = { id: "native-build", title: "原生构建", required: true };
  const parameter = { id: "md5", title: "MD5", required: true, expected: false };
  group.verification = { checks: [native, parameter], uncovered: ["平台专项"] };
  assert.deepEqual(recordSchema.parse(record), record);
  for (const checks of [
    [], [parameter], [{ ...native, required: false }], [native, native],
    [native, { ...parameter, id: " " }],
  ])
    assert.equal(verificationSchema.safeParse({ checks }).success, false);
});

test("automatic preview and archives retain deferred counts, project identity and per-platform scope", () => {
  const f = automaticBuildFixture();
  for (const [schema, value] of [
    [pluginSchema, f.descriptor],
    [requestSchema, f.request],
    [previewSchema, f.preview],
    [recordSchema, f.record],
    [recordSchema, f.interrupted],
  ])
    assert.deepEqual(schema.parse(value), value);
  for (const row of f.task.discoveries) {
    const checkpoint = {
      taskId: f.task.id,
      requestId: f.task.requestId,
      ...row,
    };
    assert.deepEqual(discoveryCheckpointSchema.parse(checkpoint), checkpoint);
  }
  assert.equal(f.retry.creationCount, 1);
  assert.deepEqual(
    f.retry.attempts.map((a) => a.creationReceiptId),
    ["create-B", "create-B"],
  );
  assert.equal(f.preview.plannedSubmissions, null);
});
test("automatic requests exclude manual groups and definition catalogs", () => {
  const { request } = automaticBuildFixture();
  for (const mixed of [
    { ...request, definitions: [] },
    { ...request, targetDefinitions: [] },
    { ...request, collection: { ...request.collection, groups: [] } },
  ])
    assert.equal(requestSchema.safeParse(mixed).success, false);
});
