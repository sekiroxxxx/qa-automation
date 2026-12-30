// Opt-in. Real suite host, plugins, CLI and evidence. Replace only editor I/O.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { portableSuite } from "../dist-electron/domain/automation/suite.js";
import { automationHandlers } from "../dist-electron/main/plugin-host/bridge.js";
import { PluginHost } from "../dist-electron/main/plugin-host/index.js";
import { digest } from "../dist-electron/main/plugin-host/start-ledger.js";
import {
  planSelection,
  runSelection,
} from "../../plugins/pink-editor/cases/selection-sync/index.mjs";

const read = async (file) => JSON.parse(await readFile(file, "utf8"));
const sample = (name) =>
  read(resolve(import.meta.dirname, "../examples/" + name + ".json"));

test("portable suites reject local roots and retain relative references", async () => {
  const suite = await sample("pink-web-only");
  const step = suite.steps[0];
  const parameters = step.collection.groups[0].members[0].parameters;
  for (const value of [
    "file:/Users/qa/scene",
    "file:C:/QA/sample",
    "file:C:\\QA\\sample",
    "FILE:///D:/case",
    "\\QA\\scene",
  ]) {
    parameters.value = false;
    step.materialIds = [value];
    assert.throws(() => portableSuite(suite), /本机路径/);
    step.materialIds = ["web-debug"];
    parameters.value = { $material: value };
    assert.throws(() => portableSuite(suite), /本机路径/);
  }
  parameters.value = { $material: "web-debug" };
  step.materialIds.push(
    "assets\\level",
    "db://assets/scene",
    "https://example.org/file:/sample",
  );
  assert.deepEqual(portableSuite(suite), suite);
});

test(
  "independent PinK steps keep their own binding, scene, receipt and repeat",
  { timeout: 60000 },
  async (t) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "suite-bindings-")),
    );
    t.after(() => rm(root, { recursive: true, force: true }));
    const pluginsDirectory = resolve(import.meta.dirname, "../../plugins");
    const executable = join(root, "PinK.exe");
    await mkdir(join(root, "resources/app"), { recursive: true });
    await writeFile(executable, "offline");
    await writeFile(
      join(root, "resources/app/product.json"),
      JSON.stringify({
        nameShort: "PinK",
        pinkVersion: "fixture",
        commit: "fixture",
      }),
    );
    const environments = {},
      hashes = {},
      calls = [];
    const heights = { alpha: 10, beta: 27 };
    const scene = (id) => join(root, id, "assets/selfcheck.scene");
    for (const [id, y] of Object.entries(heights)) {
      const projectPath = join(root, id);
      await cp(
        join(
          pluginsDirectory,
          "pink-build/fixtures/failure-continuation/project",
        ),
        projectPath,
        { recursive: true },
      );
      const data = await read(scene(id));
      Object.assign(data.find((n) => n._name === "Main Camera")._lpos, {
        y,
        z: 83,
      });
      await writeFile(scene(id), JSON.stringify(data));
      hashes[id] = createHash("sha256")
        .update(await readFile(scene(id)))
        .digest("hex");
      environments[id] = {
        executable,
        projectPath,
        port: id === "alpha" ? 9341 : 9342,
      };
    }
    const input = (order = ["alpha", "beta"]) => ({
      requestId: randomUUID(),
      draftId: randomUUID(),
      inputRev: 1,
      suite: {
        ...example,
        steps: order.map((stepId) => ({
          ...structuredClone(example.steps[0]),
          stepId,
        })),
      },
      environment: {
        ...environments.alpha,
        version: "fixture",
        materialsPath: join(root, "unused"),
      },
      stepEnvironments: { beta: { ...environments.beta } },
    });
    const example = await sample("pink-editor-only");
    const suiteFile = join(root, "suite.json"),
      mapFile = join(root, "bindings.json");
    async function cli(data, issue) {
      await writeFile(suiteFile, JSON.stringify(data.suite));
      await writeFile(mapFile, JSON.stringify(data.stepEnvironments));
      const result = spawnSync(
        process.execPath,
        [
          resolve(import.meta.dirname, "../scripts/suite.mjs"),
          "--data",
          root,
          "--suite",
          suiteFile,
          "--executable",
          executable,
          "--project",
          environments.alpha.projectPath,
          "--port",
          "9341",
          "--version",
          "fixture",
          "--step-environments",
          mapFile,
        ],
        { encoding: "utf8" },
      );
      assert.equal(result.status, issue ? 1 : 0, result.stderr);
      if (!issue) return JSON.parse(result.stdout);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, issue);
      assert.doesNotMatch(result.stderr, /\n\s+at |file:\/\//);
    }
    const check = (plan, order) => {
      assert.deepEqual(
        plan.steps.map((s) => s.request.suite.stepId),
        order,
      );
      for (const [i, id] of order.entries()) {
        const { request, preview } = plan.steps[i];
        assert.deepEqual(
          request.target,
          id === "alpha"
            ? { ...environments.alpha, version: "fixture" }
            : environments.beta,
        );
        assert.equal(
          preview.materials.find((m) => m.id === "assets/selfcheck.scene")
            .sha256,
          hashes[id],
        );
        assert.equal(
          preview.expectedItems[0].verification.checks.find(
            (c) => c.id === "step-2.position-y",
          ).expected,
          heights[id],
        );
        assert.equal(preview.plannedSubmissions, 0);
      }
    };
    const reversed = ["beta", "alpha"];
    check(await cli(input(reversed)), reversed);
    const stale = input();
    stale.suite.steps[1].collection.cases[0].caseRevision = "other";
    await cli(stale, /步骤 2.*修订/);
    const wrong = input();
    wrong.suite.steps[1].followStepId = "alpha";
    await cli(wrong, /beta.*续接.*alpha/);
    const incomplete = input();
    delete incomplete.stepEnvironments.beta.port;
    await cli(incomplete, /stepEnvironments.beta.port/);
    const invalid = input();
    invalid.stepEnvironments = { ["__proto__"]: environments.beta };
    await cli(invalid, /无效的步骤编号/);

    t.mock.module("../../plugins/pink-editor/cases/selection-sync/index.mjs", {
      namedExports: {
        planSelection,
        runSelection: (data) => {
          const id = data.suite.stepId;
          const [light, camera] = data.plan.nodes;
          let selected = camera;
          const readView = () => ({
            nodeId: selected.id,
            inspector: {
              nodeId: selected.id,
              name: selected.name,
              position: { y: selected === camera ? heights[id] : 0, z: 83 },
            },
          });
          return runSelection(data, {
            async connect({ pink, project, port, attachOnly }) {
              calls.push({ executable: pink, projectPath: project, port });
              assert.equal(attachOnly, true);
              return {
                pid: port,
                startedAt: "fixture",
                mode: "attached",
                identity: { executable: pink, project, windowId: 1 },
                async verify() {},
                async finish() {},
                page: {
                  mouse: {
                    async click(x) {
                      selected = x === 1 ? light : camera;
                    },
                  },
                },
              };
            },
            async observe() {
              return {
                initial: readView(),
                async read() {
                  return readView();
                },
                async pointFor(_, to) {
                  return { x: to === light.id ? 1 : 2, y: 0 };
                },
              };
            },
          });
        },
      },
    });
    const host = new PluginHost({
      pluginsDirectory,
      dataDirectory: join(root, "plugins"),
      outputDirectory: join(root, "automation"),
      nodePath: process.execPath,
    });
    t.after(() => host.shutdown());
    const api = automationHandlers(() => host);
    assert.deepEqual(
      (await host.load(["pink-editor", "pink-build"])).errors,
      [],
    );
    const previews = t.mock.method(host, "preview");
    await assert.rejects(api.previewSuite(invalid), /无效的步骤编号/);
    await assert.rejects(api.previewSuite(wrong), /beta.*续接.*alpha/);
    await assert.rejects(api.previewSuite(input(["alpha"])), /不存在.*beta/);
    assert.equal(previews.mock.callCount(), 0);
    const legacy = input();
    delete legacy.stepEnvironments;
    legacy.suite = await sample("pink-suite");
    delete legacy.environment.materialsPath;
    const combined = await api.previewSuite(legacy);
    assert.deepEqual(
      combined.steps.map((s) => s.preview.plannedSubmissions),
      [0, 1],
    );
    assert.ok(!Object.hasOwn(combined.input, "stepEnvironments"));
    const execute = async ({ confirmation }) => {
      const { runId } = await api.startSuite(confirmation);
      assert.deepEqual(await api.startSuite(confirmation), { runId });
      for (let n = 0; n < 200; n++) {
        const report = await api.suiteDetail(runId);
        if (report.finishedAt) return report;
        await delay(25);
      }
      assert.fail("no terminal report");
    };
    const original = input();
    const frozen = await api.previewSuite(original);
    check(frozen, ["alpha", "beta"]);
    original.stepEnvironments.beta = environments.alpha;
    frozen.steps[1].request.target.port = 9231;
    const report = await execute(frozen);
    assert.equal(report.outcome, "passed", JSON.stringify(report.steps));
    check(report.plan, ["alpha", "beta"]);
    const repeat = input(reversed);
    repeat.repeatOf = report.runId;
    const other = await execute(await api.previewSuite(repeat));
    assert.equal(other.outcome, "passed");
    check(other.plan, reversed);
    assert.equal(other.plan.input.repeatOf, report.runId);
    assert.deepEqual(
      calls,
      ["alpha", "beta", ...reversed].map((id) => environments[id]),
    );
    const dependent = input();
    dependent.suite.steps[0].collection.cases[0].parameters.middleExpectedY = 999;
    dependent.suite.steps[1].requires = ["alpha"];
    const failed = await execute(await api.previewSuite(dependent));
    assert.equal(failed.outcome, "failed");
    assert.equal(failed.steps[1].state, "skipped");
    const next = await api.previewSuite(input(reversed));
    await writeFile(scene("beta"), "[]");
    const blocked = await execute(next);
    assert.equal(blocked.steps[0].state, "blocked");
    assert.ok(blocked.steps.every((s) => !s.taskRef));
    assert.equal(calls.length, 5);
    const file = join(root, "plugins/.suite-runs", report.runId + ".json");
    const { run } = await read(file);
    run.plan.input.stepEnvironments.beta.port = 9329;
    const { steps, input: saved } = run.plan;
    run.plan.confirmation.digest = digest({ input: saved, steps });
    await writeFile(file, JSON.stringify({ run, checksum: digest(run) }));
    await assert.rejects(api.suiteDetail(report.runId), /身份或校验/);
    assert.equal((await api.suiteDetail(other.runId)).outcome, "passed");
  },
);
