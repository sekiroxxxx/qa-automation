import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPlugin } from "./index.js";
import { buildStepGroups } from "../executor/build-step-scheduling.js";
import { automationProgressSchema } from "./internal/automation.js";
import type { TaskRequest } from "@qa/automation-contracts";
test("field members compile to one native build submission; preview never launches the fixture executable", async () => {
  const root = await mkdtemp(join(tmpdir(), "pink-plugin-"));
  try {
    await mkdir(join(root, "resources/app"), { recursive: true });
    await mkdir(join(root, "project"));
    await writeFile(join(root, "PinK.exe"), "offline-only; never execute");
    await writeFile(
      join(root, "resources/app/product.json"),
      JSON.stringify({ pinkVersion: "fixture", commit: "fixture" }),
    );
    await writeFile(join(root, "project/package.json"), "{}");
    const plugin = await createPlugin({
      dataDirectory: join(root, "data"),
      outputDirectory: join(root, "out"),
      nodePath: process.execPath,
    });
    const descriptor = await plugin.describe();
    const chain = descriptor.chains[0];
    assert.ok(chain.cases.find((c) => c.id === "field.debug"));
    assert.equal(chain.supportsExecutionGroups, true);
    assert.equal(chain.supportsPlatformVerification, true);
    const request: TaskRequest = {
      requestId: "request",
      chainId: chain.id,
      title: "two fields",
      target: {
        executable: root,
        projectPath: join(root, "project"),
        platforms: ["web-desktop"],
        mode: "build",
        version: "fixture",
      },
      collection: {
        id: "set",
        title: "set",
        pluginId: descriptor.id,
        chainId: chain.id,
        revision: chain.revision,
        cases: [
          { instanceId: "debug", caseId: "field.debug", parameters: { value: true } },
          { instanceId: "md5", caseId: "field.md5Cache", parameters: { value: false } },
        ],
      },
    };
    const preview = await plugin.preview(request);
    assert.equal(preview.selectedCount, 2);
    assert.equal(preview.plannedSubmissions, 1);
    assert.equal(preview.canStart, true);
    const document = JSON.parse(
      await readFile(join(root, "out", preview.id, "cases.json"), "utf8"),
    );
    assert.equal(document.cases.length, 1);
    assert.equal(
      document.cases[0].steps.filter((s: { op: string }) => s.op === "build.submit").length,
      1,
    );
    assert.ok(
      document.cases[0].steps.some(
        (s: { op: string; field?: string; value?: unknown }) =>
          s.op === "set" && s.field === "debug" && s.value === true,
      ),
    );
    const multi = structuredClone(request);
    multi.target.platforms = ["web-desktop", "web-mobile"];
    const multiPreview = await plugin.preview(multi);
    assert.equal(multiPreview.plannedSubmissions, 2);
    assert.equal(multiPreview.resolvedCount, 4);
    assert.equal(multiPreview.groups, undefined);
    assert.equal(new Set(multiPreview.expectedItems?.map((item) => item.id)).size, 4);
    assert.deepEqual(multiPreview.expectedItems?.map((i) => [i.instanceId, i.platformId]), [
      ["debug", "web-desktop"], ["md5", "web-desktop"],
      ["debug", "web-mobile"], ["md5", "web-mobile"],
    ]);
    const steps = JSON.parse(await readFile(join(root, "out", multiPreview.id, "cases.json"), "utf8"));
    assert.equal(buildStepGroups(steps.cases).length, 1);
    assert.ok(steps.cases.every((entry: { executionGroupId?: string }) => entry.executionGroupId));
    const configuration = structuredClone(multi);
    configuration.target.mode = "configuration";
    const configPreview = await plugin.preview(configuration);
    assert.equal(configPreview.canStart, true);
    assert.equal(configPreview.plannedSubmissions, 0);
    assert.equal(configPreview.expectedItems?.length, 4);
    for (const item of configPreview.expectedItems!)
      assert.deepEqual(item.verification?.checks.map((c) => c.id), ["readback", "restore"]);
    // Replay executor snapshots through the plugin, without starting a worker.
    for (const [scenario, error, verdict] of [
      ["clean", undefined, "passed"],
      ["exit", "执行进程异常退出", "unknown"],
      ["missing", "最终报告缺失", "unknown"],
      ["failure", "执行进程异常退出", "failed"],
    ] as const) {
      const target = { ...configuration.target, platforms: ["web-desktop"] };
      const { id } = await plugin.preview({ ...configuration, target, requestId: scenario });
      const dir = join(root, "out", id);
      const failed = scenario === "failure";
      const unit = { caseId: "collection.web-desktop", platform: "web-desktop", tasks: [], evidence: [] };
      const progress = automationProgressSchema.parse({
        kind: "pink-build-progress", schemaVersion: 1, runId: id, sequence: 1, updatedAt: "offline",
        lifecycle: "finished", phase: "finished", outcome: failed ? "failed" : "passed",
        summary: { total: 1, completed: 1, pending: 0, running: 0, passed: +!failed, failed: +failed,
          blocked: 0, stopped: 0, skipped: 0, notApplicable: 0 },
        cases: [{ ...unit, title: "fields", stage: "finished", status: failed ? "failed" : "passed" }],
        issues: { warnings: [] }, artifacts: { plan: join(dir, "preview.json"), result: join(dir, "result.json"),
          report: join(dir, "report.html") },
      });
      const output = ["debug", "md5Cache"].map((field) => ({ field, phase: "readback", passed: true }));
      await writeFile(progress.artifacts.result, JSON.stringify({
        kind: "pink-configuration-steps-result", schemaVersion: 2, runId: id, planSha256: "fixture", progress,
        cases: [{ ...unit, restoration: "passed", steps: [{ stepId: "values", output }] }],
      }));
      if (scenario !== "missing") await writeFile(progress.artifacts.report, "report");
      await writeFile(join(dir, "session.json"), JSON.stringify({
        id, startedAt: "offline", finishedAt: "offline", status: error ? "error" : "finished",
        exitCode: scenario === "exit" ? 1 : 0, error, progress, preview: { title: "fields", planHash: "fixture" },
      }));
      const detail = await plugin.detail(id);
      assert.equal(detail.task.outcome, verdict, scenario);
      assert.equal(detail.record?.task.outcome, verdict);
      assert.equal(detail.task.items[0].checks[0].actual, true);
      if (error) assert.ok(detail.task.errors.includes(error));
      if (scenario === "missing") assert.ok(detail.record?.artifacts.find((a) => a.id === "report")?.error);
    }
    const duplicate = structuredClone(request);
    duplicate.collection.cases.push({ ...duplicate.collection.cases[0], instanceId: "duplicate" });
    await assert.rejects(plugin.preview(duplicate), /重复设置字段/);
    const grouped = structuredClone(request);
    grouped.collection.cases = [];
    grouped.collection.groups = [
      {
        groupId: "baseline",
        title: "基线",
        members: [
          {
            instanceId: "width-base",
            caseId: "field.packages.web-desktop.resolution.designWidth",
            parameters: { value: 960 },
          },
          { instanceId: "md5-base", caseId: "field.md5Cache", parameters: { value: false } },
        ],
      },
      {
        groupId: "contrast",
        title: "对照",
        members: [
          {
            instanceId: "width-contrast",
            caseId: "field.packages.web-desktop.resolution.designWidth",
            parameters: { value: 960 },
          },
          { instanceId: "md5-contrast", caseId: "field.md5Cache", parameters: { value: true } },
        ],
      },
    ];
    const groupedPreview = await plugin.preview(grouped);
    assert.equal(groupedPreview.canStart, true);
    assert.equal(groupedPreview.plannedSubmissions, 2);
    assert.match(groupedPreview.reason, /各组之间恢复初始配置.*保留最后一组/);
    assert.deepEqual(
      groupedPreview.groups?.map((g) => [g.groupId, g.title, g.plannedSubmissions]),
      [
        ["baseline", "基线", 1],
        ["contrast", "对照", 1],
      ],
    );
    assert.equal(groupedPreview.expectedItems?.length, 4);
    const groupedDocument = JSON.parse(
      await readFile(join(root, "out", groupedPreview.id, "cases.json"), "utf8"),
    );
    assert.deepEqual(
      groupedDocument.cases.map((c: { executionGroupId: string }) => c.executionGroupId),
      ["baseline", "contrast"],
    );
    for (const [index, entry] of groupedDocument.cases.entries()) {
      assert.equal(entry.steps.filter((s: { op: string }) => s.op === "build.submit").length, 1);
      assert.equal(
        entry.steps.find(
          (s: { op: string; field?: string }) => s.op === "set" && s.field === "md5Cache",
        )?.value,
        index === 1,
      );
      assert.equal(entry.finally.some((s: { op: string }) => s.op === "restore"), index === 0);
      assert.equal(entry.steps.some((s: { op: string }) => s.op === "record"), index === 0);
    }
    grouped.collection.groups.reverse();
    const reordered = await plugin.preview(grouped);
    assert.deepEqual(
      reordered.expectedItems?.map((item) => item.id),
      [...groupedPreview.expectedItems!.slice(2), ...groupedPreview.expectedItems!.slice(0, 2)].map(
        (item) => item.id,
      ),
    );
    for (const plan of [groupedPreview, reordered]) {
      assert.deepEqual(
        plan.expectedItems!.map((item) =>
          item.verification!.checks.some((c) => c.id === "restore"),
        ),
        [true, true, false, false],
      );
    }
    const triple = structuredClone(grouped);
    triple.collection.groups!.push({
      groupId: "end",
      title: "末组",
      members: [{ instanceId: "end-debug", caseId: "field.debug", parameters: { value: true } }],
    });
    const three = await plugin.preview(triple);
    assert.equal(three.plannedSubmissions, 3);
    assert.deepEqual(
      three.expectedItems!.map((item) => item.verification!.checks.some((c) => c.id === "restore")),
      [true, true, true, true, false],
    );
    const groupedUi = structuredClone(grouped);
    groupedUi.target.mode = "configuration";
    const groupedUiPreview = await plugin.preview(groupedUi);
    assert.equal(groupedUiPreview.canStart, true);
    assert.equal(groupedUiPreview.plannedSubmissions, 0);
    assert.deepEqual(
      groupedUiPreview.groups?.map((g) => g.plannedSubmissions),
      [0, 0],
    );
    const acrossPlatforms = structuredClone(grouped);
    acrossPlatforms.target.platforms = ["web-desktop", "web-mobile"];
    for (const group of acrossPlatforms.collection.groups!) {
      group.members[0].caseId = "field.debug";
      group.members[0].parameters.value = true;
    }
    const expanded = await plugin.preview(acrossPlatforms);
    assert.equal(expanded.canStart, true);
    assert.equal(expanded.plannedSubmissions, 4);
    assert.equal(expanded.resolvedCount, 8);
    for (const item of expanded.expectedItems!)
      assert.equal(
        item.verification?.checks.some((c) => c.id === "restore" && c.required),
        item.groupId === acrossPlatforms.collection.groups![0].groupId,
        item.id,
      );
    for (const item of groupedUiPreview.expectedItems!)
      assert.ok(item.verification?.checks.some((c) => c.id === "restore" && c.required));
    assert.ok(expanded.expectedItems?.every((item) => item.verification?.checks.some(
      (check) => check.id === "native-build" && check.required,
    )));
    assert.deepEqual(
      expanded.groups?.map((g) => g.plannedSubmissions),
      [2, 2],
    );
    assert.equal(new Set(expanded.expectedItems?.map((item) => item.id)).size, 8);
    assert.equal(
      expanded.expectedItems?.filter((item) => item.instanceId === "md5-base").length,
      2,
    );
    const hiddenChild = structuredClone(grouped);
    hiddenChild.collection
      .groups!.find((group) => group.groupId === "baseline")!
      .members.push({
        instanceId: "md5-hidden-child",
        caseId: "field.md5CacheOptions.handleTemplateMd5Link",
        parameters: { value: true },
      });
    const hiddenPreview = await plugin.preview(hiddenChild);
    assert.equal(hiddenPreview.canStart, false);
    assert.equal(
      hiddenPreview.groups?.find((group) => group.groupId === "contrast")?.status,
      "ready",
    );
    assert.match(
      hiddenPreview.items.find((item) => item.instanceId === "md5-hidden-child")!.reason!,
      /md5Cache.*隐藏/,
    );
    const conflictingMember = {
      ...grouped.collection.groups[0].members[1],
      instanceId: "duplicate-md5",
    };
    grouped.collection.groups[0].members.push(conflictingMember);
    const groupedBlocked = await plugin.preview(grouped);
    assert.equal(groupedBlocked.canStart, false);
    assert.deepEqual(
      groupedBlocked.groups?.map((g) => [g.groupId, g.status, g.plannedSubmissions]),
      [
        ["contrast", "blocked", 0],
        ["baseline", "ready", 1],
      ],
    );
    assert.match(
      groupedBlocked.items.find((i) => i.instanceId === "duplicate-md5")!.reason!,
      /重复设置字段/,
    );
    await assert.rejects(plugin.start(groupedBlocked.id), /重新预览/);
    // A blocked material permits a real offline report run without launching the fake executable.
    const blocked = structuredClone(request);
    blocked.target.mode = "configuration";
    blocked.target.platforms = ["android"];
    blocked.collection.cases = [
      {
        instanceId: "secret",
        caseId: "field.packages.android.keystorePassword",
        parameters: { value: { $material: "intentionally.missing" } },
      },
    ];
    const blockedPreview = await plugin.preview(blocked);
    assert.equal(blockedPreview.plannedSubmissions, 0);
    assert.equal(blockedPreview.items[0].status, "blocked");
    const task = await plugin.start(blockedPreview.id);
    let record;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      record = JSON.parse(await readFile(join(root, "out", task.id, "record.json"), "utf8"));
      if (record.task.lifecycle === "finished") break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(record.task.lifecycle, "finished");
    assert.equal(record.task.outcome, "blocked");
    assert.equal(record.task.items[0].nativeTasks.length, 0);
    assert.ok(
      record.artifacts.some((a: { kind: string; path?: string }) => a.kind === "report" && a.path),
    );
    const failed = await plugin.preview({ ...blocked, requestId: "archive-error" });
    await mkdir(join(root, "out", failed.id, "record.json"));
    const initial = await plugin.start(failed.id);
    assert.ok(initial.errors.some((e) => e.includes("公共归档写入失败")));
    let current = await plugin.detail(initial.id);
    const finalDeadline = Date.now() + 15000;
    while (current.task.lifecycle !== "finished" && Date.now() < finalDeadline) {
      await new Promise((r) => setTimeout(r, 100));
      current = await plugin.detail(initial.id);
    }
    assert.equal(current.task.outcome, "blocked");
    assert.ok(current.record);
    assert.ok(current.task.errors.some((e) => e.includes("公共归档写入失败")));
    assert.ok((await plugin.list()).some((task) => task.id === initial.id));
    await rm(join(root, "out", initial.id, "record.json"), { recursive: true });
    const recovered = await plugin.detail(initial.id);
    assert.equal(recovered.task.outcome, "blocked");
    assert.equal(
      JSON.parse(await readFile(join(root, "out", initial.id, "record.json"), "utf8")).task
        .lifecycle,
      "finished",
    );
    await plugin.shutdown();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
