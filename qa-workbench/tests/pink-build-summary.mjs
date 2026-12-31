// Offline behavioral checks for PinkBuildSummary verification and async races.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mock, test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { hooks } from "./renderer-test-source.mjs";

let rendering = false;
let state;
let effect;
mock.module("react", {
  exports: {
    ...React,
    useState: (value) =>
      rendering ? [state, (next) => (state = next)] : React.useState(value),
    useEffect: (run) => {
      if (rendering) effect = run;
      else React.useEffect(run);
    },
  },
});
globalThis.window = { qa: {}, addEventListener() {} };
const { PinkBuildSummary } =
  await import("../src/renderer/features/suites/PinkBuildSummary.tsx");
hooks.deregister();

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const flush = () => new Promise((resolve) => setTimeout(resolve, 10));
async function waitForRow(row) {
  for (let i = 0; i < 50 && state?.row !== row; i++) await flush();
  assert.equal(state?.row, row);
}

function fixture({
  runId = "run-1",
  stepId = "web",
  taskId = "task-1",
  requestId = "req-1",
  reason = "构建按钮被工作台遮挡，未发出点击",
  originalOutcome = "blocked",
  attempted = false,
  submitted = false,
  taskIds = [],
  nativeTasks = [],
  taskMayStillBeRunning = false,
  verifiedResultArtifactId = "result",
  rawPatch = {},
  fileOverride,
} = {}) {
  const suite = { runId, stepId };
  const handoff = {
    instance: {
      executable: "C:/PinK/PinK.exe",
      projectPath: "C:/project",
      port: 9222,
      pid: 42,
      startedAt: "fixture",
      windowId: 7,
    },
    pending: false,
    released: true,
    restoration: "retained",
  };
  const continuation = { fromStepId: "editor", fromTaskId: "task-0" };
  const raw = {
    kind: "pink-configuration-steps-result",
    schemaVersion: 2,
    lifecycle: "finished",
    suite: { ...suite, taskId },
    continuation,
    handoff,
    fatal: reason,
    buildAttempted: attempted,
    buildSubmitted: submitted,
    taskMayStillBeRunning,
    groups: [{ taskIds }],
    cases: [
      {
        platform: "web-desktop",
        outcome: originalOutcome,
        tasks: attempted
          ? [{ attempted: true, collected: submitted, taskId: taskIds[0] }]
          : [],
      },
    ],
    ...rawPatch,
  };
  const text = fileOverride ?? JSON.stringify(raw);
  const digest = sha256(JSON.stringify(raw));
  const plan = {
    preview: {
      pluginId: "pink-build",
      plannedSubmissions: 1,
      expectedItems: [{ id: "item-1", instanceId: "debug-1" }],
    },
    request: {
      chainId: "build",
      requestId,
      suite,
      target: { mode: "build", platforms: ["web-desktop"] },
      collection: { groups: [{ groupId: "g1" }] },
      definitions: [{ id: "field.debug", title: "调试模式" }],
    },
  };
  const row = {
    stepId,
    taskRef: { pluginId: "pink-build", taskId },
    verifiedResultArtifactId,
    originalOutcome,
    continuation,
    handoff,
    artifacts: [
      {
        id: "result",
        kind: "result",
        required: true,
        path: "result.json",
        sha256: digest,
      },
    ],
    task: {
      id: taskId,
      pluginId: "pink-build",
      requestId,
      lifecycle: "finished",
      groups: [{ nativeTasks }],
      items: [
        {
          id: "item-1",
          instanceId: "debug-1",
          caseId: "field.debug",
          title: "调试模式",
          status: originalOutcome,
          checks: [{ id: "readback", status: "passed" }],
          nativeTasks: [],
        },
      ],
    },
  };
  return { plan, row, text, raw };
}

function render(plan, row, runEffect = true) {
  rendering = true;
  effect = undefined;
  try {
    return {
      html: renderToStaticMarkup(
        React.createElement(PinkBuildSummary, { plan, row }),
      ),
      cleanup: runEffect ? effect?.() : undefined,
    };
  } finally {
    rendering = false;
  }
}

test("PinkBuildSummary verifies digest, attribution, pending safety and async switch races", async () => {
  async function verify(input, reader) {
    state = undefined;
    window.qa.readArtifact = reader ?? (async () => input.text);
    const first = render(input.plan, input.row);
    assert.match(first.html, /正在核对原件/);
    await waitForRow(input.row);
    return render(input.plan, input.row, false).html;
  }

  // Settled 0-submission and 1-submission fixtures.
  const zero = fixture({
    reason: "未归属配置页",
    originalOutcome: "blocked",
    attempted: false,
    submitted: false,
  });
  const zeroHtml = await verify(zero);
  assert.match(zeroHtml, /实际提交 0 次/);
  assert.match(zeroHtml, /未归属配置页/);
  assert.match(zeroHtml, /调试模式的配置回读通过/);

  const one = fixture({
    reason: undefined,
    originalOutcome: "passed",
    attempted: true,
    submitted: true,
    taskIds: ["native-1"],
    nativeTasks: [{ id: "native-1", state: "success" }],
  });
  assert.match(await verify(one), /实际提交 1 次/);

  // Unmarked rows must never trigger an artifact read or claim 0 submissions.
  let reads = 0;
  const unmarked = fixture();
  delete unmarked.row.verifiedResultArtifactId;
  const unmarkedHtml = await verify(unmarked, async () => {
    reads++;
    return unmarked.text;
  });
  assert.equal(reads, 0);
  assert.match(unmarkedHtml, /实际提交次数待核对/);
  assert.doesNotMatch(unmarkedHtml, /实际提交 0 次|遮挡/);

  // Tampered digest, read failure, wrong attribution, attempted flag and running task.
  const cases = [
    fixture({
      fileOverride: JSON.stringify({ ...zero.raw, fatal: "tampered" }),
    }),
    fixture({
      rawPatch: {
        suite: { runId: "other-run", stepId: "web", taskId: "task-1" },
      },
    }),
    fixture({
      rawPatch: {
        suite: { runId: "run-1", stepId: "other-step", taskId: "task-1" },
      },
    }),
    fixture({
      rawPatch: {
        suite: { runId: "run-1", stepId: "web", taskId: "other-task" },
      },
    }),
    fixture({
      rawPatch: { continuation: { fromStepId: "other", fromTaskId: "task-0" } },
    }),
    fixture({
      rawPatch: {
        handoff: {
          ...zero.raw.handoff,
          instance: { ...zero.raw.handoff.instance, windowId: 99 },
        },
      },
    }),
    fixture({ attempted: true, submitted: false, taskIds: [] }),
    fixture({ taskMayStillBeRunning: true }),
  ];
  for (const item of cases) {
    const html = await verify(item);
    assert.match(html, /实际提交次数待核对/);
    assert.doesNotMatch(html, /实际提交 0 次|实际提交 1 次|未归属配置页/);
  }
  const failedRead = await verify(zero, async () => {
    throw new Error("disk error");
  });
  assert.match(failedRead, /实际提交次数待核对/);
  assert.doesNotMatch(failedRead, /实际提交 0 次|未归属配置页/);

  // Async switch race: late response for the first row must not overwrite the second row.
  const slow = Promise.withResolvers();
  const early = fixture({ taskId: "early", reason: "未归属配置页" });
  const covered = fixture({
    taskId: "covered",
    reason: "构建按钮被工作台遮挡",
  });
  state = undefined;
  window.qa.readArtifact = (ref) =>
    ref.taskId === "early" ? slow.promise : Promise.resolve(covered.text);
  const firstMount = render(early.plan, early.row);
  assert.match(firstMount.html, /正在核对原件/);
  firstMount.cleanup?.();
  render(covered.plan, covered.row);
  await waitForRow(covered.row);
  const afterCovered = render(covered.plan, covered.row, false).html;
  assert.match(afterCovered, /实际提交 0 次/);
  assert.match(afterCovered, /遮挡/);
  slow.resolve(early.text);
  await flush();
  await flush();
  const finalHtml = render(covered.plan, covered.row, false).html;
  assert.match(finalHtml, /遮挡/);
  assert.doesNotMatch(finalHtml, /未归属配置页/);
});
