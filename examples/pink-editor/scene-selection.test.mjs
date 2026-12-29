import assert from "node:assert/strict";
import test from "node:test";
import { matchPanels } from "./scene-panels.mjs";
import { openSceneSelection } from "./scene-selection.mjs";

const scene = { url: "db://assets/A.scene", uuid: "root" };
function reading(selected = "one", owner = selected, y = "4") {
  return {
    tab: "A.scene", frame: "canvas", surface: { url: scene.url, ready: true },
    hierarchy: { ids: ["root", "one", "two"], selected: [selected], label: "Twin" },
    properties: {
      key: JSON.stringify([scene.url, "run", 3, [owner]]),
      names: ["Twin"], axes: [["z", "91"], ["x", "-2"], ["y", y]],
    },
  };
}

function panels(...samples) {
  return {
    async sample(target) {
      const value = samples.shift();
      assert.ok(value, "unexpected extra read");
      return { ...value, point: target === "two" ? { x: 12, y: 33 } : undefined };
    },
  };
}

test("ignore old selection and delayed properties, return even an incorrect stable Y", async () => {
  const old = reading(), wrong = reading("two", "two", "-8");
  const port = panels(old, old, old, reading("two", "one"), reading("two"), wrong, wrong);
  const selection = await openSceneSelection(null, scene, port);
  assert.deepEqual(await selection.pointFor("one", "two"), { x: 12, y: 33 });
  const actual = await selection.read();
  assert.equal(actual.inspector.nodeId, "two");
  assert.deepEqual(actual.inspector.position, { x: -2, y: -8, z: 91 });
  assert.equal(selection.initial.nodeId, "one");
});

test("same label and selected tab do not prove ownership", async () => {
  const old = reading();
  const wrongScene = { ...old, surface: { ...old.surface, url: "db://assets/B.scene" } };
  const wrongRoot = { ...old, hierarchy: { ...old.hierarchy, ids: ["other", "one", "two"] } };
  for (const changed of [wrongScene, wrongRoot, { ...old, frame: "new" }]) {
    const port = panels(old, old, changed);
    const selection = await openSceneSelection(null, scene, port);
    await assert.rejects(selection.pointFor("one", "two"), /场景/);
  }
});

test("reopened scene cannot use the old selection for recovery", async () => {
  const old = reading(), reopened = reading("two");
  reopened.properties.key = JSON.stringify([scene.url, "new-run", 2, ["two"]]);
  const port = panels(old, old, reading("two"), reopened);
  const selection = await openSceneSelection(null, scene, port);
  await assert.rejects(selection.pointFor("one", "two"), /原选区/);
  await assert.rejects(selection.pointFor("two", "one"), /运行期/);
});

test("only the active editor group can own the workbench scene", () => {
  const ids = ["", "SUD.pink-hierarchy", "SUD.pink-inspector", "vscode.simple-browser"];
  const list = ids.map((ext, i) => ({
    type: "iframe", url: `vscode-webview://test/index.html?id=f${i}&extensionId=${ext}`,
  }));
  const view = { frames: ids.map((_, i) => ({ name: "f" + i, inEditor: i === 0 })) };
  assert.equal(matchPanels(view, list).scene.frame.name, "f0");
  assert.throws(() => matchPanels({ ...view, preview: true }, list), /预览/);
  view.frames[0].inEditor = false;
  view.frames[3].inEditor = true;
  assert.throws(() => matchPanels(view, list), /活动场景/);
});

test("stable completes its confirming second read even when sample one exceeds 5s", async (t) => {
  const originalNow = Date.now;
  let offset = 0;
  Date.now = () => originalNow() + offset;
  t.after(() => { Date.now = originalNow; });
  const sample = reading("one", "one", "4");
  let calls = 0;
  const port = {
    async sample() {
      calls++;
      if (calls === 1) offset = 6000;
      return sample;
    },
  };
  const selection = await openSceneSelection(null, scene, port);
  assert.equal(calls, 2);
  assert.equal(selection.initial.nodeId, "one");
});
