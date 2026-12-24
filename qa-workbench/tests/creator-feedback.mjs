import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { caseTargetFixture } from "../../contracts/automation/tests/fixtures/case-targets.mjs";
import { hooks } from "./renderer-test-source.mjs";

globalThis.window = { qa: {}, addEventListener() {} };
const { CreatorCaseTree } =
  await import("../src/renderer/features/automation/BuildPlatformTree.tsx");
const { ToolReadback, toolApplicationReply } =
  await import("../src/renderer/features/automation/BuildMaterials.tsx");
const { addBuildVersions, recordToolReadback, toolApplicationKey } =
  await import("../src/domain/automation/buildTargets.ts");
const {
  targetFingerprint,
  beginTargetPreparation,
  receiveTargetPreparation,
  targetCaseDraftSchema,
} = await import("../src/domain/automation/targetDrafts.ts");
const { buildDraftProgress, BuildProgressPanel } =
  await import("../src/renderer/features/automation/BuildProgress.tsx");
const { versionPreparation, versionPreparationLabel } =
  await import("../src/renderer/features/automation/BuildVersionEditor.tsx");
const { VersionRail } =
  await import("../src/renderer/features/automation/CreatorWorkspace.tsx");
const { CreatorConfiguration } =
  await import("../src/renderer/features/automation/CreatorConfiguration.tsx");
const { singleSlot } = await import("../src/domain/automation/stableCases.ts");
const { preparationDiagnostics, platformSummary } =
  await import("../src/renderer/features/automation/preparationDiagnostics.ts");
hooks.deregister();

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
  const panel = renderToStaticMarkup(
    createElement(BuildProgressPanel, { progress }),
  );
  const rail = renderToStaticMarkup(
    createElement(VersionRail, {
      rows: [{ ...row, bucket, choice: { checked: true, source: "config" } }],
      current: row.id,
      folded: true,
    }),
  );
  for (const text of [panel, rail]) {
    assert.match(text, /已停止获取用例/);
    assert.doesNotMatch(text, /获取用例失败|受阻|需处理|异常/);
  }
  assert.match(rail, /窗口保留/);
  assert.equal(progress.tone, "stopped");
  // With no previous catalog and a bound window the configuration panel is
  // the only retry entry. Reconnecting does not supply definitions.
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
  const result = versionPreparation(empty);
  const configuration = renderToStaticMarkup(
    createElement(CreatorConfiguration, {
      configuring: true,
      data: { target },
      target,
      plugin: { id: pluginId },
      activeUse: { targetItemId: row.id, requestId: "take" },
      summaries: [],
      defs: empty.definitions,
      prep: { result },
      caseProgress: buildDraftProgress({
        target,
        preparation: result,
        hasDefinitions: false,
      }),
      fetchButton: createElement("button", null, "获取此版本用例"),
    }),
  );
  assert.match(configuration, /已停止获取用例/);
  assert.match(configuration, /<button>获取此版本用例<\/button>/);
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
  const draw = (report) =>
    renderToStaticMarkup(createElement(ToolReadback, { result: report }));
  assert.match(draw(history.report), /\/sdk.*\/ndk/);
  const failed = record(both, "sdkPath", "/previous", "failed");
  const html = draw(failed.toolReadbacks[singleSlot].report);
  assert.match(html, /应用失败.*\/previous/);
  assert.doesNotMatch(html, /\/sdk/);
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
  const reopened = draw(uncertain.toolReadbacks[singleSlot].report);
  assert.match(reopened, /本次应用结果未核实/);
  assert.match(reopened, /\/ndk/);
  assert.doesNotMatch(reopened, /\/sdk/);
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

test("the case tree keeps an unavailable platform's reason without making it selectable", () => {
  const diagnostics = [
    { platformId: "windows", status: "not-applicable", reason: "未注册此平台" },
    {
      platformId: "android",
      fieldId: "packages.android.apiLevel",
      status: "blocked",
      reason: "候选未核实",
    },
  ];
  const draw = (query, retained = []) =>
    renderToStaticMarkup(
      createElement(CreatorCaseTree, {
        rows: [{ id: "android", title: "安卓", groups: [] }, ...retained],
        current: "android",
        query,
        excluded: new Set(),
        diagnostics,
      }),
    );
  const missing = draw("WINDOWS");
  assert.match(missing, /windows · 不适用 · 未注册此平台/);
  assert.doesNotMatch(missing, /未找到匹配项|候选未核实|branch-open/);
  assert.match(draw(""), /packages.android.apiLevel · 受阻 · 候选未核实/);
  assert.match(draw(""), /windows · 不适用 · 未注册此平台/);
  assert.match(draw("other"), /未找到匹配项/);
  const old = draw("", [
    {
      id: "windows",
      title: "Windows",
      groups: [{ id: "old", title: "原组合" }],
    },
  ]);
  assert.match(old, /windows · 不适用 · 未注册此平台/);
  assert.match(old, /选入组合 原组合/);
});

test("one platform retains usable fields while unrelated platform and session failures stay visible", () => {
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
  const tree = renderToStaticMarkup(
    createElement(CreatorCaseTree, {
      rows: [{ id: "zhongxing", title: "中兴游戏中心", groups: [] }],
      current: "zhongxing",
      query: "",
      excluded: new Set(),
      preparation: result,
    }),
  );
  assert.ok(tree.includes(lines[0]));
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

test("only a ready unconfigured platform offers direct project inclusion", () => {
  const html = renderToStaticMarkup(
    createElement(CreatorCaseTree, {
      current: "web",
      query: "",
      excluded: new Set(),
      rows: [
        { id: "web", title: "网页", groups: [], includeProject: () => {} },
        { id: "old", title: "旧目录", groups: [] },
        { id: "ios", title: "苹果", groups: [{ id: "g", title: "自定义" }] },
      ],
    }),
  );
  assert.match(html, /沿用工程配置选入 网页/);
  assert.doesNotMatch(html, /沿用工程配置选入 (旧目录|苹果)/);
  assert.match(html, /选入平台 苹果/);
});
