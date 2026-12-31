// Opt-in: build the PinK plugin and host first. Only the offline planner runs.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { recordSchema } from "@qa/automation-contracts";
import { PluginHost } from "../../../dist-electron/main/plugin-host/index.js";
import {
  StartLedger,
  startRef,
} from "../../../dist-electron/main/plugin-host/start-ledger.js";
import {
  accountResults,
  confirmedScope,
  receiptSchema,
  sameConfirmedScope,
  validateGroupPlan,
} from "../../../dist-electron/main/plugin-host/result-accounting.js";
import { projectExecutionGroups } from "../../../../plugins/pink-build/dist/plugin/execution-groups.js";

const platforms = ["web-desktop", "web-mobile"];
const fields = ["debug", "md5Cache"];
const members = (suffix) =>
  fields.map((field, index) => ({
    instanceId: field + suffix,
    caseId: "field." + field,
    parameters: { value: index === 0 },
  }));

// The executor emits comparison verdicts, not configuration values.
function evidence(c, index) {
  const build = c.steps.some((step) => step.op === "build.submit");
  const checks = (phase) =>
    fields.map((field) => ({ field, phase, passed: true }));
  return {
    caseId: c.caseId,
    platform: c.platform,
    outcome: "passed",
    status: "passed",
    restoration: c.finally.some((step) => step.op === "restore")
      ? "passed"
      : "not-required",
    tasks: build
      ? [{ taskId: "task-" + index, state: "success", collected: true }]
      : [],
    steps: [
      { stepId: "values", output: checks("readback") },
      ...(build
        ? [
            { stepId: "submit", taskParameterChecks: checks("submission") },
            {
              stepId: "success",
              operation: "assert",
              outcome: "passed",
              taskParameterChecks: checks("terminal"),
              output: {
                taskId: "task-" + index,
                state: "success",
                parameters: "matched",
                card: "passed",
              },
            },
          ]
        : []),
    ],
    evidence: [],
  };
}

test("PinK offline plans survive host confirmation, projection and offline reconciliation", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pink-platform-"));
  const originalUserProfile = process.env.USERPROFILE;
  const originalHome = process.env.HOME;
  process.env.USERPROFILE = root;
  process.env.HOME = root;
  assert.equal(homedir(), root);
  let host;
  t.after(async () => {
    try {
      await host?.shutdown();
    } finally {
      try {
        await rm(root, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        });
      } finally {
        if (originalUserProfile === undefined) delete process.env.USERPROFILE;
        else process.env.USERPROFILE = originalUserProfile;
        if (originalHome === undefined) delete process.env.HOME;
        else process.env.HOME = originalHome;
      }
    }
  });
  const options = {
    dataDirectory: join(root, "data"),
    outputDirectory: join(root, "out"),
    pluginsDirectory: join(root, "plugins"),
    nodePath: process.execPath,
  };
  const pluginId = "pink-build";
  const dir = join(options.pluginsDirectory, pluginId);
  const entry = new URL(
    "../../../../plugins/pink-build/dist/plugin/index.js",
    import.meta.url,
  ).href;
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "qa-plugin.json"),
    JSON.stringify({ id: pluginId, entry: "index.mjs" }),
  );
  await writeFile(
    join(dir, "index.mjs"),
    `export { createPlugin } from ${JSON.stringify(entry)}`,
  );
  await mkdir(join(root, "resources/app"), { recursive: true });
  await mkdir(join(root, "project"));
  await writeFile(join(root, "PinK.exe"), "offline fixture only");
  await writeFile(
    join(root, "resources/app/product.json"),
    JSON.stringify({ pinkVersion: "fixture", commit: "fixture" }),
  );
  await writeFile(join(root, "project/package.json"), "{}");
  host = new PluginHost(options);
  const { plugins, errors } = await host.load();
  assert.deepEqual(errors, []);
  const [plugin] = plugins;
  const [chain] = plugin.chains;
  assert.equal(chain.supportsPlatformVerification, true);
  const cases = chain.cases.filter((c) =>
    fields.some((field) => c.id === "field." + field),
  );
  const definitions = new Map(cases.map((c) => [c.id, c]));
  for (const mode of ["configuration", "build"])
    for (const grouped of [false, true]) {
      await t.test(mode + (grouped ? " grouped" : " flat"), async () => {
        const requestId = mode + "-" + grouped;
        const request = {
          requestId,
          chainId: chain.id,
          title: "offline",
          target: {
            executable: root,
            projectPath: join(root, "project"),
            version: "fixture",
            mode,
            platforms,
          },
          collection: {
            id: "fields",
            title: "fields",
            pluginId,
            chainId: chain.id,
            revision: chain.revision,
            cases: grouped ? [] : members(""),
            ...(grouped && {
              groups: ["A", "B"].map((groupId) => ({
                groupId,
                title: groupId,
                members: members(groupId),
              })),
            }),
          },
        };
        const preview = await host.preview(pluginId, request);
        assert.ok(preview.canStart, preview.reason);
        const count = grouped ? 8 : 4;
        assert.equal(preview.resolvedCount, count);
        assert.equal(preview.expectedItems.length, count);
        assert.equal(
          preview.plannedSubmissions,
          mode === "build" ? count / 2 : 0,
        );
        const doc = JSON.parse(
          await readFile(
            join(options.outputDirectory, pluginId, preview.id, "cases.json"),
            "utf8",
          ),
        );
        const rows = doc.cases.map(evidence);
        assert.equal(
          rows.flatMap((r) => r.tasks).length,
          preview.plannedSubmissions,
        );
        const project = (results) =>
          projectExecutionGroups(
            request,
            preview,
            definitions,
            rows,
            results,
            "unknown",
          );
        const projected = project(rows);
        assert.ok(projected.items.every((row) => row.status === "passed"));
        const record = recordSchema.parse({
          kind: "qa-automation-record",
          schemaVersion: 1,
          plugin,
          request,
          preview,
          cases,
          logs: "",
          artifacts: [],
          task: {
            pluginId,
            chainId: chain.id,
            pluginVersion: plugin.version,
            id: requestId,
            requestId,
            title: "offline",
            collectionId: "fields",
            startedAt: "offline",
            lifecycle: "finished",
            outcome: "passed",
            phase: { id: "finished", label: "完成" },
            requestedTarget: request.target,
            items: projected.items,
            ...(grouped && { groups: projected.groups }),
            counts: { total: count, completed: count },
            errors: [],
          },
        });
        const scope = confirmedScope(request, preview, false);
        const frozen = receiptSchema.shape.scope.parse(
          JSON.parse(JSON.stringify(scope)),
        );
        assert.ok(
          sameConfirmedScope(
            frozen,
            confirmedScope(record.request, record.preview, false),
          ),
        );
        const edited = structuredClone(record.preview);
        edited.expectedItems[0].verification.checks[0].expected = false;
        assert.equal(
          sameConfirmedScope(
            frozen,
            confirmedScope(record.request, edited, false),
          ),
          false,
        );
        const stripped = structuredClone(record.preview);
        delete stripped.expectedItems;
        assert.throws(() => validateGroupPlan(record.request, stripped));
        const { task } = record;
        assert.equal(accountResults(task, frozen), task);
        // Platform comparisons report the actual verdict, not a descriptive observation.
        for (const check of task.items[0].checks.filter(
          (c) => c.id !== "native-build",
        )) {
          const changed = recordSchema.parse(
            JSON.parse(JSON.stringify(record)),
          );
          const result = changed.task.items[0].checks.find(
            (c) => c.id === check.id,
          );
          result.actual = check.id === "restore" ? "failed" : false;
          const offline = confirmedScope(
            changed.request,
            changed.preview,
            false,
          );
          const audited = accountResults(changed.task, offline);
          assert.equal(audited.outcome, "unknown", check.id);
          assert.equal(audited.items[0].status, "unknown");
          assert.equal(changed.task.items[0].status, "passed");
        }
        for (const value of [false, 0]) {
          const matching = structuredClone(record);
          const check =
            matching.preview.expectedItems[0].verification.checks[0];
          check.expected = value;
          const result = matching.task.items[0].checks.find(
            (c) => c.id === check.id,
          );
          result.expected = result.actual = value;
          assert.equal(
            accountResults(
              matching.task,
              confirmedScope(matching.request, matching.preview, false),
            ),
            matching.task,
          );
        }
        const ledger = new StartLedger(join(root, "ledger"));
        await ledger.begin(
          { request, preview },
          plugin.version,
          entry,
          options.outputDirectory,
          false,
        );
        const ref = startRef(preview);
        await ledger.settle({ ...ref, status: "accepted", taskId: task.id });
        const origin = (await ledger.confirmed(ref)).origin;
        assert.deepEqual(
          origin.executions.map((e) => [
            e.executionItemId,
            e.groupId,
            e.instanceId,
            e.platformId,
          ]),
          preview.expectedItems.map((e) => [
            e.id,
            e.groupId,
            e.instanceId,
            e.platformId,
          ]),
        );

        const validate = (p) =>
          validateGroupPlan(request, p, undefined, false, true);
        for (const damage of [
          (p) => {
            delete p.expectedItems;
          },
          (p) => p.expectedItems.pop(),
          (p) => {
            p.expectedItems[1].id = p.expectedItems[0].id;
          },
          (p) => {
            p.expectedItems[1].instanceId = p.expectedItems[0].instanceId;
            p.items[1].instanceId = p.items[0].instanceId;
          },
          (p) => {
            p.items[0].platformId = platforms[1];
          },
          (p) => {
            p.expectedItems[0].groupId = "B";
          },
          (p) => {
            delete p.expectedItems[0].verification;
          },
          (p) => {
            const checks = p.expectedItems[0].verification.checks;
            if (mode === "build") {
              p.plannedSubmissions = 0;
              p.expectedItems[0].verification.checks = checks.filter(
                (check) => check.id !== "native-build",
              );
            } else
              checks.push({
                id: "native-build",
                title: "构建",
                required: true,
              });
          },
          (p) => {
            p.plannedSubmissions = mode === "build" ? 0 : 1;
          },
        ]) {
          const changed = structuredClone(preview);
          damage(changed);
          assert.throws(() => validate(changed));
        }
        assert.throws(() =>
          validateGroupPlan(request, preview, undefined, false, false),
        );
        assert.throws(() =>
          validateGroupPlan(request, preview, undefined, true),
        );
        const corrupt = structuredClone(rows);
        corrupt[0].steps[0].output.pop();
        assert.ok(
          project(corrupt).items.some((item) => item.status === "unknown"),
        );
        if (mode === "build") {
          const noTerminal = structuredClone(rows);
          noTerminal[0].steps.pop();
          assert.ok(
            project(noTerminal).items.some((item) => item.status === "unknown"),
          );
          const expected = preview.expectedItems[0].verification;
          assert.ok(
            expected.checks.some((c) => c.id === "success-card" && c.required),
          );
          assert.ok(expected.uncovered.some((text) => text.includes("产物")));
          for (const corruptCard of [
            (step) => {
              delete step.output.card;
            },
            (step) => {
              step.output.taskId = rows[1].tasks[0].taskId;
            },
            (step, steps) => steps.push({ ...step, taskParameterChecks: [] }),
          ]) {
            const damaged = structuredClone(rows);
            const steps = damaged[0].steps;
            corruptCard(steps.at(-1), steps);
            assert.equal(project(damaged).items[0].status, "unknown");
          }
          const failed = structuredClone(rows);
          const step = failed[0].steps.at(-1);
          step.outcome = "failed";
          step.output.card = "failed";
          const items = project(failed).items;
          assert.equal(items[0].status, "failed");
          assert.ok(
            items.some(
              (item) =>
                item.platformId === platforms[1] && item.status === "passed",
            ),
          );
          const conflict = structuredClone(failed);
          conflict[0].steps.push(rows[0].steps.at(-1));
          assert.equal(project(conflict).items[0].status, "unknown");
          failed[0].platform = platforms[1];
          assert.equal(project(failed).items[0].status, "unknown");
        }
        if (grouped || mode === "configuration") {
          const unrestored = structuredClone(rows);
          unrestored[0].restoration = "not-recorded";
          assert.ok(
            project(unrestored).items.some((item) => item.status === "unknown"),
          );
        }
        assert.ok(
          project([...rows, rows[0]]).items.some(
            (item) => item.status === "unknown",
          ),
        );
        const wrongPlatform = structuredClone(rows);
        wrongPlatform[0].platform = platforms[1];
        assert.ok(
          project(wrongPlatform).items.some(
            (item) => item.status === "unknown",
          ),
        );
        const native = (r) => (r.groups ?? r.items)[0].nativeTasks;
        for (const damage of [
          (r) => r.items.pop(),
          (r) => {
            r.items[1] = r.items[0];
          },
          (r) => {
            r.items[0].instanceId = r.items[1].instanceId;
          },
          (r) => {
            r.items[0].platformId = platforms[1];
          },
          (r) => {
            r.items[0].groupId = "B";
          },
          (r) => {
            r.items[0].checks.shift();
          },
          (r) => {
            r.items[0].checks.push(r.items[0].checks[0]);
          },
          (r) => {
            delete r.items[0].checks[0].actual;
          },
          (r) => {
            r.items[0].checks[0].status = "failed";
          },
          (r) => {
            r.requestedTarget.mode =
              mode === "build" ? "configuration" : "build";
          },
          (r) => {
            native(r).push({
              id: "extra",
              state: "success",
              platformId: platforms[0],
            });
          },
          ...(mode === "build"
            ? [
                (r) => {
                  native(r).shift();
                },
                (r) => {
                  native(r)[0].platformId = platforms[1];
                },
                (r) => {
                  native(r)[0].state = "failed";
                },
                (r) => {
                  native(r)[0].id = (r.groups ?? r.items)
                    .at(-1)
                    .nativeTasks.at(-1).id;
                },
              ]
            : []),
        ]) {
          const changed = structuredClone(task);
          damage(changed);
          assert.equal(
            accountResults(changed, frozen).outcome,
            "unknown",
            String(damage),
          );
        }
      });
    }
  await t.test(
    "a platform-specific field cannot claim the sibling platform's task",
    async () => {
      const width = "packages.web-desktop.resolution.designWidth";
      const request = {
        requestId: "applicable",
        chainId: chain.id,
        title: "partial applicability",
        target: {
          executable: root,
          projectPath: join(root, "project"),
          version: "fixture",
          mode: "build",
          platforms,
        },
        collection: {
          id: "mixed",
          title: "mixed",
          pluginId,
          chainId: chain.id,
          revision: chain.revision,
          cases: [
            members("")[0],
            {
              instanceId: "width",
              caseId: "field." + width,
              parameters: { value: 960 },
            },
          ],
        },
      };
      const preview = await host.preview(pluginId, request);
      const scope = confirmedScope(request, preview, false);
      const rows = platforms.map((platform, index) =>
        evidence(
          {
            caseId: "collection." + platform,
            platform,
            steps: [{ op: "build.submit" }],
            finally: [],
          },
          index,
        ),
      );
      for (const step of rows[0].steps)
        (step.taskParameterChecks ?? step.output)[1].field = width;
      const catalog = new Map(chain.cases.map((c) => [c.id, c]));
      const { items } = projectExecutionGroups(
        request,
        preview,
        catalog,
        rows,
        rows,
        "unknown",
      );
      const unsupported = items.find(
        (row) => row.instanceId === "width" && row.platformId === platforms[1],
      );
      assert.equal(unsupported.status, "not-applicable");
      assert.deepEqual(unsupported.nativeTasks, []);
      const task = {
        requestedTarget: request.target,
        lifecycle: "finished",
        outcome: "passed",
        items,
        errors: [],
      };
      assert.equal(accountResults(task, scope), task);
      unsupported.status = "passed";
      assert.equal(accountResults(task, scope).outcome, "unknown");
    },
  );
  await t.test(
    "missing material permits a report only, without native work",
    async () => {
      const request = {
        requestId: "blocked",
        chainId: chain.id,
        title: "missing material",
        target: {
          executable: root,
          projectPath: join(root, "project"),
          version: "fixture",
          mode: "configuration",
          platforms: ["android"],
        },
        collection: {
          id: "blocked",
          title: "blocked",
          pluginId,
          chainId: chain.id,
          revision: chain.revision,
          cases: [
            {
              instanceId: "password",
              caseId: "field.packages.android.keystorePassword",
              parameters: { value: { $material: "missing" } },
            },
          ],
        },
      };
      const preview = await host.preview(pluginId, request);
      assert.equal(preview.canStart, true);
      assert.equal(preview.plannedSubmissions, 0);
      assert.equal(preview.items[0].status, "blocked");
      assert.match(preview.reason, /仅生成预检报告/);
      const task = await host.start(pluginId, preview.id);
      const ref = { pluginId, taskId: task.id };
      const deadline = Date.now() + 15000;
      let detail = await host.detail(ref);
      while (detail.task.lifecycle !== "finished" && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        detail = await host.detail(ref);
      }
      assert.equal(detail.task.outcome, "blocked");
      assert.deepEqual(detail.task.items[0].nativeTasks, []);
      assert.notEqual(detail.task.phase.id, "incomplete-results");
    },
  );
});
