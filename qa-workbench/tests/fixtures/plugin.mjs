import { mkdir, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
// Interface fixture only. It never launches or tests a product.
export async function createPlugin(context) {
  const definition = {
    id: "field",
    title: "接口联调字段（模拟数据）",
    summary: "仅用于工作台接入测试",
    revision: "fixture",
    parameters: {
      type: "object",
      properties: { value: { type: "boolean", title: "测试值" } },
      required: ["value"],
    },
    defaults: { value: true },
    steps: [
      { title: "样例检查", action: "不操作产品", expected: "展示接口数据" },
    ],
  };
  const descriptor = {
    kind: "qa-automation-plugin",
    protocolVersion: 1,
    id: "fixture",
    name: "接口联调样例（非实机）",
    version: "fixture",
    chains: [
      {
        id: "chain",
        selectionMode: "cases",
        revision: "fixture",
        title: "接口联调链路",
        description: "模拟数据，不代表产品通过",
        targetSchema: {
          type: "object",
          properties: { label: { type: "string", title: "样例目标" } },
          required: ["label"],
        },
        targetDefaults: { label: "接口样例" },
        cases: [definition],
        presets: [],
      },
    ],
  };
  descriptor.chains.push({
    ...descriptor.chains[0],
    id: "runtime",
    title: "宿主展开样例",
    selectionMode: "target",
    cases: [],
  });
  let task, request, preview;
  let closed = false;
  const record = () => ({
    kind: "qa-automation-record",
    schemaVersion: 1,
    plugin: {
      id: descriptor.id,
      name: descriptor.name,
      version: descriptor.version,
    },
    request,
    preview,
    task,
    cases: [definition],
    logs: "模拟接口日志",
    artifacts: [
      {
        id: "report",
        title: "原始报告",
        kind: "report",
        error: "模拟数据：HTML 报告写入失败",
      },
    ],
  });
  const publish = async () => {
    const dir = join(context.outputDirectory, task.id);
    await mkdir(dir, { recursive: true });
    for (const [name, value] of Object.entries({
      "task.json": task,
      "record.json": record(),
    })) {
      await writeFile(join(dir, name + ".tmp"), JSON.stringify(value));
      await rename(join(dir, name + ".tmp"), join(dir, name));
    }
  };
  return {
    describe: async () => descriptor,
    preview: async (value) => {
      const chain = descriptor.chains.find((c) => c.id === value.chainId);
      if (value.collection.revision !== chain.revision)
        throw new Error("模拟数据：集合修订尚未确认");
      if (
        value.collection.cases.some(
          (member) => typeof member.parameters.value !== "boolean",
        )
      )
        throw new Error("模拟数据：本轮取值不符合当前定义");
      request = value;
      return (preview = {
        id: randomUUID(),
        requestId: request.requestId,
        pluginId: descriptor.id,
        chainId: request.chainId,
        title: request.title,
        canStart: true,
        reason: "模拟数据：允许接口联调",
        selectedCount: request.collection.cases.length,
        resolvedCount:
          request.chainId === "runtime"
            ? null
            : request.collection.cases.length,
        plannedSubmissions: request.chainId === "runtime" ? null : 1,
        items: request.collection.cases.map((m) => ({
          id: m.instanceId,
          title: definition.title,
          status: "ready",
        })),
      });
    },
    start: async () => {
      if (closed) throw new Error("模拟执行器已关闭，不能启动任务");
      task = {
        id: "fixture-task",
        pluginId: descriptor.id,
        pluginVersion: descriptor.version,
        chainId: request.chainId,
        collectionId: request.collection.id,
        requestId: request.requestId,
        title: request.title,
        startedAt: new Date().toISOString(),
        lifecycle: "running",
        outcome: "running",
        phase: { id: "fixture", label: "模拟接口运行中" },
        counts: { total: 1, completed: 0 },
        requestedTarget: request.target,
        items: [
          {
            id: "field-instance",
            caseId: "field",
            title: definition.title,
            target: "模拟目标",
            status: "running",
            checks: [],
            nativeTasks: [],
            evidence: [],
          },
        ],
        errors: [],
      };
      await publish();
      return structuredClone(task);
    },
    stop: async () => {
      task = {
        ...task,
        lifecycle: "finished",
        outcome: "failed",
        finishedAt: new Date().toISOString(),
        phase: { id: "finished", label: "样例已收尾" },
        counts: { total: 1, completed: 1 },
        items: task.items.map((i) => ({
          ...i,
          status: "failed",
          checks: [
            {
              id: "check",
              title: "样例分项",
              status: "failed",
              expected: true,
              actual: false,
            },
          ],
          reason: "接口样例失败",
        })),
      };
      await publish();
    },
    list: async () => (task ? [task] : []),
    detail: async () => ({ task, logs: "模拟接口日志", record: record() }),
    shutdown: async () => {
      closed = true;
    },
  };
}
