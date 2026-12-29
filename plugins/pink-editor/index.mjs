import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { catalog } from "./cases/catalog.mjs";
import { beforeSession, startReceipts, verifyFollow, verifyPinnedCases } from "../pink-build/dist/connectors/step.js";

// These shared inputs are outside this plugin's own host fingerprint.
async function sharedRevision() {
  const dir = new URL("../pink-build/dist/connectors/", import.meta.url);
  const names = await readdir(dir).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return [];
  });
  const hash = createHash("sha256");
  for (const file of [
    ...["scene-selection", "scene-panels"].map(
      (name) =>
        new URL("../../examples/pink-editor/" + name + ".mjs", import.meta.url),
    ),
    ...names
      .filter((name) => name.endsWith(".js") && !name.endsWith(".test.js"))
      .sort()
      .map((name) => new URL(name, dir)),
  ])
    hash.update(
      JSON.stringify([
        file.pathname.split("/").at(-1),
        createHash("sha256")
          .update(await readFile(file))
          .digest("hex"),
      ]),
    );
  return hash.digest("hex");
}
const shared = await sharedRevision();
async function verifyShared() {
  if ((await sharedRevision()) !== shared)
    throw Error("共享的场景读取器或 PinK 连接器已变化，请重启工作台并重新预览");
}
const plugin = {
  id: "pink-editor",
  name: "PinK 编辑器",
  version: "0.1.0+" + shared,
};
const revision = "1";
const chain = {
  id: "editor",
  revision,
  title: "层级选区与属性同步",
  description: "在指定场景中切换单选节点，核对属性并恢复选区。",
  supportsSuite: true,
  supportsResolveStart: true,
  selectionMode: "cases",
  supportsItemVerification: true,
  supportsReportState: true,
  targetDefaults: { port: 9222 },
  targetSchema: {
    type: "object",
    additionalProperties: false,
    required: ["executable", "projectPath", "port"],
    properties: {
      executable: { type: "string" },
      version: { type: "string", minLength: 1, title: "预期 PinK 版本" },
      projectPath: { type: "string" },
      port: { type: "integer", minimum: 1024, maximum: 65535 },
    },
  },
  cases: [...catalog.values()].map((entry) => entry.definition),
  presets: [],
};

async function publish(dir, name, data) {
  const file = join(dir, name);
  await writeFile(file + ".tmp", JSON.stringify(data, null, 2) + "\n", {
    flag: "wx",
  });
  await rename(file + ".tmp", file);
}

async function execute(run, { request, preview, plans }, dir, continuation) {
  const task = structuredClone(run.task);
  const artifacts = [];
  const cases = new Map();
  const signal = run.controller.signal;
  let halted;
  for (const [index, item] of task.items.entries()) {
    const member = request.collection.cases[index];
    const entry = catalog.get(member.caseId);
    cases.set(member.caseId, entry.definition);
    const prefix = task.items.length > 1 ? "items/" + index + "/" : "";
    try {
      if (signal.aborted || halted) {
        item.status = "skipped";
        item.reason = halted ?? "已停止，未派发";
        const path = "not-run-" + index + ".json";
        const title = "未执行说明";
        const { instanceId, checks, status, reason } = item;
        await publish(dir, path, { taskId: task.id, instanceId, status, checks, reason });
        const bytes = await readFile(join(dir, path));
        item.evidence = [{ title, path }];
        artifacts.push({ id: "not-run-" + index, title, kind: "evidence", path,
          ...(request.suite && { required: true }), sha256: createHash("sha256").update(bytes).digest("hex") });
        continue;
      }
      await verifyShared();
      delete task.handoff;
      const result = await entry.run({
        target: request.target, parameters: member.parameters, plan: plans[index], suite: request.suite,
        taskId: task.id, instanceId: member.instanceId, continuation,
        signal, outputDirectory: join(dir, prefix),
      });
      const { status, checks, evidence, handoff, reason } = result;
      Object.assign(item, { status, checks, reason });
      task.handoff = handoff;
      if (evidence.length !== 1 || evidence[0].path !== entry.evidence.path)
        throw Error(reason || "缺少本轮用例证据");
      const path = prefix + evidence[0].path;
      const bytes = await readFile(join(dir, path));
      const report = JSON.parse(bytes.toString("utf8"));
      const expected = { taskId: task.id, instanceId: member.instanceId, status, checks,
        plan: plans[index], handoff };
      const recorded = Object.fromEntries(Object.keys(expected).map(k => [k, report[k]]));
      if (!isDeepStrictEqual(recorded, JSON.parse(JSON.stringify(expected))))
        throw Error("用例证据与执行实例不一致");
      if (report.installation) task.actualTarget = { software: report.installation };
      item.evidence = [{ ...evidence[0], path }];
      artifacts.push({
        id: entry.evidence.id + (prefix ? "-" + index : ""),
        title: evidence[0].title, kind: "evidence", path,
        ...(request.suite && { required: true }),
        sha256: createHash("sha256").update(bytes).digest("hex"),
      });
      if (!["passed", "failed"].includes(status) || !handoff?.released ||
          handoff.pending || handoff.restoration === "unknown" || !handoff.instance) {
        halted = reason || "无法确认接续现场";
      } else {
        // Each observation releases its claim, even within one task.
        continuation = { fromTaskId: task.id, fromStepId: request.suite?.stepId ?? "editor",
          instance: handoff.instance };
      }
    } catch (error) {
      item.status = "unknown";
      item.reason = halted = error.message;
      task.errors.push(error.message);
    }
  }
  const outcome = ["unknown", "stopped", "blocked", "failed"].find(
    (state) => task.items.some((item) => item.status === state),
  ) ?? (signal.aborted ? "stopped" : halted && task.items.length > 1 ? "unknown" : "passed");
  if (task.items.every(item => item.status === "skipped"))
    task.handoff = beforeSession(signal.reason);
  if (!task.handoff)
    task.handoff = { pending: true, released: false, restoration: "unknown", reason: halted };
  Object.assign(task, {
    lifecycle: "finished", finishedAt: new Date().toISOString(), outcome,
    phase: { id: "finished", label: task.items.find((i) => i.reason)?.reason || "选区检查结束" },
    counts: { total: task.items.length, completed: task.items.filter((i) => i.status !== "skipped").length },
  });
  await publish(dir, "record.json", {
    kind: "qa-automation-record", schemaVersion: 1, reportState: "final",
    plugin, request, preview, task, cases: [...cases.values()], artifacts,
    logs: task.items.flatMap((i) => i.reason ? [i.reason] : []).join("\n"),
  });
}

export async function createPlugin({ outputDirectory, dataDirectory = outputDirectory }) {
  await verifyShared();
  const receipts = startReceipts(dataDirectory, plugin.id, chain.id);
  const pending = new Map();
  let active;
  return {
    async describe() {
      return structuredClone({
        kind: "qa-automation-plugin", protocolVersion: 1, ...plugin, chains: [chain],
      });
    },
    async preview(input) {
      const request = structuredClone(input);
      const { target, collection } = request;
      if (request.chainId !== chain.id || collection.pluginId !== plugin.id ||
          collection.chainId !== chain.id || collection.revision !== revision ||
          !collection.cases.length || collection.groups ||
          new Set(collection.cases.map((m) => m.instanceId)).size !== collection.cases.length ||
          Object.keys(target).some((k) => !Object.hasOwn(chain.targetSchema.properties, k)) ||
          !chain.targetSchema.required.every((k) => Object.hasOwn(target, k)))
        throw Error("请选择已登记的编辑器用例，并提供程序、工程和端口");
      verifyPinnedCases(request, chain.cases);
      await verifyShared();
      const connector = await import("../pink-build/dist/connectors/index.js");
      if (typeof connector.openPink !== "function") throw Error("需要支持 openPink 的 PinK 连接器");
      const plans = [], items = [], expectedItems = [], materials = new Map();
      for (const member of collection.cases) {
        const entry = catalog.get(member.caseId);
        if (!entry) throw Error("编辑器用例未登记：" + member.caseId);
        const plan = await entry.plan({ target, parameters: member.parameters, suite: request.suite });
        plans.push(plan);
        for (const material of entry.materials(plan)) {
          if (materials.has(material.id) && materials.get(material.id).sha256 !== material.sha256)
            throw Error("预览时材料发生变化，请重新预览");
          materials.set(material.id, material);
        }
        const identity = { id: member.instanceId, instanceId: member.instanceId, title: entry.definition.title };
        items.push({ ...identity, status: "ready" });
        expectedItems.push({ ...identity, verification: { checks: plan.checks } });
      }
      const preview = {
        id: randomUUID(), pluginId: plugin.id, chainId: chain.id, requestId: request.requestId,
        title: request.title, canStart: true, plannedSubmissions: 0,
        reason: plans[0].installation ? "已核对安装清单版本 " + plans[0].installation.version : "",
        selectedCount: items.length, resolvedCount: items.length, itemVerification: true,
        items, expectedItems, materials: [...materials.values()],
      };
      pending.set(preview.id, { request, preview, plans });
      return structuredClone(preview);
    },
    discardPreview(id) { pending.delete(id); },
    resolveStart: receipts.resolve,
    async start(id, continuation) {
      const ticket = pending.get(id);
      if (!ticket) throw Error("预览无效或已经消费");
      pending.delete(id);
      const { request, preview } = ticket;
      if (active) {
        const reason = "上一轮编辑器任务尚未收尾，未接入";
        await receipts.decline(request.requestId, id, reason);
        throw Error(reason);
      }
      const source = structuredClone(continuation);
      const task = {
        id: randomUUID(), pluginId: plugin.id, pluginVersion: plugin.version,
        chainId: chain.id, collectionId: request.collection.id,
        requestId: request.requestId, title: request.title, startedAt: new Date().toISOString(),
        lifecycle: "running", outcome: "running", phase: { id: "selection", label: "检查选区" },
        counts: { total: preview.items.length, completed: 0 },
        requestedTarget: request.target, errors: [],
        items: preview.items.map((item, i) => ({
          ...item, caseId: request.collection.cases[i].caseId, target: request.target.projectPath,
          status: "pending", checks: preview.expectedItems[i].verification.checks.map(
            ({ id, title, expected }) => ({ id, title, expected, status: "skipped" })),
          nativeTasks: [], evidence: [],
        })),
      };
      const dir = join(outputDirectory, task.id);
      const run = { task, controller: new AbortController() };
      active = run;
      const accepted = Promise.withResolvers();
      run.done = (async () => {
        try {
          verifyFollow(request.suite?.followStepId, source);
          if (request.suite) {
            await verifyShared();
            for (const [index, member] of request.collection.cases.entries()) {
              const now = await catalog.get(member.caseId).plan({
                target: request.target, parameters: member.parameters, suite: request.suite,
              });
              if (!isDeepStrictEqual(now, ticket.plans[index]))
                throw Error("编辑器材料或预期已变化，请重新预览");
            }
          }
        } catch (error) {
          await receipts.decline(request.requestId, id, String(error));
          active = undefined;
          accepted.reject(error);
          return;
        }
        await mkdir(outputDirectory, { recursive: true });
        await mkdir(dir);
        run.created = true;
        await publish(dir, "task.json", task);
        await receipts.accept(request.requestId, id, task.id);
        run.admitted = true;
        accepted.resolve(structuredClone(task));
        await execute(run, ticket, dir, source);
        active = undefined;
      })().catch(async (error) => {
        const reason = "归档写入失败：" + error.message;
        task.lifecycle = "unknown";
        task.outcome = "unknown";
        task.errors.push(reason);
        if (run.created)
          try {
            if (!run.admitted) await publish(dir, "task.json", task);
            await publish(dir, "archive-failure.json", {
              taskId: task.id, requestId: task.requestId, reason,
            });
          } catch (failure) {
            task.errors.push("无法保存归档错误凭据：" + failure.message);
          }
        run.failure = task.errors.join("；");
        if (!run.admitted) active = undefined;
        accepted.reject(error);
      });
      return accepted.promise;
    },
    async list() {
      return active ? [structuredClone(active.task)] : [];
    },
    async detail(id) {
      if (active?.task.id === id)
        return {
          task: structuredClone(active.task),
          logs: active.failure ?? "",
          reportState: active.failure ? "final" : "pending",
          ...(active.failure && {
            archive: { status: "failed", reason: active.failure },
          }),
        };
      const record = JSON.parse(
        await readFile(join(outputDirectory, id, "record.json"), "utf8"),
      );
      return {
        task: record.task,
        record,
        reportState: "final",
        logs: record.logs,
        archive: { status: "saved" },
      };
    },
    async stop(id) {
      if (active?.task.id === id) active.controller.abort();
    },
    async shutdown() {
      pending.clear();
      active?.controller.abort();
      await active?.done;
    },
  };
}
