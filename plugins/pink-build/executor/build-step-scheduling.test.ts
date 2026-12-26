import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExecutionContext } from "./configuration-context.js";
import { ConfigurationOperations, type ConfigurationPort } from "./configuration-operations.js";
import { runConfigurationSteps } from "./configuration-steps.js";
import { stepsSettled } from "./configuration-run-session.js";
import {
  configurationStepsPlan,
  validateConfigurationSteps,
} from "./configuration-steps-contract.js";
import type { BuildStepsDocument, BuildStepCase } from "./build-steps-contract.js";
import type { BuildStepsPort } from "./build-steps.js";
import { valueHash } from "./plan-integrity.js";
import { buildRunProgress } from "./run-progress.js";
import { previewExecutionGroups, projectExecutionGroups } from "../plugin/execution-groups.js";
import { recordSchema, type CaseDefinition, type TaskRequest } from "@qa/automation-contracts";
import { createPlugin } from "../plugin/index.js";
import type { ExecutionPreview } from "../plugin/internal/execution.js";
import type { Task } from "./common.js";

function example(caseId: string, platform: string): BuildStepCase {
  return {
    caseId,
    platform,
    steps: [
      { id: "page", op: "config.open" },
      { id: "original", op: "record", page: "page", fields: ["name"] },
      { id: "edit", op: "set", page: "page", field: "name", value: caseId },
      { id: "final", op: "read", page: "page", scope: "build", fields: ["name"] },
      { id: "check", op: "assert", check: "values", snapshot: "final", values: { name: caseId } },
      {
        id: "submitted",
        op: "build.submit",
        page: "page",
        snapshot: "final",
        verification: { capturedParameters: { name: {} } },
      },
      { id: "finished", op: "build.wait", task: "submitted" },
      {
        id: "success",
        op: "assert",
        check: "build-result",
        task: "submitted",
        result: "finished",
        expected: { state: "success", parameters: true, successCard: true },
      },
    ],
    finally: [
      { id: "cleanup", op: "config.open" },
      { id: "restore", op: "restore", page: "cleanup", record: "original" },
      { id: "close", op: "config.close", page: "cleanup" },
    ],
  };
}
function document(platforms = ["web-desktop", "web-mobile", "windows", "web-desktop"]) {
  return {
    kind: "pink-configuration-steps",
    schemaVersion: 2,
    cases: platforms.map((p, i) => example(`case${i + 1}`, p)),
  } as BuildStepsDocument;
}
function load(doc: BuildStepsDocument) {
  return {
    path: "offline",
    document: validateConfigurationSteps(doc),
    sourceSha256: valueHash(doc),
    documentSha256: valueHash(doc),
  };
}
type Mode =
  | "normal"
  | "queued-mismatch"
  | "terminal-failure"
  | "ambiguous-second"
  | "queued-mismatch-and-ambiguous-second"
  | "restore-failure"
  | "queue"
  | "timeout-during-configuration";

/** Only the external UI and task notifications are fixtures. The scheduler and all operations are real. */
function fixture(mode: Mode = "normal", savedOutputNames?: Map<string, string>) {
  const identity = { executable: "offline.exe", project: "offline", windowId: 1 };
  const session = new ExecutionContext(identity, async () => identity);
  const values = new Map<string, Record<string, string>>();
  const tasks: Task[] = [],
    events: string[] = [],
    timers: NodeJS.Timeout[] = [];
  let active: string | undefined,
    saveOutputName: (() => void) | undefined,
    generation = 0,
    clicks = 0;
  const source = {
    tasks: () => tasks,
    get: (id: string) => tasks.find((t) => t.id === id),
    assertHealthy: () => {},
  };
  const build: BuildStepsPort = {
    source,
    baselineIds: new Set(),
    signal: new AbortController().signal,
    queueTimeoutMs: 2000,
    buildTimeoutMs: 2000,
    ...(savedOutputNames && {
      readSavedOutputName: async (platform: string) => {
        events.push(`read-saved:${platform}`);
        return savedOutputNames.get(platform) ?? "";
      },
    }),
    capture: async (operations) => ({
      configuration: {
        name: values.get(operations.platform)!.name,
        buildPath: "build",
        outputName: values.get(operations.platform)!.outputName ?? operations.platform,
        startScene: "scene",
        startSceneId: "uuid",
        selectedScenes: ["scene"],
        debug: false,
        fields: {},
      },
      values: structuredClone(values.get(operations.platform)!),
    }),
    click: async (operations, verify, onDispatch) => {
      await verify();
      assert.equal(active, operations.platform);
      clicks++;
      const at = Date.now();
      onDispatch(at);
      const task: Task = {
        id: `task${clicks}`,
        platform: operations.platform,
        outputName: values.get(operations.platform)!.outputName ?? operations.platform,
        createdAt: at,
        state: "success",
        progress: 1,
        caseOptions: structuredClone(values.get(operations.platform)!),
      };
      if (
        ["queued-mismatch", "queued-mismatch-and-ambiguous-second"].includes(mode) &&
        clicks === 1
      )
        task.caseOptions!.name = "wrong";
      if (mode === "terminal-failure" && clicks === 1) {
        task.state = "failure";
        task.message = "controlled build failure";
      }
      if (mode === "timeout-during-configuration" && clicks === 1) task.state = "waiting";
      if (mode === "queue" && clicks <= 2) {
        task.state = clicks === 1 ? "processing" : "waiting";
        task.progress = 0;
        task.observation =
          clicks === 1 ? { firstSeenAt: at, processingAt: at } : { firstSeenAt: at, waitingAt: at };
        if (clicks === 2) {
          timers.push(
            setTimeout(() => {
              tasks[0].state = "success";
              tasks[0].observation!.terminalAt = Date.now();
              task.state = "processing";
              task.observation!.processingAt = Date.now();
            }, 5),
          );
          timers.push(
            setTimeout(() => {
              task.state = "success";
              task.observation!.terminalAt = Date.now();
            }, 10),
          );
        }
      }
      tasks.push(task);
      if (savedOutputNames)
        savedOutputNames.set(operations.platform, values.get(operations.platform)!.outputName);
      if (
        ["ambiguous-second", "queued-mismatch-and-ambiguous-second"].includes(mode) &&
        clicks === 2
      )
        tasks.push({ ...task, id: "ambiguous" });
      events.push(`submit:${operations.platform}`);
      active = undefined;
      return at;
    },
    assertCard: async (task) => {
      events.push(`card:${task.platform}`);
    },
  };
  return {
    values,
    tasks,
    events,
    clicks: () => clicks,
    dispose: () => timers.forEach(clearTimeout),
    env: {
      session,
      evidenceKind: "offline-fixture" as const,
      build,
      openConfiguration: async (platform: string) => {
        assert.equal(active, undefined, "only one configuration modal may be active");
        active = platform;
        events.push(`open:${platform}`);
        if (!values.has(platform)) values.set(platform, { name: `original:${platform}` });
        const data = values.get(platform)!;
        if (savedOutputNames) data.outputName = `next-available-${platform}-${clicks}`;
        let dirty = false;
        const currentGeneration = ++generation;
        const bind = () =>
          session.bind(platform, platform, currentGeneration, async () => {
            assert.equal(active, platform);
            assert.equal(generation, currentGeneration);
            return { title: platform, generation: currentGeneration };
          });
        const port: ConfigurationPort = {
          inspect: async (field) =>
            field in data
              ? { value: data[field], kind: "string", disabled: false, selector: "offline" }
              : null,
          read: async (field) => (await port.inspect(field))!,
          set: async (field, value) => {
            const changed = data[field] !== value;
            if (field === "outputName") events.push(`set-output:${value}`);
            data[field] = String(value);
            dirty ||= changed;
            events.push(`set:${platform}`);
            if (mode === "timeout-during-configuration" && platform === "web-mobile")
              tasks[0].createdAt = Date.now() - 10_000;
            return changed;
          },
          restoreControl: async (field, value) => {
            if (field === "outputName") events.push(`restore-output:${value.value}`);
            if (mode === "restore-failure" && platform === "web-desktop")
              throw new Error("restore unavailable");
            dirty ||= data[field] !== value.value;
            data[field] = String(value.value);
            events.push(`restore:${platform}`);
          },
          alerts: async () => [],
          primaryBuildEnabled: async () => true,
          reopen: async () => assert.fail("explicit lifecycle required"),
          cancelFileChoice: async () => assert.fail("not used"),
        };
        if (savedOutputNames)
          saveOutputName = () => {
            if (dirty) savedOutputNames.set(platform, data.outputName);
          };
        return new ConfigurationOperations(bind(), port, async () => bind());
      },
      closeConfiguration: async () => {
        saveOutputName?.();
        saveOutputName = undefined;
        events.push(`close:${active}`);
        active = undefined;
      },
    },
  };
}

test("only a verified home isolates the first read failure, independently of handoff", async () => {
  for (const mode of ["home", "unconfirmed", "stop"] as const) {
    const doc = document(["web-desktop", "web-mobile", "android", "web-desktop"]);
    if (mode === "stop") doc.cases[0].onFailure = "stop";
    const f = fixture();
    let opens = 0;
    const result = await runConfigurationSteps(load(doc), {
      ...f.env,
      openConfiguration: async (platform) => {
        if (platform !== "web-desktop") return f.env.openConfiguration(platform);
        opens++;
        throw new Error("可见 Builder 面板不唯一");
      },
      confirmHomeAfterOpenFailure: async () => mode === "home",
    });
    assert.equal(opens, 1);
    assert.equal(result.outcome, "failed");
    assert.equal(result.cases[0].failure?.code, "context");
    assert.equal(stepsSettled(result), true);
    assert.deepEqual(result.cases.map((c) => c.outcome), mode === "home"
      ? ["failed", "passed", "passed", "skipped"]
      : ["stopped", "skipped", "skipped", "skipped"]);
    assert.deepEqual(f.tasks.map((t) => t.platform), mode === "home" ? ["web-mobile", "android"] : []);
  }
});

test("named groups settle before the next one and keep field failures and task evidence separate", async () => {
  const doc = document(["web-desktop"]);
  doc.cases = [
    { ...example("execution-group.1.web-desktop", "web-desktop"), executionGroupId: "baseline" },
    { ...example("execution-group.2.web-desktop", "web-desktop"), executionGroupId: "contrast" },
  ];
  const f = fixture("queued-mismatch");
  const input = load(doc);
  const result = await runConfigurationSteps(input, {
    ...f.env,
    captureFailure: async (caseId) => ({ screenshot: `offline-fixture/${caseId}.png` }),
  });
  assert.ok("groups" in result);
  assert.deepEqual(
    result.groups.map((group) => group.taskIds),
    [["task1"], ["task2"]],
  );
  const submits = f.events.flatMap((event, i) => (event === "submit:web-desktop" ? [i] : []));
  assert.equal(submits.length, 2);
  assert.ok(f.events.slice(submits[0], submits[1]).includes("restore:web-desktop"));

  const definitions = new Map<string, CaseDefinition>([
    [
      "field.name",
      {
        id: "field.name",
        title: "名称",
        summary: "",
        revision: "r1",
        parameters: {},
        defaults: {},
        steps: [],
      },
    ],
  ]);
  const request: TaskRequest = {
    requestId: "req",
    chainId: "build",
    title: "组合夹具",
    target: { platforms: ["web-desktop"], mode: "build" },
    collection: {
      id: "set",
      title: "组合夹具",
      pluginId: "pink-build",
      chainId: "build",
      revision: "r1",
      cases: [],
      groups: doc.cases.map((c) => ({
        groupId: c.executionGroupId!,
        title: c.executionGroupId!,
        members: [
          {
            instanceId: "name-" + c.executionGroupId,
            caseId: "field.name",
            parameters: { value: c.caseId },
          },
        ],
      })),
    },
  };
  const native: Pick<ExecutionPreview, "canStart" | "cases"> = {
    canStart: true,
    cases: doc.cases.map((c) => ({
      caseId: c.caseId,
      status: "ready",
      operations: [...c.steps, ...c.finally].map((step) => step.op),
    })),
  };
  const preview = previewExecutionGroups(request, ["web-desktop"], definitions, native, new Map());
  // This authored plan explicitly restores even the last group.
  assert.ok(
    preview.expectedItems.every((item) =>
      item.verification?.checks.some((check) => check.id === "restore" && check.required),
    ),
  );
  const progress = buildRunProgress(
    input,
    {
      ...result,
      runId: "offline",
      lifecycle: "finished",
      phase: "finished",
    },
    1,
  );
  const detail = projectExecutionGroups(
    request,
    preview,
    definitions,
    progress.cases,
    result.cases,
    "unknown",
  );
  assert.deepEqual(
    detail.items.map((item) => item.id),
    preview.expectedItems.map((item) => item.id),
  );
  assert.deepEqual(
    detail.items.map((item) => [item.groupId, item.status, item.nativeTasks.length]),
    [
      ["baseline", "failed", 0],
      ["contrast", "passed", 0],
    ],
  );
  assert.ok(
    detail.items[0].checks.some((check) => check.title === "配置回读" && check.status === "passed"),
  );
  assert.ok(
    detail.items[0].checks.some(
      (check) => check.id === "task-submission" && check.status === "failed",
    ),
  );
  assert.deepEqual(
    detail.groups.map((group) => [group.groupId, group.nativeTasks?.[0].id]),
    [
      ["baseline", "task1"],
      ["contrast", "task2"],
    ],
  );
  assert.ok(
    detail.groups[0].evidence?.some((item) =>
      item.path?.endsWith("execution-group.1.web-desktop.png"),
    ),
  );
  assert.deepEqual(detail.groups[1].evidence, []);
  assert.ok(detail.items.every((item) => item.evidence.length === 0));

  const output = await mkdtemp(join(tmpdir(), "pink-group-replay-"));
  try {
    const pluginInfo = { id: request.collection.pluginId, version: "1.0.0", name: "PinK" };
    const identity = {
      pluginId: pluginInfo.id,
      chainId: request.chainId,
      requestId: request.requestId,
      title: request.title,
    };
    const archive = recordSchema.parse({
      kind: "qa-automation-record",
      schemaVersion: 1,
      plugin: pluginInfo,
      request,
      preview: { ...identity, id: "offline", reason: "离线夹具", ...preview },
      task: {
        ...identity,
        id: "offline",
        pluginVersion: pluginInfo.version,
        collectionId: request.collection.id,
        startedAt: new Date().toISOString(),
        lifecycle: "finished",
        outcome: "failed",
        phase: { id: "finished", label: "已结束" },
        counts: { total: 2, completed: 2 },
        requestedTarget: request.target,
        ...detail,
        errors: [],
      },
      cases: [...definitions.values()],
      logs: "",
      artifacts: [],
    });
    await mkdir(join(output, "offline"));
    const serialized = JSON.stringify(archive);
    await writeFile(join(output, "offline", "record.json"), serialized);
    const reopened = await createPlugin({
      outputDirectory: output,
      dataDirectory: output,
      nodePath: process.execPath,
    });
    const replay = await reopened.detail("offline");
    assert.deepEqual(replay.record, JSON.parse(serialized));
    await reopened.shutdown();
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});

test("named groups impose a barrier across different platforms and fixed UI checks submit nothing", async () => {
  const doc = document(["web-desktop", "web-mobile"]);
  doc.cases[0].executionGroupId = "build";
  const fixed: BuildStepCase = {
    caseId: "fixed-ui",
    executionGroupId: "inspect",
    platform: "web-mobile",
    steps: [
      { id: "page", op: "config.open" },
      { id: "read", op: "read", page: "page", fields: ["name"] },
      {
        id: "check",
        op: "assert",
        check: "values",
        snapshot: "read",
        values: { name: "original:web-mobile" },
      },
    ],
    finally: [
      { id: "cleanup", op: "config.open" },
      { id: "close", op: "config.close", page: "cleanup" },
    ],
  };
  // A normal second build on a different platform would be able to group with the first.
  // Put it before the fixed check so the barrier, rather than the UI-only operation, is tested.
  doc.cases[1].executionGroupId = "next-build";
  doc.cases.push(fixed);
  const f = fixture();
  const result = await runConfigurationSteps(load(doc), f.env);
  assert.ok("groups" in result);
  assert.deepEqual(
    result.groups.map((group) => group.caseIds),
    [["case1"], ["case2"], ["fixed-ui"]],
  );
  assert.ok(f.events.indexOf("restore:web-desktop") < f.events.indexOf("submit:web-mobile"));
  assert.equal(f.clicks(), 2);
  const check = result.cases.find((row) => row.caseId === "fixed-ui")!;
  assert.equal(check.outcome, "passed");
  assert.deepEqual(check.tasks, []);
  assert.ok(check.steps.find((step) => step.stepId === "check")?.output);

  const invalid = structuredClone(fixed);
  const assertion = invalid.steps.find((step) => step.op === "assert" && step.check === "values");
  assert.ok(assertion && assertion.check === "values");
  assertion.values.name = "wrong";
  const noBuild = fixture();
  const failed = await runConfigurationSteps(load({ ...doc, cases: [invalid] }), noBuild.env);
  assert.equal(noBuild.clicks(), 0);
  assert.deepEqual(failed.cases[0].steps.find((step) => step.stepId === "check")?.output, [
    { phase: "readback", field: "name", passed: false },
  ]);
});

test("only an explicit output edit restores the old preference after a build", async () => {
  const savedNames = new Map([["web-desktop", "original-folder"]]);
  const f = fixture("terminal-failure", savedNames);
  const doc = document(["web-desktop", "web-mobile"]);
  for (const c of doc.cases) {
    for (const step of c.steps)
      if (step.op === "record" || step.op === "read") step.fields.push("outputName");
    c.steps.splice(3, 0, {
      id: "rename",
      op: "set",
      page: "page",
      field: "outputName",
      value: "qa-output",
    });
  }

  const result = await runConfigurationSteps(load(doc), f.env);
  assert.equal(result.cases[0].outcome, "failed");
  assert.equal(result.cases[1].outcome, "passed");
  assert.equal(f.clicks(), 2);
  assert.deepEqual(
    f.tasks.map((task) => task.outputName),
    ["qa-output", "qa-output"],
  );
  for (const item of result.cases) {
    assert.equal(item.restoration, "passed");
    assert.deepEqual(item.steps.find((step) => step.stepId === "close")?.output, {
      savedOutputName: "matched",
    });
  }
  assert.equal(savedNames.get("web-desktop"), "original-folder");
  assert.equal(savedNames.get("web-mobile"), "");
});

test("v2 groups submit two different platforms before collection, and finish recovery before next group", async () => {
  const f = fixture("queue");
  try {
    const loaded = load(document());
    const plan = configurationStepsPlan(loaded);
    assert.ok("execution" in plan);
    assert.equal(plan.execution?.maxTasksPerGroup, 2);
    const result = await runConfigurationSteps(loaded, f.env);
    assert.ok("groups" in result);
    assert.equal(result.outcome, "passed");
    assert.deepEqual(
      result.groups.map((g) => g.caseIds),
      [
        ["case1", "case2"],
        ["case3", "case4"],
      ],
    );
    assert.equal(result.groups[0].queueCoverage, "observed");
    assert.equal(result.groups[1].queueCoverage, "not-observed");
    assert.ok(f.events.indexOf("submit:web-mobile") < f.events.indexOf("card:web-desktop"));
    assert.ok(f.events.indexOf("open:windows") > f.events.indexOf("restore:web-mobile"));
    assert.ok(result.groups[1].startedAt! >= result.groups[0].settledAt!);
    assert.deepEqual(
      result.cases.map((c) => c.tasks?.[0].taskId),
      ["task1", "task2", "task3", "task4"],
    );
    for (const [platform, data] of f.values) assert.equal(data.name, `original:${platform}`);
  } finally {
    f.dispose();
  }
});

test("repeated platform flushes its previous task and restores before the next case", async () => {
  const f = fixture();
  const result = await runConfigurationSteps(
    load(document(["web-mobile", "web-mobile", "windows"])),
    f.env,
  );
  assert.ok("groups" in result);
  assert.deepEqual(
    result.groups.map((g) => g.caseIds),
    [["case1"], ["case2", "case3"]],
  );
  assert.equal(result.outcome, "passed");
  const submits = f.events.flatMap((e, i) => (e === "submit:web-mobile" ? [i] : []));
  assert.ok(submits[1] > f.events.indexOf("restore:web-mobile"));
});

test("blocked inputs do not open their page or refill the group with a third case", async () => {
  const f = fixture(),
    doc = document();
  const edit = doc.cases[0].steps.find((s) => s.op === "set")!;
  if (edit.op === "set") edit.value = { $material: "missing.value" };
  const result = await runConfigurationSteps(load(doc), f.env);
  assert.equal(result.cases[0].outcome, "blocked");
  assert.equal(result.cases[1].outcome, "passed");
  assert.equal(f.events[0], "open:web-mobile");
  assert.ok(f.events.indexOf("open:windows") > f.events.indexOf("restore:web-mobile"));
  assert.equal(f.clicks(), 3);
});

test("steps declared after wait still execute before finally and the next group", async () => {
  const f = fixture(),
    doc = document();
  doc.cases[0].steps.push(
    { id: "inspectAgain", op: "config.open" },
    { id: "inspectClose", op: "config.close", page: "inspectAgain" },
  );
  const result = await runConfigurationSteps(load(doc), f.env);
  assert.equal(result.outcome, "passed");
  assert.equal(result.cases[0].steps.find((s) => s.stepId === "inspectAgain")?.outcome, "passed");
  assert.ok(f.events.indexOf("open:windows") > f.events.indexOf("restore:web-mobile"));
});

test("queued parameter and terminal failures collect owned tasks, restore and continue by case policy", async () => {
  for (const mode of ["queued-mismatch", "terminal-failure"] as const) {
    const f = fixture(mode);
    const result = await runConfigurationSteps(load(document()), f.env);
    assert.equal(result.cases[0].outcome, "failed");
    assert.equal(result.cases[0].tasks?.[0].collected, true);
    assert.equal(result.cases[0].restoration, "passed");
    assert.equal(result.cases[3].outcome, "passed");
    assert.equal(f.clicks(), 4);
  }
});

test("stop policy prevents new submissions but drains another task already submitted in the group", async () => {
  for (const mode of ["queued-mismatch", "terminal-failure"] as const) {
    const f = fixture(mode),
      doc = document();
    doc.cases[0].onFailure = "stop";
    const result = await runConfigurationSteps(load(doc), f.env);
    assert.equal(f.clicks(), mode === "queued-mismatch" ? 1 : 2);
    assert.equal(result.cases[0].stopReason?.code, "case-policy");
    assert.equal(result.cases[0].restoration, "passed");
    assert.equal(result.cases[1].outcome, mode === "queued-mismatch" ? "skipped" : "passed");
    if (mode === "terminal-failure") assert.equal(result.cases[1].tasks?.[0].collected, true);
    assert.equal(result.cases[2].outcome, "skipped");
  }
});

test("uncertain second submission stops without retry, collects known first task and prevents unsafe writes", async () => {
  for (const mode of ["ambiguous-second", "queued-mismatch-and-ambiguous-second"] as const) {
    const f = fixture(mode);
    const result = await runConfigurationSteps(load(document()), f.env);
    assert.equal(f.clicks(), 2);
    assert.equal(result.cases[0].tasks?.[0].collected, true);
    assert.equal(result.cases[0].restoration, "unsafe");
    assert.equal(result.cases[0].stopFollowingCases, true);
    assert.equal(result.cases[0].stopReason?.disposition, "stop");
    assert.equal(result.cases[1].failure?.code, "submission");
    assert.equal(result.cases[1].restoration, "unsafe");
    assert.equal(result.cases[2].outcome, "skipped");
    assert.ok("taskMayStillBeRunning" in result && result.taskMayStillBeRunning);
    assert.equal(
      f.events.some((e) => e.startsWith("restore:")),
      false,
    );
  }
});

test("restoration failure drains the sibling task and stops before next group", async () => {
  const f = fixture("restore-failure");
  const result = await runConfigurationSteps(load(document()), f.env);
  assert.equal(f.clicks(), 2);
  assert.equal(result.cases[0].restoration, "failed");
  assert.equal(result.cases[1].tasks?.[0].collected, true);
  assert.equal(result.cases[1].restoration, "unsafe");
  assert.equal(result.cases[2].outcome, "skipped");
});

test("task timeout during the next configuration stops before its click and blocks next group", async () => {
  const f = fixture("timeout-during-configuration");
  const result = await runConfigurationSteps(load(document()), f.env);
  assert.equal(f.clicks(), 1);
  assert.equal(result.cases[1].failure?.code, "task");
  assert.equal(result.cases[2].outcome, "skipped");
  assert.ok("taskMayStillBeRunning" in result && result.taskMayStillBeRunning);
});

for (const mode of ["configuration", "build", "build with a no-op set"]) {
  test(`${mode} leaves PinK's suggested output name alone`, async () => {
    const build = mode !== "configuration";
    const sameName = mode === "build with a no-op set";
    const saved = new Map([["web-desktop", "old-folder"]]);
    const f = fixture("normal", saved);
    const doc = document(["web-desktop"]);
    const { steps } = doc.cases[0];
    if (!build) steps.splice(5);
    for (const step of steps) {
      // Observing the name, even in a recovery record, is not a request to change it.
      if (step.op === "record" || step.op === "read") step.fields.push("outputName");
      if (step.op === "read" && !build) delete step.scope;
    }
    if (sameName)
      steps.splice(3, 0, {
        id: "same",
        op: "set",
        page: "page",
        field: "outputName",
        value: "next-available-web-desktop-0",
      });
    const result = await runConfigurationSteps(load(doc), {
      ...f.env,
      build: build ? f.env.build : undefined,
    });
    const [item] = result.cases;
    assert.equal(item.outcome, "passed");
    assert.equal(item.restoration, "passed");
    assert.equal(f.values.get("web-desktop")!.name, "original:web-desktop");
    assert.equal(f.clicks(), build ? 1 : 0);
    if (build) assert.equal(f.tasks[0].outputName, "next-available-web-desktop-0");
    assert.equal(saved.get("web-desktop"), `next-available-web-desktop-${build ? 1 : 0}`);
    assert.deepEqual(
      f.events.filter((event) => /^(read-saved|set-output|restore-output):/.test(event)),
      sameName ? ["read-saved:web-desktop", "set-output:next-available-web-desktop-0"] : [],
    );
    assert.equal(item.steps.find((step) => step.stepId === "close")?.output, undefined);
  });
}
