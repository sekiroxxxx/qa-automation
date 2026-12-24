import assert from "node:assert/strict";
import { test } from "node:test";
import { buildDraftSchema } from "./buildDraft.js";
import { targetFingerprint } from "./targetDrafts.js";
import {
  applyCombinations,
  catalogIssue,
  combinationOptions,
} from "./creatorCombinations.js";
import { effectiveInput } from "./buildPlan.js";

const descriptor = { itemsKey: "versionItems", itemIdKey: "versionItemId" };
const incoming = { descriptor, slot: "B", platform: "android" };
const outgoing = { ...incoming, slot: "A", sourceId: "gA" };
const useA = { slot: "A", groupId: "gA", overwrite: [] };
const updateB = { slot: "B", groupId: "gB", overwrite: ["debug"] };

function sample() {
  const versionItems = ["A", "B", "C"].map((versionItemId, i) => ({
    versionItemId,
    version: ["3.8.8", "3.8.6", "3.8.4"][i],
    launchMode: "direct",
    creatorPath: "/creator/" + versionItemId,
    projectPath: "/project/" + versionItemId,
  }));
  return buildDraftSchema.parse({
    target: { versionItems },
    caseTargets: descriptor,
    choices: Object.fromEntries(
      versionItems.map((t) => [
        t.versionItemId,
        { checked: true, source: "config" },
      ]),
    ),
    targetDrafts: versionItems.map((t) => ({
      targetItemId: t.versionItemId,
      preparedFingerprint: targetFingerprint(t, "creator-build"),
      definitions: [
        {
          id: "build-" + t.versionItemId,
          revision: "rev-" + t.versionItemId,
          title: "Android",
          summary: "",
          defaults: {},
          steps: [],
          groupScopes: [{ id: "android", title: "Android" }],
          parameters: {
            type: "object",
            properties: {
              debug: { type: "boolean" },
              packageName: { type: "string" },
              useCurrentConfiguration: { type: "boolean", enum: [true] },
              mode: {
                type: "string",
                enum:
                  t.versionItemId === "A" ? ["normal", "extra"] : ["normal"],
              },
              password: { type: "string" },
              sdkPath: { type: "string" },
            },
          },
        },
      ],
    })),
    collection: {
      pluginId: "creator-build",
      chainId: "build",
      title: "本轮",
      id: "trial",
      revision: "1",
      cases: [],
      groups: versionItems.map(({ versionItemId: id }) => ({
        groupId: "g" + id,
        targetItemId: id,
        title: "组合 1",
        scopeId: "android",
        members: [
          {
            caseId: "build-" + id,
            caseRevision: "rev-" + id,
            instanceId: "m" + id,
            parameters: { debug: id === "A" },
          },
        ],
      })),
    },
  });
}

test("选用时按目标重建，取值不共享，受保护及不兼容值不出现在候选结果", () => {
  const original = sample();
  const [a] = original.collection.groups!;
  a.members[0].parameters = {
    debug: true,
    mode: "extra",
    password: "omit-me",
    sdkPath: "/omit-me",
    "packages.huawei-agc.serviceConfigPath": "/omit-me.json",
  };
  original.collection.groups = [a];
  const snapshot = structuredClone(original);
  const options = combinationOptions(original, incoming);
  assert.doesNotMatch(JSON.stringify(options), /omit-me/);
  assert.match(JSON.stringify(options), /受保护/);
  assert.match(JSON.stringify(options), /候选值/);
  assert.doesNotMatch(JSON.stringify(options), /"extra"/);
  const { draft, created } = applyCombinations(original, incoming, [useA]);
  assert.deepEqual(original, snapshot);
  const b = draft.collection.groups!.find((g) => g.groupId === created)!;
  assert.equal(b.targetItemId, "B");
  assert.equal(b.members[0].caseId, "build-B");
  assert.equal(b.members[0].caseRevision, "rev-B");
  assert.notEqual(b.members[0].instanceId, a.members[0].instanceId);
  assert.deepEqual(b.members[0].parameters, { debug: true });
  a.members[0].parameters.debug = false;
  assert.equal(b.members[0].parameters.debug, true);
  assert.deepEqual(draft.target, snapshot.target);
});

test("同名按 ID 更新，保留目标额外字段、勾选、未指定版本和已预览计划", () => {
  const original = sample();
  const [a, b, c] = original.collection.groups!;
  const sibling = {
    ...b,
    groupId: "sibling",
    members: [{ ...b.members[0], instanceId: "sibling-member" }],
  };
  original.collection.groups!.push(sibling);
  b.members[0].parameters.packageName = "com.example.target";
  original.excluded = ["gB"];
  original.choices!.B.checked = false;
  const plan = effectiveInput(original, descriptor, "selected-groups").request;
  const snapshot = structuredClone(plan);
  const { draft } = applyCombinations(original, outgoing, [updateB]);
  assert.equal(draft.collection.groups!.length, 4);
  const [nextA, nextB, nextC, last] = draft.collection.groups!;
  assert.equal(nextA, a);
  assert.equal(nextC, c);
  assert.equal(last, sibling);
  assert.equal(nextB.members[0].instanceId, "mB");
  assert.deepEqual(nextB.members[0].parameters, {
    debug: true,
    packageName: "com.example.target",
  });
  assert.deepEqual(draft.choices, original.choices);
  assert.deepEqual(draft.excluded, original.excluded);
  assert.deepEqual(plan, snapshot);
  assert.equal(b.members[0].parameters.debug, false);
  const again = applyCombinations(draft, outgoing, [updateB]);
  assert.deepEqual(again.draft, draft);
});

test("显式多选才更新，冲突默认不覆盖，重复更新不增加预览提交组数", () => {
  const base = sample();
  base.collection.groups![0].members[0].parameters.packageName =
    "com.example.new";
  const edits = [
    { ...updateB, overwrite: [] },
    { slot: "C", groupId: "gC", overwrite: ["debug"] },
  ];
  const { draft } = applyCombinations(base, outgoing, edits);
  assert.equal(draft.collection.groups![1].members[0].parameters.debug, false);
  assert.equal(draft.collection.groups![2].members[0].parameters.debug, true);
  for (const input of [
    draft,
    applyCombinations(draft, outgoing, edits).draft,
  ]) {
    const plan = effectiveInput(input, descriptor, "selected-groups");
    assert.deepEqual(plan.issues, []);
    assert.equal(plan.request.collection.groups!.length, 3);
  }
});

test("沿用配置不混入显式字段。版本、目录、组合变化或稳定用例不可误写", () => {
  const base = sample();
  base.collection.groups![0].members[0].parameters = {
    useCurrentConfiguration: true,
  };
  const { draft } = applyCombinations(base, outgoing, [updateB]);
  assert.deepEqual(draft.collection.groups![1].members[0].parameters, {
    useCurrentConfiguration: true,
  });
  for (const reason of [
    "removed",
    "stable",
    "stale",
    "replacement",
    "changed",
    "other",
    "hold",
  ]) {
    const other = structuredClone(base);
    const b = other.targetDrafts![1];
    if (reason === "removed") other.collection.groups![1].groupId = "new";
    if (reason === "stable") other.choices!.B.source = "stable";
    if (reason === "stale") b.preparedFingerprint = "old";
    if (reason === "replacement") b.replacement = b.definitions;
    if (reason === "changed") b.definitions[0].revision = "changed";
    if (reason === "other") b.definitions[0].groupScopes![0].id = "ios";
    if (reason === "hold")
      b.attempt = {
        requestId: "q",
        fingerprint: b.preparedFingerprint!,
        status: "ready",
        dispatchHold: { reason: "未确认" },
      };
    const before = structuredClone(other);
    assert.throws(
      () =>
        applyCombinations(other, outgoing, [
          { slot: "C", groupId: "gC", overwrite: [] },
          updateB,
        ]),
      reason,
    );
    assert.deepEqual(other, before);
  }
});

test("旧目录仍在的重新取例阶段，拒绝移入、更新或直接沿用", () => {
  const base = sample(),
    b = base.targetDrafts![1];
  b.attempt = { requestId: "pending", fingerprint: b.preparedFingerprint! };
  assert.ok(catalogIssue(b, b.preparedFingerprint!));
  assert.match(combinationOptions(base, outgoing)[0].reason, /未就绪/);
  assert.throws(() => applyCombinations(base, incoming, [useA]));
  b.attempt.status = "ready";
  assert.equal(catalogIssue(b, b.preparedFingerprint!), undefined);
});

test("切换取值方式时保留逐项原因，避免在目标上静默移除配置", () => {
  const base = sample(),
    [a, b] = base.collection.groups!;
  a.members[0].parameters = {
    debug: true,
    mode: "extra",
    password: "never-show",
  };
  b.members[0].parameters = { useCurrentConfiguration: true };
  const { diff } = combinationOptions(base, outgoing)[0].options[0];
  assert.ok(typeof diff !== "string" && diff.blocked);
  assert.match(JSON.stringify(diff), /受保护/);
  assert.match(JSON.stringify(diff), /候选值/);
  assert.doesNotMatch(JSON.stringify(diff), /never-show/);
  assert.throws(() => applyCombinations(base, outgoing, [updateB]), /取值方式/);
});

test("部分覆盖不能让压缩模式与主包远程设置冲突", () => {
  const base = sample();
  for (const b of base.targetDrafts!)
    Object.assign(b.definitions[0].parameters.properties!, {
      compression: { type: "string" },
      remote: { type: "boolean" },
    });
  const [a, b] = base.collection.groups!;
  a.members[0].parameters = { compression: "zip", remote: true };
  b.members[0].parameters = { compression: "subpackage", remote: false };
  for (const key of ["compression", "remote"]) {
    assert.throws(
      () =>
        applyCombinations(base, outgoing, [{ ...updateB, overwrite: [key] }]),
      /远程设置冲突/,
    );
  }
  assert.deepEqual(
    applyCombinations(base, outgoing, [
      { ...updateB, overwrite: ["compression", "remote"] },
    ]).draft.collection.groups![1].members[0].parameters,
    a.members[0].parameters,
  );
});
