import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { openSceneSelection } from "../../../../examples/pink-editor/scene-selection.mjs";
import { planSelection, runSelection } from "./index.mjs";

const assets = new URL("../../../pink-build/fixtures/failure-continuation/project/assets/", import.meta.url);
const scene = { url: "db://assets/selfcheck.scene", uuid: "67342b60-b0c8-43b6-a1d1-0a801a972819" };
const light = { id: "c0y6F5f+pAvI805TdmxIjx", name: "Main Light", y: "0", z: "0" };
const camera = { id: "c9DMICJLFO5IeO07EPon7U", name: "Main Camera", y: "10", z: "23.5" };

// One disposable project, a real reader and independent simulated Webview values.
async function sample(t, scenario, parameters = {}) {
  const root = await mkdtemp(join(import.meta.dirname, ".observation-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectPath = join(root, "project");
  const dir = join(projectPath, "assets");
  await mkdir(dir, { recursive: true });
  const file = join(dir, "selfcheck.scene");
  const data = JSON.parse(await readFile(new URL("selfcheck.scene", assets), "utf8"));
  data.find((n) => n._id === camera.id)._lpos.z = 23.5;
  await writeFile(file, JSON.stringify(data));
  await copyFile(new URL("selfcheck.scene.meta", assets), file + ".meta");
  const target = { executable: join(root, "PinK"), projectPath, port: 9222 };
  const plan = JSON.parse(JSON.stringify(await planSelection({ target, parameters })));
  const abort = new AbortController();
  const clicks = [], finishes = [];
  let current = camera, attachments = 0, readsAfterClick = 0, switched = false;
  if (scenario === "stale-plan") await writeFile(file, JSON.stringify(data) + "\n");
  const session = {
    mode: "attached", pid: 10, startedAt: "test", identity: { windowId: 1 },
    async verify() { return this.identity; },
    page: { mouse: { async click(x) {
      current = x === 10 ? light : camera;
      clicks.push(current.name);
      if (scenario === "cancel") abort.abort();
      if (scenario === "pending-click") return new Promise(() => {});
    } } },
    async finish(settled) {
      finishes.push(settled);
      if (!settled) throw Object.assign(Error("未决"), { code: "PINK_USAGE_UNRESOLVED" });
      if (scenario === "disconnect") throw Error("断开未确认");
    },
  };
  const result = await runSelection({
    target, parameters, plan, taskId: "offline", signal: abort.signal, outputDirectory: root,
  }, {
    async connect(input) {
      attachments++;
      assert.equal(input.attachOnly, true);
      if (scenario === "attach-scene") {
        data.find((n) => n._id === camera.id)._lpos.y = 27;
        await writeFile(file, JSON.stringify(data));
      }
      if (scenario === "attach-cancel") {
        abort.abort();
        const cause = abort.signal.reason;
        throw new AggregateError([cause, Error("释放失败")], "接入清理失败", { cause });
      }
      return session;
    },
    observe: openSceneSelection,
    panels: {
      async sample(nodeId) {
        if (nodeId && !switched && scenario === "locate-meta-" + clicks.length) {
          switched = true;
          await writeFile(file + ".meta", (await readFile(file + ".meta", "utf8")) + "\n");
        }
        if (scenario === "late-read" && clicks.length > readsAfterClick) {
          readsAfterClick++;
          t.mock.timers.tick(11000);
        }
        if (nodeId && scenario === "covered") throw Error("目标行被遮挡");
        if (scenario === "unresponsive" && clicks.length) return new Promise(() => {});
        if (scenario === "stalled-after-marker" && clicks.length && readsAfterClick++ > 0)
          return new Promise(() => {});
        if (scenario === "tab-changed" && nodeId && clicks.length && !switched) {
          switched = true;
          return { tab: "other.scene", frame: "other", surface: { url: "db://assets/other.scene", ready: true },
            hierarchy: { ids: ["other"], selected: [] }, properties: null };
        }
        const runtime = scenario === "reopen" && clicks.length ? "other" : "first";
        const stale = scenario === "old-marker" || scenario === "stalled-after-marker";
        return {
          tab: "selfcheck.scene", frame: "canvas", surface: { url: scene.url, ready: true },
          hierarchy: { ids: [scene.uuid, camera.id, light.id], selected: [current.id], label: current.name },
          properties: {
            key: JSON.stringify([scene.url, runtime, 2, [stale ? camera.id : current.id]]),
            names: [current.name],
            axes: [["z", current.z], ["y", current.y], ["x", "0"]],
          },
          point: { x: nodeId === light.id ? 10 : 20, y: 10 },
        };
      },
    },
  });
  const report = JSON.parse(await readFile(join(root, result.evidence[0].path), "utf8"));
  if (!["stale-plan", "attach-cancel", "attach-scene"].includes(scenario))
    assert.equal(report.initial?.nodeId, camera.id, report.error);
  return { result, report, clicks, finishes, attachments };
}

test("selection materials stay pinned through attachment, location and restoration", async (t) => {
  for (const scenario of ["attach-scene", "locate-meta-0", "locate-meta-1", "locate-meta-2", "locate-meta-3"]) {
    const { result, report, clicks, finishes } = await sample(t, scenario);
    const sent = scenario === "attach-scene" ? 0 : Number(scenario.at(-1));
    assert.deepEqual(clicks, [light.name, camera.name, light.name].slice(0, sent));
    assert.equal(report.materialMismatch.phase, scenario === "attach-scene" ? "initial" :
      sent === 3 ? "restore" : "step-" + (sent + 1));
    assert.notDeepEqual(report.materialMismatch.actual, report.plan.hashes);
    assert.equal(result.checks.find(c => c.id === "files-unchanged").actual, false);
    assert.equal(result.status, sent ? "unknown" : "blocked");
    assert.deepEqual(finishes, [!sent]);
    assert.equal(result.handoff.released, !sent);
    assert.equal(result.handoff.pending, !!sent);
    if (!sent) assert.match(result.reason, /重新预览/);
  }
  const clean = await sample(t, "unchanged");
  assert.equal(clean.result.status, "passed");
  assert.deepEqual(clean.clicks, [light.name, camera.name, light.name, camera.name]);
  assert.deepEqual(clean.finishes, [true]);
});

test("only a wrong middle Y fails, without suppressing the final selection or recovery", async (t) => {
  const { result, report, clicks, finishes } = await sample(t, "negative", { middleExpectedY: 999 });
  assert.equal(result.status, "failed");
  assert.deepEqual(result.checks.filter((c) => c.status !== "passed").map((c) => c.id), ["step-2.position-y"]);
  assert.equal(report.firstDifference.expected, 999);
  assert.equal(report.firstDifference.actual, 10);
  assert.equal(report.plan.nodes[1].y, 10);
  assert.equal(report.actions[1].observation.inspector.position.z, 23.5);
  assert.deepEqual(clicks, [light.name, camera.name, light.name, camera.name]);
  assert.deepEqual(finishes, [true]);
});

test("a new runtime after dispatch forbids further input and leaves handoff unresolved", async (t) => {
  const { result, report, clicks, finishes } = await sample(t, "reopen");
  assert.equal(result.status, "unknown");
  assert.equal(JSON.parse(report.lastOwnership.inspector)[1], "other");
  assert.equal(result.checks[0].status, "unknown");
  assert.equal(result.checks[2].status, "skipped");
  assert.deepEqual(clicks, [light.name]);
  assert.deepEqual(finishes, [false]);
});

test("cancellation leaves later steps skipped and restores a confirmed selection", async (t) => {
  const { result, clicks, finishes } = await sample(t, "cancel");
  assert.equal(result.status, "stopped");
  assert.equal(result.checks[2].status, "skipped");
  assert.deepEqual(clicks, [light.name, camera.name]);
  assert.deepEqual(finishes, [true]);
});

test("a transient scene change before step two forbids a later recovery click", async (t) => {
  const { result, report, clicks, finishes } = await sample(t, "tab-changed");
  assert.equal(result.status, "unknown");
  assert.equal(result.checks[2].status, "skipped");
  assert.equal(report.lastOwnership.scene, "db://assets/other.scene");
  assert.deepEqual(clicks, [light.name]);
  assert.deepEqual(finishes, [false]);
});

test("file drift blocks attachment even if the saved positions still match", async (t) => {
  const { result, attachments } = await sample(t, "stale-plan");
  assert.equal(result.status, "blocked");
  assert.equal(attachments, 0);
  assert.ok(result.checks.every((c) => c.status === "skipped"));
});

test("a release error cannot be counted as success", async (t) => {
  const { result, finishes } = await sample(t, "disconnect");
  assert.equal(result.status, "unknown");
  assert.equal(result.checks.find((c) => c.id === "release").status, "unknown");
  assert.deepEqual(finishes, [true]);
});

test("a cancelled attachment with failed cleanup is not a clean stop", async (t) => {
  const { result, finishes } = await sample(t, "attach-cancel");
  assert.equal(result.status, "unknown");
  assert.equal(result.checks.find((c) => c.id === "release").reason, "接入清理失败");
  assert.deepEqual(finishes, []);
});

test("no field is observed when the first target cannot be clicked", async (t) => {
  const { result, clicks, finishes } = await sample(t, "covered");
  assert.equal(result.status, "unknown");
  assert.ok(result.checks.slice(0, 6).every((c) => c.status === "skipped" && !("actual" in c)));
  assert.deepEqual(clicks, []);
  assert.deepEqual(finishes, [true]);
});

for (const scenario of ["old-marker", "stalled-after-marker"]) {
  test(`preserve last actual owner without a stable view: ${scenario}`, async (t) => {
    const { result, report, clicks, finishes } = await sample(t, scenario);
    assert.equal(result.status, "unknown");
    assert.deepEqual(report.lastOwnership.selected, [light.id]);
    assert.deepEqual(JSON.parse(report.lastOwnership.inspector)[3], [camera.id]);
    assert.deepEqual(clicks, [light.name]);
    assert.deepEqual(finishes, [false]);
  });
}

for (const scenario of ["pending-click", "unresponsive"]) {
  test(`no retry or settled release after a timeout: ${scenario}`, async (t) => {
    const { result, report, clicks, finishes } = await sample(t, scenario);
    assert.equal(result.status, "unknown");
    assert.match(report.error, /超时/);
    assert.equal(report.actions[0].input, "unconfirmed");
    assert.equal(report.lastOwnership, null);
    assert.deepEqual(clicks, [light.name]);
    assert.deepEqual(finishes, [false]);
  });
}

test("a matching target reading returned after the polling deadline is still confirmed", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const { result, report, clicks, finishes } = await sample(t, "late-read");
  assert.equal(result.status, "passed");
  assert.equal(result.checks.length, 9);
  assert.ok(result.checks.every((c) => c.status === "passed"));
  assert.ok(report.actions.every((a) => a.input === "confirmed"));
  assert.deepEqual(clicks, [light.name, camera.name, light.name, camera.name]);
  assert.deepEqual(finishes, [true]);
});
