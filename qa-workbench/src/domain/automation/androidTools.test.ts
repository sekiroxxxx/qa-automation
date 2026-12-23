import assert from "node:assert/strict";
import { test } from "node:test";
import type { BuildDraft } from "./buildDraft.js";
import { recordToolReadback } from "./buildTargets.js";
import { singleSlot } from "./stableCases.js";

type Values = Record<string, unknown>;
function report(values: Values) {
  return { message: "回读", items: [{ title: "工具", values }] };
}
const saved = {
  field: "sdkPath",
  status: "saved",
  previousPath: "/old",
  path: "/new",
  profileOwner: "android",
  runtimePath: "/new",
};
function bucket(targetItemId: string, values: Values = {}) {
  const androidTools = report({
    field: "sdkPath",
    status: "read",
    profileOwner: "android",
    path: "/old",
    runtimePath: "/old",
    ...values,
  });
  return {
    targetItemId,
    definitions: [],
    attempt: {
      requestId: "take",
      fingerprint: "",
      actualTarget: { androidTools },
    },
  };
}
const draft: BuildDraft = {
  collection: {
    id: "round",
    title: "Android",
    pluginId: "creator-build",
    chainId: "build",
    revision: "1",
    cases: [],
  },
  target: {},
  targetDrafts: [
    bucket("current"),
    bucket("shared"),
    bucket("independent", { profileOwner: "program" }),
    bucket("other", { path: "/other", runtimePath: "/other" }),
    bucket("override", { usesProjectPath: true, runtimePath: "/project" }),
  ],
};
const apply = (values: Values, source = draft, slot = "current") =>
  recordToolReadback(source, slot, {}, [String(values.field)], report(values));
const stale = (source: BuildDraft) =>
  source.targetDrafts?.filter((b) => b.toolsChanged).map((b) => b.targetItemId);

test("same path, NDK and confirmed non-writes keep current API choices", () => {
  for (const values of [
    { field: "ndkPath", status: "saved", path: "/ndk" },
    { field: "sdkPath", status: "read", path: "/old" },
    { field: "sdkPath", status: "failed", path: "" },
    { ...saved, status: "failed", path: "/old" },
    { ...saved, status: "skipped" },
  ])
    assert.deepEqual(stale(apply(values)), []);
});

test("SDK changes follow consumption, even if a rejected save changed the readback", () => {
  for (const status of ["saved", "failed", "unknown"]) {
    const next = apply({ ...saved, status });
    assert.deepEqual(stale(next), ["current", "shared"]);
    assert.deepEqual(stale(apply({ ...saved, status: "read" }, next)), [
      "current",
      "shared",
    ]);
  }
  const direct = {
    ...draft,
    targetDrafts: undefined,
    singleItem: bucket("one"),
  };
  assert.equal(apply(saved, direct, singleSlot).singleItem?.toolsChanged, true);
  assert.equal(
    apply({ ...saved, status: "unknown" }, direct, singleSlot).singleItem
      ?.toolsChanged,
    true,
  );
  const result = apply(
    { ...saved, usesProjectPath: true, runtimePath: "/project" },
    draft,
    "override",
  );
  assert.deepEqual(stale(result), ["current", "shared"]);
});
