import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Builder } from "./builder.js";
import { assertCapturedTaskParameters } from "./build-task-values.js";
import { createStepBuildPort } from "./build-steps-runtime.js";
import { ExecutionContext, ConfigurationOperationError } from "./configuration-context.js";
import { configurationErrorDetail } from "./configuration-diagnostics.js";
import { ConfigurationOperations, type ConfigurationPort } from "./configuration-operations.js";
import type { CaseValue } from "./finalized-cases.js";
import { waitFor, WaitTimeoutError, type Task } from "./common.js";

test("runtime adapter captures declared fields with independent scene metadata without launching PinK", async () => {
  const project = await mkdtemp(join(tmpdir(), "pink-step-capture-"));
  let runtime: Awaited<ReturnType<typeof createStepBuildPort>> | undefined;
  try {
    await mkdir(join(project, "assets"));
    await writeFile(join(project, "assets/a.scene"), "{}");
    await writeFile(join(project, "assets/a.scene.meta"), '{"uuid":"scene-A"}');
    const identity = { executable: "offline.exe", project, windowId: 1 };
    const session = new ExecutionContext(identity, async () => identity);
    const values: Record<string, CaseValue> = {
      name: "QA",
      buildPath: "project://build",
      outputName: "mobile",
      startScene: "scene-A",
      scenes: ["db://assets/a.scene"],
      debug: false,
      "packages.web-mobile.orientation": "portrait",
    };
    const port: ConfigurationPort = {
      inspect: async (field) => ({
        value: structuredClone(values[field]),
        kind: Array.isArray(values[field])
          ? "array"
          : typeof values[field] === "boolean"
            ? "boolean"
            : "string",
        selector: "offline",
        disabled: false,
      }),
      read: async (field) => (await port.inspect(field))!,
      set: async () => assert.fail("capture is read-only"),
      restoreControl: async () => assert.fail("capture is read-only"),
      alerts: async () => [],
      primaryBuildEnabled: async () => true,
      reopen: async () => assert.fail("no UI"),
      cancelFileChoice: async () => assert.fail("no UI"),
    };
    const bind = () =>
      session.bind("web-mobile", "mobile", 1, async () => ({ title: "mobile", generation: 1 }));
    const operations = new ConfigurationOperations(bind(), port, async () => bind());
    let observedKeys: string[] = [];
    // These are external page observations. The capture, scene lookup and snapshot verification are real.
    const builder = {
      bindHistoryPlatformTitle: (platform: string, title: string) => {
        assert.equal(platform, "web-mobile");
        assert.equal(title, "mobile");
      },
      caseDom: async () => ({ groups: [["build"]] }),
      installProbe: async (_a: unknown, _b: unknown, keys: string[]) => {
        observedKeys = keys;
      },
      baseline: async () => [],
      latestSnapshot: async () => ({ at: 1, tasks: [] }),
    } as unknown as Builder;
    const fields = ["startScene", "scenes", "packages.web-mobile.orientation"];
    runtime = await createStepBuildPort(
      builder,
      session,
      project,
      fields,
      new AbortController().signal,
    );
    const verification = {
      capturedParameters: {
        startScene: { comparison: "scene-identity" as const },
        scenes: { comparison: "scene-selection" as const },
        "packages.web-mobile.orientation": {},
      },
    };
    const capture = await runtime.port.capture(operations, fields, undefined, verification);
    assert.deepEqual(capture.values, {
      outputName: "mobile",
      startScene: "scene-A",
      scenes: ["db://assets/a.scene"],
      "packages.web-mobile.orientation": "portrait",
    });
    assert.deepEqual(observedKeys, fields);
    assert.deepEqual(capture.sceneCandidates, [{ uuid: "scene-A", path: "db://assets/a.scene" }]);
    const task: Task = {
      id: "build",
      state: "success",
      platform: "web-mobile",
      progress: 1,
      caseOptions: {
        ...capture.values,
        startScene: "db://assets/a.scene",
        scenes: [{ uuid: "scene-A" }],
      },
    };
    assert.doesNotThrow(() =>
      assertCapturedTaskParameters(
        task,
        { ...capture, preserved: [] },
        verification.capturedParameters,
        "terminal",
      ),
    );
    task.caseOptions!.startScene = "db://assets/missing.scene";
    assert.throws(
      () =>
        assertCapturedTaskParameters(
          task,
          { ...capture, preserved: [] },
          verification.capturedParameters,
          "terminal",
        ),
      /场景身份未能独立对应/,
    );
    const observed = await runtime.port.capture(
      operations,
      ["packages.web-mobile.orientation"],
      undefined,
      {},
    );
    assert.deepEqual(observed.configuration, { outputName: "mobile" });
    assert.deepEqual(observed.values, {
      outputName: "mobile",
      "packages.web-mobile.orientation": "portrait",
    });
    builder.caseDom = async () => ({ groups: [["build", "run"]] }) as never;
    await assert.rejects(runtime.port.capture(operations, ["name"]), /仅构建用例不能提交显式串联/);
  } finally {
    await runtime?.stop();
    assert.equal(dirname(project), tmpdir());
    await rm(project, { recursive: true });
  }
});

test("cross-category runtime establishes one baseline and routes clicks/cards without recreating observers", async () => {
  const project = await mkdtemp(join(tmpdir(), "pink-step-categories-"));
  let runtime: Awaited<ReturnType<typeof createStepBuildPort>> | undefined;
  try {
    await mkdir(join(project, "assets"));
    const identity = { executable: "offline.exe", project, windowId: 1 };
    const session = new ExecutionContext(identity, async () => identity);
    const events: string[] = [];
    const historical: Task = { id: "old", platform: "web-desktop", state: "success", progress: 1 };
    let latest = { at: 1, tasks: [historical] };
    let beforeClickCheck: (() => void) | undefined;
    const binding = (category: string, platform: string) => ({
      platforms: [platform],
      activate: async () => {
        events.push(`activate:${category}`);
      },
      builder: {
        caseDom: async () => ({ groups: [["build"]] }),
        installProbe: async () => {
          events.push(`probe:${category}`);
        },
        baseline: async () => {
          events.push(`baseline:${category}`);
          return [historical];
        },
        latestSnapshot: async () => latest,
        clickBuild: async (verify: () => Promise<void>, onDispatch: (at: number) => void) => {
          beforeClickCheck?.();
          await verify();
          const at = Date.now();
          onDispatch(at);
          events.push(`click:${category}`);
          return at;
        },
        revealTask: async (task: Task) => {
          events.push(`card:${category}:${task.id}`);
        },
        successText: async () => true,
      } as unknown as Builder,
    });
    const device = binding("X-Device", "web-desktop"),
      application = binding("X-Application", "wechatgame");
    const unused = {
      platforms: [],
      activate: async () => assert.fail("an unrelated category must not be activated"),
      builder: {
        installProbe: async () => assert.fail("an unrelated category must not be observed"),
        latestSnapshot: async () => assert.fail("an unrelated category must not be polled"),
      } as unknown as Builder,
    };
    runtime = await createStepBuildPort(
      [device, unused, application],
      session,
      project,
      ["name"],
      new AbortController().signal,
    );
    assert.deepEqual(events, [
      "activate:X-Device",
      "probe:X-Device",
      "baseline:X-Device",
      "activate:X-Application",
      "probe:X-Application",
      "baseline:X-Application",
    ]);
    assert.deepEqual([...runtime.port.baselineIds], ["old"]);
    const task = { ...historical, id: "new", platform: "wechatgame", outputName: "wechat" };
    latest = { at: 2, tasks: [historical, task] };
    await waitFor(
      "跨分类任务观察",
      async () => runtime!.port.source.get("new"),
      1000,
      runtime.port.signal,
    );
    await runtime.port.click(
      { platform: "wechatgame", primaryBuildEnabled: async () => true } as ConfigurationOperations,
      () => session.verify(),
      () => {},
    );
    await runtime.port.assertCard(task);
    assert.deepEqual(events.slice(-3), [
      "click:X-Application",
      "activate:X-Application",
      "card:X-Application:new",
    ]);
    assert.equal(events.filter((e) => e.startsWith("baseline:")).length, 2);
    const disconnect = async () => {
      throw new Error("CDP disconnected");
    };
    const stopped = { code: "context", disposition: "stop" };
    const activate = application.activate;
    application.activate = disconnect;
    await assert.rejects(runtime.port.assertCard(task), stopped);
    application.activate = activate;
    const reveal = application.builder.revealTask;
    application.builder.revealTask = disconnect;
    await assert.rejects(runtime.port.assertCard(task), stopped);
    application.builder.revealTask = async () => {
      throw new WaitTimeoutError("本次唯一记录批次");
    };
    await assert.rejects(runtime.port.assertCard(task), stopped);
    application.builder.revealTask = reveal;
    application.builder.successText = disconnect;
    await assert.rejects(runtime.port.assertCard(task), stopped);
    const foreign: Task = { ...historical, id: "foreign", state: "processing", progress: 0 };
    beforeClickCheck = () => {
      latest = { at: 3, tasks: [historical, task, foreign] };
    };
    await assert.rejects(
      runtime.port.click(
        {
          platform: "wechatgame",
          primaryBuildEnabled: async () => true,
        } as ConfigurationOperations,
        async () => {
          if (runtime!.port.source.get(foreign.id))
            throw new ConfigurationOperationError(
              "task",
              "foreign task observed before click",
              "stop",
            );
        },
        () => assert.fail("a newly observed foreign task must prevent dispatch"),
      ),
      /foreign task observed before click/,
    );
    beforeClickCheck = undefined;
    application.builder.caseDom = async () =>
      ({ alerts: [{ key: "serviceConfigPath", level: "error", message: "Required" }] }) as never;
    const beforeDisabled = events.filter((e) => e.startsWith("click:")).length;
    await assert.rejects(
      runtime.port.click(
        {
          platform: "wechatgame",
          primaryBuildEnabled: async () => false,
        } as ConfigurationOperations,
        async () => {},
        () => assert.fail("disabled build cannot dispatch"),
      ),
      /PinK 禁用了构建按钮/,
    );
    assert.equal(events.filter((e) => e.startsWith("click:")).length, beforeDisabled);
    application.builder.caseDom = async () => ({ groups: [["build", "run"]] }) as never;
    const clicksBefore = events.filter((e) => e.startsWith("click:")).length;
    await assert.rejects(
      runtime.port.click(
        {
          platform: "wechatgame",
          primaryBuildEnabled: async () => true,
        } as ConfigurationOperations,
        async () => {},
        () => {},
      ),
      /仅构建用例不能提交显式串联/,
    );
    assert.equal(events.filter((e) => e.startsWith("click:")).length, clicksBefore);
    await assert.rejects(
      async () =>
        runtime!.port.click(
          { platform: "unbound" } as ConfigurationOperations,
          async () => {},
          () => {},
        ),
      /缺少构建分类/,
    );
    await runtime.stop();
    runtime = undefined;
    application.builder.baseline = async () => [];
    await assert.rejects(
      createStepBuildPort(
        [device, application],
        session,
        project,
        [],
        new AbortController().signal,
      ),
      /完整任务基线不一致/,
    );
  } finally {
    await runtime?.stop();
    assert.equal(dirname(project), tmpdir());
    await rm(project, { recursive: true });
  }
});

test("observer initialization identifies its failing phase and preserves the page cause without retrying", async () => {
  const project = await mkdtemp(join(tmpdir(), "pink-step-probe-failure-"));
  try {
    await mkdir(join(project, "assets"));
    const identity = { executable: "offline.exe", project, windowId: 1 };
    for (const phase of ["baseline", "initial-poll"] as const) {
      const session = new ExecutionContext(identity, async () => identity);
      const failure = new ConfigurationOperationError(
        "task",
        "embedded document replaced",
        "stop",
        {
          diagnostic: {
            phase: "baseline.return-home",
            observations: { installedDocument: 100, currentDocument: 200 },
          },
        },
      );
      let installs = 0,
        polls = 0;
      const builder = {
        installProbe: async () => {
          installs++;
        },
        baseline: async () => {
          if (phase === "baseline") throw failure;
          return [];
        },
        latestSnapshot: async () => {
          polls++;
          throw failure;
        },
        probeEvidence: async () => ({ installedDocument: 100, currentDocument: 200 }),
      } as unknown as Builder;
      await assert.rejects(
        createStepBuildPort(
          [{ builder, platforms: ["web-desktop"], entryKey: "native-fixture" }],
          session,
          project,
          [],
          new AbortController().signal,
        ),
        (error: unknown) => {
          assert.ok(error instanceof ConfigurationOperationError);
          assert.equal(error.disposition, "stop");
          const diagnostic = error.diagnostic?.observations as { phase: string; entryKey?: string };
          assert.equal(diagnostic.phase, phase);
          if (phase === "baseline") assert.equal(diagnostic.entryKey, "native-fixture");
          const detail = configurationErrorDetail(error);
          assert.ok(detail.chain.some((cause) => cause.message === "embedded document replaced"));
          assert.ok(
            detail.chain.some((cause) =>
              JSON.stringify(cause.diagnostic).includes("currentDocument"),
            ),
          );
          return true;
        },
      );
      assert.equal(installs, 1);
      assert.equal(polls, phase === "baseline" ? 0 : 1);
    }
  } finally {
    assert.equal(dirname(project), tmpdir());
    await rm(project, { recursive: true });
  }
});
