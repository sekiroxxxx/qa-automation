// Only the connector and visible panel observations are simulated. No desktop.
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { PluginHost } from "../dist-electron/main/plugin-host/index.js";
import { automationHandlers } from "../dist-electron/main/plugin-host/bridge.js";
import { validateGroupPlan } from "../dist-electron/main/plugin-host/result-accounting.js";
import { pluginSchema, verificationSchema } from "@qa/automation-contracts";
import {
  planSelection,
  runSelection,
} from "../../plugins/pink-editor/cases/selection-sync/index.mjs";

test(
  "one selection case through the workbench, confirmation, cleanup and offline archive",
  { timeout: 30000 },
  async (t) => {
    const root = await mkdtemp(join(import.meta.dirname, ".selection-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const pluginsDirectory = resolve(import.meta.dirname, "../../plugins");
    const projectPath = join(root, "project");
    await mkdir(join(projectPath, "assets"), { recursive: true });
    const asset = "assets/selfcheck.scene";
    const sample = join(
      pluginsDirectory,
      "pink-build/fixtures/failure-continuation/project",
      asset,
    );
    const data = JSON.parse(await readFile(sample, "utf8"));
    data.find((n) => n._name === "Main Camera")._lpos.z = 23.5;
    await writeFile(join(projectPath, asset), JSON.stringify(data));
    await copyFile(sample + ".meta", join(projectPath, asset + ".meta"));
    const target = {
      executable: join(root, "not-a-real-product"),
      projectPath,
      port: 9222,
    };
    const camera = "c9DMICJLFO5IeO07EPon7U",
      light = "c0y6F5f+pAvI805TdmxIjx";
    const clicks = [],
      releases = [];
    let current = camera,
      connections = 0;
    const view = () => ({
      nodeId: current,
      inspector: {
        nodeId: current,
        name: current === camera ? "Main Camera" : "Main Light",
        position: {
          y: current === camera ? 10 : 0,
          z: current === camera ? 23.5 : 0,
        },
      },
    });
    const dependencies = {
      async connect(options) {
        assert.equal(options.attachOnly, true);
        assert.equal(options.project, projectPath);
        connections++;
        return {
          mode: "attached",
          pid: 1,
          startedAt: "test",
          identity: { windowId: 1 },
          async verify() {},
          page: {
            mouse: {
              async click(x) {
                current = x === 1 ? light : camera;
                clicks.push(current);
              },
            },
          },
          async finish(ok) {
            releases.push(ok);
          },
        };
      },
      async observe() {
        return {
          initial: view(),
          async read() {
            return view();
          },
          async pointFor(from, to) {
            assert.equal(current, from);
            return { x: to === light ? 1 : 2, y: 0 };
          },
        };
      },
    };
    let failArchive = false,
      preventAttach = false;
    t.mock.module("../../plugins/pink-editor/cases/selection-sync/index.mjs", {
      namedExports: {
        planSelection,
        async runSelection(input) {
          if (failArchive)
            await mkdir(join(input.outputDirectory, "record.json.tmp"));
          if (preventAttach)
            return runSelection(input, {
              ...dependencies,
              async connect() {
                throw Error("未找到指定窗口");
              },
            });
          return runSelection(input, dependencies);
        },
      },
    });
    const options = {
      pluginsDirectory,
      outputDirectory: join(root, "automation"),
      dataDirectory: join(root, "plugins"),
      nodePath: process.execPath,
    };
    const command = (...args) =>
      JSON.parse(
        execFileSync(
          process.execPath,
          [
            resolve(import.meta.dirname, "../scripts/editor-selection.mjs"),
            "--data",
            root,
            ...args,
          ],
          { encoding: "utf8" },
        ),
      );
    assert.equal(
      command("--executable", target.executable, "--project", projectPath).plan
        .expectedItems[0].verification.checks.length,
      9,
    );
    const host = new PluginHost(options);
    t.after(() => host.shutdown());
    const pluginId = "pink-editor",
      chainId = "editor";
    const catalog = await host.load(pluginId);
    assert.deepEqual(catalog.errors, []);
    const descriptor = catalog.plugins[0],
      chain = descriptor.chains[0];
    assert.equal(chain.supportsItemVerification, true);
    assert.equal(
      pluginSchema.safeParse({
        ...descriptor,
        chains: [{ ...chain, supportsPlatformVerification: true }],
      }).success,
      false,
    );
    const api = automationHandlers(() => host);
    async function run(requestId, parameters) {
      const request = {
        requestId,
        chainId,
        target,
        title: chain.title,
        collection: {
          pluginId,
          chainId,
          revision: chain.revision,
          title: chain.title,
          id: "selection",
          cases: [
            {
              caseId: "editor.selection-sync",
              instanceId: "selection-01",
              parameters,
            },
          ],
        },
      };
      const context = { draftId: requestId, inputRev: 1 };
      const plan = await api.previewTask(pluginId, request, context);
      assert.equal(plan.plannedSubmissions, 0);
      assert.equal(plan.resolvedCount, 1);
      assert.equal(connections, releases.length);
      const verified = plan.expectedItems[0].verification;
      assert.equal(verified.checks.length, 9);
      assert.ok(verified.checks.every((c) => c.required && c.expected != null));
      assert.equal(verificationSchema.safeParse(verified).success, false);
      assert.throws(() =>
        validateGroupPlan(request, plan, undefined, false, false, false),
      );
      assert.throws(() =>
        validateGroupPlan(request, plan, undefined, false, true, false),
      );
      assert.throws(() =>
        validateGroupPlan(request, plan, undefined, true, false, false),
      );
      assert.throws(() =>
        validateGroupPlan(
          request,
          { ...plan, expectedItems: [] },
          undefined,
          false,
          false,
          true,
        ),
      );
      const confirm = { ...context, hostId: plan.hostId, chainId, requestId };
      await assert.rejects(
        api.startTask(pluginId, plan.id, { ...confirm, hostId: "wrong" }),
      );
      const task = await api.startTask(pluginId, plan.id, confirm);
      await assert.rejects(api.startTask(pluginId, plan.id, confirm));
      const ref = { pluginId, taskId: task.id };
      let detail;
      do {
        await delay(15);
        detail = await api.taskDetail(ref);
      } while (detail.reportState === "pending");
      if (failArchive) {
        assert.equal(detail.archive.status, "failed");
        assert.equal(detail.host.archiveVerified, false);
        return { ref, detail };
      }
      assert.equal(detail.host.origin.pluginVersion, descriptor.version);
      assert.match(
        detail.host.origin.pluginSource.codeDigest,
        /^[a-f0-9]{64}$/,
      );
      assert.equal(
        detail.host.archiveVerified,
        true,
        JSON.stringify(detail.host.issues),
      );
      assert.equal(detail.host.canControl, false);
      assert.equal(detail.task.items.length, 1);
      assert.deepEqual(detail.task.items[0].nativeTasks, []);
      assert.deepEqual(
        detail.record.preview.expectedItems[0].verification,
        verified,
      );
      const report = JSON.parse(await host.artifact(ref, "selection"));
      assert.equal(report.taskId, ref.taskId);
      if (preventAttach) {
        assert.equal(detail.task.outcome, "blocked");
        assert.equal(report.actions.length, 0);
        assert.ok(
          report.checks.every(
            (c) => c.status === "skipped" && c.actual == null,
          ),
        );
        return { ref, detail, report };
      }
      assert.equal(report.actions.length, 3);
      assert.equal(report.settled, true);
      assert.deepEqual(
        report.checks.slice(-3).map((c) => c.actual),
        [true, true, true],
      );
      return { ref, detail, report };
    }
    const good = await run("positive", {});
    assert.equal(good.detail.task.outcome, "passed");
    const negative = await run("negative", { middleExpectedY: 999 });
    assert.equal(negative.detail.task.outcome, "failed");
    assert.deepEqual(
      negative.report.checks
        .filter((c) => c.status === "failed")
        .map((c) => [c.id, c.expected, c.actual]),
      [["step-2.position-y", 999, 10]],
    );
    assert.equal(negative.report.checks[5].status, "passed");
    assert.equal(connections, 2);
    assert.deepEqual(releases, [true, true]);
    assert.deepEqual(clicks, [
      light,
      camera,
      light,
      camera,
      light,
      camera,
      light,
      camera,
    ]);
    assert.deepEqual(await api.listPendingStarts(), []);
    preventAttach = true;
    await run("attach-blocked", {});
    preventAttach = false;
    failArchive = true;
    const unsaved = await run("archive-unwritable", {});
    await host.shutdown();
    assert.equal(
      command("--view", good.ref.taskId).archive.archiveVerified,
      true,
    );

    // No plugin is loaded on replay. Modify only disposable copies of this run.
    const reader = new PluginHost(options);
    t.after(() => reader.shutdown());
    const failure = await reader.detail(unsaved.ref);
    assert.equal(failure.archive.status, "failed");
    assert.match(failure.archive.reason, /归档写入失败/);
    assert.equal(failure.host.archiveVerified, false);
    assert.equal(failure.task.outcome, "unknown");
    const failedDir = reader.runDirectory(negative.ref);
    const failedProof = join(failedDir, "selection/result.json");
    const failedPath = join(failedDir, "record.json");
    const failedOriginal = await readFile(failedPath, "utf8");
    assert.equal(
      (await reader.detail(negative.ref)).host.archiveVerified,
      true,
    );
    for (const change of [
      (checks) => checks.splice(0),
      (checks) => checks.splice(3, 1),
      (checks) => checks.splice(5, 1),
      (checks) => checks.pop(),
      (checks) => (checks[3].expected = 888),
      (checks) => (checks[3].actual = 20),
      (checks) => (checks[3].status = "passed"),
    ]) {
      const copy = JSON.parse(failedOriginal);
      change(copy.task.items[0].checks);
      await writeFile(failedPath, JSON.stringify(copy));
      const partial = await reader.detail(negative.ref);
      assert.equal(partial.host.archiveVerified, false, String(change));
      assert.equal(partial.task.outcome, "failed");
      assert.equal(partial.record.task.outcome, "failed");
    }
    await writeFile(failedPath, failedOriginal);
    await writeFile(failedProof, "{}");
    for (const deleted of [false, true]) {
      if (deleted) await rm(failedProof);
      const damaged = await reader.detail(negative.ref);
      assert.equal(damaged.host.archiveVerified, false);
      assert.equal(damaged.record.task.outcome, "failed");
      assert.equal(damaged.task.outcome, "failed");
      assert.match(damaged.task.errors.join(" "), /证据无法核实/);
    }
    assert.equal(await readFile(failedPath, "utf8"), failedOriginal);
    const { ref } = good;
    const dir = join(options.outputDirectory, pluginId, ref.taskId);
    const file = join(dir, "record.json");
    const original = await readFile(file, "utf8");
    assert.equal((await reader.detail(ref)).task.outcome, "passed");
    await assert.rejects(reader.stop(ref));
    for (const change of [
      (checks) => checks.pop(),
      (checks) => checks.push(checks[0]),
      (checks) => (checks[0].id = "other"),
      (checks) => delete checks[1].actual,
      (checks) => (checks[3].expected = 999),
      (checks) => (checks[3].actual = 999),
      (checks) => (checks[8].actual = false),
      (_, item) => (item.evidence = []),
      (_, item) => (item.nativeTasks = [{ id: "fake", state: "success" }]),
      (_, item) => (item.platformId = "fake"),
      (_, item) => (item.instanceId = "unknown"),
      (_, item, r) => r.preview.expectedItems[0].verification.checks.pop(),
    ]) {
      const r = JSON.parse(original),
        item = r.task.items[0];
      change(item.checks, item, r);
      await writeFile(file, JSON.stringify(r));
      assert.equal(
        (await reader.detail(ref)).task.outcome,
        "unknown",
        String(change),
      );
    }
    const detached = new PluginHost({
      ...options,
      dataDirectory: join(root, "empty"),
    });
    t.after(() => detached.shutdown());
    const unusable = JSON.parse(original);
    unusable.preview.canStart = false;
    await writeFile(file, JSON.stringify(unusable));
    assert.equal((await detached.detail(ref)).host.archiveVerified, false);
    await writeFile(file, original);
    assert.equal((await reader.detail(ref)).task.outcome, "passed");
    await rm(join(dir, "selection/result.json"));
    const missing = await reader.detail(ref);
    assert.equal(missing.record.task.outcome, "passed");
    assert.equal(missing.task.outcome, "unknown");
    assert.equal(await readFile(file, "utf8"), original);
    assert.equal(
      (await reader.list("archive")).tasks.find((v) => v.id === ref.taskId)
        .outcome,
      "unknown",
    );
    // Same module path in a disposable installation. Changes after the first
    // import must not acquire the identity of the previously loaded version.
    const layout = join(root, "layout");
    for (const file of [
      "plugins/pink-editor",
      "plugins/pink-build/dist/connectors",
      "plugins/pink-build/package.json",
      "plugins/pink-build/qa-plugin.json",
    ])
      await cp(resolve(pluginsDirectory, "..", file), join(layout, file), {
        recursive: true,
      });
    const reload = async () => {
      const copy = new PluginHost({
        ...options,
        pluginsDirectory: join(layout, "plugins"),
      });
      try {
        return await copy.load(pluginId);
      } finally {
        await copy.shutdown();
      }
    };
    assert.equal((await reload()).plugins[0].version, descriptor.version);
    for (const file of [
      "plugins/pink-editor/shared/scene-panels.mjs",
      "plugins/pink-build/dist/connectors/session.js",
    ]) {
      const path = join(layout, file),
        contents = await readFile(path, "utf8");
      await writeFile(path, contents + "\n");
      assert.match(
        (await reload()).errors.join(" "),
        file.includes("/shared/")
          ? /执行器代码或用例目录已变化/
          : /读取器或 PinK 连接器已变化/,
      );
      await writeFile(path, contents);
    }
  },
);
