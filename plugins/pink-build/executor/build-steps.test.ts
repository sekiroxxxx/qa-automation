import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { previewSchema, requestSchema, type CaseDefinition } from "@qa/automation-contracts";
import { projectExecutionGroups } from "../plugin/execution-groups.js";
import {
  loadConfigurationSteps,
  validateConfigurationSteps,
  type LoadedConfigurationSteps,
} from "./configuration-steps-contract.js";
import { CaseForm } from "./case-form.js";
import { Builder } from "./builder.js";
import { runConfigurationSteps } from "./configuration-steps.js";
import { ExecutionContext, ConfigurationOperationError } from "./configuration-context.js";
import { ConfigurationOperations, type ConfigurationPort } from "./configuration-operations.js";
import type { BuildStepsDocument } from "./build-steps-contract.js";
import type { BuildStepsPort } from "./build-steps.js";
import type { CaseValue } from "./finalized-cases.js";
import { valueHash } from "./plan-integrity.js";
import type { Task } from "./common.js";
import { submitBuild, waitBuild } from "./build-operations.js";
import { restorationSummary, stepsSettled } from "./configuration-run-session.js";
import { ExecutionStop } from "./execution-stop.js";
import {
  buildRunProgress,
  createProgressOutput,
  progressPrefix,
  type RunProgress,
} from "./run-progress.js";

const path = (name: string) =>
  fileURLToPath(new URL(`../../fixtures/configuration-steps/${name}.json`, import.meta.url));
const base = JSON.parse(await readFile(path("build-v2-basic"), "utf8")) as BuildStepsDocument;
function loaded(document: BuildStepsDocument): LoadedConfigurationSteps {
  const normalized = validateConfigurationSteps(document);
  return {
    path: "offline",
    document: normalized,
    documentSha256: valueHash(normalized),
    sourceSha256: valueHash(document),
  };
}

/** Simulates only external controls/task notifications; uses real loader, operations, association and checks. */
function fixture(
  mode:
    | "normal"
    | "queued-mismatch"
    | "terminal-failure"
    | "terminal-mismatch"
    | "ambiguous"
    | "restore-failure"
    | "lost-task" = "normal",
  platform = "web-mobile",
) {
  const initial: Record<string, CaseValue> = {
    name: "Original",
    buildPath: "project://build",
    outputName: "mobile",
    startScene: "scene-uuid",
    scenes: ["scene-uuid"],
    debug: false,
    "packages.web-mobile.orientation": "auto",
    "packages.web-mobile.embedWebDebugger": false,
  };
  const values = structuredClone(initial),
    events: string[] = [],
    tasks: Task[] = [];
  let generation = 0,
    open = false,
    clicks = 0,
    lastClosedGeneration = 0;
  const identity = { executable: "offline.exe", project: "offline-project", windowId: 1 };
  const session = new ExecutionContext(identity, async () => identity);
  const port: ConfigurationPort = {
    inspect: async (field) =>
      field in values
        ? {
            value: values[field],
            kind: typeof values[field] === "boolean" ? "boolean" : "string",
            disabled: false,
            selector: "offline",
          }
        : null,
    read: async (field) => {
      const value = await port.inspect(field);
      assert.ok(value);
      return value;
    },
    set: async (field, value) => {
      assert.ok(open);
      events.push(`set:${field}:${value}`);
      const changed = values[field] !== value;
      values[field] = value;
      return changed;
    },
    restoreControl: async (field, value) => {
      if (mode === "restore-failure") throw new Error("restore input unavailable");
      values[field] = value.value;
    },
    alerts: async () => [],
    primaryBuildEnabled: async () => true,
    reopen: async () => {
      throw new Error("must use explicit lifecycle");
    },
    cancelFileChoice: async () => {
      throw new Error("unused");
    },
  };
  const source = {
    tasks: () => tasks,
    get: (id: string) => {
      if (mode === "lost-task") return undefined;
      const task = tasks.find((t) => t.id === id);
      return task && mode === "terminal-mismatch" && clicks === 1
        ? {
            ...task,
            caseOptions: {
              ...task.caseOptions,
              name: "Changed at terminal",
              "settings.probe": "Changed at terminal",
            },
          }
        : task;
    },
    assertHealthy: () => {},
  };
  const build: BuildStepsPort = {
    source,
    baselineIds: new Set(),
    signal: new AbortController().signal,
    queueTimeoutMs: 1000,
    buildTimeoutMs: 1000,
    capture: async (_operations, fields) => ({
      configuration: {
        name: String(values.name),
        buildPath: "build",
        outputName: "mobile",
        startScene: "scene",
        startSceneId: "scene-uuid",
        debug: false,
        selectedScenes: ["scene"],
        fields: {},
      },
      values: Object.fromEntries(fields.map((k) => [k, values[k]])),
      sceneCandidates: [{ uuid: "scene-uuid", path: "db://assets/scene.scene" }],
    }),
    click: async (_operations, verify, onDispatch) => {
      await verify();
      clicks++;
      events.push("click");
      const at = Date.now();
      onDispatch(at);
      const task: Task = {
        id: `task-${clicks}`,
        platform,
        outputName: "mobile",
        createdAt: at,
        progress: 1,
        state: mode === "terminal-failure" && clicks === 1 ? "failure" : "success",
        message: mode === "terminal-failure" ? "fixture compile failed" : undefined,
        caseOptions: {
          ...structuredClone(values),
          scenes: [{ uuid: "scene-uuid" }],
          "settings.probe": values.qaVersion,
        },
      };
      if (mode === "queued-mismatch" && clicks === 1) task.caseOptions!.name = "Wrong task name";
      tasks.push(task);
      if (mode === "ambiguous") tasks.push({ ...task, id: "second-match" });
      open = false;
      lastClosedGeneration = generation;
      return at;
    },
    assertCard: async (task) => {
      events.push(`card:${task.id}`);
      assert.equal(task.state, "success");
    },
  };
  return {
    port,
    values,
    initial,
    events,
    tasks,
    clicks: () => clicks,
    env: {
      session,
      evidenceKind: "offline-fixture" as const,
      build,
      openConfiguration: async (platform: string) => {
        assert.equal(open, false);
        open = true;
        events.push("open");
        const gen = ++generation;
        const bind = () =>
          session.bind(platform, platform, gen, async () => {
            if (!open || gen <= lastClosedGeneration) throw new Error("closed page");
            return { title: platform, generation: gen };
          });
        return new ConfigurationOperations(bind(), port, async () => bind());
      },
      closeConfiguration: async () => {
        assert.ok(open);
        open = false;
        lastClosedGeneration = generation;
        events.push("close");
      },
    },
  };
}

test("a declared team selector picks the unique candidate or fills custom and restores both modes", async () => {
  const input = await loadConfigurationSteps(path("ios-team-config"));
  const choice = "teamChoice";
  const field = "packages.ios.developerTeam";
  for (const teams of [[], ["team-a"], ["team-a", "team-b"]]) {
    const f = fixture("normal", "ios");
    f.port.ready = async () => {};
    f.values[choice] = "custom";
    f.values[field] = "original";
    const originalInspect = f.port.inspect;
    f.port.inspect = async (key) =>
      key === field && f.values[choice] !== "custom" ? null : originalInspect(key);
    f.port.fieldFamilies = () => [{ parent: choice, enabled: "custom", children: [field] }];
    f.port.candidates = async () => ({
      target: {
        scopeReady: true,
        scopeComplete: true,
        matchCount: 1,
        presence: "present",
        visible: true,
        readable: true,
        writable: true,
        control: "enum",
      },
      complete: true,
      items: [...teams, "custom"].map((value) => ({ value, label: value, disabled: false })),
    });
    f.port.selectCandidate = async (key, match) => {
      assert.equal(match.by, "value");
      const changed = f.values[key] !== match.value;
      await f.port.set(key, match.value);
      return { changed, selected: { value: match.value, label: String(match.value) } };
    };
    const result = await runConfigurationSteps(input, f.env);
    assert.equal(
      result.cases[0].outcome,
      teams.length <= 1 ? "passed" : "blocked",
      result.cases[0].failure?.reason,
    );
    const select = result.cases[0].steps.find((step) => step.stepId === "select-team")!;
    if (teams.length <= 1)
      assert.equal(
        (select.output as { selection: string }).selection,
        teams.length ? "candidate" : "custom",
      );
    if (teams.length === 2) assert.ok(!f.events.some((event) => event.startsWith("set:")));
    assert.equal(f.values[choice], "custom");
    assert.equal(f.values[field], "original");
    assert.equal(f.clicks(), 0);
  }
});

test("runtime capability refusal closes the owned page before continuing, without writes or submission", async () => {
  const document = structuredClone(base);
  document.cases = [
    document.cases[0],
    { ...structuredClone(document.cases[0]), caseId: "following" },
  ];
  const f = fixture();
  let checked = 0;
  const result = await runConfigurationSteps(loaded(document), {
    ...f.env,
    checkCapabilities: async () => {
      if (++checked === 1)
        throw new ConfigurationOperationError(
          "precondition",
          "执行能力不足：缺少标准控件",
          "blocked",
          {
            diagnostic: {
              phase: "runtime-capability",
              observations: { kind: "execution-support" },
            },
          },
        );
    },
  });
  assert.equal(result.cases[0].outcome, "blocked");
  assert.equal(result.cases[0].tasks?.length, 0);
  assert.equal(result.cases[1].outcome, "passed");
  assert.equal(
    result.cases[0].steps.find((step) => step.operation === "config.close")?.outcome,
    "passed",
  );
  assert.equal(f.clicks(), 1);
});

test("v2 JSON changes lifecycle and configuration order; real shared operations submit, collect and restore", async () => {
  const a = fixture(),
    b = fixture();
  const legacy = await loadConfigurationSteps(path("build-v2-basic"));
  assert.equal(legacy.document.schemaVersion, 2);
  const submit = legacy.document.cases[0].steps.find((step) => step.op === "build.submit");
  assert.deepEqual(submit?.verification?.capturedParameters?.startScene, {
    comparison: "scene-identity",
  });
  assert.equal(legacy.documentSha256, valueHash(legacy.document));
  assert.notEqual(legacy.sourceSha256, legacy.documentSha256);
  const ra = await runConfigurationSteps(legacy, a.env);
  const rb = await runConfigurationSteps(
    await loadConfigurationSteps(path("build-v2-edited")),
    b.env,
  );
  assert.equal(ra.outcome, "passed");
  assert.equal(rb.outcome, "passed");
  assert.equal(ra.buildSubmitted, true);
  assert.equal(ra.evidenceKind, "offline-fixture");
  assert.deepEqual(a.values, a.initial);
  assert.deepEqual(b.values, b.initial);
  assert.equal(a.clicks(), 1);
  assert.equal(b.clicks(), 1);
  assert.deepEqual(b.events.slice(0, 6), [
    "open",
    "close",
    "open",
    "set:packages.web-mobile.embedWebDebugger:true",
    "set:packages.web-mobile.orientation:portrait",
    "set:name:qa_v2_edited",
  ]);
  assert.equal(rb.cases[0].restoration, "passed");
  assert.equal(rb.cases[0].tasks?.[0].taskId, "task-1");
});

test("Web Desktop example: CLI restores configuration checks and keeps the ordinary build settings", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pink-web-example-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, "project");
  await mkdir(project);
  await mkdir(join(root, "resources/app"), { recursive: true });
  await writeFile(join(root, "PinK.exe"), "offline fixture only");
  await writeFile(
    join(root, "resources/app/product.json"),
    JSON.stringify({ pinkVersion: "fixture" }),
  );
  await writeFile(join(project, "package.json"), "{}");
  const request = requestSchema.parse(
    JSON.parse(
      await readFile(new URL("../../examples/web-desktop-build.json", import.meta.url), "utf8"),
    ),
  );
  assert.equal(request.target.mode, "build");
  assert.deepEqual(request.target.platforms, ["web-desktop"]);
  const cli = fileURLToPath(new URL("../cli/index.js", import.meta.url));
  function controls(mode: "normal" | "restore-failure" | "ambiguous" = "normal") {
    const f = fixture(mode, "web-desktop");
    f.port.ready = async () => {};
    Object.assign(f.initial, { debug: true, md5Cache: false });
    Object.assign(f.values, f.initial);
    return f;
  }
  request.target = {
    ...request.target,
    executable: root,
    projectPath: project,
    version: "fixture",
  };
  async function preview(name: string) {
    const file = join(root, name + ".json");
    await writeFile(file, JSON.stringify(request));
    const { stdout } = await promisify(execFile)(process.execPath, [cli, "preview", file, root]);
    const plan = previewSchema.parse(JSON.parse(stdout));
    assert.equal(plan.canStart, true);
    const dir = join(root, "pink-build", plan.id);
    return { plan, dir, input: await loadConfigurationSteps(join(dir, "cases.json")) };
  }
  for (const mode of ["configuration", "build"]) {
    const building = mode === "build";
    request.target.mode = mode;
    const { plan, dir, input } = await preview(mode);
    assert.equal(plan.groups?.length, 1);
    assert.equal(plan.expectedItems?.length, 2);
    assert.equal(plan.plannedSubmissions, building ? 1 : 0);
    assert.equal(plan.reason.includes("保留本次构建设置"), building);
    for (const item of plan.expectedItems!) {
      assert.equal(item.groupId, plan.groups[0].groupId);
      assert.deepEqual(
        item.verification?.checks.filter((c) => c.required).map((c) => c.id),
        building
          ? ["readback", "task-submission", "task-terminal", "native-build", "success-card"]
          : ["readback", "restore"],
      );
      assert.deepEqual(item.verification?.uncovered, building ? ["构建产物内容"] : undefined);
    }
    // Execute the CLI's exact steps against simulated controls starting at the opposite values.
    const f = controls();
    const result = await runConfigurationSteps(input, f.env);
    assert.equal(result.outcome, "passed", JSON.stringify(result.cases[0].failure));
    assert.ok(f.events.includes("set:debug:false"));
    assert.ok(f.events.includes("set:md5Cache:true"));
    assert.equal(f.clicks(), building ? 1 : 0);
    assert.equal(result.buildSubmitted, building);
    assert.equal(result.cases[0].restoration, building ? "not-required" : "passed");
    assert.equal(restorationSummary(result.cases), building ? undefined : true);
    const finalValues = building ? { ...f.initial, debug: false, md5Cache: true } : f.initial;
    assert.deepEqual(f.values, finalValues);

    const { cases }: { cases: CaseDefinition[] } = JSON.parse(
      await readFile(join(dir, "request.json"), "utf8"),
    );
    const definitions = new Map(cases.map((c) => [c.id, c]));
    const projectResults = (run: typeof result, rows = run.cases) => {
      const progress = buildRunProgress(
        input,
        { ...run, runId: dir, lifecycle: "finished", phase: "finished" },
        1,
      );
      return projectExecutionGroups(request, plan, definitions, progress.cases, rows, "unknown");
    };
    const report = projectResults(result);
    assert.deepEqual(
      report.items.map((item) => item.status),
      ["passed", "passed"],
    );
    assert.deepEqual(
      report.groups[0].nativeTasks?.map((task) => task.id),
      building ? ["task-1"] : [],
    );

    // Even a successful progress summary cannot supply missing evidence.
    for (const state of ["not-recorded", "unsafe", building ? "passed" : "not-required"] as const) {
      const damaged = structuredClone(result.cases);
      damaged[0].restoration = state;
      assert.equal(projectResults(result, damaged).groups[0].status, "unknown", state);
    }
    if (building) {
      const damaged = structuredClone(result.cases);
      const success = damaged[0].steps.find((step) => step.stepId === "success")!;
      success.output = undefined;
      assert.equal(projectResults(result, damaged).groups[0].status, "unknown");

      // Keep admission and native success intact. Only the terminal MD5 value differs.
      const wrong = controls();
      const { source } = wrong.env.build;
      const get = source.get;
      source.get = (id) => {
        const task = get(id);
        return task && { ...task, caseOptions: { ...task.caseOptions, md5Cache: false } };
      };
      const mismatch = await runConfigurationSteps(input, wrong.env);
      assert.equal(mismatch.outcome, "failed");
      assert.equal(wrong.clicks(), 1);
      assert.deepEqual(wrong.values, finalValues);
      const failed = projectResults(mismatch);
      assert.equal(failed.groups[0].status, "failed");
      const md5 = failed.items.find((item) => item.caseId === "field.md5Cache")!;
      assert.equal(md5.status, "failed");
      assert.equal(md5.checks.find((c) => c.id === "task-submission")?.status, "passed");
      assert.equal(md5.checks.find((c) => c.id === "task-terminal")?.status, "failed");
    }
  }

  // Drive the actual generated plans through the scheduler. Each group edits
  // just one field so a leaked value is visible in the next native task.
  const [debug, md5] = request.collection.groups![0].members;
  debug.parameters.value = true;
  const groups = [debug, md5].map((member) => ({
    groupId: member.instanceId,
    title: member.caseId,
    members: [member],
  }));
  request.target.mode = "build";
  for (const order of [groups, [...groups].reverse()]) {
    request.collection.groups = order;
    const { plan, input } = await preview("two-" + order[0].groupId);
    assert.equal(plan.plannedSubmissions, 2);
    assert.deepEqual(
      plan.expectedItems!.map((item) =>
        item.verification!.checks.some((check) => check.required && check.id === "restore"),
      ),
      [true, false],
    );
    const f = controls();
    Object.assign(f.values, { debug: false, md5Cache: false });
    const result = await runConfigurationSteps(input, f.env);
    assert.equal(result.outcome, "passed", JSON.stringify(result.cases.map((c) => c.failure)));
    assert.deepEqual(
      result.cases.map((c) => c.restoration),
      ["passed", "not-required"],
    );
    assert.equal(restorationSummary(result.cases), undefined);
    assert.equal(stepsSettled(result), true);
    // No recovery record on the last group: a collected task closes the page.
    // Only the first group reopens it for restoration.
    assert.equal(f.events.filter((e) => e === "open").length, 3);
    assert.ok(
      result.cases[1].steps
        .filter((step) => step.trigger === "cleanup")
        .every((step) => step.outcome === "skipped" && !step.startedAt),
    );
    const expected = order.map((g) => (g.members[0] === debug ? [true, false] : [false, true]));
    assert.deepEqual(
      f.tasks.map((t) => [t.caseOptions!.debug, t.caseOptions!.md5Cache]),
      expected,
    );
    assert.deepEqual([f.values.debug, f.values.md5Cache], expected[1]);
    for (const mode of ["restore-failure", "ambiguous"] as const) {
      const blocked = controls(mode);
      Object.assign(blocked.values, { debug: false, md5Cache: false });
      const stopped = await runConfigurationSteps(input, blocked.env);
      assert.equal(blocked.clicks(), 1);
      assert.equal(stepsSettled(stopped), false);
      assert.equal(restorationSummary(stopped.cases), false);
      assert.equal(stopped.cases[1].outcome, "skipped");
      assert.equal(stopped.cases[0].restoration, mode === "ambiguous" ? "unsafe" : "failed");
    }
  }
  request.collection.cases = [debug];
  delete request.collection.groups;
  const flat = await preview("flat-debug");
  request.collection.cases = [];
  request.collection.groups = [groups[0]];
  const single = await preview("single-debug");
  assert.deepEqual(
    flat.plan.expectedItems![0].verification,
    single.plan.expectedItems![0].verification,
  );
  for (const { input } of [flat, single]) {
    const f = controls();
    f.values.debug = false;
    const result = await runConfigurationSteps(input, f.env);
    assert.equal(result.outcome, "passed");
    assert.equal(result.cases[0].restoration, "not-required");
    assert.equal(f.values.debug, true);
    assert.equal(f.clicks(), 1);
  }
});

test("an authored platform can submit, observe failure, and opt into task parameter checks", async () => {
  const platform = "qa-new-platform";
  const doc: BuildStepsDocument = {
    kind: "pink-configuration-steps",
    schemaVersion: 2,
    targets: [
      {
        id: platform,
        label: "New Platform",
        configurationTitle: "New Config",
        fields: { qaVersion: { kind: "string", control: "text" } },
      },
    ],
    cases: [
      {
        caseId: "qa.new",
        platform,
        steps: [
          { id: "page", op: "config.open" },
          { id: "original", op: "record", page: "page", fields: ["qaVersion"] },
          { id: "set", op: "set", page: "page", field: "qaVersion", value: "1.0" },
          { id: "snapshot", op: "read", page: "page", scope: "build", fields: ["qaVersion"] },
          {
            id: "check",
            op: "assert",
            check: "values",
            snapshot: "snapshot",
            values: { qaVersion: "1.0" },
          },
          {
            id: "submit",
            op: "build.submit",
            page: "page",
            snapshot: "snapshot",
            verification: {},
          },
          { id: "wait", op: "build.wait", task: "submit" },
        ],
        finally: [
          { id: "cleanup", op: "config.open" },
          { id: "restore", op: "restore", page: "cleanup", record: "original" },
          { id: "close", op: "config.close", page: "cleanup" },
        ],
      },
    ],
  };
  for (const variant of [
    "observe",
    "expect-failure",
    "parameter-mismatch",
    "unexpected-success",
    "mapped-terminal-match",
    "mapped-terminal-mismatch",
  ] as const) {
    const input = structuredClone(doc);
    const c = input.cases[0];
    const submit = c.steps.find((step) => step.op === "build.submit")!;
    assert.equal(submit.op, "build.submit");
    if (variant === "parameter-mismatch")
      submit.verification = { parameters: { qaVersion: "name" } };
    const mappedTerminal =
      variant === "mapped-terminal-match" || variant === "mapped-terminal-mismatch";
    if (variant === "expect-failure" || mappedTerminal)
      submit.verification = { parameters: { qaVersion: "settings.probe" } };
    if (variant === "expect-failure" || variant === "unexpected-success")
      c.steps.push({
        id: "result",
        op: "assert",
        check: "build-result",
        task: "submit",
        result: "wait",
        expected: { state: "failure" },
      });
    if (mappedTerminal)
      c.steps.push({
        id: "result",
        op: "assert",
        check: "build-result",
        task: "submit",
        result: "wait",
        expected: { state: "success", parameters: true },
      });
    const f = fixture(
      variant === "mapped-terminal-mismatch"
        ? "terminal-mismatch"
        : variant === "unexpected-success" || mappedTerminal
          ? "normal"
          : "terminal-failure",
      platform,
    );
    f.values.qaVersion = "original";
    const result = await runConfigurationSteps(loaded(input), f.env);
    assert.equal(
      result.outcome,
      ["parameter-mismatch", "unexpected-success", "mapped-terminal-mismatch"].includes(variant)
        ? "failed"
        : "passed",
    );
    if (variant === "mapped-terminal-mismatch")
      assert.match(result.cases[0].failure?.reason ?? "", /终态任务参数与配置回读不一致/);
    assert.equal(result.cases[0].tasks?.[0].taskId, "task-1");
    assert.equal(result.cases[0].tasks?.[0].collected, true);
    assert.equal(
      result.cases[0].tasks?.[0].state,
      variant === "unexpected-success" || mappedTerminal ? "success" : "failure",
    );
    assert.equal(result.cases[0].restoration, "passed");
    assert.equal(f.values.qaVersion, "original");
    assert.equal(f.clicks(), 1);
  }
});

test("explicit build verification checks terminal parameters and the success card independently", async () => {
  const doc = structuredClone(base);
  const steps = doc.cases[0].steps;
  const submit = steps.find((step) => step.op === "build.submit")!;
  const result = steps.find((step) => step.op === "assert" && step.check === "build-result")!;
  assert.equal(submit.op, "build.submit");
  assert.ok(result.op === "assert" && result.check === "build-result");
  submit.verification = { capturedParameters: { name: {} }, noNextStages: true };
  result.expected = { state: "success", parameters: true, successCard: true };

  const wrongCard = fixture();
  wrongCard.env.build.assertCard = async () => {
    throw new ConfigurationOperationError("assertion", "本次成功卡片核验失败", "failed");
  };
  const failed = await runConfigurationSteps(loaded(doc), wrongCard.env);
  const assertion = failed.cases[0].steps.find((step) => step.stepId === result.id);
  assert.equal(assertion?.outcome, "failed");
  assert.deepEqual(assertion?.output, {
    taskId: "task-1",
    state: "success",
    parameters: "matched",
    card: "failed",
  });
  assert.equal(wrongCard.clicks(), 1);

  const interrupted = fixture();
  interrupted.env.build.assertCard = async () => {
    throw new Error("CDP disconnected");
  };
  const serial = structuredClone(doc);
  serial.cases.push({ ...structuredClone(serial.cases[0]), caseId: "must-not-submit" });
  const stopped = await runConfigurationSteps(loaded(serial), interrupted.env);
  const [first, next] = stopped.cases;
  assert.equal(first.outcome, "stopped");
  assert.equal(first.stopReason?.code, "context");
  assert.equal(first.tasks?.[0].state, "success");
  assert.equal(first.tasks?.[0].collected, true);
  assert.equal(first.steps.find((step) => step.stepId === result.id)?.output, undefined);
  assert.equal(first.restoration, "unsafe");
  assert.equal(next.outcome, "skipped");
  assert.equal(interrupted.clicks(), 1);

  for (const mode of ["normal", "queued-mismatch", "terminal-mismatch"] as const) {
    const f = fixture(mode);
    const report = await runConfigurationSteps(loaded(doc), f.env);
    assert.equal(report.outcome, mode === "normal" ? "passed" : "failed");
    assert.equal(report.cases[0].tasks?.[0].collected, true);
    assert.equal(report.cases[0].restoration, "passed");
    assert.equal(f.events.includes("card:task-1"), mode === "normal");
    assert.equal(f.clicks(), 1);
  }
});

test("v2 without record/restore retains build settings without reopening after collection", async () => {
  const doc = structuredClone(base);
  doc.cases[0].steps = doc.cases[0].steps.filter((s) => s.op !== "record");
  doc.cases[0].finally = doc.cases[0].finally.filter((s) => s.op !== "restore");
  const f = fixture("restore-failure"),
    result = await runConfigurationSteps(loaded(doc), f.env);
  assert.equal(result.outcome, "passed");
  assert.equal(result.cases[0].restoration, "not-required");
  assert.equal(result.cases[0].tasks?.[0].collected, true);
  assert.equal(result.cases[0].tasks?.[0].state, "success");
  assert.equal(f.values.name, "qa_v2_basic");
  assert.equal(f.values["packages.web-mobile.orientation"], "landscape");
  assert.deepEqual(
    f.events.filter((e) => e === "open" || e === "close"),
    ["open"],
  );
});

test("progress observes running tasks and percentages before the case settles, then publishes final counts", async () => {
  const doc = structuredClone(base);
  const input = loaded(doc);
  const initial = buildRunProgress(
    input,
    {
      runId: "offline-run",
      lifecycle: "running",
      phase: "preflight",
      outcome: "incomplete",
      cases: doc.cases.map((c) => ({ caseId: c.caseId, platform: c.platform, outcome: "not-run" })),
    },
    1,
  );
  assert.equal(initial.summary.pending, 1);
  assert.equal(initial.summary.completed, 0);
  const f = fixture();
  const snapshots: RunProgress[] = [],
    lines: string[] = [];
  const output = createProgressOutput((line) => lines.push(line));
  const click = f.env.build.click;
  f.env.build.click = async (operations, verify, onDispatch) => {
    const at = await click(operations, verify, onDispatch);
    f.tasks[0].state = "processing";
    f.tasks[0].progress = 0.2;
    return at;
  };
  const result = await runConfigurationSteps(input, {
    ...f.env,
    onProgress: async (p) => {
      const progress = buildRunProgress(
        input,
        {
          ...p,
          runId: "offline-run",
          lifecycle: "running",
          phase: "executing",
          outcome: "incomplete",
        },
        snapshots.length + 1,
      );
      snapshots.push(progress);
      output(progress);
      if (progress.cases[0].tasks[0]?.progress === 0.2) f.tasks[0].progress = 0.6;
      else if (progress.cases[0].tasks[0]?.progress === 0.6) {
        f.tasks[0].progress = 1;
        f.tasks[0].state = "success";
      }
    },
  });
  assert.equal(result.outcome, "passed");
  const building = snapshots.filter((p) => p.cases[0].stage === "building");
  assert.ok(building.some((p) => p.cases[0].tasks[0]?.progress === 0.6));
  assert.ok(
    building.every(
      (p) => p.summary.running === 1 && p.summary.passed === 0 && p.summary.completed === 0,
    ),
  );
  assert.ok(snapshots.some((p) => p.cases[0].stage === "checking" && p.summary.passed === 0));
  const last = snapshots.at(-1)!;
  assert.equal(last.summary.passed, 1);
  assert.equal(last.summary.completed, 1);
  assert.ok(last.cases[0].finishedAt);
  const lineCount = lines.length;
  output({ ...last, sequence: last.sequence + 1, updatedAt: "later" });
  assert.equal(lines.length, lineCount);
  assert.ok(lines.some((line) => line.startsWith(progressPrefix)));
  assert.ok(lines.some((line) => line.includes("构建中 60%")));
  assert.ok(!JSON.stringify(snapshots).includes("qa_v2_basic")); // Values stay in the case, not progress notifications.
});

test("non-restoring v2 cases still close pre-submit failures and obey continue/stop rules", async () => {
  for (const policy of ["continue", "stop"] as const) {
    const doc = structuredClone(base),
      first = doc.cases[0];
    first.steps = first.steps.filter((s) => s.op !== "record");
    first.finally = first.finally.filter((s) => s.op !== "restore");
    doc.cases.push({ ...structuredClone(first), caseId: "next" });
    first.onFailure = policy;
    const check = first.steps.find((s) => s.op === "assert" && s.check === "values")!;
    if (check.op === "assert" && check.check === "values") check.values.name = "mismatch";
    const f = fixture("restore-failure"),
      result = await runConfigurationSteps(loaded(doc), f.env);
    assert.equal(result.cases[0].restoration, "not-required");
    assert.equal(result.cases[0].outcome, policy === "continue" ? "failed" : "stopped");
    assert.equal(result.cases[1].outcome, policy === "continue" ? "passed" : "skipped");
    assert.equal(f.clicks(), policy === "continue" ? 1 : 0);
    assert.equal(f.events.filter((e) => e === "close").length, 1);
    assert.equal(f.values.name, "qa_v2_basic");
  }
});

test("non-restoring v2 cases still stop on ambiguous submission without retry", async () => {
  const doc = structuredClone(base),
    first = doc.cases[0];
  first.steps = first.steps.filter((s) => s.op !== "record");
  first.finally = first.finally.filter((s) => s.op !== "restore");
  doc.cases.push({ ...structuredClone(first), caseId: "must-not-run" });
  const f = fixture("ambiguous"),
    result = await runConfigurationSteps(loaded(doc), f.env);
  assert.equal(result.cases[0].outcome, "stopped");
  assert.equal(result.cases[0].restoration, "not-required");
  assert.equal(result.cases[1].outcome, "skipped");
  assert.equal(f.clicks(), 1);
  assert.ok("taskMayStillBeRunning" in result && result.taskMayStillBeRunning);
  const progress = buildRunProgress(
    loaded(doc),
    { ...result, runId: "offline", lifecycle: "finished", phase: "finished" },
    1,
  );
  assert.equal(progress.summary.completed, 2);
  assert.equal(progress.summary.passed, 0);
  assert.equal(progress.summary.stopped, 1);
  assert.equal(progress.summary.skipped, 1);
});

test("v2 rejects stale pages/snapshots, missing collection, foreign references and cleanup builds offline", () => {
  const bad: Array<(d: BuildStepsDocument) => void> = [
    (d) => {
      d.cases[0].steps.splice(2, 0, { id: "closed", op: "config.close", page: "page" });
    },
    (d) => {
      d.cases[0].steps.splice(6, 0, {
        id: "late",
        op: "set",
        page: "page",
        field: "name",
        value: "after-snapshot",
      });
    },
    (d) => {
      d.cases[0].steps = d.cases[0].steps.filter((s) => s.op !== "build.wait");
    },
    (d) => {
      d.cases[0].finally = [];
    },
    (d) => {
      d.cases[0].finally = d.cases[0].finally.filter((s) => s.op !== "restore");
    },
    (d) => {
      const record = d.cases[0].steps.find((s) => s.op === "record")!;
      if (record.op === "record") record.fields = ["name"];
    },
    (d) => {
      const record = d.cases[0].steps.splice(1, 1)[0];
      d.cases[0].steps.splice(3, 0, record);
    },
    (d) => {
      d.cases[0].steps.push({ id: "again", op: "build.wait", task: "other-case" });
    },
    (d) => {
      d.cases[0].finally.unshift({
        id: "unsafe",
        op: "build.submit",
        page: "page",
        snapshot: "final",
      });
    },
    (d) => {
      const read = d.cases[0].steps.find((s) => s.op === "read")!;
      if (read.op === "read") read.fields = ["name"];
    },
  ];
  for (const modify of bad) {
    const doc = structuredClone(base);
    modify(doc);
    assert.throws(() => validateConfigurationSteps(doc));
  }
});

test("queued mismatch and explicit build failure retain task, collect, restore and continue next case", async () => {
  for (const mode of ["queued-mismatch", "terminal-failure", "terminal-mismatch"] as const) {
    const doc = structuredClone(base);
    doc.cases.push({ ...structuredClone(doc.cases[0]), caseId: "next" });
    const f = fixture(mode),
      result = await runConfigurationSteps(loaded(doc), f.env);
    assert.equal(result.cases[0].outcome, "failed");
    assert.equal(result.cases[0].tasks?.[0].collected, true);
    assert.equal(result.cases[0].restoration, "passed");
    assert.equal(result.cases[1].outcome, "passed");
    assert.equal(f.clicks(), 2);
    assert.deepEqual(f.values, f.initial);
    const progress = buildRunProgress(
      loaded(doc),
      { ...result, runId: "offline", lifecycle: "finished", phase: "finished" },
      1,
    );
    assert.equal(progress.summary.failed, 1);
    assert.equal(progress.summary.passed, 1);
    assert.ok(progress.cases[0].failure?.details.length);
  }
});

test("ambiguous submission and lost task stop without retry or unsafe restoration", async () => {
  for (const mode of ["ambiguous", "lost-task"] as const) {
    const doc = structuredClone(base);
    doc.cases.push({ ...structuredClone(doc.cases[0]), caseId: "sentinel" });
    const f = fixture(mode),
      result = await runConfigurationSteps(loaded(doc), f.env);
    assert.equal(result.cases[0].outcome, "stopped");
    assert.equal(result.cases[1].outcome, "skipped");
    assert.equal(result.cases[0].restoration, "unsafe");
    assert.equal(f.clicks(), 1);
    assert.ok("taskMayStillBeRunning" in result && result.taskMayStillBeRunning);
  }
});

test("restoration failure stops after terminal task and keeps cleanup failure evidence", async () => {
  const doc = structuredClone(base);
  doc.cases.push({ ...structuredClone(doc.cases[0]), caseId: "sentinel" });
  const f = fixture("restore-failure"),
    result = await runConfigurationSteps(loaded(doc), f.env);
  assert.equal(result.cases[0].restoration, "failed");
  assert.equal(result.cases[1].outcome, "skipped");
  assert.ok(
    result.cases[0].steps
      .find((s) => s.stepId === "restore")
      ?.diagnostic?.chain.some((c) => c.message.includes("restore input unavailable")),
  );
});

test("a blocked button never records a dispatch and later cases can submit", async () => {
  const doc = structuredClone(base);
  doc.cases[0].onFailure = "continue";
  doc.cases.push({ ...structuredClone(doc.cases[0]), caseId: "after-obstruction" });
  const f = fixture();
  const click = f.env.build.click;
  let checked = false;
  f.env.build.click = async (operations, verify, onDispatch) => {
    if (!checked) {
      checked = true;
      throw new ConfigurationOperationError(
        "precondition",
        "构建按钮被工作台遮挡，未发出点击",
        "blocked",
      );
    }
    return click(operations, verify, onDispatch);
  };
  const result = await runConfigurationSteps(loaded(doc), f.env);
  assert.deepEqual(
    result.cases.map((c) => c.outcome),
    ["blocked", "passed"],
  );
  assert.equal(result.cases[0].restoration, "passed");
  assert.deepEqual(
    result.cases[0].tasks?.map((task) => [task.attempted, task.taskId]),
    [[false, undefined]],
  );
  assert.equal(f.clicks(), 1);
  assert.equal(f.tasks.length, 1);
  assert.ok("taskMayStillBeRunning" in result && !result.taskMayStillBeRunning);
});

test("shared submission handles no-task and uncertain delivery with one click; wait distinguishes timeout phases", async () => {
  for (const uncertain of [false, true]) {
    let clicks = 0;
    await assert.rejects(
      submitBuild({
        source: { tasks: () => [], get: () => undefined, assertHealthy: () => {} },
        baselineIds: new Set(),
        platform: "web-mobile",
        outputName: "out",
        verify: async () => {},
        click: async (onDispatch) => {
          onDispatch(Date.now());
          clicks++;
          if (uncertain) throw new Error("delivery unknown");
          return Date.now();
        },
        onAttempt: () => {},
        signal: new AbortController().signal,
        associationTimeoutMs: 1,
      }),
      /提交未能唯一确认/,
    );
    assert.equal(clicks, 1);
  }
  for (const processing of [false, true]) {
    const at = Date.now() - 10000;
    const task: Task = {
      id: "t",
      platform: "web-mobile",
      state: processing ? "processing" : "waiting",
      progress: 0,
      createdAt: at,
      observation: processing ? { firstSeenAt: at, processingAt: at } : undefined,
    };
    await assert.rejects(
      waitBuild({
        source: { tasks: () => [task], get: () => task, assertHealthy: () => {} },
        taskId: "t",
        submittedAt: at,
        queueTimeoutMs: 100,
        buildTimeoutMs: 100,
        signal: new AbortController().signal,
      }),
      (error: unknown) =>
        error instanceof Error &&
        error.cause instanceof Error &&
        error.cause.message.includes(processing ? "构建观察超时" : "启动等待超时"),
    );
  }
});

test("pre-submit assertion failure restores without clicking; onFailure stop is honored after cleanup", async () => {
  for (const policy of ["continue", "stop"] as const) {
    const doc = structuredClone(base);
    doc.cases.push({ ...structuredClone(doc.cases[0]), caseId: "next" });
    doc.cases[0].onFailure = policy;
    const step = doc.cases[0].steps.find((s) => s.op === "assert" && s.check === "values")!;
    if (step.op === "assert" && step.check === "values") step.values.name = "deliberate mismatch";
    const f = fixture(),
      result = await runConfigurationSteps(loaded(doc), f.env);
    assert.equal(result.cases[0].restoration, "passed");
    assert.equal(result.cases[1].outcome, policy === "continue" ? "passed" : "skipped");
    assert.equal(f.clicks(), policy === "continue" ? 1 : 0);
    assert.deepEqual(f.values, f.initial);
  }
});

test("stop during build verification or hit testing vetoes the native click; after dispatch collect once", async () => {
  for (const phase of ["verify", "hit", "sent"]) {
    const f = fixture(), stop = new ExecutionStop(), doc = structuredClone(base);
    doc.cases.push({ ...structuredClone(doc.cases[0]), caseId: "must-not-run" });
    let mouseClicks = 0;
    const builder: Builder = Object.assign(Object.create(Builder.prototype), {
      signal: f.env.build.signal,
      point: async () => ({ x: 1, y: 1 }),
      page: {
        locator: () => ({ boundingBox: async () => ({ x: 0, y: 0 }) }),
        evaluate: async () => {
          if (phase === "hit") stop.request("supervisor");
          return true;
        },
        mouse: { click: async () => { mouseClicks++; } },
      },
    });
    const click = f.env.build.click;
    f.env.build.click = async (operations, verify, dispatch) => {
      if (phase === "sent") return click(operations, verify, (at) => {
        dispatch(at);
        stop.request("supervisor"); // the task notification has not arrived yet
      });
      return builder.clickBuild(async () => {
        if (phase === "verify") stop.request("supervisor");
        await verify();
      }, dispatch);
    };
    const result = await runConfigurationSteps(loaded(doc), { ...f.env, stopSignal: stop.signal });
    assert.ok(stop.signal.aborted);
    assert.equal(mouseClicks, 0);
    assert.equal(result.buildSubmitted, phase === "sent");
    assert.equal(result.cases[0].tasks?.[0].attempted, phase === "sent");
    assert.equal(result.cases[0].tasks?.[0].collected, phase === "sent");
    assert.equal(f.tasks.length, phase === "sent" ? 1 : 0);
    assert.equal(result.cases[0].failure?.code, "interrupted");
    assert.equal(result.cases[0].restoration, "passed");
    assert.deepEqual(f.values, f.initial);
    assert.equal(result.cases[1].outcome, "skipped");
    assert.equal(stepsSettled(result), true);
  }
});

test("a foreign queue entry stops input without replacing or dropping the accepted receipt", async () => {
  for (const mode of ["clear", "foreign", "transient", "after-wait", "detached", "mismatch"]) {
    const f = fixture(), doc = structuredClone(base), first = doc.cases[0];
    first.steps = first.steps.filter(s => s.op !== "record");
    first.finally = first.finally.filter(s => s.op !== "restore");
    doc.cases.push({ ...structuredClone(first), caseId: "next" });
    const click = f.env.build.click;
    f.env.build.click = async (...args) => {
      const at = await click(...args);
      f.tasks.at(-1)!.state = "processing";
      return at;
    };
    let polls = 0;
    const addForeign = () => f.tasks.push({ ...f.tasks[0], id: "manual", platform: "android",
      outputName: "other", state: mode === "transient" ? "success" : "processing" });
    const result = await runConfigurationSteps(loaded(doc), {
      ...f.env,
      onProgress: async p => {
        if (!p.buildSubmitted) return;
        const task = p.cases[0].tasks?.[0];
        if (!task?.collected) assert.notEqual(task?.state, "success");
        if (!polls && mode === "detached") f.tasks[0] = { ...f.tasks[0], state: "success" };
        if (mode === "after-wait" && task?.collected && f.tasks.length === 1) addForeign();
      },
      verifyTaskSource: async () => {
        polls++;
        if (mode === "detached") throw Error("workspace changed");
        if (polls === 1 && (mode === "foreign" || mode === "transient")) addForeign();
        if (mode === "transient" && polls === 1) return;
        if (mode === "transient") f.tasks.pop();
        const task = f.tasks.at(mode === "clear" ? -1 : 0)!;
        if (mode === "mismatch") task.outputName = "other";
        task.state = "success";
      },
    });
    const row = result.cases[0], task = row.tasks![0];
    const trusted = mode !== "detached" && mode !== "mismatch";
    assert.equal(task.taskId, "task-1");
    assert.equal(task.collected, trusted);
    assert.equal(task.state, trusted ? "success" : "processing");
    assert.equal(stepsSettled(result), trusted);
    assert.equal(f.clicks(), mode === "clear" ? 2 : 1);
    assert.deepEqual(result.cases.map(c => c.outcome),
      mode === "clear" ? ["passed", "passed"] : ["stopped", "skipped"]);
    if (mode !== "clear") assert.deepEqual(f.events.slice(f.events.indexOf("click")), ["click"]);
    if (mode === "transient") assert.equal(polls, 2);
  }
});

test("owned task collection survives lost input authority but not a changed source", async () => {
  for (const mode of ["read-only", "identity", "observer", "receipt"]) {
    const f = fixture(), doc = structuredClone(base), first = doc.cases[0];
    first.steps = first.steps.filter((s) => s.op !== "record");
    first.finally = first.finally.filter((s) => s.op !== "restore");
    doc.cases.push({ ...structuredClone(first), caseId: "next" });
    const click = f.env.build.click;
    f.env.build.click = async (...args) => {
      const at = await click(...args);
      f.tasks[0].state = "processing";
      f.env.session.verify = async () => {
        throw new ConfigurationOperationError("context", "input blocked", "stop");
      };
      return at;
    };
    let polls = 0;
    const result = await runConfigurationSteps(loaded(doc), {
      ...f.env,
      verifyTaskSource: async () => {
        polls++;
        if (mode === "identity") throw Error("window changed");
        if (mode === "observer") f.env.build.source.assertHealthy = () => { throw Error("lost probe"); };
        if (mode === "receipt") f.tasks[0].createdAt!++;
        if (mode !== "read-only" || polls > 1) f.tasks[0].state = "success";
      },
    });
    const receipt = result.cases[0].tasks![0];
    assert.equal(receipt.taskId, "task-1");
    assert.equal(receipt.collected, mode === "read-only");
    assert.equal(stepsSettled(result), mode === "read-only");
    assert.equal(f.clicks(), 1);
    assert.equal(result.cases[1].outcome, "skipped");
    if (mode === "read-only") {
      assert.equal(polls, 2);
      assert.equal(receipt.state, "success");
      assert.equal(result.cases[0].steps.find(s => s.stepId === "finished")?.outcome, "passed");
      assert.equal(result.cases[0].outcome, "stopped");
    }
  }
});

for (const phase of ["configuration", "owned-task", "restore-failure"] as const) {
  test(`cooperative stop at ${phase} prevents later cases and retains safe recovery/collection`, async () => {
    const f = fixture(phase === "restore-failure" ? "restore-failure" : "normal");
    const stop = new ExecutionStop();
    const doc = structuredClone(base);
    doc.cases.push({ ...structuredClone(doc.cases[0]), caseId: "must-not-run" });
    if (phase === "owned-task") {
      const click = f.env.build.click;
      f.env.build.click = async (operations, verify, onDispatch) => {
        const at = await click(operations, verify, onDispatch);
        f.tasks[0].state = "processing";
        setTimeout(() => {
          f.tasks[0].state = "success";
        }, 50);
        return at;
      };
    }
    const result = await runConfigurationSteps(loaded(doc), {
      ...f.env,
      stopSignal: stop.signal,
      onProgress: async (p) => {
        const first = p.cases[0];
        if (
          first.steps.some(
            (s) =>
              s.stepId === (phase === "owned-task" ? "submitted" : "rename") &&
              s.outcome === "passed",
          )
        )
          stop.request("SIGINT");
      },
    });
    assert.equal(result.stopped, true);
    assert.equal(f.clicks(), phase === "owned-task" ? 1 : 0);
    assert.equal(result.cases[1].outcome, "skipped");
    assert.equal(result.cases[0].failure!.code, "interrupted");
    if (phase === "restore-failure") assert.equal(result.cases[0].restoration, "failed");
    else {
      assert.equal(result.cases[0].restoration, "passed");
      assert.deepEqual(f.values, f.initial);
    }
    if (phase === "owned-task") {
      assert.equal(result.cases[0].tasks![0].state, "success");
      assert.equal(result.cases[0].tasks![0].collected, true);
      assert.equal("taskMayStillBeRunning" in result && result.taskMayStillBeRunning, false);
    }
  });
}

test("disabled build path settles only before any protocol input", async () => {
  for (const switchFirst of [false, true]) {
    const doc = structuredClone(base);
    const row = doc.cases[0];
    row.steps = row.steps.filter((s) => s.op !== "record" && s.id !== "orientation");
    row.finally = row.finally.filter((s) => s.op !== "restore");
    const target = "project://target";
    for (const s of row.steps) {
      if (s.op === "set") Object.assign(s, { field: "buildPath", value: target });
      if (s.op === "read") s.fields = ["buildPath"];
      if (s.op === "assert" && s.check === "values") s.values = { buildPath: target };
    }
    const f = fixture("normal");
    let protocol: "file" | "project" = switchFirst ? "file" : "project";
    const clicks: string[] = [];
    // Only DOM lookups and mouse input are simulated. CaseForm owns the
    // protocol change, readback and disabled-control decision.
    const builder = {
      caseDom: async (_read: unknown, key: string) => key === "project" ? "choice" : "switch",
      click: async (_kind: string, label: string) => {
        clicks.push(label);
        if (label === "choice") protocol = "project";
        return Date.now();
      },
    };
    assert.ok(row.platform);
    const form = new CaseForm(
      builder as unknown as ConstructorParameters<typeof CaseForm>[0],
      row.platform,
      new AbortController().signal,
    );
    form.inspect = async () => ({
      kind: "string", selector: "input", protocol,
      disabled: protocol === "project", value: "original",
    });
    f.port.set = form.set.bind(form);
    const result = await runConfigurationSteps(loaded(doc), f.env);
    const input = result.cases[0].steps.find((s) => s.stepId === "rename")!;
    assert.equal(result.cases[0].restoration, "not-required");
    assert.equal(result.buildSubmitted, false);
    assert.equal(f.clicks(), 0);
    assert.deepEqual(clicks, switchFirst ? ["switch", "choice"] : []);
    assert.equal(input.writeAttempted, switchFirst ? true : undefined);
    if (!switchFirst) assert.equal(input.outcome, "blocked");
    assert.equal(stepsSettled(result), !switchFirst);
  }
});
