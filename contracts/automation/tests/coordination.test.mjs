import assert from "node:assert/strict";
import { test } from "node:test";
import {
  caseTargetIds,
  discoveryCheckpointSchema,
  draftScopeSchema,
  independentTargetUse,
  parsePreparationLookup,
  parseReleaseSessionResult,
  parseStartResolution,
  pluginSchema,
  prepareCasesResultSchema,
  previewSchema,
  recordSchema,
  requestSchema,
  reusableDiscoverySchema,
  setupActionRequestSchema,
  setupActionResultSchema,
  startResolutionSchema,
  taskDetailSchema,
  taskSchema,
} from "../dist/index.js";
import {
  queuedTargetFixture,
  preparationFixture,
  startRecoveryFixture,
  reportFixture,
  discoveryReuseFixture,
  previewIsolationFixture,
} from "./fixtures/coordination.mjs";

const wire = (value) => JSON.parse(JSON.stringify(value));

test("S1: accepted B has an independent use before it has a session", () => {
  const f = queuedTargetFixture();
  assert.deepEqual(pluginSchema.parse(f.descriptor), f.descriptor);
  const ids = caseTargetIds(f.request.target, f.task.caseTargets);
  const accepted = parseStartResolution(f.ref, wire(f.accepted), ids);
  assert.deepEqual(taskSchema.parse(f.task).targetUses, accepted.targetUses);
  const b = accepted.targetUses.find(
    (u) => u.targetItemId === f.original.itemId,
  );
  assert.equal(b.state, "registered");
  const draftRef = preparationFixture().first.result.sessionRef.referenceId;
  assert.deepEqual(independentTargetUse(accepted, "B", draftRef), b);
  assert.equal(independentTargetUse(accepted, "B", b.referenceId), undefined);
  for (const reply of [f.taskOnly, f.waiting, f.rejected]) {
    assert.equal(
      independentTargetUse(parseStartResolution(f.ref, reply), "B", draftRef),
      undefined,
    );
  }
  assert.equal("sessionId" in b, false);
  assert.notEqual(
    f.request.target.versionItems[1].projectPath,
    f.changed.projectPath,
  );
  assert.equal(
    parseStartResolution(f.ref, f.taskOnly, ids).targetUses,
    undefined,
  );
  for (const rows of [
    [{ ...b, sessionId: "guessed" }],
    [{ ...b, state: "connected" }],
    [b, b],
    [b, { ...b, targetItemId: "A" }],
    [{ ...b, targetItemId: "C" }],
  ]) {
    assert.throws(() =>
      parseStartResolution(f.ref, { ...f.accepted, targetUses: rows }, ids),
    );
  }
  const targetUses = [{ ...b, state: "released" }];
  assert.deepEqual(
    taskSchema.parse({ ...f.task, targetUses }).targetUses,
    targetUses,
  );
  assert.throws(() =>
    parseStartResolution(f.ref, { ...f.accepted, targetUses }),
  );
});

test("S2: B to C to B and another draft sharing B cannot substitute references", () => {
  const f = preparationFixture();
  const original = prepareCasesResultSchema.parse(wire(f.first.result));
  assert.deepEqual(original, f.first.result);
  assert.equal(
    prepareCasesResultSchema.safeParse({
      ...original,
      targetItemId: undefined,
      requestId: undefined,
    }).success,
    false,
  );
  const query = setupActionRequestSchema.parse(f.query);
  const response = setupActionResultSchema.parse({
    message: "",
    items: [{ title: "B", values: f.found }],
  });
  const found = parsePreparationLookup(query.input, response.items[0].values);
  assert.deepEqual(found.sessionRef, original.sessionRef);
  assert.equal(
    parsePreparationLookup(query.input, f.unknown).sessionRef,
    undefined,
  );
  assert.throws(() =>
    parsePreparationLookup(query.input, {
      ...f.unknown,
      sessionRef: found.sessionRef,
    }),
  );
  const release = setupActionRequestSchema.parse(f.release).input;
  assert.equal(parseReleaseSessionResult(release, f.lost).status, "unknown");
  assert.deepEqual(
    parseReleaseSessionResult(release, wire(f.released)),
    f.released,
  );
  for (const other of [f.changed, f.latest, f.retry]) {
    assert.throws(() => parsePreparationLookup(other.request, found));
    assert.throws(() =>
      parseReleaseSessionResult(release, {
        ...f.released,
        referenceId: other.result.sessionRef.referenceId,
      }),
    );
  }
  for (const key of [
    "requestId",
    "preparationRequestId",
    "targetItemId",
    "sessionId",
  ]) {
    assert.throws(() =>
      parseReleaseSessionResult(release, { ...f.released, [key]: "other" }),
    );
  }
});

test("an instance binding preserves failed preparation evidence without granting a session reference", () => {
  const { first } = preparationFixture();
  const { sessionRef, ...result } = first.result;
  const failed = {
    ...result,
    status: "failed",
    definitions: [],
    diagnostics: [{ status: "blocked", reason: "Builder 未就绪" }],
    instanceRef: sessionRef,
  };
  assert.deepEqual(prepareCasesResultSchema.parse(failed), failed);
  assert.throws(() =>
    prepareCasesResultSchema.parse({ ...failed, sessionRef }),
  );
  assert.throws(() =>
    prepareCasesResultSchema.parse({
      ...failed,
      instanceRef: undefined,
      sessionRef,
    }),
  );
  assert.throws(() =>
    prepareCasesResultSchema.parse({ ...failed, status: "ready" }),
  );
  assert.throws(() =>
    prepareCasesResultSchema.parse({
      ...failed,
      requestId: undefined,
      targetItemId: undefined,
    }),
  );
  const binding = {
    requestId: result.requestId,
    targetItemId: result.targetItemId,
    status: "instance",
    instanceRef: sessionRef,
  };
  assert.deepEqual(parsePreparationLookup(binding, binding), binding);
  assert.throws(() =>
    parsePreparationLookup(binding, { ...binding, status: "found" }),
  );
});

test("S3: both lost replies resolve the same start, never via an imported record", () => {
  const f = startRecoveryFixture();
  const { ref } = f.intent;
  assert.throws(() =>
    parseStartResolution(f.origin, {
      ...f.hostReplyLost.result,
      taskId: "another-task",
    }),
  );
  assert.throws(() => parseStartResolution(f.origin, f.rejected));
  for (const reply of [f.pageReplyLost, f.hostReplyLost]) {
    const accepted = parseStartResolution(ref, wire(reply.result));
    assert.equal(accepted.taskId, f.origin.taskId);
    assert.equal(accepted.status, "accepted");
  }
  assert.equal(recordSchema.parse(f.imported.record).task.id, f.origin.taskId);
  for (const invalid of [
    f.imported.record,
    f.imported.record.task,
    f.unrelated,
    f.conflict,
    { ...f.waiting, requestId: "other" },
    { ...f.rejected, chainId: "connect" },
    { ...f.rejected, sealed: false },
    { ...f.rejected, sealed: undefined },
    { ...f.waiting, taskId: f.origin.taskId },
    { ...f.pageReplyLost.result, taskId: undefined },
  ])
    assert.throws(() => parseStartResolution(ref, invalid));
  assert.equal(startResolutionSchema.parse(f.waiting).status, "unknown");
  assert.equal(parseStartResolution(ref, f.rejected).status, "not-accepted");
});

test("R1: an independent draft, re-preview or reverted input cannot claim an earlier response", () => {
  const { original, repeated, parallel, reverted } = previewIsolationFixture();
  const scope = draftScopeSchema.parse(original.ref);
  assert.deepEqual(draftScopeSchema.parse(repeated.ref), scope);
  assert.notDeepEqual(draftScopeSchema.parse(parallel.ref), scope);
  assert.notDeepEqual(draftScopeSchema.parse(reverted.ref), scope);
  assert.equal(
    draftScopeSchema.safeParse({ ...scope, inputRev: -1 }).success,
    false,
  );
  assert.equal("draftId" in requestSchema.parse(original.request), false);
  const receipt = startResolutionSchema.parse({
    pluginId: original.ref.pluginId,
    chainId: original.ref.chainId,
    requestId: original.ref.requestId,
    previewId: original.ref.previewId,
    status: "accepted",
    taskId: "first",
  });
  for (const { ref, request, preview } of [repeated, parallel, reverted]) {
    assert.deepEqual(
      requestSchema.parse(request).collection,
      original.request.collection,
    );
    assert.equal(previewSchema.parse(preview).id, ref.previewId);
    assert.throws(() => parseStartResolution(ref, receipt));
  }
  assert.deepEqual(parseStartResolution(original.ref, receipt), receipt);
});

test("S4: a progress snapshot, a final report and a successful write are distinct", () => {
  const f = reportFixture();
  for (const detail of [f.pending, f.writing, f.failed, f.saved]) {
    assert.deepEqual(taskDetailSchema.parse(wire(detail)), detail);
  }
  const oldDetail = { task: f.legacy.task, record: f.legacy, logs: "" };
  assert.deepEqual(taskDetailSchema.parse(oldDetail), oldDetail);
  assert.equal(recordSchema.parse(f.uncertain).reportState, "final");
  assert.equal(recordSchema.parse(f.queue).reportState, "final");
  assert.equal(f.queue.preview.plannedSubmissions, 0);
  assert.equal(f.uncertain.task.outcome, "unknown");
  assert.equal(
    recordSchema.safeParse({ ...f.progress, reportState: "final" }).success,
    false,
  );
  for (const invalid of [
    { ...f.pending, archive: { status: "saved" } },
    { ...f.saved, record: f.legacy },
    { ...f.saved, record: f.progress },
    { ...f.saved, task: { ...f.saved.task, id: "other" } },
    { ...f.failed, archive: { status: "failed" } },
  ])
    assert.equal(taskDetailSchema.safeParse(invalid).success, false);
});

test("S5: discovery definitions belong to individual members and defer values to the new project", () => {
  const f = discoveryReuseFixture();
  assert.deepEqual(pluginSchema.parse(f.descriptor), f.descriptor);
  const record = recordSchema.parse(wire(f.record));
  assert.deepEqual(record, f.record);
  assert.deepEqual(record.cases, []);
  for (const checkpoint of f.checkpoints) {
    const row = record.task.discoveries.find(
      (d) => d.targetItemId === checkpoint.targetItemId,
    );
    assert.deepEqual(reusableDiscoverySchema.parse(checkpoint), {
      ...row,
      taskId: record.task.id,
      requestId: record.request.requestId,
    });
  }
  const old = {
    ...f.legacy.task.discoveries[0],
    taskId: record.task.id,
    requestId: record.request.requestId,
  };
  assert.deepEqual(discoveryCheckpointSchema.parse(old), old);
  assert.equal(reusableDiscoverySchema.safeParse(old).success, false);
  for (const mutate of [
    (r) => {
      r.version = 2;
    },
    (r) => {
      r.useCurrentConfiguration = false;
    },
    (r) => {
      r.parameters = { packageName: "old.project" };
    },
    (r) => {
      r.caseRevision = "another-revision";
    },
    (r) => {
      r.definition.id = "another-case";
    },
    (r) => {
      r.definition.source.context.platform.platformId = "other";
    },
    (r) => {
      r.definition.defaults.packageName = "old.project";
    },
    (r) => {
      delete r.definition.parameters.properties.useCurrentConfiguration;
    },
  ]) {
    const cp = wire(f.checkpoints[0]);
    mutate(cp.platforms[0].groups[0].expectedItems[0].reuse);
    assert.equal(reusableDiscoverySchema.safeParse(cp).success, false);
  }
});

test("structured diagnostic locations survive preparation, preview and task parsing", () => {
  const f = queuedTargetFixture();
  const { latest } = preparationFixture();
  const problem = {
    code: "FIELD_INCOMPATIBLE",
    status: "blocked",
    reason: "选值与定义不符",
    targetItemId: "B",
    platformId: "package",
    groupId: "group-B",
    instanceId: "member-B",
    fieldId: "format",
  };
  for (const [schema, sample] of [
    [prepareCasesResultSchema, { ...latest.result, status: "partial" }],
    [previewSchema, { ...f.preview, canStart: false, reason: problem.reason }],
    [taskSchema, f.task],
  ]) {
    const value = { ...sample, diagnostics: [problem] };
    assert.deepEqual(schema.parse(wire(value)), value);
    assert.equal(
      schema.safeParse({ ...sample, diagnostics: [{ ...problem, code: "" }] })
        .success,
      false,
    );
  }
  assert.equal(
    prepareCasesResultSchema.safeParse({
      ...latest.result,
      diagnostics: [{ ...problem, targetItemId: "A" }],
    }).success,
    false,
  );
});
