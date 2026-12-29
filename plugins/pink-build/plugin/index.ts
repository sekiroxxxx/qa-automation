import { stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { startReceipts, verifyFollow, verifyPinnedCases } from "../connectors/step.js";
import {
  collectionMembers,
  requestSchema,
  recordSchema,
  suiteHandoffSchema,
  type AutomationPlugin,
  type PluginContext,
  type PluginDescriptor,
  type CaseDefinition,
  type TaskRequest,
  type TaskPreview,
  type AutomationTask,
  type AutomationRecord,
  type ParameterSchema,
} from "@qa/automation-contracts";
import { PinkBuildExecutor } from "./executor.js";
import { describeFieldCapabilities } from "../executor/field-capabilities.js";
import type { CatalogDocument, InputValues } from "../executor/case-contract.js";
import { compileFieldCollection } from "../executor/field-collection.js";
import type { ConfigurationStepCaseResult } from "../executor/configuration-steps.js";
import {
  compileExecutionGroups,
  previewExecutionGroups,
  projectExecutionGroups,
} from "./execution-groups.js";
import { atomicWrite, json, readJson, Serial } from "./internal/files.js";
import type { ExecutionState } from "./internal/execution.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
const object = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const fieldKey = (id: string) => id.slice("field.".length);
type Metadata = {
  request: TaskRequest;
  preview: TaskPreview;
  cases: CaseDefinition[];
  plugin: { id: string; name: string; version: string };
};

export async function createPlugin(context: PluginContext): Promise<AutomationPlugin> {
  const manifest = (await readJson(join(root, "qa-plugin.json"))) as {
    runtime?: { platform: string; arch: string };
  };
  let nodePath = context.nodePath;
  if (!nodePath && manifest.runtime) {
    if (manifest.runtime.platform !== process.platform || manifest.runtime.arch !== process.arch)
      throw new Error(
        `执行器运行包适用于 ${manifest.runtime.platform}/${manifest.runtime.arch}，请使用当前宿主对应的包`,
      );
    nodePath = join(root, "runtime", process.platform === "win32" ? "node.exe" : "node");
    if (!(await stat(nodePath)).isFile()) throw new Error("执行器包缺少自身的 Node 运行时");
  }
  // Source development uses the caller's Node; distributed packages carry their runtime.
  nodePath ||= "node";
  const base = (await readJson(join(root, "builtin-cases/schema.json"))) as CatalogDocument;
  const packageInfo = (await readJson(join(root, "package.json"))) as { version: string };
  const labels = object(await readJson(join(root, "builtin-cases/presentation.json")));
  const snapshots = new Serial();
  const receipts = startReceipts(context.dataDirectory, "pink-build", "build");
  const metadataCache = new Map<string, Metadata>();
  const engine = new PinkBuildExecutor(context.outputDirectory, () => root, {
    outputRoot: () => context.outputDirectory,
    nodePath: () => nodePath,
    onState: async (state) => {
      await snapshots.run(() => detail(state));
    },
  });
  const cases: CaseDefinition[] = describeFieldCapabilities()
    .supportedFields.filter((f) => f.availability.scope !== "l10n")
    .map((f) => {
      const parameter: ParameterSchema = f.sensitive
        ? {
            type: "object",
            properties: { $material: { type: "string", minLength: 1 } },
            required: ["$material"],
          }
        : {
            type: f.kind === "scalar" ? undefined : f.kind,
            ...(f.choices ? { enum: f.choices } : {}),
          };
      return {
        id: "field." + f.key,
        title: String(labels[f.key] || f.key),
        revision: base.revision,
        summary: "设置与回读该字段，并核对同轮构建任务参数；可操作性由实际 Builder 确认。",
        parameters: {
          type: "object",
          additionalProperties: false,
          properties: { value: { ...parameter, title: "测试值" } },
          required: ["value"],
        },
        defaults: {
          value: f.sensitive
            ? { $material: f.key }
            : (f.choices?.[0] ??
              (f.kind === "boolean"
                ? false
                : f.kind === "number"
                  ? 0
                  : f.kind === "array"
                    ? []
                    : f.kind === "object"
                      ? {}
                      : "")),
        },
        steps: [
          {
            title: "字段核验",
            action: "通过 Builder 操作该字段并回读；构建模式下与本轮任务参数核对。",
            expected: "回读和任务参数符合选定值，缺少条件时如实受阻。",
          },
        ],
        ...(f.availability.platforms ? { platforms: f.availability.platforms } : {}),
      };
    });
  const descriptor: PluginDescriptor = {
    kind: "qa-automation-plugin",
    protocolVersion: 1,
    id: "pink-build",
    name: "PinK 构建测试",
    version: packageInfo.version,
    chains: [
      {
        id: "build",
        supportsSuite: true,
        supportsResolveStart: true,
        supportsExecutionGroups: true,
        supportsPlatformVerification: true,
        selectionMode: "cases",
        revision: base.revision,
        title: "Builder 字段与构建",
        description: "选择基础字段用例组成一个集合，共用一次配置与构建。",
        targetSchema: {
          type: "object",
          additionalProperties: false,
          required: ["executable", "projectPath", "platforms", "mode"],
          properties: {
            executable: { type: "string", title: "PinK 程序位置", format: "file", minLength: 1 },
            projectPath: { type: "string", title: "工程目录", format: "directory", minLength: 1 },
            port: { type: "integer", minimum: 1024, maximum: 65535, title: "调试端口" },
            version: { type: "string", title: "预期版本" },
            materialsPath: { type: "string", title: "材料清单位置", format: "file" },
            platforms: {
              type: "array",
              title: "构建平台",
              items: {
                type: "string",
                enum: base.platforms.map((p) => p.id),
                enumLabels: Object.fromEntries(base.platforms.map((p) => [p.id, p.label])),
              },
            },
            mode: {
              type: "string",
              title: "执行模式",
              enum: ["build", "configuration"],
              enumLabels: { build: "真实构建", configuration: "配置检查" },
            },
          },
        },
        targetDefaults: {
          executable: "",
          projectPath: "",
          version: "",
          materialsPath: "",
          platforms: ["web-desktop"],
          mode: "build",
        },
        cases,
        presets: base.templates
          .filter((t) => t.id !== "conditional")
          .map((t) => ({
            id: "preset." + t.id,
            title: t.title,
            pluginId: "pink-build",
            chainId: "build",
            revision: base.revision,
            cases: cases
              .filter((c) => !c.platforms && Object.hasOwn(t.values, fieldKey(c.id)))
              .map((c) => ({
                instanceId: randomUUID(),
                caseId: c.id,
                parameters: { value: t.values[fieldKey(c.id)] },
              })),
          })),
      },
    ],
  };
  async function metadata(id: string) {
    if (!metadataCache.has(id)) {
      const record = recordSchema.parse(
        await readJson(join(context.outputDirectory, id, "record.json")),
      );
      if (record.task.id !== id || record.plugin.id !== descriptor.id)
        throw new Error("本轮快照身份不匹配");
      metadataCache.set(id, {
        request: record.request,
        preview: record.preview,
        cases: record.cases,
        plugin: record.plugin,
      });
    }
    return metadataCache.get(id)!;
  }
  async function detail(state: ExecutionState) {
    const meta = await metadata(state.id);
    let native;
    try {
      native = await engine.detail(state.id);
    } catch (e) {
      state = { ...state, error: "结果读取失败：" + String(e) };
      native = { ...state, logs: "", record: undefined };
    }
    const progress = native.record?.progress || state.progress;
    const rawResult = native.record?.result || {};
    const { items: entries, groups } = projectExecutionGroups(
      meta.request,
      meta.preview,
      new Map(meta.cases.map((c) => [c.id, c])),
      progress?.cases ?? [],
      (Array.isArray(rawResult.cases) ? rawResult.cases : []) as ConfigurationStepCaseResult[],
      ["finished", "interrupted", "error"].includes(state.status) ? "unknown" : "pending",
    );
    const completed = entries.filter(
      (i) => !["pending", "running", "unknown"].includes(i.status),
    ).length;
    const ended =
      ["finished", "error"].includes(state.status) && progress?.lifecycle === "finished";
    const phaseLabels: Record<string, string> = {
      preflight: "检查执行前提",
      connecting: "连接测试目标",
      executing: "执行用例",
      cleanup: "整理现场",
      finished: "本轮已结束",
    };
    const task: AutomationTask = {
      id: state.id,
      pluginId: descriptor.id,
      pluginVersion: meta.plugin.version,
      chainId: meta.request.chainId,
      collectionId: meta.request.collection.id,
      requestId: meta.request.requestId,
      title: meta.request.title,
      startedAt: state.startedAt,
      finishedAt: state.finishedAt,
      lifecycle:
        state.status === "interrupted"
          ? "unknown"
          : ended
            ? "finished"
            : state.status === "starting"
              ? "preparing"
              : state.status === "stopping"
                ? "stopping"
                : state.status === "error"
                  ? "unknown"
                  : "running",
      outcome: !ended
        ? ["interrupted", "error"].includes(state.status)
          ? "unknown"
          : state.status === "starting"
            ? "pending"
            : "running"
        : progress.summary.stopped
          ? "stopped"
          : progress.summary.blocked === progress.summary.total
            ? "blocked"
            : progress.outcome === "failed"
              ? "failed"
              : state.status === "error" || state.error || progress.outcome !== "passed" ||
                  !entries.some((i) => i.status === "passed") ||
                  [...entries, ...groups].some((i) => !["passed", "not-applicable"].includes(i.status))
                ? "unknown"
                : "passed",
      phase: {
        id: progress?.phase || state.status,
        label: phaseLabels[progress?.phase || ""] || "等待执行状态确认",
      },
      counts: { total: entries.length, completed },
      requestedTarget: meta.request.target,
      actualTarget: Object.keys(rawResult).length
        ? { project: rawResult.project, software: rawResult.pink }
        : undefined,
      ...(meta.request.collection.groups && { groups }),
      items: entries,
      errors: state.error ? [state.error] : [],
    };
    const artifacts: AutomationRecord["artifacts"] = [];
    if (ended && meta.request.suite) {
      try {
        const handoff = suiteHandoffSchema.parse(rawResult.handoff);
        const instance = handoff.instance;
        const launch = object(rawResult.launch);
        const window = object(rawResult.runtimeIdentity);
        if (!state.resultSha256 || !native.record ||
            !isDeepStrictEqual(rawResult.suite, { ...meta.request.suite, taskId: task.id }) ||
            rawResult.project !== state.preview.projectPath ||
            object(rawResult.pink).path !== state.preview.executable ||
            (instance && (instance.executable !== window.executable ||
              instance.projectPath !== window.project || instance.windowId !== window.windowId ||
              instance.pid !== launch.pid || instance.startedAt !== launch.startedAt ||
              instance.port !== meta.request.target.port ||
              (meta.request.suite.followStepId && (launch.mode !== "attached" ||
                !isDeepStrictEqual(instance, object(rawResult.continuation).instance))))))
          throw Error("构建结果与本轮实例、任务或步骤归属不一致");
        task.handoff = handoff;
        // Discovery can be cancelled with an attached window but no started
        // cases. Never infer a stop from skipped fields or a late stop alone.
        const discoveryStop = rawResult.cancelledDuringDiscovery === true &&
          rawResult.stopped === true && progress.summary.skipped === progress.summary.total &&
          !progress.summary.failed && progress.cases.every(c => !c.tasks.length);
        if ((!instance || rawResult.installationBlocked || discoveryStop) &&
            !rawResult.buildAttempted && !rawResult.buildSubmitted)
          task.outcome = handoff.pending || !handoff.released ? "unknown" :
            rawResult.stopped ? "stopped" : "blocked";
      } catch (error) {
        task.errors.push("原始构建结果无法核实：" + String(error));
        task.outcome = "unknown";
        task.handoff = { restoration: "unknown", pending: true, released: false };
      }
    }
    artifacts.push({
      id: "log",
      title: "原始执行日志",
      kind: "log",
      path: "execution.log",
    });
    for (const [id, kind, path] of [
      ["report", "report", progress?.artifacts.report],
      ["result", "result", progress?.artifacts.result],
    ] as const) {
      const required = !!meta.request.suite && id === "result";
      if (!path) {
        if (required && ended) artifacts.push({ id, title: id, kind, required, error: "缺少原始结果" });
        continue;
      }
      try {
        await stat(path);
        artifacts.push({
          id,
          title: kind === "report" ? "原始报告" : "原始结果",
          kind,
          ...(required && { required, sha256: state.resultSha256 }),
          path: relative(join(context.outputDirectory, state.id), path),
        });
      } catch (e) {
        artifacts.push({ id, title: id, kind, required, error: String(e) });
      }
    }
    const record: AutomationRecord = {
      kind: "qa-automation-record",
      schemaVersion: 1,
      plugin: meta.plugin,
      request: meta.request,
      preview: meta.preview,
      task,
      cases: meta.cases,
      logs: native.logs,
      artifacts,
    };
    // Persist the public record while the backend is present; history never needs this mapper.
    for (const [file, value] of [
      ["record.json", record],
      ["task.json", task],
    ] as const) {
      try {
        await atomicWrite(join(context.outputDirectory, task.id, file), json(value));
      } catch (e) {
        task.errors.push("公共归档写入失败（" + file + "）：" + String(e));
      }
    }
    return structuredClone({ task, record, logs: native.logs });
  }
  return {
    async describe() {
      return structuredClone(descriptor);
    },
    async preview(input) {
      const request = requestSchema.parse(input);
      verifyPinnedCases(request, cases);
      if (request.suite && request.target.port === undefined)
        throw Error("整轮计划缺少调试端口");
      if (
        request.collection.pluginId !== descriptor.id ||
        request.chainId !== "build" ||
        request.collection.chainId !== request.chainId
      )
        throw new Error("链路或用例集合归属不匹配");
      if (request.collection.revision !== base.revision)
        throw new Error("用例修订已变化，请根据新版用例重新确认个人集合");
      if (!(request.collection.groups?.length ?? request.collection.cases.length))
        throw new Error("请选择基础字段用例或执行组合");
      const allowedTargetKeys = new Set(
        Object.keys(descriptor.chains[0].targetSchema.properties || {}),
      );
      if (Object.keys(request.target).some((key) => !allowedTargetKeys.has(key)))
        throw new Error("测试目标包含执行器未声明的参数");
      const platforms = request.target.platforms;
      if (
        !Array.isArray(platforms) ||
        !platforms.length ||
        new Set(platforms).size !== platforms.length ||
        platforms.some((id) => !base.platforms.some((p) => p.id === id))
      )
        throw new Error("请选择不重复的已支持平台");
      if (!["configuration", "build"].includes(String(request.target.mode)))
        throw new Error("请选择执行模式");
      const mode = request.target.mode as "configuration" | "build";
      const definitions = new Map(cases.map((c) => [c.id, c]));
      const grouped =
        request.collection.groups &&
        compileExecutionGroups(request, platforms, definitions, base.targets, mode);
      const selected: CaseDefinition[] = [],
        values: InputValues = {};
      const instanceIds = new Set<string>();
      for (const member of request.collection.cases) {
        if (Object.keys(member.parameters).some((key) => key !== "value"))
          throw new Error("基础字段用例只接受声明的测试值参数");
        if (instanceIds.has(member.instanceId)) throw new Error("集合成员编号重复");
        instanceIds.add(member.instanceId);
        const definition = definitions.get(member.caseId);
        if (!definition) throw new Error("基础用例不存在：" + member.caseId);
        if (definition.platforms && !definition.platforms.some((p) => platforms.includes(p)))
          throw new Error(definition.title + " 不适用于所选平台");
        const key = fieldKey(member.caseId);
        if (Object.hasOwn(values, key)) throw new Error("同一次构建不能重复设置字段：" + key);
        if (!Object.hasOwn(member.parameters, "value"))
          throw new Error(definition.title + " 缺少本轮取值");
        values[key] = member.parameters.value as InputValues[string];
        selected.push(definition);
      }
      const document = {
        kind: "pink-configuration-steps",
        schemaVersion: 2,
        targets: base.targets,
        cases:
          grouped?.cases ??
          // Keep all flat cases in one scheduling group so the executor records
          // per-field task comparisons without adding a platform barrier.
          platforms.flatMap((platform) => {
            const applicable = selected.filter(
              (c) => !c.platforms || c.platforms.includes(platform),
            );
            if (!applicable.length)
              return [
                {
                  caseId: "collection." + platform,
                  platform,
                  title: request.title,
                  group: "collection",
                  precondition: {
                    status: "not-applicable" as const,
                    gaps: [{ kind: "selection", reason: "所选基础用例不适用于该平台" }],
                  },
                  steps: [],
                  finally: [],
                },
              ];
            return compileFieldCollection({
              title: request.title,
              revision: request.collection.revision,
              platform,
              mode,
              values: Object.fromEntries(
                applicable.map((c) => [fieldKey(c.id), values[fieldKey(c.id)]]),
              ),
              targets: base.targets,
            }).cases;
          }).map((entry) => ({ ...entry, executionGroupId: "collection" })),
      };
      const native = await engine.preview({
        moduleId: descriptor.id,
        sourceId: request.collection.id,
        title: request.title,
        inputKind: "native",
        document,
        caseIds: document.cases.map((c) => c.caseId),
        executable: request.target.executable,
        projectPath: request.target.projectPath,
        suite: request.suite,
        port: request.target.port,
        version: request.target.version ?? "",
        materialsPath: request.target.materialsPath || "",
        executionMode: request.target.mode,
      });
      const plan = previewExecutionGroups(request, platforms, definitions, native, grouped?.memberReasons ?? new Map());
      const disposition = !plan.canStart || !plan.plannedSubmissions
        ? ""
        : plan.groups.length > 1
          ? "各组之间恢复初始配置，正常结束后保留最后一组设置。"
          : "正常结束后保留本次构建设置。";
      const preview: TaskPreview = {
        id: native.id,
        requestId: request.requestId,
        pluginId: descriptor.id,
        chainId: request.chainId,
        title: request.title,
        ...plan,
        ...(native.materials && { materials: native.materials }),
        groups: grouped ? plan.groups : undefined,
        reason: !plan.canStart && plan.groups.some((g) => g.status !== "ready")
          ? "所选组合未全部就绪；请核对原因、调整范围后重新预览。"
          : "离线计划已生成。运行时将核对实际目标和控件。" + native.reason + disposition,
      };
      const caseSnapshots = grouped
        ? [...new Set(collectionMembers(request.collection).map((m) => m.caseId))].flatMap(
            (caseId) => definitions.get(caseId) ?? [],
          )
        : selected;
      const metadata = structuredClone({
        request,
        preview,
        cases: caseSnapshots,
        plugin: { id: descriptor.id, name: descriptor.name, version: descriptor.version },
      } satisfies Metadata);
      await atomicWrite(join(context.outputDirectory, native.id, "request.json"), json(metadata));
      metadataCache.set(native.id, metadata);
      return preview;
    },
    resolveStart: receipts.resolve,
    discardPreview(id) {
      if (engine.discardPreview(id)) metadataCache.delete(id);
    },
    async start(id, continuation) {
      const prepared = metadataCache.get(id);
      if (!prepared) throw new Error("未找到完整的预览快照，请重新预览。");
      const { requestId, suite } = prepared.request;
      try {
        verifyFollow(suite?.followStepId, continuation);
      } catch (error) {
        if (engine.discardPreview(id)) {
          metadataCache.delete(id);
          await receipts.decline(requestId, id, String(error));
        }
        throw error;
      }
      if (prepared.request.collection.groups && !prepared.preview.canStart)
        throw new Error("所选组合尚未就绪，请调整范围后重新预览。");
      const state = await engine.start(id, structuredClone(continuation),
        () => receipts.accept(requestId, id, id),
        (reason) => receipts.decline(requestId, id, reason));
      return (await snapshots.run(() => detail(state))).task;
    },
    async list() {
      return Promise.all(
        (await engine.list()).map(async (s) => {
          try {
            const record = recordSchema.parse(
              await readJson(join(context.outputDirectory, s.id, "record.json")),
            );
            if (record.task.lifecycle === "finished") return record.task;
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== "ENOENT" && !metadataCache.has(s.id)) throw e;
          }
          return (await snapshots.run(() => detail(s))).task;
        }),
      );
    },
    async detail(id) {
      try {
        const record = recordSchema.parse(
          await readJson(join(context.outputDirectory, id, "record.json")),
        );
        if (record.task.lifecycle === "finished")
          return { task: record.task, record, logs: record.logs };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT" && !metadataCache.has(id)) throw e;
      }
      const state = (await engine.list()).find((s) => s.id === id);
      if (!state) throw new Error("任务不存在");
      return snapshots.run(() => detail(state));
    },
    async stop(id) {
      await engine.stop(id);
    },
    async shutdown() {
      await engine.shutdown();
      while (engine.active) await new Promise((r) => setTimeout(r, 100));
    },
  };
}
