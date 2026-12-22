import assert from "node:assert/strict";
import { test } from "node:test";
import {
  prepareCasesRequestSchema,
  requestSchema,
} from "@qa/automation-contracts";
import {
  buildDraftSchema,
  canRetireDraftUse,
  draftIdentity,
  originalProjectTarget,
  creationIsStale,
  sameReplay,
  type BuildDraft,
  type ReplayOrigin,
} from "./buildDraft.js";
import {
  addBuildVersions,
  changeBuildTarget,
  removeBuildVersion,
  prepareTarget,
  receivePreparation,
} from "./buildTargets.js";
import {
  setTargetMaterial,
  clearAgcApprovals,
  updateAutomaticMaterials,
} from "./automaticBuild.js";
import {
  caseTargetRows,
  targetDefinitionsForPreview,
  updateCaseTargets,
} from "./targetDrafts.js";
import { saveStableCase, stableVersion, singleSlot } from "./stableCases.js";

const { caseTargetFixture } = await import(
  new URL(
    "../../../../contracts/automation/tests/fixtures/case-targets.mjs",
    import.meta.url,
  ).href
);
const fixture = caseTargetFixture();
const descriptor = fixture.task.caseTargets;
function main(): BuildDraft {
  return buildDraftSchema.parse({
    draftId: "main",
    target: fixture.request.target,
    collection: { ...fixture.request.collection, pluginId: "creator-build" },
    caseTargets: descriptor,
    excluded: ["group-B"],
  });
}
const rows = (draft: BuildDraft) => caseTargetRows(draft.target, descriptor);
const restore = (draft: BuildDraft) =>
  buildDraftSchema.parse(JSON.parse(JSON.stringify(draft)));
function single(): BuildDraft {
  const draft = main();
  const { targetItemId, ...group } = draft.collection.groups![0];
  const { versionItemId, ...target } = rows(draft)[0];
  return {
    draftId: draft.draftId,
    target,
    collection: { ...draft.collection, groups: [group] },
  };
}

test("W3: an unfinished creation remains with the original draft when a replay opens and returns", () => {
  const original = main();
  const attempt = {
    roundId: draftIdentity(original),
    input: { targetItemId: "B" },
  };
  const matches = (target: BuildDraft["target"]) =>
    target.projectPath === "/sample/B";
  const retry = restore({ ...original, draftId: "retry" });
  assert.equal(originalProjectTarget(retry, descriptor, attempt), undefined);
  assert.equal(creationIsStale(retry, descriptor, attempt, matches), false);
  assert.equal(
    originalProjectTarget(restore(original), descriptor, attempt)?.projectPath,
    "/sample/B",
  );
  const changed = changeBuildTarget(original, descriptor, "B", {
    ...rows(original)[1],
    projectPath: "/C",
  });
  assert.equal(creationIsStale(changed, descriptor, attempt, matches), true);
  const legacy = restore({ ...original, draftId: undefined });
  assert.equal(draftIdentity(legacy), original.collection.id);
});

test("B-01: same unfinished replay only for the original request, intent and receipt target", () => {
  const replayOf: ReplayOrigin = {
    pluginId: "creator-build",
    chainId: "build",
    taskId: "task",
    requestId: "request",
    intent: "project",
    targetItemId: "B",
  };
  const draft = restore({
    ...main(),
    draftId: "retry",
    creatorSettings: { projectRoot: "", defaultTemplate: "gi", retry: true },
    replayOf,
  });
  assert.ok(sameReplay(replayOf, draft));
  for (const changed of [
    { requestId: "old" },
    { taskId: "other" },
    { pluginId: "pink-build" },
    { chainId: "connect" },
    { targetItemId: "A" },
    { intent: "failed" as const },
    { intent: "round" as const },
  ])
    assert.equal(sameReplay({ ...replayOf, ...changed }, draft), false);
  assert.equal(sameReplay(replayOf, main()), false);
  assert.equal(sameReplay(replayOf, { ...draft, replayOf: undefined }), false);
});

test("W1: the same preparation can finish before or after promoting a direct version to a queue", () => {
  for (const inFlight of [true, false]) {
    const initial = single();
    const { started, request } = prepareTarget(
      initial,
      descriptor,
      undefined,
      "read-A",
    );
    assert.deepEqual(prepareCasesRequestSchema.parse(request), request);
    assert.equal(request.target.versionItemId, undefined);
    const response = {
      ...fixture.prepare[0].result,
      targetItemId: request.targetItemId,
      requestId: request.requestId,
    };
    let draft = restore(started);
    if (!inFlight) {
      draft = receivePreparation(draft, descriptor, response);
      const plan = requestSchema.parse({
        target: draft.target,
        collection: draft.collection,
        definitions: draft.definitions,
        chainId: "build",
        requestId: "preview",
        title: "direct",
      });
      assert.equal(plan.collection.groups![0].targetItemId, undefined);
      assert.equal(plan.targetDefinitions, undefined);
      assert.equal(plan.definitions!.length, 1);
    }
    const stable = saveStableCase(
      {
        source: "test",
        collection: initial.collection,
        target: initial.target,
        definitions: response.definitions,
      },
      new Set(["group-A"]),
      "A",
      "Creator",
    );
    const local = stableVersion({ snapshot: stable, changes: {} });
    const promoted = addBuildVersions(
      {
        ...draft,
        stable: { snapshot: stable, changes: { [singleSlot]: local } },
      },
      descriptor,
      [fixture.prepare[1].request.target],
    );
    assert.equal(rows(promoted)[0].versionItemId, request.targetItemId);
    assert.equal(promoted.singleItem, undefined);
    assert.deepEqual(promoted.stable!.changes[request.targetItemId], local);
    let reordered = updateCaseTargets(
      restore(promoted),
      descriptor,
      rows(promoted).reverse(),
    );
    if (inFlight)
      reordered = receivePreparation(reordered, descriptor, response);
    const snapshots = targetDefinitionsForPreview(reordered, descriptor);
    assert.deepEqual(
      snapshots.map((s) => s.definitions.length),
      [0, 1],
    );
    assert.equal(
      reordered.collection.groups![0].targetItemId,
      request.targetItemId,
    );
    assert.equal(
      reordered.collection.groups![0].members[0].parameters.compress,
      false,
    );
    assert.equal(
      receivePreparation(reordered, descriptor, response),
      reordered,
    );
  }
});

test("W2: B to C to B, then remove and add again, never adopts a stale reply or old receipt", () => {
  let draft = main();
  const b: BuildDraft["target"] = {
    ...rows(draft)[1],
    creationReceiptId: "receipt",
    agcServiceConfigPath: "/agc.json",
    replaceAgcServiceConfig: true,
  };
  draft.target = { versionItems: [rows(draft)[0], b] };
  const { started } = prepareTarget(draft, descriptor, "B", "prepare-B");
  const moved = changeBuildTarget(restore(started), descriptor, "B", {
    ...b,
    projectPath: "/C",
  });
  const c = rows(moved)[1];
  assert.equal(c.creationReceiptId, undefined);
  assert.equal(c.replaceAgcServiceConfig, undefined);
  assert.equal(c.agcServiceConfigPath, "/agc.json");
  assert.deepEqual(moved.excluded, ["group-B"]);
  assert.deepEqual(moved.collection, started.collection);
  assert.equal(rows(started)[1].replaceAgcServiceConfig, true);
  const back = changeBuildTarget(moved, descriptor, "B", {
    ...c,
    projectPath: b.projectPath,
  });
  const current = prepareTarget(back, descriptor, "B", "new-B").started;
  assert.equal(
    receivePreparation(current, descriptor, fixture.prepare[1].result),
    current,
  );
  const removed = removeBuildVersion(current, descriptor, "B");
  assert.deepEqual(removed.excluded, []);
  const readded = addBuildVersions(removed, descriptor, [
    fixture.prepare[1].request.target,
  ]);
  assert.notEqual(rows(readded)[1].versionItemId, "B");
  assert.equal(
    receivePreparation(readded, descriptor, {
      ...fixture.prepare[1].result,
      requestId: "new-B",
    }),
    readded,
  );
  assert.equal(readded.collection.groups!.length, 1);
});

test("C4: explicit direct grant survives same-target edits and promotion, never a change of project", () => {
  const grant = {
    agcServiceConfigPath: "/agc.json",
    replaceAgcServiceConfig: true,
  };
  const direct = setTargetMaterial(single(), undefined, grant);
  const next = addBuildVersions(direct, descriptor, [
    fixture.prepare[1].request.target,
  ]);
  const row = rows(next)[0],
    id = String(row.versionItemId);
  assert.equal(row.replaceAgcServiceConfig, true);
  const replacement = {
    agcServiceConfigPath: "/next.json",
    replaceAgcServiceConfig: true,
  };
  const baseline = updateAutomaticMaterials(next, {
    ...next,
    target: { versionItems: [{ ...row, ...replacement }, rows(next)[1]] },
  });
  assert.equal(rows(baseline)[0].replaceAgcServiceConfig, undefined);
  const selected = setTargetMaterial(next, id, replacement);
  const same = changeBuildTarget(restore(selected), descriptor, id, {
    ...rows(selected)[0],
  });
  assert.equal(rows(same)[0].replaceAgcServiceConfig, true);
  const confirmed = structuredClone(same.target);
  const consumed = clearAgcApprovals(same);
  const retargeted = changeBuildTarget(consumed, descriptor, id, {
    ...rows(consumed)[0],
    projectPath: "/C",
  });
  const newGrant = setTargetMaterial(retargeted, id, grant);
  assert.equal(rows(consumed)[0].replaceAgcServiceConfig, undefined);
  assert.deepEqual(same.target, confirmed);
  assert.equal(rows(newGrant)[0].replaceAgcServiceConfig, true);
  assert.equal(rows(newGrant)[0].projectPath, "/C");
});

test("A-02 C2: partial catalog missing only an excluded platform keeps the source choices for review", () => {
  const original = main();
  const [active, missing] = original.collection.groups!;
  missing.targetItemId = "A";
  missing.scopeId = "missing";
  missing.members[0].caseId = "missing";
  const absent = {
    ...fixture.prepare[1].result.definitions[0],
    id: "missing",
    groupScopes: [{ id: "missing", title: "排除平台" }],
  };
  original.targetDrafts = [
    {
      targetItemId: "A",
      definitions: [fixture.prepare[0].result.definitions[0], absent],
    },
  ];
  original.target = { versionItems: [rows(original)[0]] };
  const read = prepareTarget(original, descriptor, "A", "prepare-A");
  const response = { ...fixture.prepare[0].result, status: "partial" as const };
  const result = receivePreparation(read.started, descriptor, response);
  assert.deepEqual(result.collection.groups, [active, missing]);
  assert.deepEqual(result.excluded, [missing.groupId]);
  const scope = {
    ...result,
    collection: { ...result.collection, groups: [active] },
  };
  assert.deepEqual(
    targetDefinitionsForPreview(scope, descriptor)[0].definitions,
    response.definitions,
  );
  assert.throws(
    () =>
      targetDefinitionsForPreview(
        { ...scope, collection: result.collection },
        descriptor,
      ),
    /修订/,
  );
  assert.deepEqual(result.targetDrafts![0].definitions[1], absent);
});

test("S1: a task ID alone does not retire queued B's draft use when the draft moves to C", () => {
  const ref = {
    pluginId: "creator-build",
    chainId: "build",
    requestId: "run",
    previewId: "preview",
  };
  const hold = { ...ref, targetItemId: "B", referenceId: "draft-B" };
  const taskOnly = { ...ref, status: "accepted" as const, taskId: "task" };
  const own = {
    state: "registered" as const,
    referenceId: "task-B",
    targetItemId: "B",
  };
  const proof = { ...taskOnly, targetUses: [own] };
  assert.equal(canRetireDraftUse(hold, undefined), false);
  assert.equal(canRetireDraftUse(hold, { ...ref, status: "unknown" }), false);
  assert.equal(canRetireDraftUse(hold, taskOnly), false);
  assert.equal(
    canRetireDraftUse(hold, { ...proof, requestId: "other" }),
    false,
  );
  assert.equal(
    canRetireDraftUse(hold, {
      ...proof,
      targetUses: [{ ...own, targetItemId: "A" }],
    }),
    false,
  );
  assert.equal(
    canRetireDraftUse(hold, {
      ...proof,
      targetUses: [{ ...own, referenceId: "draft-B" }],
    }),
    false,
  );
  assert.equal(canRetireDraftUse(hold, proof), true);
  for (const targetUses of [
    [{ ...own, state: "released" }],
    [own, { ...own, targetItemId: "A", referenceId: "old", state: "released" }],
    [own, own],
    [{ ...own, state: "connected" }],
  ])
    assert.equal(canRetireDraftUse(hold, { ...proof, targetUses }), false);
  assert.equal(
    canRetireDraftUse(hold, {
      ...proof,
      targetUses: [{ ...own, state: "connected", sessionId: "host-B" }],
    }),
    true,
  );
  assert.equal(
    canRetireDraftUse(hold, {
      ...ref,
      status: "not-accepted",
      sealed: true,
      reason: "已封存",
    }),
    true,
  );
  assert.equal(
    canRetireDraftUse(
      { ...hold, taskId: "task" },
      { ...ref, status: "not-accepted", sealed: true, reason: "已封存" },
    ),
    false,
  );
});
