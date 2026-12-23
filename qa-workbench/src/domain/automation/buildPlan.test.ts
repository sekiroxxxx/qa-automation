import assert from "node:assert/strict";
import { test } from "node:test";
import {
  requestSchema,
  type AutomationRecord,
  type TaskPreview,
} from "@qa/automation-contracts";
import { buildDraftSchema, sameReplay, type BuildDraft } from "./buildDraft.js";
import {
  creatorMode,
  effectiveInput,
  effectiveFingerprint,
  advanceDraft,
  fieldIssue,
  selectionIssues,
  subsetForPreview,
} from "./buildPlan.js";
import { discoverySource, replayGroups, replayRound } from "./buildReplay.js";
import { automaticRetryVersion } from "./automaticBuild.js";
import {
  addBuildVersions,
  removeBuildVersion,
  changeBuildTarget,
  prepareTarget,
  receivePreparation,
} from "./buildTargets.js";
import {
  explicitWorkspace,
  recordedSources,
  workspaceSource,
} from "./versionChoices.js";
import { previewContextSchema } from "../../shared/automationHost.js";
import { caseTargetRows } from "./targetDrafts.js";
import {
  sourceRows,
  editStableVersion,
  expansionNotice,
  saveStableCase,
  stableVersion,
  type CaseSource,
} from "./stableCases.js";

const fixtures = (name: string) =>
  import(
    new URL(
      "../../../../contracts/automation/tests/fixtures/" + name + ".mjs",
      import.meta.url,
    ).href
  );
const { caseTargetFixture } = await fixtures("case-targets");
const { automaticBuildFixture } = await fixtures("automatic-build");
const { discoveryReuseFixture } = await fixtures("coordination");
const descriptor = { itemsKey: "versionItems", itemIdKey: "versionItemId" };
function sample(): BuildDraft {
  const { request, prepare } = caseTargetFixture();
  let draft = buildDraftSchema.parse({
    draftId: "main",
    collection: { ...request.collection, pluginId: "creator-build" },
    target: request.target,
    caseTargets: descriptor,
    creatorSettings: {
      previewScope: "selected-groups",
      projectRoot: "",
      defaultTemplate: "gi",
    },
  });
  for (const item of prepare) {
    const { targetItemId, requestId } = item.request;
    draft = receivePreparation(
      prepareTarget(draft, descriptor, targetItemId, requestId).started,
      descriptor,
      item.result,
    );
  }
  return draft;
}
test("repreviewing only unaffected groups preserves the draft, versions and input identities", () => {
  const draft = sample();
  const [bad, web] = draft.collection.groups!;
  bad.members[0].parameters = { "packages.gi-yalla.appid": "unavailable" };
  const saved = structuredClone(draft);
  const input = effectiveInput(draft, descriptor, "selected-groups");
  assert.equal(input.issues[0].groupId, bad.groupId);
  const blocked = {
    requestId: input.request.requestId,
    id: "preview",
    pluginId: "creator-build",
    chainId: "build",
    canStart: false,
    title: "Test",
    reason: "blocked",
    selectedCount: 2,
    resolvedCount: null,
    plannedSubmissions: null,
    items: [],
  };
  const subset = subsetForPreview(input, blocked, descriptor)!;
  assert.deepEqual(subset.omitted, [bad.title]);
  assert.deepEqual(subset.input.request.collection.groups, [web]);
  assert.notEqual(subset.input.request.requestId, input.request.requestId);
  assert.deepEqual(
    subset.input.origin.targets?.map((t) => t.targetItemId),
    [web.targetItemId],
  );
  assert.deepEqual(
    subset.input.origin.members?.map((m) => m.groupId),
    [web.groupId],
  );
  assert.deepEqual(
    subset.input.request.targetDefinitions?.map((t) => t.targetItemId),
    [web.targetItemId],
  );
  assert.equal(
    caseTargetRows(subset.input.request.target, descriptor).length,
    1,
  );
  requestSchema.parse(subset.input.request);
  assert.deepEqual(draft, saved);
  const failed = sample();
  failed.targetDrafts![0].attempt!.status = "failed";
  const inputFailed = effectiveInput(failed, descriptor, "selected-groups");
  assert.deepEqual(inputFailed.request.targetDefinitions![0].definitions, []);
  assert.match(inputFailed.issues[0].reason, /取例失败/);
  assert.deepEqual(
    subsetForPreview(inputFailed, blocked, descriptor)?.input.request.collection
      .groups,
    [web],
  );
  const emptyVersion = effectiveInput(
    { ...draft, excluded: [bad.groupId] },
    descriptor,
    "selected-groups",
  );
  assert.equal(emptyVersion.issues[0].code, "TARGET_WITHOUT_GROUPS");
  const retry = subsetForPreview(emptyVersion, blocked, descriptor)!;
  assert.deepEqual(retry.input.request.collection.groups, [web]);
  assert.equal(
    caseTargetRows(retry.input.request.target, descriptor).length,
    1,
  );
  assert.equal(
    subsetForPreview({ ...input, issues: [] }, blocked, descriptor),
    undefined,
  );
  assert.equal(
    subsetForPreview(
      { ...input, issues: [{ ...input.issues[0], groupId: undefined }] },
      blocked,
      descriptor,
    ),
    undefined,
  );
});

function dual() {
  const draft = sample();
  const source: CaseSource = {
    ...effectiveInput(draft, descriptor, "selected-groups").request,
    descriptor,
    source: "报告",
    current: "B",
  };
  const [a, b] = source.collection.groups!;
  b.title = a.title;
  b.members[0] = {
    ...a.members[0],
    instanceId: "other",
    parameters: { compress: true },
  };
  source.targetDefinitions![1].definitions =
    source.targetDefinitions![0].definitions;
  return { draft, source };
}
test("D1: cross-version selection expands explicitly. Replaying the original preserves the allocation", () => {
  const { draft, source } = dual();
  const ids = source.collection.groups!.map((g) => g.groupId);
  assert.match(
    expansionNotice(sourceRows(source), ids),
    /每版 2 组，应用到 2 版将展开为 4 组/,
  );
  const snapshot = saveStableCase(source, new Set(ids), "同名回归", "Creator");
  const binding = { snapshot, changes: {} };
  const selected = effectiveInput(
    { ...draft, stable: binding },
    descriptor,
    "stable",
  );
  assert.equal(selected.issues.length, 0);
  const groups = requestSchema.parse(selected.request).collection.groups!;
  assert.deepEqual(
    groups.map((g) => g.members[0].parameters.compress),
    [false, true, false, true],
  );
  assert.equal(
    new Set(selected.origin.members?.map((m) => m.instanceId)).size,
    4,
  );
  assert.equal(
    new Set(selected.origin.members?.map((m) => m.sourceInstanceId)).size,
    2,
  );
  assert.equal(selected.origin.stable?.revision, 1);
  assert.equal(
    groups.every((g) => selected.originalGroups.has(g.groupId)),
    true,
  );
  const rerun = effectiveInput(
    replayGroups(source, "round"),
    descriptor,
    "selected-groups",
  );
  assert.deepEqual(
    rerun.request.collection.groups?.map(
      (g) => g.members[0].parameters.compress,
    ),
    [false, true],
  );
  assert.throws(
    () => replayGroups({ ...source, failed: [] }, "failed"),
    /未扩大/,
  );
  const failed = replayGroups({ ...source, failed: [ids[1]] }, "failed");
  assert.equal(failed.collection.groups?.length, 1);
  const changed = editStableVersion(binding, "A", snapshot.collection, [
    ids[0],
  ]);
  const reset = editStableVersion(
    changed,
    "A",
    structuredClone(snapshot.collection),
    [],
  );
  assert.deepEqual(reset.changes, {});
  assert.equal(stableVersion(reset, "B").excluded.length, 0);
});
test("D2: mixed replay creates only template projects and never restores one-shot grants", () => {
  const { record, retry } = automaticBuildFixture();
  const target = record.request.target;
  const row = target.versionItems[0];
  Object.assign(row, { projectPath: "/same", replaceAgcServiceConfig: true });
  record.preview.automaticPlan.targets[0].project = {
    source: "existing",
    projectPath: "/same",
  };
  record.task.actualTarget.versionItems[1].projectPath = "/previous";
  const draft = replayRound(record, descriptor);
  const { request } = effectiveInput(draft, descriptor, "all-platforms");
  const [a, b] = caseTargetRows(request.target, descriptor);
  assert.equal(a.projectPath, "/same");
  assert.equal(a.replaceAgcServiceConfig, undefined);
  assert.equal(b.projectPath, undefined);
  assert.equal(b.creationReceiptId, undefined);
  assert.equal(b.template, "gi");
  assert.equal(request.collection.groups, undefined);
  assert.equal(request.targetDefinitions, undefined);
  assert.equal(
    record.task.actualTarget.versionItems[1].projectPath,
    "/previous",
  );
  assert.equal(
    automaticRetryVersion(record.task, {
      id: "B",
      target: target.versionItems[1],
      actual: retry,
    }),
    undefined,
  );
  record.preview.automaticPlan.targets[0].project.projectPath = "/wrong";
  assert.throws(() => replayRound(record, descriptor), /来源/);
});
test("single direct replay has no queue metadata, and does not import material paths", () => {
  const { source } = dual();
  const { targetItemId, ...group } = source.collection.groups![0];
  const one = replayGroups(
    {
      ...source,
      collection: { ...source.collection, groups: [group] },
      target: {
        creatorPath: "/app",
        projectPath: "/p",
        version: "3.7.2",
        launchMode: "direct",
        agcServiceConfigPath: "secret",
      },
      definitions: source.targetDefinitions![0].definitions,
      descriptor: undefined,
    },
    "round",
  );
  const { request } = effectiveInput(one, descriptor, "selected-groups");
  assert.ok(request.definitions?.length);
  assert.equal(request.collection.groups![0].targetItemId, undefined);
  assert.equal(request.targetDefinitions, undefined);
  assert.equal(request.target.agcServiceConfigPath, undefined);
});
test("S5: no reuse from absent or unchecked discovery. The frozen definitions supply follow-project groups", () => {
  const { record, legacy } = discoveryReuseFixture();
  const from = (r: AutomationRecord, verified: boolean) =>
    discoverySource(
      r.task,
      { ...r.request, source: "报告", descriptor },
      verified,
    );
  assert.equal(from(record, false), undefined);
  assert.equal(from(legacy, true), undefined);
  const source = from(record, true)!;
  assert.ok(source.collection.groups!.length > 0);
  assert.ok(
    source.collection.groups!.every((g) =>
      g.members.every((m) => m.parameters.useCurrentConfiguration === true),
    ),
  );
  assert.deepEqual(record.cases, []);
});
test("C2/C3: only declared constraints are enforced. Unset, false, zero and empty strings remain distinct", () => {
  assert.equal(fieldIssue({ type: "string" }, "com.foo-x"), undefined);
  assert.ok(fieldIssue({ type: "string", pattern: "^[a-z.]+$" }, "com.foo-x"));
  assert.equal(fieldIssue({ type: "number", minimum: 0 }, 0), undefined);
  assert.equal(fieldIssue({ type: "string", allowEmpty: true }, ""), undefined);
  assert.ok(fieldIssue({ type: "string", builderRequired: true }, ""));
  const { source } = dual();
  const g = source.collection.groups![0];
  const def = source.targetDefinitions![0].definitions[0];
  const check = () => selectionIssues(source.collection, [def], g.targetItemId);
  assert.equal(check().length, 0);
  g.members.push({
    ...g.members[0],
    instanceId: "second",
    parameters: { compress: true },
  });
  assert.equal(check()[0].fieldId, "compress");
  assert.equal(check()[0].instanceId, "second");
  g.members[1].parameters = { useCurrentConfiguration: true };
  assert.ok(check().some((d) => d.reason.includes("沿用")));
});
test("R1/S2: unrelated scope and directory edits stay inert, changing B to C and back retires the old binding", () => {
  const draft = sample();
  const row = caseTargetRows(draft.target, descriptor)[1];
  draft.preparationUses = [
    { draftId: "main", targetItemId: "B", requestId: "read-B", bindingRev: 0 },
  ];
  const f = (d: BuildDraft) =>
    effectiveFingerprint(d, descriptor, "selected-groups");
  const hidden = structuredClone(draft);
  hidden.targetDrafts![0].attempt!.diagnostics = [];
  hidden.creatorSettings!.projectRoot = "/unused";
  assert.equal(f(hidden), f(draft));
  const c = advanceDraft(
    draft,
    changeBuildTarget(draft, descriptor, "B", { ...row, projectPath: "/C" }),
    descriptor,
    true,
  );
  assert.ok(c.preparationUses![0].releaseId);
  assert.equal(c.bindingRevisions?.B, 1);
  const back = advanceDraft(
    c,
    changeBuildTarget(c, descriptor, "B", row),
    descriptor,
    true,
  );
  assert.equal(back.bindingRevisions?.B, 2);
  assert.equal(
    back.preparationUses![0].releaseId,
    c.preparationUses![0].releaseId,
  );
  assert.throws(() => f(back), /确认/);
  const { replayOf, ...rest } = draft;
  assert.equal(
    sameReplay(
      {
        pluginId: "creator-build",
        chainId: "build",
        taskId: "t",
        intent: "round",
        requestId: "r",
      },
      rest,
    ),
    false,
  );
});

test("C1 / C4: hidden choices cannot leak into all-platform input, and a new binding drops window retention", () => {
  const { record } = automaticBuildFixture();
  const original = replayRound(record, descriptor);
  const draft = buildDraftSchema.parse({
    ...original,
    collection: {
      ...original.collection,
      pluginId: "creator-build",
      groups: sample().collection.groups,
    },
  });
  const rows = caseTargetRows(draft.target, descriptor);
  rows[0].retainAfterBuild = true;
  const plan = effectiveInput(draft, descriptor, "all-platforms");
  assert.equal(plan.request.collection.groups, undefined);
  assert.deepEqual(plan.request.collection.cases, []);
  assert.equal(plan.request.definitions, undefined);
  assert.equal(plan.request.targetDefinitions, undefined);
  assert.equal(
    caseTargetRows(plan.request.target, descriptor)[0].retainAfterBuild,
    true,
  );
  const hidden = structuredClone(draft);
  hidden.collection.groups![0].members[0].parameters.compress = true;
  assert.equal(advanceDraft(draft, hidden, descriptor, true).inputRev, 0);
  const id = String(rows[0].versionItemId);
  const changed = changeBuildTarget(draft, descriptor, id, {
    ...rows[0],
    projectPath: "/new",
  });
  assert.equal(
    caseTargetRows(changed.target, descriptor)[0].retainAfterBuild,
    undefined,
  );
  assert.equal(rows[0].retainAfterBuild, true);
});
test("D1: a child of an older revision records its real parent and retains the selected snapshot", () => {
  const { source } = dual();
  const picked = new Set([source.collection.groups![0].groupId]);
  const first = saveStableCase(source, picked, "组合", "Creator");
  const second = saveStableCase(source, picked, "组合", "Creator", first);
  const branch = saveStableCase(
    { ...source, base: first },
    picked,
    "组合",
    "Creator",
    second,
  );
  assert.equal(branch.stable.revision, 3);
  assert.equal(branch.stable.parentRevision, 1);
  assert.equal(branch.stable.familyId, first.stable.familyId);
  assert.equal(first.stable.revision, 1);
});
test("C3: a stale Android candidate cannot authorize an explicit API Level. Fresh preparation re-enables the selected field", () => {
  const draft = sample();
  const row = caseTargetRows(draft.target, descriptor)[0];
  const field = "packages.android.apiLevel";
  const read = prepareTarget(draft, descriptor, "A", "new-A");
  const result = caseTargetFixture().prepare[0].result;
  result.requestId = "new-A";
  result.definitions[0].parameters.properties[field] = {
    type: "number",
    enum: [34],
  };
  const ready = receivePreparation(read.started, descriptor, result);
  ready.collection.groups![0].members[0].parameters[field] = 34;
  const selected = ready.targetDrafts!.find(
    (d) => d.targetItemId === row.versionItemId,
  )!;
  selected.toolsChanged = true;
  const invalid = effectiveInput(ready, descriptor, "selected-groups");
  assert.equal(invalid.issues[0].code, "TOOLS_CHANGED");
  const next = prepareTarget(ready, descriptor, "A", "read-again");
  const restored = receivePreparation(next.started, descriptor, {
    ...result,
    requestId: "read-again",
  });
  assert.deepEqual(
    effectiveInput(restored, descriptor, "selected-groups").issues,
    [],
  );
});

function mixed() {
  const { draft, source } = dual();
  const saved = saveStableCase(
    source,
    new Set([source.collection.groups![0].groupId]),
    "发布",
    "Creator",
  );
  const second = saveStableCase(
    source,
    new Set([source.collection.groups![1].groupId]),
    "发布",
    "Creator",
    saved,
  );
  const base = explicitWorkspace(draft, descriptor);
  base.choices!.B = {
    source: "stable",
    checked: true,
    binding: { snapshot: second, changes: {} },
  };
  const copy = caseTargetRows(base.target, descriptor)[1];
  const extended = addBuildVersions(base, descriptor, [
    { ...copy, version: "3.8.8", projectPath: "/project/c" },
  ]);
  const id = String(
    caseTargetRows(extended.target, descriptor)[2].versionItemId,
  );
  assert.equal(extended.choices![id].checked, false);
  extended.choices![id] = {
    source: "stable",
    checked: true,
    binding: { snapshot: saved, changes: {} },
  };
  return { draft: extended, id, saved };
}
const expand = (draft: BuildDraft) =>
  effectiveInput(draft, descriptor, "selected-groups");

test("a blocked project permits a fresh preview only for verified ready groups unless a global risk remains", () => {
  const { draft, id } = mixed();
  const original = structuredClone(draft);
  const input = expand(draft);
  assert.deepEqual(input.issues, []);
  const [a, b, c] = input.request.collection.groups!;
  const blocked = {
    code: "CREATOR_PROJECT_PATH_UNAVAILABLE",
    status: "blocked" as const,
    reason: "工程路径不可用",
    targetItemId: b.targetItemId,
    groupId: b.groupId,
  };
  const plan: TaskPreview = {
    id: "preview",
    pluginId: input.request.collection.pluginId,
    chainId: input.request.chainId,
    requestId: input.request.requestId,
    title: input.request.title,
    selectedCount: 3,
    resolvedCount: 2,
    plannedSubmissions: 0,
    items: [],
    reason: blocked.reason,
    canStart: false,
    diagnostics: [blocked],
    groups: [a, b, c].map(({ groupId, targetItemId }) => ({
      targetItemId,
      groupId,
      status: groupId === b.groupId ? "blocked" : "ready",
      plannedSubmissions: groupId === b.groupId ? 0 : 1,
    })),
  };
  const reduced = subsetForPreview(input, plan, descriptor)!;
  assert.notEqual(reduced.input.request.requestId, input.request.requestId);
  assert.deepEqual(reduced.input.request.collection.groups, [a, c]);
  assert.deepEqual(
    reduced.input.origin.targets?.map((t) => t.targetItemId),
    ["A", id],
  );
  assert.deepEqual(
    reduced.input.origin.members?.map((m) => m.groupId),
    [a.groupId, c.groupId],
  );
  assert.deepEqual(reduced.omitted, ["Creator 3.8.7 · " + b.title]);
  requestSchema.parse(reduced.input.request);
  assert.deepEqual(draft, original);
  plan.diagnostics!.push({
    code: "CREATOR_PREVIEW_BLOCKED",
    status: "blocked",
    reason: "现场待确认",
  });
  assert.equal(subsetForPreview(input, plan, descriptor), undefined);
});

test("V4 keeps independent revisions, explicit false, round order and source mappings through persistence, save and replay", () => {
  const { draft, id } = mixed();
  const values = draft.choices!.B.binding!;
  const modified = structuredClone(values.snapshot.collection);
  modified.groups![0].members[0].parameters.compress = false;
  draft.choices!.B.binding = editStableVersion(values, "B", modified, []);
  const read = buildDraftSchema.parse(JSON.parse(JSON.stringify(draft)));
  assert.throws(
    () => effectiveInput(read, descriptor, "all-platforms"),
    /显式组合/,
  );
  assert.throws(
    () => effectiveInput(read, undefined, "selected-groups"),
    /显式组合/,
  );
  const input = expand(read);
  assert.deepEqual(input.issues, []);
  const req = requestSchema.parse(input.request);
  const origin = previewContextSchema.parse({
    draftId: "main",
    inputRev: 1,
    origin: input.origin,
  }).origin!;
  assert.equal(origin.stable, undefined);
  assert.deepEqual(
    origin.targets?.map((t) => [t.targetItemId, t.stable?.revision]),
    [
      ["A", undefined],
      ["B", 2],
      [id, 1],
    ],
  );
  assert.equal(origin.targets?.[1].stable?.adjusted, true);
  assert.deepEqual(
    req.collection.groups?.map((g) => g.members[0].parameters.compress),
    [false, false, false],
  );
  assert.equal(
    values.snapshot.collection.groups![0].members[0].parameters.compress,
    true,
  );
  const sources = recordedSources(origin, true);
  const saved = workspaceSource(read, descriptor, "B");
  const snapshot = saveStableCase(
    saved,
    new Set(saved.collection.groups!.map((g) => g.groupId)),
    "全部",
    "Creator",
  );
  assert.deepEqual(
    snapshot.stable.groupSources?.map((g) => g.stable?.revision),
    [undefined, 2, 1],
  );
  assert.equal(snapshot.collection.groups!.length, 3);
  const replay = expand(
    buildDraftSchema.parse(
      replayGroups(
        { ...req, descriptor, sources, source: "原任务 t" },
        "round",
      ),
    ),
  );
  assert.deepEqual(replay.issues, []);
  assert.deepEqual(
    replay.origin.targets?.map((t) => t.stable?.revision),
    [undefined, 2, 1],
  );
  assert.deepEqual(
    replay.request.collection.groups!.map((g) => g.members[0].parameters),
    req.collection.groups!.map((g) => g.members[0].parameters),
  );
  const retry = expand(
    replayGroups(
      {
        ...req,
        descriptor,
        sources,
        source: "原任务 t",
        failed: [req.collection.groups![1].groupId],
      },
      "failed",
    ),
  );
  assert.equal(retry.origin.targets?.length, 1);
  assert.equal(retry.origin.targets?.[0].stable?.revision, 2);
  assert.equal(retry.origin.targets?.[0].stable?.adjusted, true);
  assert.equal(
    retry.request.collection.groups![0].members[0].parameters.compress,
    false,
  );
});

test("V4 excludes unchecked failures and their binding from the permit and requires fresh preview when shrinking", () => {
  const { draft, id } = mixed();
  draft.choices!.A.checked = false;
  const key = effectiveFingerprint(draft, descriptor, "selected-groups");
  const attempt = prepareTarget(draft, descriptor, "A", "fail");
  const failed = receivePreparation(attempt.started, descriptor, {
    ...caseTargetFixture().held,
    requestId: "fail",
    targetItemId: "A",
  });
  assert.equal(
    effectiveFingerprint(failed, descriptor, "selected-groups"),
    key,
  );
  const selected = expand(failed);
  assert.deepEqual(selected.issues, []);
  assert.deepEqual(
    selected.origin.targets?.map((t) => t.targetItemId),
    ["B", id],
  );
  assert.equal(selected.request.targetDefinitions?.length, 2);
  failed.choices!.A.checked = true;
  const blocked = expand(failed);
  assert.ok(blocked.issues.some((d) => d.targetItemId === "A"));
  const reduced = subsetForPreview(
    blocked,
    { ...caseTargetFixture().preview, canStart: false },
    descriptor,
  )!;
  assert.notEqual(reduced.input.request.requestId, blocked.request.requestId);
  assert.deepEqual(
    reduced.input.origin.targets?.map((t) => t.stable?.revision),
    [2, 1],
  );
  assert.deepEqual(
    reduced.input.request.collection.groups?.map((g) => g.groupId),
    blocked.request.collection.groups?.slice(1).map((g) => g.groupId),
  );
  assert.equal(failed.choices!.A.checked, true);
  assert.equal(failed.collection.groups!.length, 2);
});

test("V4 preserves legacy binding adjustments and repeated group identities without carrying automatic defaults", () => {
  const { draft, saved } = mixed();
  const prior = {
    ...draft,
    choices: undefined,
    stable: editStableVersion(
      { snapshot: saved, changes: {} },
      "B",
      saved.collection,
      [saved.collection.groups![0].groupId],
    ),
    creatorSettings: {
      ...draft.creatorSettings!,
      previewScope: "stable" as const,
      agcServiceConfigPath: "/default",
      replaceAgcServiceConfig: true,
    },
  };
  const current = explicitWorkspace(prior, descriptor);
  assert.equal(creatorMode(current, true), "selected-groups");
  const result = expand(current);
  assert.equal(result.issues[0].targetItemId, "B");
  assert.equal(result.request.target.agcServiceConfigPath, undefined);
  assert.equal(result.request.target.replaceAgcServiceConfig, undefined);
  assert.equal(
    new Set(result.origin.members!.map((m) => m.instanceId)).size,
    2,
  );
  assert.equal(
    new Set(result.origin.members!.map((m) => m.sourceInstanceId)).size,
    1,
  );
  assert.equal(result.origin.stable?.revision, 1);
  assert.equal(current.choices!.A.binding!.changes.B, undefined);
  assert.equal(
    removeBuildVersion(current, descriptor, "B").choices!.B,
    undefined,
  );
  const auto = automaticBuildFixture();
  assert.equal(
    creatorMode(
      {
        ...prior,
        target: auto.request.target,
        creatorSettings: {
          ...prior.creatorSettings,
          previewScope: "all-platforms",
        },
      },
      true,
    ),
    "all-platforms",
  );
});

test("V4 single stable promotion transfers exclusions, definition source and selection exactly once", () => {
  const { draft, saved } = mixed();
  const target = { ...caseTargetRows(draft.target, descriptor)[0] };
  delete target.versionItemId;
  const single: BuildDraft = {
    collection: { ...draft.collection, groups: [] },
    target,
    singleItem: { targetItemId: "first" },
    choices: {
      single: {
        source: "stable",
        checked: true,
        binding: { snapshot: saved, changes: {} },
      },
    },
  };
  const plan = expand(single);
  assert.equal(plan.request.targetDefinitions, undefined);
  assert.equal(plan.request.collection.groups?.[0].targetItemId, undefined);
  assert.equal(plan.request.definitions?.length, 1);
  assert.equal(plan.origin.targets?.[0].stable?.revision, 1);
  single.choices!.single.checked = false;
  single.choices!.single.binding = editStableVersion(
    single.choices!.single.binding!,
    "single",
    saved.collection,
    [saved.collection.groups![0].groupId],
  );
  const queue = addBuildVersions(single, descriptor, [
    { ...target, version: "3.8.2" },
  ]);
  assert.equal(queue.choices!.first.binding?.changes.first.excluded.length, 1);
  assert.ok(Object.values(queue.choices!).every((c) => !c.checked));
  assert.throws(() => expand(queue), /勾选/);
});
