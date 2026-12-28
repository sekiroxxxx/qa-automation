import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { planSelection, runSelection } from "./cases/selection-sync/index.mjs";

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
const definition = {
  id: "editor.selection-sync",
  revision,
  title: "层级选区与属性同步",
  summary: "逐步核对检查器归属、节点名称和本地位置 Y，恢复初始选区。",
  parameters: {
    type: "object",
    additionalProperties: false,
    properties: {
      middleExpectedY: { type: "number", title: "反例第二步 Y 预期" },
    },
  },
  defaults: {},
  steps: ["Main Light", "Main Camera", "Main Light"].map((node) => ({
    title: node,
    action: "单击层级节点",
    expected: "单选和检查器归属一致，名称和本地 Y 符合预览",
  })),
};
const chain = {
  id: "editor",
  revision,
  title: definition.title,
  description: definition.summary,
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
      projectPath: { type: "string" },
      port: { type: "integer", minimum: 1024, maximum: 65535 },
    },
  },
  cases: [definition],
  presets: [],
};

async function publish(dir, name, data) {
  const file = join(dir, name);
  await writeFile(file + ".tmp", JSON.stringify(data, null, 2) + "\n", {
    flag: "wx",
  });
  await rename(file + ".tmp", file);
}

async function execute(run, { request, preview, plan }, dir) {
  const task = structuredClone(run.task);
  const [item] = task.items;
  const artifacts = [];
  try {
    await verifyShared();
    const result = await runSelection({
      target: request.target,
      parameters: request.collection.cases[0].parameters,
      plan,
      taskId: task.id,
      signal: run.controller.signal,
      outputDirectory: dir,
    });
    const { status, checks, evidence, reason } = result;
    Object.assign(item, { status, checks, evidence, reason });
    const path = "selection/result.json";
    if (evidence.length !== 1 || evidence[0].path !== path)
      throw Error(reason || "缺少选区证据");
    const bytes = await readFile(join(dir, path));
    artifacts.push({
      id: "selection",
      title: evidence[0].title,
      kind: "evidence",
      path,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
  } catch (error) {
    item.status = "unknown";
    item.reason = error.message;
    task.errors.push(error.message);
  }
  Object.assign(task, {
    lifecycle: "finished",
    finishedAt: new Date().toISOString(),
    phase: { id: "finished", label: item.reason || "选区检查结束" },
    outcome: item.status,
    counts: { total: 1, completed: 1 },
  });
  const record = {
    kind: "qa-automation-record",
    schemaVersion: 1,
    reportState: "final",
    plugin,
    request,
    preview,
    task,
    cases: [definition],
    artifacts,
    logs: item.reason ?? "",
  };
  await publish(dir, "record.json", record);
}

export async function createPlugin({ outputDirectory }) {
  await verifyShared();
  let pending, active;
  return {
    async describe() {
      return {
        kind: "qa-automation-plugin",
        protocolVersion: 1,
        ...plugin,
        chains: [chain],
      };
    },
    async preview(request) {
      pending = undefined;
      const { target, collection } = request;
      const [member] = collection.cases;
      if (
        request.chainId !== chain.id ||
        collection.pluginId !== plugin.id ||
        collection.chainId !== chain.id ||
        collection.revision !== revision ||
        collection.cases.length !== 1 ||
        member.caseId !== definition.id ||
        collection.groups ||
        request.definitions ||
        request.targetDefinitions ||
        Object.keys(target).some(
          (k) => !Object.hasOwn(chain.targetSchema.properties, k),
        ) ||
        !chain.targetSchema.required.every((k) => Object.hasOwn(target, k))
      )
        throw Error("请选择一个层级选区与属性同步用例，并提供程序、工程和端口");
      await verifyShared();
      const connector =
        await import("../pink-build/dist/connectors/index.js").catch(
          (error) => {
            throw Error(
              "无法加载 PinK 连接器，请先构建 plugins/pink-build：" +
                error.message,
            );
          },
        );
      if (typeof connector.openPink !== "function")
        throw Error("需要支持 openPink 的 PinK 连接器");
      const plan = await planSelection({
        target,
        parameters: member.parameters,
      });
      const identity = {
        id: member.instanceId,
        instanceId: member.instanceId,
        title: definition.title,
      };
      const preview = {
        id: randomUUID(),
        pluginId: plugin.id,
        chainId: chain.id,
        requestId: request.requestId,
        title: request.title,
        canStart: true,
        reason: "",
        plannedSubmissions: 0,
        selectedCount: 1,
        resolvedCount: 1,
        itemVerification: true,
        items: [{ ...identity, status: "ready" }],
        expectedItems: [{ ...identity, verification: { checks: plan.checks } }],
      };
      pending = structuredClone({ request, preview, plan });
      return preview;
    },
    async start(id) {
      if (!pending || pending.preview.id !== id || active)
        throw Error("预览无效或上一轮尚未收尾");
      const ticket = pending;
      pending = undefined;
      const { request, preview } = ticket;
      const task = {
        id: randomUUID(),
        pluginId: plugin.id,
        pluginVersion: plugin.version,
        chainId: chain.id,
        collectionId: request.collection.id,
        requestId: request.requestId,
        title: request.title,
        startedAt: new Date().toISOString(),
        lifecycle: "running",
        outcome: "running",
        phase: { id: "selection", label: "检查选区与属性" },
        counts: { total: 1, completed: 0 },
        requestedTarget: request.target,
        errors: [],
        items: [
          {
            ...preview.items[0],
            caseId: definition.id,
            target: request.target.projectPath,
            status: "running",
            checks: [],
            nativeTasks: [],
            evidence: [],
          },
        ],
      };
      const dir = join(outputDirectory, task.id);
      const run = { task, controller: new AbortController() };
      active = run;
      run.done = (async () => {
        await mkdir(outputDirectory, { recursive: true });
        await mkdir(dir);
        run.created = true;
        await publish(dir, "task.json", task);
        await execute(run, ticket, dir);
        active = undefined;
      })().catch(async (error) => {
        const reason = "归档写入失败：" + error.message;
        task.lifecycle = "unknown";
        task.outcome = "unknown";
        task.errors.push(reason);
        if (run.created)
          try {
            await publish(dir, "archive-failure.json", {
              taskId: task.id,
              requestId: task.requestId,
              reason,
            });
          } catch (failure) {
            task.errors.push("无法保存归档错误凭据：" + failure.message);
          }
        run.failure = task.errors.join("；");
      });
      return structuredClone(task);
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
      pending = undefined;
      active?.controller.abort();
      await active?.done;
    },
  };
}
