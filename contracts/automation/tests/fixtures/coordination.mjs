// S1–S5: wire data only. Contexts and origins belong to the workbench, not to
// TaskRequest. Each consumer can import these without building either product.
import { caseTargetFixture } from "./case-targets.mjs";
import { automaticBuildFixture } from "./automatic-build.mjs";

const startRef = (preview) => ({
  pluginId: preview.pluginId,
  chainId: preview.chainId,
  requestId: preview.requestId,
  previewId: preview.id,
});
const observedAt = "2026-12-16T06:00:00Z";

export function queuedTargetFixture() {
  const { request, preview, descriptor, task } = caseTargetFixture();
  const ref = startRef(preview);
  const draft = {
    pluginId: ref.pluginId,
    chainId: ref.chainId,
    draftId: "main",
    inputRev: 1,
  };
  const original = { ...draft, itemId: "B", bindingRev: 1 };
  const changed = {
    ...original,
    inputRev: 2,
    bindingRev: 2,
    projectPath: "/sample/C",
  };
  Object.assign(descriptor.chains[0], {
    supportsDiagnostics: true,
    supportsDraftScope: true,
    supportsResolveStart: true,
    supportsTargetUses: true,
    supportsReportState: true,
    supportsSessionRefs: true,
    setupActions: ["queryPreparation", "releaseSessionRef"].map((id) => ({
      id,
      title: id,
      inputSchema: { type: "object" },
    })),
  });
  delete task.finishedAt;
  task.lifecycle = task.outcome = "running";
  task.phase = { id: "running", label: "正在执行 A" };
  task.counts.completed = 0;
  task.actualTarget.versionItems = [
    {
      ...task.actualTarget.versionItems.find((r) => r.versionItemId === "A"),
      state: "running",
    },
    { versionItemId: "B", state: "pending" },
  ];
  for (const row of [...task.groups, ...task.items]) {
    row.status = row.targetItemId === "A" ? "running" : "pending";
    row.nativeTasks = [];
    row.evidence = [];
  }
  task.targetUses = [
    {
      state: "connected",
      targetItemId: "A",
      referenceId: "task-A",
      sessionId: "window-A",
    },
    { state: "registered", targetItemId: "B", referenceId: "task-B" },
  ];
  const accepted = {
    ...ref,
    status: "accepted",
    taskId: task.id,
    targetUses: structuredClone(task.targetUses),
  };
  const waiting = { ...ref, status: "unknown", reason: "尚无受理证据" };
  const rejected = {
    ...ref,
    status: "not-accepted",
    sealed: true,
    reason: "入口已封存，未派发",
  };
  const taskOnly = { ...ref, status: "accepted", taskId: task.id };
  return {
    descriptor,
    request,
    preview,
    ref,
    original,
    changed,
    task,
    accepted,
    taskOnly,
    waiting,
    rejected,
  };
}

export function preparationFixture() {
  const { prepare } = caseTargetFixture();
  function attempt(draftId, bindingRev, project, requestId) {
    const { request, result } = structuredClone(prepare[1]);
    request.requestId = result.requestId = requestId;
    const path = "/sample/" + project;
    request.target.projectPath = result.actualTarget.projectPath = path;
    result.definitions[0].source.context.projectPath = path;
    result.sessionRef = {
      sessionId: "window-" + project,
      referenceId: "use-" + requestId,
      observedAt,
    };
    const owner = {
      pluginId: "sample",
      chainId: "build",
      draftId,
      itemId: "B",
      bindingRev,
      requestId,
    };
    return { owner, request, result };
  }
  const first = attempt("main", 1, "B", "prepare-B");
  const changed = attempt("main", 2, "C", "prepare-C");
  const latest = attempt("main", 3, "B", "prepare-B-again");
  const retry = attempt("retry", 1, "B", "prepare-B-retry");
  const key = { requestId: first.request.requestId, targetItemId: "B" };
  const query = {
    chainId: "build",
    actionId: "queryPreparation",
    input: key,
  };
  const found = {
    ...key,
    status: "found",
    sessionRef: structuredClone(first.result.sessionRef),
  };
  const unknown = { ...key, status: "unknown", reason: "取例应答待核对" };
  const release = {
    chainId: "build",
    actionId: "releaseSessionRef",
    input: {
      requestId: "release-first",
      preparationRequestId: key.requestId,
      targetItemId: key.targetItemId,
      sessionId: found.sessionRef.sessionId,
      referenceId: found.sessionRef.referenceId,
    },
  };
  const released = { ...release.input, status: "released" };
  const lost = { ...release.input, status: "unknown", reason: "解除应答中断" };
  return {
    first,
    changed,
    latest,
    retry,
    query,
    found,
    unknown,
    release,
    released,
    lost,
  };
}

export function startRecoveryFixture() {
  const { task, ref, preview, request, accepted, rejected, waiting } =
    queuedTargetFixture();
  const { record } = caseTargetFixture();
  const origin = {
    ...ref,
    taskId: task.id,
    draftId: "main",
    inputRev: 1,
    stable: { familyId: "regression", revision: 3 },
    members: preview.expectedItems.map(
      ({ targetItemId, groupId, instanceId, id }) => ({
        targetItemId,
        bindingRev: 1,
        groupId,
        instanceId,
        executionItemId: id,
        sourceGroupId: "source-" + groupId,
        sourceInstanceId: "source-" + instanceId,
      }),
    ),
  };
  return {
    intent: { ref, request, preview },
    pageReplyLost: { source: "host", result: accepted },
    hostReplyLost: { source: "executor", result: structuredClone(accepted) },
    imported: { source: "import", record },
    rejected,
    waiting,
    origin,
    conflict: { ...accepted, previewId: "other-preview" },
    unrelated: { ...accepted, pluginId: "other-plugin" },
  };
}

// No relationship between the shared collection ID and preview eligibility.
export function previewIsolationFixture() {
  const { request, preview } = caseTargetFixture();
  function sample(draftId, inputRev, suffix) {
    const requestId = "request-" + suffix;
    const plan = {
      ...structuredClone(preview),
      requestId,
      id: "preview-" + suffix,
    };
    return {
      ref: { ...startRef(plan), draftId, inputRev, hostId: "host-one" },
      request: { ...structuredClone(request), requestId },
      preview: plan,
    };
  }
  return {
    original: sample("main", 1, "first"),
    parallel: sample("retry", 1, "independent"),
    repeated: sample("main", 1, "repeated"),
    reverted: sample("main", 3, "after-revert"),
  };
}

// Two v1 shapes without caseTargets: a static case in progress and a
// zero-build connection queue. Neither requires an automatic discovery.
function basicRecord(queue) {
  const pluginId = queue ? "creator-build" : "pink-build";
  const chainId = queue ? "connect" : "build";
  const identity = {
    pluginId,
    chainId,
    requestId: "request",
    title: "兼容样例",
  };
  const target = queue
    ? { versionItems: [{ versionItemId: "A" }] }
    : { platformIds: ["web"] };
  const definition = {
    id: "md5",
    title: "MD5",
    summary: "",
    revision: "1",
    parameters: {},
    defaults: {},
    steps: [],
  };
  const member = {
    instanceId: "member",
    caseId: definition.id,
    parameters: { value: false },
  };
  const collection = {
    id: "round",
    pluginId,
    chainId,
    title: identity.title,
    revision: "1",
    cases: queue ? [] : [member],
  };
  return {
    kind: "qa-automation-record",
    schemaVersion: 1,
    plugin: { id: pluginId, name: pluginId, version: "1" },
    request: {
      requestId: identity.requestId,
      chainId,
      title: identity.title,
      collection,
      target,
    },
    preview: {
      ...identity,
      id: "plan",
      canStart: true,
      reason: "",
      selectedCount: 1,
      resolvedCount: 1,
      plannedSubmissions: queue ? 0 : 1,
      items: [{ id: "row", title: "A", status: "ready" }],
    },
    task: {
      ...identity,
      id: "same-task",
      pluginVersion: "1",
      collectionId: collection.id,
      startedAt: observedAt,
      requestedTarget: target,
      ...(queue
        ? {
            finishedAt: observedAt,
            targetQueue: {
              itemsKey: "versionItems",
              itemIdKey: "versionItemId",
            },
            actualTarget: {
              versionItems: [{ versionItemId: "A", state: "handed-off" }],
            },
          }
        : {}),
      lifecycle: queue ? "finished" : "running",
      outcome: queue ? "passed" : "running",
      counts: { total: 1, completed: queue ? 1 : 0 },
      phase: { id: "sample", label: "回报" },
      items: queue
        ? []
        : [
            {
              id: "row",
              instanceId: member.instanceId,
              caseId: definition.id,
              title: "MD5",
              target: "web",
              status: "running",
              checks: [],
              nativeTasks: [],
              evidence: [],
            },
          ],
      errors: [],
    },
    cases: queue ? [] : [definition],
    logs: "",
    artifacts: [],
  };
}

export function reportFixture() {
  const { record: legacy } = caseTargetFixture();
  const final = { ...structuredClone(legacy), reportState: "final" };
  const progress = { ...basicRecord(false), reportState: "pending" };
  const queue = { ...basicRecord(true), reportState: "final" };
  const uncertain = {
    ...automaticBuildFixture().interrupted,
    reportState: "final",
  };
  function detail(record, archive) {
    return {
      task: record.task,
      record,
      logs: record.logs,
      reportState: record.reportState,
      archive,
    };
  }
  return {
    legacy,
    final,
    progress,
    uncertain,
    queue,
    pending: detail(progress, { status: "unknown" }),
    writing: detail(final, { status: "writing" }),
    failed: detail(final, { status: "failed", reason: "归档目录不可写" }),
    saved: detail(final, { status: "saved" }),
  };
}

export function discoveryReuseFixture() {
  const { record: legacy, descriptor } = automaticBuildFixture();
  descriptor.chains[0].supportsDiscoveryReuse = true;
  const record = { ...structuredClone(legacy), reportState: "final" };
  const { task } = record;
  const checkpoints = task.discoveries.map((d) => {
    for (const p of d.platforms)
      for (const g of p.groups)
        for (const m of g.expectedItems) {
          const revision = "revision-" + d.targetItemId + "-" + p.platformId;
          m.reuse = {
            version: 1,
            caseRevision: revision,
            useCurrentConfiguration: true,
            definition: {
              id: m.caseId,
              title: p.title,
              revision,
              summary: "沿用工程配置",
              defaults: {},
              steps: [],
              parameters: {
                type: "object",
                properties: {
                  useCurrentConfiguration: { type: "boolean", enum: [true] },
                },
              },
              groupScopes: [{ id: p.platformId, title: p.title }],
              source: {
                kind: "prepared",
                context: { platform: { platformId: p.platformId } },
              },
            },
          };
        }
    return {
      ...structuredClone(d),
      taskId: task.id,
      requestId: task.requestId,
    };
  });
  // Same platform and case ID as A, different revision from B.
  const substituted = structuredClone(record);
  substituted.task.discoveries[0].platforms[0].groups[0].expectedItems[0].reuse =
    structuredClone(
      checkpoints[1].platforms[0].groups[0].expectedItems[0].reuse,
    );
  return { descriptor, legacy, record, checkpoints, substituted };
}
