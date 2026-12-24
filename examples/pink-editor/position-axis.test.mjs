import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const readJson = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const scene = "../../plugins/pink-build/fixtures/failure-continuation/project/assets/selfcheck.scene";
const sample = readJson("../../materials/pink-editor/position-axis.json");

function checkY(camera, boundAxis) {
  const expected = camera._lpos.y;
  const actual = Number(sample.inspector[boundAxis]);
  assert.ok(Number.isFinite(expected) && Number.isFinite(actual));
  return {
    field: "inspector.positionY",
    boundAxis,
    expected,
    actual,
    status: actual === expected ? "pass" : "fail",
  };
}

test("离线核对主相机位置 Y，错绑 Z 必须暴露数值差异", (t) => {
  const data = readJson(scene);
  const root = data[data[0].scene.__id__];
  assert.equal(readJson(scene + ".meta").uuid, sample.sceneUuid);
  assert.equal(root._id, sample.sceneUuid);
  const camera = root._children
    .map((ref) => data[ref.__id__])
    .find((node) => node._id === sample.nodeId);
  assert.equal(camera?._name, "Main Camera");

  // Keep the saved Y. Both bindings observe the same simulated panel.
  camera._lpos.z = sample.sceneOverride.z;
  assert.notEqual(camera._lpos.y, camera._lpos.z, "材料必须能区分 Y 和 Z");
  const correct = checkY(camera, "Y");
  const misbound = checkY(camera, "Z");
  t.diagnostic(JSON.stringify({ evidence: "offline", nodeId: camera._id, correct, misbound }));
  assert.equal(correct.expected, camera._lpos.y);
  assert.equal(correct.status, "pass");
  assert.equal(misbound.expected, correct.expected);
  assert.equal(misbound.actual, camera._lpos.z);
  assert.equal(misbound.status, "fail");

  // A fixed expectation or an observation copied from the scene would miss this change.
  camera._lpos.y += 1;
  const changed = checkY(camera, "Y");
  t.diagnostic(JSON.stringify({ evidence: "offline", sceneYChanged: changed }));
  assert.equal(changed.expected, correct.expected + 1);
  assert.equal(changed.actual, correct.actual);
  assert.equal(changed.status, "fail");
});
