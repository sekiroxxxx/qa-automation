import assert from "node:assert/strict";
import { test } from "node:test";
import {
  caseSchema,
  collectionMembers,
  collectionSchema,
  pluginSchema,
  recordSchema,
  requestSchema,
  previewSchema,
  verificationSchema,
} from "../dist/index.js";

const meta = { pluginId: "sample", chainId: "ui" };
const definition = {
  id: "layout",
  title: "选择布局",
  summary: "设置并回读",
  revision: "r3",
  parameters: { type: "object", properties: { compact: { type: "boolean" } } },
  defaults: {},
  steps: [],
  fieldGroups: [{ title: "外观选项", fieldIds: ["compact"] }],
  groupScopes: [{ id: "preferences", title: "设置页" }],
};
const base = { ...meta, id: "set", title: "回归", revision: "r1", cases: [] };
function group(groupId, compact) {
  return {
    groupId,
    title: groupId,
    scopeId: "preferences",
    members: [
      {
        instanceId: "item-" + groupId,
        caseId: definition.id,
        caseRevision: "r3",
        parameters: { compact },
      },
    ],
  };
}
const request = (collection) => ({
  requestId: "req",
  title: "回归",
  chainId: meta.chainId,
  target: {},
  collection,
  definitions: [definition],
});

test("a capability advertises scopes independently of parameter layout", () => {
  const chain = {
    id: meta.chainId,
    title: "设置页",
    description: "",
    revision: "r1",
    selectionMode: "cases",
    supportsExecutionGroups: true,
    targetSchema: {},
    targetDefaults: {},
    cases: [definition],
    presets: [],
  };
  const p = pluginSchema.parse({
    kind: "qa-automation-plugin",
    protocolVersion: 1,
    id: meta.pluginId,
    name: "样例",
    version: "1",
    chains: [chain],
  });
  assert.deepEqual(p.chains[0], chain);
  const expanded = { ...chain, supportsPlatformVerification: true };
  assert.deepEqual(pluginSchema.parse({ ...p, chains: [expanded] }).chains[0], expanded);
  assert.equal(pluginSchema.safeParse({
    ...p, chains: [{ ...expanded, supportsGroupVerification: true }],
  }).success, false);
  const { fieldGroups, groupScopes, ...plain } = definition;
  assert.deepEqual(caseSchema.parse(plain), plain);
});
test("platform execution manifests can require configuration proof without changing native manifests", () => {
  const verification = { checks: [{ id: "readback", required: true, title: "配置回读", expected: true }] };
  const identity = { id: "first", instanceId: "field", platformId: "web" };
  const preview = {
    ...meta, id: "plan", requestId: "req", title: "检查", canStart: true, reason: "",
    selectedCount: 1, resolvedCount: 1, plannedSubmissions: 0,
    expectedItems: [{ ...identity, verification }],
    items: [{ ...identity, title: "值", status: "ready" }],
  };
  assert.deepEqual(previewSchema.parse(preview), preview);
  assert.equal(verificationSchema.safeParse(verification).success, false);
  assert.equal(previewSchema.safeParse({
    ...preview, items: [{ ...preview.items[0], verification }],
  }).success, false);
  for (const checks of [[], [...verification.checks, ...verification.checks],
    [{ ...verification.checks[0], required: false }]]) {
    assert.equal(previewSchema.safeParse({
      ...preview, expectedItems: [{ ...identity, verification: { checks } }],
    }).success, false);
  }
});
test("ordered nested groups preserve independent instances and typed values of a shared definition", () => {
  const groups = [group("comparison", true), group("baseline", false)];
  const r = requestSchema.parse(
    JSON.parse(JSON.stringify(request({ ...base, groups }))),
  );
  assert.deepEqual(r.collection.groups, groups);
  assert.deepEqual(
    collectionMembers(r.collection),
    groups.flatMap((g) => g.members),
  );
  assert.equal(collectionMembers(r.collection)[1].parameters.compact, false);
  assert.deepEqual(collectionMembers(collectionSchema.parse(base)), []);
  const flat = { ...base, cases: groups[1].members };
  assert.deepEqual(requestSchema.parse(request(flat)).collection, flat);
  assert.deepEqual(collectionMembers(flat), flat.cases);
});
test("ambiguous ownership, duplicate identities and stale nested snapshots are rejected", () => {
  const a = group("A", false),
    b = group("B", true);
  const invalid = [
    { ...base, cases: b.members, groups: [a] },
    { ...base, groups: [a, { ...b, groupId: a.groupId }] },
    { ...base, groups: [a, { ...b, members: a.members }] },
    {
      ...base,
      groups: [
        a,
        { ...b, members: [{ ...b.members[0], caseRevision: "stale" }] },
      ],
    },
  ];
  for (const c of invalid)
    assert.equal(requestSchema.safeParse(request(c)).success, false);
});
test("zero-build group facts and frozen item identities survive an archive round trip", () => {
  const g = group("baseline", false),
    member = g.members[0];
  const r = request({ ...base, groups: [g] });
  const ref = {
    id: "observed-row",
    groupId: g.groupId,
    instanceId: member.instanceId,
  };
  const preview = {
    ...meta,
    id: "plan",
    requestId: r.requestId,
    title: r.title,
    canStart: true,
    reason: "",
    selectedCount: 1,
    resolvedCount: 1,
    plannedSubmissions: 0,
    groups: [
      {
        groupId: g.groupId,
        title: g.title,
        status: "ready",
        plannedSubmissions: 0,
      },
    ],
    items: [{ ...ref, title: g.title, status: "ready" }],
    expectedItems: [ref],
  };
  const task = {
    ...meta,
    id: "task",
    requestId: r.requestId,
    title: r.title,
    pluginVersion: "1",
    collectionId: base.id,
    startedAt: "2026-12-03",
    lifecycle: "finished",
    outcome: "passed",
    phase: { id: "done", label: "已结束" },
    counts: { total: 1, completed: 1 },
    requestedTarget: {},
    groups: [
      {
        groupId: g.groupId,
        title: g.title,
        status: "passed",
        checks: [],
        evidence: [{ title: "检查记录", path: "group/result.json" }],
        nativeTasks: [],
      },
    ],
    items: [
      {
        ...ref,
        caseId: member.caseId,
        title: "布局",
        target: "设置页",
        status: "passed",
        checks: [
          {
            id: "value",
            title: "设置值",
            status: "passed",
            expected: false,
            actual: false,
          },
        ],
        nativeTasks: [],
        evidence: [],
      },
    ],
    errors: [],
  };
  const raw = {
    kind: "qa-automation-record",
    schemaVersion: 1,
    plugin: { id: meta.pluginId, name: "样例", version: "1" },
    request: r,
    preview,
    task,
    cases: [definition],
    logs: "",
    artifacts: [],
  };
  assert.deepEqual(recordSchema.parse(raw), raw);
  const missing = structuredClone(raw);
  missing.task.items = [];
  assert.deepEqual(recordSchema.parse(missing).preview.expectedItems, [ref]);
  const wrongRow = structuredClone(raw);
  Object.assign(wrongRow.task.items[0], {
    groupId: "different-group",
    instanceId: "different-member",
    caseId: "unrecognized-definition",
  });
  assert.deepEqual(
    recordSchema.parse(wrongRow).task.items,
    wrongRow.task.items,
  );
  wrongRow.cases = [];
  assert.equal(recordSchema.safeParse(wrongRow).success, false);
  const mixedRuns = structuredClone(raw);
  mixedRuns.task.requestId = "another-request";
  assert.equal(recordSchema.safeParse(mixedRuns).success, false);
});
