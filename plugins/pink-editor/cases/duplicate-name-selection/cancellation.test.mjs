import assert from "node:assert/strict";
import { appendFile, copyFile, mkdir, mkdtemp, readFile, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Run the installed case logic and selection reader with offline panel observations.
test("duplicate-name cancellation preserves material and assertion evidence", async (t) => {
  let connect;
  t.mock.module("../../../pink-build/dist/connectors/index.js", {
    namedExports: { openPink: (options) => connect(options) },
  });
  t.mock.module("../../shared/scene-panels.mjs", {
    namedExports: { scenePanels: (session) => session.panels },
  });
  const { planDuplicateNameSelection, runDuplicateNameSelection } = await import("./index.mjs");
  const root = await mkdtemp(join(tmpdir(), "pink-pair-stop-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = "duplicate-name-selection.scene";
  const ids = ["c0y6F5f+pAvI805TdmxIjx", "c9DMICJLFO5IeO07EPon7U"];
  const positions = [[-4, 2, 7], [9, 10, 23.5]];

  for (const mode of ["clean", "changed", "missing", "attach", "restore", "late",
    "release-drift", "release-missing", "attach-missing-cleanup"]) {
    const projectPath = join(root, mode), meta = join(projectPath, "assets", file + ".meta");
    await mkdir(join(projectPath, "assets"), { recursive: true });
    for (const name of [file, file + ".meta"])
      await copyFile(join(import.meta.dirname, "fixtures", name), join(projectPath, "assets", name));
    const target = { projectPath, executable: join(root, "offline") };
    const parameters = { expectPreviousY: mode === "late" };
    const plan = await planDuplicateNameSelection({ target, parameters });
    const stop = new AbortController(), clicks = [], finishes = [];
    let current = 0;
    connect = async ({ signal }) => {
      if (mode.startsWith("attach")) {
        if (mode === "attach-missing-cleanup") await unlink(meta);
        else await appendFile(meta, "\n");
        stop.abort();
        if (mode === "attach-missing-cleanup")
          throw new AggregateError([signal.reason, Error("disconnect failed")],
            "PinK 清理连接时出错，失败步骤包括 接入、断开连接", { cause: signal.reason });
        signal.throwIfAborted();
      }
      return {
        mode: "attached", pid: 42, startedAt: "test",
        identity: { windowId: 1, project: projectPath, executable: target.executable },
        async verify() {},
        page: { mouse: { async click(x) { current = x; clicks.push(x); } } },
        panels: { async sample(id) {
          if (id && mode !== "late" && (mode !== "restore" || current === 1)) {
            if (mode === "missing") await unlink(meta);
            if (mode === "changed" || mode === "restore") await appendFile(meta, "\n");
            stop.abort();
          }
          return {
            tab: file, frame: "scene", surface: { url: plan.scene.url, ready: true },
            hierarchy: { ids: [plan.scene.uuid, ...ids], selected: [ids[current]], label: "QA Pair" },
            properties: {
              key: JSON.stringify([plan.scene.url, "runtime", 1, [ids[current]]]), names: ["QA Pair"],
              axes: ["x", "y", "z"].map((axis, i) => [axis, String(positions[current][i])]),
            },
            point: { x: ids.indexOf(id), y: 1 },
          };
        } },
        async finish(settled) {
          finishes.push(settled);
          if (mode === "late") stop.abort();
          if (mode === "release-drift") await appendFile(meta, "\n");
          if (mode === "release-missing") await unlink(meta);
        },
      };
    };
    const result = await runDuplicateNameSelection({
      target, parameters, plan, taskId: mode, instanceId: "pair",
      signal: stop.signal, outputDirectory: projectPath,
    });
    const raw = JSON.parse(await readFile(join(projectPath, result.evidence[0].path), "utf8"));
    const check = id => raw.checks.find(c => c.id === id);
    assert.equal(stop.signal.aborted, true, mode);
    assert.deepEqual(clicks, mode === "late" ? [1, 0] : mode === "restore" ? [1] : [], mode);
    assert.deepEqual(finishes, mode.startsWith("attach") ? [] : [mode !== "restore"]);
    const pending = mode === "restore" || mode === "attach-missing-cleanup";
    assert.equal(result.handoff.pending, pending);
    assert.equal(result.handoff.released, !pending);
    if (mode === "late") {
      assert.equal(result.status, "failed");
      assert.equal(raw.firstDifference.id, "switch.position-y");
      assert.deepEqual([raw.firstDifference.expected, raw.firstDifference.actual], [2, 10]);
      assert.equal(result.handoff.restoration, "restored");
    } else if (mode === "clean") {
      assert.equal(result.status, "stopped");
      assert.equal(result.handoff.restoration, "unchanged");
      assert.equal(check("files").status, "passed");
    } else {
      assert.equal(result.handoff.restoration, pending ? "unknown" : "unchanged");
      assert.equal(check("files").status, mode.includes("missing") ? "unknown" : "failed");
      assert.equal(result.status, mode.includes("missing") || pending ? "unknown" : "blocked");
      assert.ok(result.handoff.reason.includes(check("files").reason));
      if (mode === "attach-missing-cleanup") {
        assert.equal(check("release").status, "unknown");
        assert.match(result.reason, /断开连接/);
        assert.match(result.reason, /无法复核场景或元数据/);
        assert.equal(result.handoff.reason, result.reason);
      } else assert.equal(result.reason, check("files").reason);
      if (mode.startsWith("release-")) {
        assert.equal(check("release").status, "passed");
        assert.deepEqual(raw.beforeRelease, plan.hashes);
        if (mode === "release-missing") {
          assert.equal(check("files").actual, undefined);
          assert.equal(raw.after, undefined);
        } else assert.notEqual(raw.after.meta, plan.hashes.meta);
      }
    }
  }
});
