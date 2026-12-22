// Node-only rendering: no browser, real user data, or plugin sessions.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import ts from "typescript";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { caseTargetFixture } from "../../contracts/automation/tests/fixtures/case-targets.mjs";
import {
  queuedTargetFixture,
  preparationFixture,
} from "../../contracts/automation/tests/fixtures/coordination.mjs";
const root = new URL("../src/", import.meta.url).href;
const hooks = registerHooks({
  resolve(name, ctx, next) {
    if (name.startsWith(".") && ctx.parentURL?.startsWith(root)) {
      for (const ext of [".ts", ".tsx"]) {
        const path = new URL(name.replace(/\.js$/, "") + ext, ctx.parentURL);
        if (existsSync(path)) return { url: path.href, shortCircuit: true };
      }
    }
    return next(name, ctx);
  },
  load(url, ctx, next) {
    if (url.startsWith(root) && url.endsWith(".css"))
      return { format: "module", source: "", shortCircuit: true };
    if (url.startsWith(root) && url.endsWith(".tsx")) {
      const source = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
        compilerOptions: {
          target: ts.ScriptTarget.ES2023,
          module: ts.ModuleKind.ESNext,
          jsx: ts.JsxEmit.ReactJSX,
        },
      }).outputText;
      return { format: "module", source, shortCircuit: true };
    }
    return next(url, ctx);
  },
});
globalThis.window = { qa: {}, addEventListener() {} };
const { CreatorPlan } =
  await import("../src/renderer/features/automation/CreatorPlan.tsx");
const { AutomaticBuildPreview } =
  await import("../src/renderer/features/automation/AutomaticBuildStudio.tsx");
const { BuildFieldTable } =
  await import("../src/renderer/features/automation/BuildStudioPanels.tsx");
const { ToolReadback } =
  await import("../src/renderer/features/automation/BuildMaterials.tsx");
const { SaveStableDialog } =
  await import("../src/renderer/features/automation/StableCases.tsx");
const { loadBuildSelection } =
  await import("../src/renderer/features/automation/buildStudioModel.ts");
const { retirePreparation, queryAndroidTools } =
  await import("../src/renderer/features/automation/buildReferences.ts");
const { effectiveInput } =
  await import("../src/domain/automation/buildPlan.ts");
hooks.deregister();
const draw = (component, props) =>
  renderToStaticMarkup(createElement(component, props));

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
test("D1 current version only, and intent shown before saving a multi-version snapshot", () => {
  const { request, task } = caseTargetFixture();
  const html = draw(SaveStableDialog, {
    saved: [],
    source: {
      ...request,
      current: "B",
      descriptor: task.caseTargets,
      source: "原报告",
    },
    pluginName: "Creator",
  });
  assert.equal((html.match(/checked=""/g) ?? []).length, 1);
  assert.match(html, /每版 1 组，应用到 2 版将展开为 2 组/);
});
test("D2 preview describes creation count and expected paths before dispatch", () => {
  const { request, preview } = caseTargetFixture();
  const row = request.target.versionItems[1];
  const html = draw(AutomaticBuildPreview, {
    versionItems: [row],
    settings: { defaultTemplate: "gi" },
    position: { expanded: ["B"] },
    canStart: true,
    preview: {
      ...preview,
      items: [],
      selectedCount: 1,
      automaticPlan: {
        targets: [
          {
            targetItemId: "B",
            project: {
              source: "template",
              template: "gi",
              expectedProjectPath: "/expected",
            },
          },
        ],
      },
    },
  });
  assert.match(html, /新建 1 个工程/);
  assert.match(html, /\/expected/);
});
test("C2/C3: diagnostics identify group and field. A required engineering value is not an explicit input", () => {
  const { request, preview, task } = caseTargetFixture();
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
    draw(BuildFieldTable, { definition, member, term: "", only: false });
  assert.match(table(), /工程必填/);
  assert.equal(Object.hasOwn(member.parameters, field), false);
  member.parameters[field] = "bad-id";
  assert.match(table(), /格式不符合/);
  const html = draw(CreatorPlan, {
    collection: request.collection,
    target: request.target,
    definitions: [],
    versioned: { request, descriptor: task.caseTargets },
    position: { expanded: ["A"] },
    plan: {
      ...preview,
      canStart: false,
      diagnostics: [
        {
          status: "blocked",
          targetItemId: "A",
          instanceId: member.instanceId,
          fieldId: field,
          reason: "格式错误",
        },
      ],
    },
  });
  assert.match(html, /组合 A.*packages.android.packageName.*格式错误/);
  assert.match(html, /定位调整/);
  assert.match(html, /bad-id/);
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
    setupAction: async (id, request, control) => {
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
  const html = draw(ToolReadback, {
    result: await queryAndroidTools(bridge, use),
    label: "本次查询",
  });
  assert.match(html, /\/sdk/);
  assert.match(html, /\/alt/);
  assert.match(html, /写入待确认/);
  assert.doesNotMatch(html, /unconfirmed/);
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
