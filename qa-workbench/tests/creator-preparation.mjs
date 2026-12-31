// Node-only behavioral checks for Creator preparation, selection scope,
// Android tool readback, and diagnostic summarization. No SSR HTML scraping.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { caseTargetFixture } from "../../contracts/automation/tests/fixtures/case-targets.mjs";
import {
  preparationFixture,
  queuedTargetFixture,
} from "../../contracts/automation/tests/fixtures/coordination.mjs";
import { hooks } from "./renderer-test-source.mjs";

globalThis.window = { qa: {}, addEventListener() {} };
const { loadBuildSelection } =
  await import("../src/renderer/features/automation/buildStudioModel.ts");
const { queryAndroidTools, retirePreparation } =
  await import("../src/renderer/features/automation/buildReferences.ts");
const { ToolReadback, toolApplicationReply } =
  await import("../src/renderer/features/automation/BuildMaterials.tsx");
const { BuildFieldTable } =
  await import("../src/renderer/features/automation/BuildStudioPanels.tsx");
const { buildDraftProgress } =
  await import("../src/renderer/features/automation/BuildProgress.tsx");
const { versionPreparation, versionPreparationLabel } =
  await import("../src/renderer/features/automation/BuildVersionEditor.tsx");
const { preparationDiagnostics, platformSummary } =
  await import("../src/renderer/features/automation/preparationDiagnostics.ts");
const { effectiveInput } =
  await import("../src/domain/automation/buildPlan.ts");
const { addBuildVersions, recordToolReadback, toolApplicationKey } =
  await import("../src/domain/automation/buildTargets.ts");
const {
  targetFingerprint,
  beginTargetPreparation,
  receiveTargetPreparation,
  targetCaseDraftSchema,
} = await import("../src/domain/automation/targetDrafts.ts");
const { singleSlot } = await import("../src/domain/automation/stableCases.ts");
hooks.deregister();

const draw = (component, props) =>
  renderToStaticMarkup(createElement(component, props));

test("C2/C3: BuildFieldTable labels builder-required fields without writing member.parameters", () => {
  const { request } = caseTargetFixture();
  const definition = request.targetDefinitions[0].definitions[0];
  const member = request.collection.groups[0].members[0];
  const field = "packages.android.packageName";
  definition.parameters.properties[field] = {
    type: "string",
    title: "应用 ID",
    builderRequired: true,
    pattern: "^[a-z.]+$",
  };
  const table = () =>
    draw(BuildFieldTable, {
      definition,
      member,
      term: "",
      only: false,
      updateParam: () => {},
    });
  assert.match(table(), /工程必填/);
  assert.equal(Object.hasOwn(member.parameters, field), false);
  member.parameters[field] = "bad-id";
  assert.match(table(), /格式不符合/);
});

test("C1: replacing or appending a saved selection activates explicit scope and drops unrelated defaults", () => {
  const { request, task } = caseTargetFixture();
  const collection = { ...request.collection, pluginId: "creator-build" };
  const targetDrafts = request.targetDefinitions.map((entry, i) => ({
    ...entry,
    preparedFingerprint: JSON.stringify(
      request.target.versionItems[i],
      Object.keys(request.target.versionItems[i]).sort(),
    ),
  }));
  const saved = {
    collection,
    target: request.target,
    definitions: [],
    targetDrafts,
    caseTargets: task.caseTargets,
    pluginName: "Creator",
  };
  const empty = {
    target: {},
    collection: { ...collection, groups: [] },
    creatorSettings: {
      projectRoot: "/old",
      defaultTemplate: "gi",
      previewScope: "all-platforms",
      agcServiceConfigPath: "/old.json",
      replaceAgcServiceConfig: true,
    },
  };
  for (const append of [true, false]) {
    const draft = loadBuildSelection(empty, saved, append, true, []);
    assert.equal(draft.creatorSettings.previewScope, "selected-groups");
    const { request: plan } = effectiveInput(
      draft,
      task.caseTargets,
      "selected-groups",
    );
    assert.deepEqual(plan.collection.groups, collection.groups);
    assert.equal(plan.target.agcServiceConfigPath, undefined);
    assert.equal(plan.target.replaceAgcServiceConfig, undefined);
  }
});

test("S1/S2: Android query and release resolve the exact preparation, reject stale hosts and snapshot-only evidence", async () => {
  const p = preparationFixture(),
    q = queuedTargetFixture();
  const use = {
    hostId: "h",
    requestId: p.query.input.requestId,
    targetItemId: "B",
    draftId: "main",
  };
  const calls = [];
  const pluginId = "creator-build";
  let resolution = { ...q.taskOnly, pluginId };
  const bridge = {
    plugins: async () => ({ hostId: "h" }),
    resolveStart: async () => resolution,
    setupAction: async (_id, request, control) => {
      assert.equal(control.hostId, "h");
      assert.equal(control.requestId, use.requestId);
      calls.push(request.actionId);
      if (request.actionId === "resolvePreparation")
        return { items: [{ values: p.found }] };
      if (request.actionId === "releaseSessionRef")
        return {
          items: [{ values: { ...request.input, status: "released" } }],
        };
      assert.equal(request.actionId, "queryAndroidTools");
      assert.equal(request.input.referenceId, p.found.sessionRef.referenceId);
      return {
        message: "查询成功",
        items: [
          {
            values: {
              field: "sdkPath",
              status: "read",
              path: "/sdk",
              runtimeStatus: "different",
              runtimePath: "/alt",
            },
          },
          {
            values: {
              field: "ndkPath",
              status: "pending",
              path: "/unconfirmed",
            },
          },
        ],
      };
    },
  };
  const result = await queryAndroidTools(bridge, use);
  const readbackHtml = draw(ToolReadback, {
    result,
    label: "本次查询",
  });
  assert.match(readbackHtml, /\/sdk/);
  assert.match(readbackHtml, /\/alt/);
  assert.match(readbackHtml, /写入待确认/);
  assert.doesNotMatch(readbackHtml, /unconfirmed/);
  assert.deepEqual(result.items, [
    {
      values: {
        field: "sdkPath",
        status: "read",
        path: "/sdk",
        runtimeStatus: "different",
        runtimePath: "/alt",
      },
    },
    {
      values: {
        field: "ndkPath",
        status: "pending",
        path: "/unconfirmed",
      },
    },
  ]);
  await assert.rejects(
    queryAndroidTools(bridge, { ...use, hostId: "expired" }),
    /宿主/,
  );
  const pending = { ...use, confirmation: q.ref, releaseId: "release" };
  assert.equal(
    await retirePreparation(
      { ...bridge, resolveStart: async () => q.rejected },
      pending,
    ),
    false,
  );
  pending.confirmation = { ...q.ref, pluginId };
  assert.equal(await retirePreparation(bridge, pending), false);
  assert.equal(calls.includes("releaseSessionRef"), false);
  resolution = { ...q.accepted, pluginId };
  assert.equal(await retirePreparation(bridge, pending), true);
  assert.equal(calls.filter((a) => a === "releaseSessionRef").length, 1);
});

test("a clean preparation stop survives draft reload and clears on retry", () => {
  const { request, task, prepare } = caseTargetFixture();
  const descriptor = task.caseTargets;
  const target = request.target.versionItems[1];
  const row = { id: target.versionItemId, target };
  const pluginId = "creator-build";
  const draft = {
    target: request.target,
    collection: { ...request.collection, pluginId },
    targetDrafts: [
      { targetItemId: row.id, definitions: prepare[1].result.definitions },
    ],
  };
  const started = beginTargetPreparation(draft, descriptor, row.id, "take");
  const report = {
    targetItemId: row.id,
    requestId: "take",
    status: "failed",
    definitions: [],
    actualTarget: { state: "disconnected", processState: "running" },
    diagnostics: [
      {
        code: "CREATOR_PREPARATION_STOPPED",
        status: "blocked",
        reason: "已停止获取用例",
      },
    ],
  };
  const stopped = receiveTargetPreparation(started, descriptor, report);
  const bucket = targetCaseDraftSchema.parse(
    JSON.parse(JSON.stringify(stopped.targetDrafts[0])),
  );
  assert.deepEqual(bucket.definitions, draft.targetDrafts[0].definitions);
  const preparation = versionPreparation(bucket);
  const progress = buildDraftProgress({
    target,
    preparation,
    hasDefinitions: true,
  });
  assert.equal(progress.tone, "stopped");
  assert.equal(
    versionPreparationLabel(row, bucket, false, pluginId),
    "已停止获取用例",
  );

  // Clean stop with no previous catalog remains retryable.
  const empty = receiveTargetPreparation(
    beginTargetPreparation(
      { ...draft, targetDrafts: [] },
      descriptor,
      row.id,
      "take",
    ),
    descriptor,
    report,
  ).targetDrafts[0];
  const emptyResult = versionPreparation(empty);
  assert.equal(
    buildDraftProgress({
      target,
      preparation: emptyResult,
      hasDefinitions: false,
    }).tone,
    "stopped",
  );

  // Stale stop reply is ignored once retry begins.
  const retry = beginTargetPreparation(stopped, descriptor, row.id, "retry");
  assert.equal(receiveTargetPreparation(retry, descriptor, report), retry);
  assert.equal(
    versionPreparationLabel(row, retry.targetDrafts[0], true, pluginId),
    "正在获取用例",
  );
  const ready = receiveTargetPreparation(retry, descriptor, {
    ...prepare[1].result,
    requestId: "retry",
  });
  assert.equal(
    versionPreparationLabel(row, ready.targetDrafts[0], false, pluginId),
    "用例已就绪",
  );

  for (const changed of [
    {
      diagnostics: [{ status: "blocked", reason: "The operation was aborted" }],
    },
    {
      diagnostics: [
        ...report.diagnostics,
        { status: "unknown", reason: "断开失败" },
      ],
    },
    { dispatchHold: { reason: "窗口状态待确认" } },
  ]) {
    const result = { ...preparation, ...changed };
    assert.equal(
      buildDraftProgress({ target, preparation: result }).tone,
      "blocked",
    );
    assert.doesNotMatch(
      versionPreparationLabel(
        row,
        { ...bucket, attempt: result },
        false,
        pluginId,
      ),
      /已停止/,
    );
  }
});

test("separate SDK and NDK replies follow only the original direct target into the queue", async () => {
  const { task, request } = caseTargetFixture();
  const [first, second] = request.target.versionItems;
  const { versionItemId } = first;
  const direct = {
    launchMode: "direct",
    version: "3.8.8",
    creatorPath: "/fixture/3",
    projectPath: "/fixture/GI",
  };
  const target = { ...direct, platformIds: [] };
  const collection = {
    ...request.collection,
    pluginId: "creator-build",
    groups: [],
  };
  const record = (draft, field, path, status = "saved") =>
    recordToolReadback(draft, singleSlot, target, [field], {
      message: status,
      items: [{ title: field, values: { field, status, path } }],
    });
  const itemByField = (report, field) =>
    report.items.find((item) => item.values.field === field)?.values;

  const sdk = record(
    { collection, target: direct, singleItem: { targetItemId: versionItemId } },
    "sdkPath",
    "/sdk",
  );
  const both = record(sdk, "ndkPath", "/ndk");
  const promoted = addBuildVersions(both, task.caseTargets, [second]);
  const [a, b] = promoted.target.versionItems;
  const history = promoted.toolReadbacks[a.versionItemId];
  assert.equal(history.target, targetFingerprint(a, collection.pluginId));
  assert.equal(promoted.toolReadbacks[b.versionItemId], undefined);
  assert.equal(promoted.toolReadbacks[singleSlot], undefined);
  assert.equal(itemByField(history.report, "sdkPath")?.path, "/sdk");
  assert.equal(itemByField(history.report, "ndkPath")?.path, "/ndk");

  const failed = record(both, "sdkPath", "/previous", "failed");
  const failedReport = failed.toolReadbacks[singleSlot].report;
  assert.equal(itemByField(failedReport, "sdkPath")?.status, "failed");
  assert.equal(itemByField(failedReport, "sdkPath")?.path, "/previous");

  const submitted = ["sdkPath"];
  const lost = await toolApplicationReply(
    Promise.reject(new Error("lost")),
    submitted,
    (reason) => assert.equal(reason, "lost"),
  );
  const uncertain = recordToolReadback(
    both,
    singleSlot,
    target,
    submitted,
    lost,
  );
  const uncertainReport = uncertain.toolReadbacks[singleSlot].report;
  assert.equal(itemByField(uncertainReport, "sdkPath")?.status, "unknown");
  assert.equal(itemByField(uncertainReport, "sdkPath")?.path, undefined);
  assert.equal(itemByField(uncertainReport, "ndkPath")?.path, "/ndk");

  const binding = toolApplicationKey(promoted, versionItemId);
  const changed = structuredClone(promoted);
  changed.target.versionItems[0].projectPath = "/different";
  assert.notEqual(toolApplicationKey(changed, versionItemId), binding);
  changed.target.versionItems[0].projectPath = target.projectPath;
  changed.bindingRevisions = { [versionItemId]: 2 };
  assert.notEqual(toolApplicationKey(changed, versionItemId), binding);
  const other = addBuildVersions(
    { ...both, target: { ...direct, projectPath: "/other" } },
    task.caseTargets,
    [second],
  );
  assert.equal(other.toolReadbacks[a.versionItemId], undefined);
});

test("partial platform diagnostics deduplicate field warnings and isolate unrelated failures", () => {
  const blocked = {
    platformId: "zhongxing",
    status: "blocked",
    code: "FIELD_BINDING_UNVERIFIED",
    reason: "无法确认当前字段对应的控件",
  };
  const result = {
    status: "partial",
    definitions: [
      {
        title: "中兴游戏中心",
        source: { context: { platform: { platformId: "zhongxing" } } },
      },
    ],
    diagnostics: [
      {
        ...blocked,
        fieldId: "packages.openpaas.appid",
        reason: "OpenPaaS 游戏候选未就绪（FIELD_BINDING_UNVERIFIED）",
      },
      { ...blocked, fieldId: "packages.openpaas.versionName" },
      { ...blocked, fieldId: "packages.openpaas.versionName" },
      {
        status: "not-applicable",
        platformId: "windows",
        reason: "当前操作系统不适用此平台",
      },
      { status: "blocked", platformId: "linux", reason: "找不到入口" },
      { status: "unknown", reason: "恢复失败" },
    ],
  };
  const summary = "1 个平台部分字段不可用 · 1 个平台受阻 · 1 个平台不适用";
  assert.equal(platformSummary(result), summary);
  const lines = preparationDiagnostics(result.diagnostics, result);
  assert.equal(lines.length, 4);
  assert.match(
    lines[0],
    /中兴游戏中心（zhongxing） · 已读取，部分字段不可用 · AppID、版本名/,
  );
  assert.equal(lines[0].match(/版本名/g).length, 1);
  assert.doesNotMatch(lines[0], /游戏候选|受阻/);
  assert.match(lines[1], /windows · 不适用/);
  assert.match(lines[2], /linux · 受阻/);
  assert.match(lines[3], /状态不明 · 恢复失败/);
  const progress = buildDraftProgress({
    target: {},
    preparation: result,
    hasDefinitions: true,
  });
  assert.ok(progress.milestones.readiness.detail.includes(summary));
  assert.doesNotMatch(
    preparationDiagnostics(result.diagnostics, {
      ...result,
      status: "failed",
    })[0],
    /已读取/,
  );
  assert.doesNotMatch(
    preparationDiagnostics(
      [...result.diagnostics, { ...blocked, reason: "整个平台读取失败" }],
      result,
    )[0],
    /部分字段不可用/,
  );
});
