import { mkdir, readdir, readFile, realpath, stat } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { dirname, resolve, join, relative, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  collectionMembers,
  pluginSchema,
  prepareCasesRequestSchema,
  prepareCasesResultSchema,
  previewSchema,
  requestSchema,
  setupActionRequestSchema,
  setupActionResultSchema,
  taskActionRequestSchema,
  taskActionSchema,
  taskSchema,
  taskRefSchema,
  recordSchema,
  draftScopeSchema,
  startRefSchema,
  parseStartResolution,
  caseTargetIds,
  taskDetailSchema,
  reusableDiscoverySchema,
  type StartRef,
  type StartResolution,
  type DraftScope,
  type AutomationPlugin,
  type PluginDescriptor,
  type TaskRequest,
  type TaskRef,
  type AutomationRecord,
  type AutomationTask,
  type TaskDetail,
  type SuiteContinuation,
} from "@qa/automation-contracts";
import { readJson, atomicWrite, json } from "../files.js";
import {
  IntentWriteError,
  StartLedger,
  startRef,
  checkOrigin,
  digest,
  matchesRecord,
  unknownStart,
  type StartSnapshot,
} from "./start-ledger.js";
import {
  previewContextSchema,
  confirmationSchema,
  controlContextSchema,
  preparationContextSchema,
  type HostTaskDetail,
} from "../../shared/automationHost.js";
import {
  accountResults,
  hasFinalReport,
  confirmedScope,
  receiptSchema,
  sameConfirmedScope,
  validateGroupPlan,
  type ConfirmedScope,
  type ScopeReceipt,
} from "./result-accounting.js";

import { discoveryFileIssues } from "./automatic-accounting.js";
import { confirmSource, pluginSource } from "./source.js";
import type { PluginSource } from "../../shared/automationHost.js";
import { SessionAccess } from "./session-access.js";
import { normalizePathKey, samePath } from "../../shared/platformPaths.js";

import { SuiteRunner } from "./suite-runner.js";
import type { StorageChecks } from "./runtime.js";

export class PluginHost {
  readonly suites: SuiteRunner;
  readonly hostId = randomUUID();
  private readonly sessions = new SessionAccess(this.hostId);
  private readonly ledger: StartLedger;
  private readonly sources = new Map<string, PluginSource>();
  private readonly drafts = new Map<
    string,
    { inputRev: number; previewKey?: string }
  >();
  private readonly starting = new Map<string, Promise<AutomationTask>>();
  private readonly active = new Map<
    string,
    StartSnapshot & { admittedUses?: AutomationTask["targetUses"] }
  >();
  private readonly unlinked = new Map<string, StartResolution>();
  // A failed publication has no durable route. Only this host's cancelled
  // confirmation can supply negative evidence, never task authority.
  private readonly cancellations = new Map<
    string,
    {
      plugin: AutomationPlugin;
      rejection?: Extract<StartResolution, { status: "not-accepted" }>;
    }
  >();
  private readonly issued = new Set<string>();
  private readonly attempted = new Set<string>();
  private readonly unsettled = new Set<string>();
  private closing = false;
  private exiting = false;
  private operations = 0;
  private plugins = new Map<string, AutomationPlugin>();
  private descriptors: PluginDescriptor[] = [];
  private errors: string[] = [];
  private readonly loadErrors = new Map<string, string>();
  private directories = new Map<string, string>();
  // Control is scoped to a start acknowledged by this host instance. Disk
  // snapshots remain readable across restarts, but cannot grant control.
  private startedRequests = new Map<string, string>();
  private pendingStarts = 0;
  private receipts = new Map<string, ScopeReceipt>();
  private attachedPlans = new Map<string, string>();
  // List polls frequently. Finished records may contain large case snapshots and logs;
  // cache only the checked task summary until the record or local confirmation changes.
  private finishedSummaries = new Map<
    string,
    { stamp: string; receipt?: ScopeReceipt; task: AutomationTask }
  >();
  private previews = new Map<
    string,
    StartSnapshot & {
      scope?: ConfirmedScope;
    }
  >();
  constructor(
    private readonly options: {
      pluginsDirectory: string;
      bundledDirectory?: string;
      workbenchBuild?: string;
      verifyBundledPlugins?: (ids: string[]) => Promise<void>;
      storage?: StorageChecks;
      compactOnRead?: boolean;
      outputDirectory: string;
      dataDirectory: string;
      nodePath: string;
      outputDirectories?: string[];
    },
  ) {
    this.ledger = new StartLedger(options.dataDirectory);
    this.suites = new SuiteRunner(this, join(options.dataDirectory, ".suite-runs"));
  }
  ready() {
    if (this.closing || this.exiting) throw new Error("宿主正在切换或退出，请刷新后重试");
  }
  checkStorage(ids: string[]) {
    const { storage, dataDirectory, outputDirectory } = this.options;
    storage?.data(dataDirectory, ids);
    storage?.output(outputDirectory, ids);
  }
  async load(selection?: string | string[] | {
    pluginIds: string[];
    expectedSources?: ReadonlyMap<string, PluginSource>;
  }) {
    const byId = typeof selection === "object" && !Array.isArray(selection);
    const onlyDirectory = byId ? undefined : selection;
    // CLI selects the required packages together. Desktop discovery checks
    // each package separately so one unavailable business does not hide others.
    if (byId) await this.options.verifyBundledPlugins?.(selection.pluginIds);
    this.descriptors = [];
    this.errors = [];
    this.loadErrors.clear();
    const entries = await readdir(this.options.pluginsDirectory, {
      withFileTypes: true,
    }).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return [];
      this.errors.push("插件目录无法读取：" + e.message);
      return [];
    });
    // Check identities before importing either copy. Two factories with
    // one ID would share the same data area, even if neither is selected.
    const candidates = new Map<string, {
      name: string; root: string; manifest: { id: string; entry: string };
    }>();
    for (const entry of entries
      .filter((e) => e.isDirectory() && (onlyDirectory === undefined ||
        (Array.isArray(onlyDirectory) ? onlyDirectory.includes(e.name) : e.name === onlyDirectory)))
      .sort((a, b) => a.name.localeCompare(b.name))) {
      try {
        const root = await realpath(
          join(this.options.pluginsDirectory, entry.name),
        );
        const manifestPath = join(root, "qa-plugin.json");
        try {
          await stat(manifestPath);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw e;
        }
        const manifest = z
          .object({
            id: z.string().regex(/^[a-zA-Z0-9][\w.-]{0,199}$/),
            entry: z.string().min(1),
          })
          .parse(await readJson(manifestPath));
        // A selected business is identified by its manifest, even when its
        // folder has a version suffix. Do not import unrelated plugins.
        if (byId && !selection.pluginIds.includes(manifest.id)) continue;
        const previous = candidates.get(manifest.id);
        if (previous) {
          const issue = `执行器标识重复 ${manifest.id}：${previous.name}、${entry.name}`;
          this.errors.push(issue);
          this.loadErrors.set(manifest.id, issue);
        } else candidates.set(manifest.id, { name: entry.name, root, manifest });
      } catch (e) {
        this.errors.push(entry.name + "：" + (e instanceof Error ? e.message : String(e)));
      }
    }
    for (const [id, { name, root, manifest }] of candidates) {
      if (this.loadErrors.has(id)) continue;
      try {
        if (this.options.verifyBundledPlugins) {
          if (id !== name) throw Error("执行器目录与安装清单标识不符");
          if (!byId) await this.options.verifyBundledPlugins([id]);
        }
        this.checkStorage([id]);
        const file = await realpath(resolve(root, manifest.entry));
        const rel = relative(root, file);
        if (!rel || rel.startsWith("..") || isAbsolute(rel))
          throw new Error("插件入口必须位于插件包内");
        const source = await pluginSource(
          root,
          file,
          this.options.bundledDirectory,
          byId ? selection.expectedSources?.get(id) : undefined,
        );
        const module = await import(pathToFileURL(file).href);
        if (typeof module.createPlugin !== "function")
          throw new Error("缺少 createPlugin 入口");
        const plugin: AutomationPlugin = await module.createPlugin({
          dataDirectory: join(this.options.dataDirectory, manifest.id),
          outputDirectory: join(this.options.outputDirectory, manifest.id),
          nodePath: this.options.nodePath,
        });
        if (
          ![
            "describe",
            "preview",
            "start",
            "list",
            "detail",
            "stop",
            "shutdown",
          ].every(
            (k) =>
              typeof (plugin as unknown as Record<string, unknown>)[k] ===
              "function",
          )
        )
          throw new Error("插件接口不完整");
        const descriptor = pluginSchema.parse(await plugin.describe());
        if (
          descriptor.chains.some((c) => c.supportsResolveStart) &&
          typeof plugin.resolveStart !== "function"
        )
          throw new Error("链路声明支持受理核对，但缺少 resolveStart");
        if (
          descriptor.chains.some((c) => c.supportsDraftScope) &&
          typeof plugin.invalidateDraft !== "function"
        )
          throw new Error("链路声明支持草稿隔离，但缺少 invalidateDraft");
        if (
          descriptor.chains.some((c) => c.supportsPrepareCases) &&
          typeof plugin.prepareCases !== "function"
        )
          throw new Error("链路声明可准备用例，但插件缺少 prepareCases");
        if (
          descriptor.chains.some((c) => c.setupActions?.length) &&
          !plugin.setupAction
        )
          throw new Error("插件缺少已声明的准备操作接口");
        if (descriptor.id !== manifest.id || this.plugins.has(descriptor.id))
          throw new Error("插件身份不匹配或重复");
        const build = descriptor.chains.find((chain) => chain.id === "build");
        if (
          descriptor.id === "creator-build" &&
          build &&
          !build.supportsGroupVerification
        ) {
          await plugin.shutdown();
          throw new Error(
            `Creator 执行器 ${descriptor.version} 缺少构建验证清单能力，无法确认本版的验证范围和窗口策略。请选用配套执行器，旧记录仍可回看。`,
          );
        }
        this.plugins.set(descriptor.id, plugin);
        this.sources.set(
          descriptor.id,
          this.options.workbenchBuild
            ? { ...source, workbenchBuild: this.options.workbenchBuild }
            : source,
        );
        this.descriptors.push(descriptor);
      } catch (e) {
        const issue = name + "：" + (e instanceof Error ? e.message : String(e));
        this.errors.push(issue);
        this.loadErrors.set(id, issue);
      }
    }
    return this.catalog();
  }
  suitePlugin(id: string) {
    // Two packages claiming one identity must not silently select the first.
    const issue = this.loadErrors.get(id);
    if (issue) throw Error(issue);
    const plugin = this.descriptors.find((p) => p.id === id);
    if (!plugin) throw Error("未加载执行器：" + id);
    return plugin;
  }
  async confirmSuiteSource(id: string, entry: string) {
    await this.options.verifyBundledPlugins?.([id]);
    this.checkStorage([id]);
    await confirmSource(entry);
  }
  catalog() {
    return {
      hostId: this.hostId,
      plugins: structuredClone(this.descriptors),
      sources: structuredClone(Object.fromEntries(this.sources)),
      errors: [...this.errors],
    };
  }
  private plugin(id: string) {
    const value = this.plugins.get(id);
    if (!value) throw new Error("执行器未接入；已有归档仍可查看");
    return value;
  }
  private directory(ref: TaskRef) {
    const value = taskRefSchema.parse(ref);
    return (
      this.directories.get(value.pluginId + ":" + value.taskId) ||
      join(this.options.outputDirectory, value.pluginId, value.taskId)
    );
  }
  private verify(task: AutomationTask, pluginId: string, taskId = task.id) {
    if (task.pluginId !== pluginId || task.id !== taskId)
      throw new Error("任务不属于本次请求的执行器或轮次");
    return task;
  }
  private receiptPath(ref: TaskRef) {
    return join(
      this.options.dataDirectory,
      ".confirmed-scopes",
      ref.pluginId,
      ref.taskId + ".json",
    );
  }
  private async reconcile(
    task: AutomationTask,
    record?: AutomationRecord,
    directory = this.directory({ pluginId: task.pluginId, taskId: task.id }),
  ): Promise<AutomationTask> {
    const final =
      record?.reportState !== undefined
        ? record.reportState === "final"
        : hasFinalReport(task);
    if (!final) {
      const receipt = this.receipts.get(task.pluginId + ":" + task.id);
      const issues = receipt?.scope.automaticPlan
        ? await discoveryFileIssues(directory, task, receipt.scope, true, false)
        : [];
      return accountResults(
        task,
        receipt?.scope,
        issues.join("；") || undefined,
        false,
      );
    }
    const project = async (scope?: ConfirmedScope, issue?: string) => {
      const issues = issue ? [issue] : [];
      if (scope?.items.some((item) => item.itemVerification)) {
        for (const row of task.items) {
          if (!row.evidence.length)
            issues.push(row.title + " 缺少本轮观察证据");
          for (const proof of row.evidence) {
            const files = record?.artifacts.filter((a) => a.kind === "evidence" && a.path === proof.path);
            try {
              if (!proof.path || proof.error || files?.length !== 1 || !files[0].sha256 || files[0].error)
                throw new Error("缺少唯一的证据文件及摘要");
              const bytes = await this.readArtifact(directory, proof.path);
              if (!bytes.length || createHash("sha256").update(bytes).digest("hex") !== files[0].sha256)
                throw new Error("证据为空或摘要不符");
              const report = JSON.parse(bytes.toString("utf8"));
              if (report.taskId !== task.id || report.status !== row.status ||
                  (record?.request.suite && (report.instanceId !== row.instanceId ||
                    (row === task.items.findLast((item) => item.status !== "skipped") &&
                      !isDeepStrictEqual(report.handoff, task.handoff)))) ||
                  !isDeepStrictEqual(report.checks, row.checks))
                throw new Error("证据与本轮任务、结论或逐项检查不一致");
            } catch (e) {
              issues.push(row.title + " 证据无法核实：" + String(e));
            }
          }
        }
      }
      if (scope?.automaticPlan) {
        const local = this.receipts.has(task.pluginId + ":" + task.id);
        issues.push(
          ...(await discoveryFileIssues(directory, task, scope, local, true)),
        );
        if (record && !record.preview.canStart)
          issues.push("归档中的自动预览未确认可开始");
        for (const row of task.discoveries ?? []) {
          if (
            !row.platforms.some((p) =>
              p.groups.some((g) => g.expectedItems.some((m) => m.reuse)),
            )
          )
            continue;
          const verified = reusableDiscoverySchema.safeParse({
            ...row,
            taskId: task.id,
            requestId: task.requestId,
          });
          if (!verified.success)
            issues.push("平台复用定义不匹配：" + row.targetItemId);
        }
      } else if (task.requestedTarget.buildMode === "automatic" && !scope) {
        issues.push("自动构建缺少已确认的全平台计划");
      }
      const attached = record?.task;
      if (attached && !isDeepStrictEqual(task, attached)) {
        if (
          attached.requestId !== task.requestId ||
          attached.pluginVersion !== task.pluginVersion ||
          attached.chainId !== task.chainId ||
          attached.collectionId !== task.collectionId
        )
          issues.push("随附归档与当前执行结果的轮次身份不一致");
        else if (record?.reportState !== "final" && !hasFinalReport(attached))
          issues.push("随附归档尚未报告本轮终态");
        else {
          if (
            scope?.automaticPlan &&
            !isDeepStrictEqual(task.discoveries, attached.discoveries)
          )
            issues.push("随附归档的平台发现清单与本轮结果不一致");
          const audited = accountResults(attached, scope, undefined, final);
          if (audited !== attached)
            issues.push(
              "随附归档结果不完整：" +
                audited.errors.slice(attached.errors.length).join("；"),
            );
        }
      }
      if (record) {
        const ref = { pluginId: task.pluginId, taskId: task.id };
        try {
          const origin = await this.ledger.origin(ref);
          if (
            origin &&
            (!matchesRecord(record, origin) ||
              origin.requestId !== task.requestId ||
              origin.chainId !== task.chainId ||
              origin.previewId !== record.preview.id ||
              digest(record.request.target) !== digest(task.requestedTarget))
          )
            issues.push("归档请求、目标或预览与原确认不一致");
        } catch (e) {
          issues.push("正式来源核对失败：" + String(e));
        }
      }
      return accountResults(task, scope, issues.join("；") || undefined, final);
    };
    const key = task.pluginId + ":" + task.id;
    let receipt = this.receipts.get(key);
    if (!receipt) {
      try {
        receipt = receiptSchema.parse(
          await readJson(
            this.receiptPath({ pluginId: task.pluginId, taskId: task.id }),
          ),
        );
        this.receipts.set(key, receipt);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT")
          return project(undefined, "本轮确认范围凭据无法读取：" + String(e));
      }
    }
    if (receipt) {
      const { scope } = receipt;
      const mismatch =
        receipt.taskId !== task.id ||
        receipt.requestId !== task.requestId ||
        receipt.chainId !== task.chainId ||
        receipt.collectionId !== task.collectionId ||
        receipt.pluginVersion !== task.pluginVersion ||
        receipt.pluginId !== task.pluginId ||
        (record && receipt.previewId !== record.preview.id);
      if (mismatch)
        return project(scope, "本轮结果与宿主已确认的轮次身份不一致");
      if (record) {
        try {
          validateGroupPlan(
            record.request,
            record.preview,
            record.task.caseTargets,
          );
          const saved = confirmedScope(
            record.request,
            record.preview,
            !!task.targetQueue,
            record.task.caseTargets,
          );
          if (!sameConfirmedScope(scope, saved))
            return project(scope, "归档中的执行范围与宿主已确认的计划不一致");
        } catch (error) {
          return project(scope, "归档确认范围无效：" + String(error));
        }
      }
      return project(scope);
    }
    if (!record) return task;
    try {
      validateGroupPlan(
        record.request,
        record.preview,
        record.task.caseTargets,
      );
      return project(
        confirmedScope(
          record.request,
          record.preview,
          !!task.targetQueue,
          record.task.caseTargets,
        ),
      );
    } catch (e) {
      return project(undefined, "归档确认范围无效：" + String(e));
    }
  }
  private async archivedTask(directory: string): Promise<AutomationTask> {
    const recordFile = join(directory, "record.json");
    let recordTask: AutomationTask | undefined, archiveError: unknown;
    try {
      const info = await stat(recordFile);
      const stamp = [info.ino, info.mtimeMs, info.ctimeMs, info.size].join(":");
      const cached = this.finishedSummaries.get(directory);
      if (
        cached?.stamp === stamp &&
        cached.task.requestedTarget.buildMode !== "automatic" &&
        cached.receipt ===
          this.receipts.get(cached.task.pluginId + ":" + cached.task.id)
      )
        return structuredClone(cached.task);
      const record = recordSchema.parse(await readJson(recordFile));
      recordTask = record.task;
      if (
        record.reportState === "final" ||
        (!record.reportState && hasFinalReport(recordTask))
      ) {
        const task = await this.reconcile(recordTask, record, directory);
        // Observation evidence may change independently of record.json.
        if (!record.preview.itemVerification) this.finishedSummaries.set(directory, {
          stamp,
          receipt: this.receipts.get(task.pluginId + ":" + task.id),
          task,
        });
        return structuredClone(task);
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") archiveError = e;
    }
    this.finishedSummaries.delete(directory);
    try {
      const task = taskSchema.parse(
        await readJson(join(directory, "task.json")),
      );
      if (recordTask) this.verify(recordTask, task.pluginId, task.id);
      if (archiveError)
        task.errors.push("归档读取失败：" + String(archiveError));
      return this.reconcile(task, undefined, directory);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        if (archiveError) throw archiveError;
        if (recordTask) return recordTask;
      }
      throw e;
    }
  }
  private chain(pluginId: string, chainId: string) {
    return this.descriptors
      .find((p) => p.id === pluginId)
      ?.chains.find((c) => c.id === chainId);
  }
  async prepareCases(pluginId: string, input: unknown, raw?: unknown) {
    this.ready();
    this.checkStorage([pluginId]);
    const request = prepareCasesRequestSchema.parse(input);
    const plugin = this.plugin(pluginId);
    const chain = this.chain(pluginId, request.chainId);
    if (!chain?.supportsPrepareCases || !plugin.prepareCases)
      throw new Error("当前链路不支持动态准备用例");
    if (request.targetItemId && !chain.caseTargets)
      throw new Error("当前链路未声明按目标项准备用例");
    if (chain.caseTargets) {
      if (Object.hasOwn(request.target, chain.caseTargets.itemsKey))
        throw new Error("请逐项目标准备用例");
      const rowId = request.target[chain.caseTargets.itemIdKey];
      if (rowId !== undefined && rowId !== request.targetItemId)
        throw new Error("准备请求与目标项编号不一致");
    }
    const { targetItemId, requestId } = request;
    const context =
      raw == null ? undefined : preparationContextSchema.parse(raw);
    const owner =
      targetItemId && requestId && context
        ? {
            pluginId,
            chainId: request.chainId,
            requestId,
            targetItemId,
            draftId: context.draftId,
            bindingRev: context.bindingRev,
          }
        : undefined;
    const scope = context
      ? { ...context, chainId: request.chainId }
      : undefined;
    if (scope) {
      const { key, ticket } = this.advance(pluginId, scope);
      await this.starting.get(key)?.catch(() => {});
      this.ready();
      if (this.drafts.get(key) !== ticket) throw new Error("取例请求已过期");
    }
    if (owner) this.sessions.prepare(owner);
    this.operations++;
    let result;
    try {
      result = prepareCasesResultSchema.parse(
        await plugin.prepareCases(request, scope),
      );
    } finally {
      this.operations--;
    }
    if (result.targetItemId !== targetItemId || result.requestId !== requestId)
      throw new Error("准备回报与发起的目标项或请求编号不一致");
    if (owner && result.sessionRef)
      this.sessions.complete(owner, result.sessionRef, "session");
    if (owner && result.instanceRef)
      this.sessions.complete(owner, result.instanceRef, "instance");
    return context ? { ...result, hostId: this.hostId } : result;
  }
  async setupAction(pluginId: string, input: unknown, control?: unknown) {
    this.ready();
    const request = setupActionRequestSchema.parse(input);
    const plugin = this.plugin(pluginId);
    if (
      !plugin.setupAction ||
      !this.chain(pluginId, request.chainId)?.setupActions?.some(
        (a) => a.id === request.actionId,
      )
    )
      throw new Error("该链路未提供此操作");
    const lifecycle =
      pluginId === "creator-build" &&
      request.chainId === "build" &&
      ["queryLifecycle", "recheckLifecycle", "stopPreparation"].includes(
        request.actionId,
      );
    if (lifecycle && request.actionId !== "queryLifecycle") {
      const owner = controlContextSchema.parse(control);
      if (
        owner.hostId !== this.hostId ||
        owner.requestId !== request.input.operationId
      )
        throw new Error("现场操作已过期，请刷新原请求");
    }
    this.operations++;
    try {
      return await this.sessions.invoke(
        pluginId,
        request,
        control,
        async (action) => {
          this.ready();
          // Creator can publish project and lifecycle receipts outside a task.
          // Keep cancellation, receipt queries and local reference release available.
          if (
            pluginId === "creator-build" &&
            ![
              "stopPreparation", "queryLifecycle", "queryOperation",
              "queryPreparation", "resolvePreparation", "releaseSessionRef",
            ].includes(action.actionId)
          )
            this.options.storage?.data(this.options.dataDirectory, [pluginId]);
          const result = setupActionResultSchema.parse(
            await plugin.setupAction!(action),
          );
          return lifecycle ? { ...result, hostId: this.hostId } : result;
        },
        !!this.chain(pluginId, request.chainId)?.setupActions?.some(
          (a) => a.id === "querySession",
        ),
      );
    } finally {
      this.operations--;
    }
  }
  private owns(task: AutomationTask) {
    return (
      this.startedRequests.get(task.pluginId + ":" + task.id) === task.requestId
    );
  }
  private observed(
    task: AutomationTask,
    final = hasFinalReport(task),
  ): AutomationTask {
    if (final || this.owns(task)) return task;
    return {
      ...task,
      lifecycle: "unknown",
      outcome: ["running", "pending"].includes(task.outcome)
        ? "unknown"
        : task.outcome,
      phase: { id: "unconfirmed", label: "当前执行状态待确认" },
      errors: [...task.errors, "仅显示上次记录，当前宿主未持有这轮任务。"],
    };
  }
  private draftKey(pluginId: string, scope: DraftScope) {
    return JSON.stringify([pluginId, scope.chainId, scope.draftId]);
  }
  private advance(pluginId: string, scope: DraftScope) {
    const key = this.draftKey(pluginId, scope);
    const prior = this.drafts.get(key);
    if (prior && scope.inputRev < prior.inputRev)
      throw new Error("草稿已更新，请重新预览");
    if (prior?.previewKey) this.previews.delete(prior.previewKey);
    const ticket: { inputRev: number; previewKey?: string } = {
      inputRev: scope.inputRev,
    };
    this.drafts.set(key, ticket);
    return { key, ticket };
  }
  async invalidateDraft(pluginId: string, raw: unknown) {
    this.ready();
    const scope = draftScopeSchema.parse(raw);
    const plugin = this.plugin(pluginId);
    const { key, ticket } = this.advance(pluginId, scope);
    if (scope.origin?.targets)
      this.sessions.invalidateBindings(
        pluginId,
        scope.chainId,
        scope.draftId,
        scope.origin.targets,
        true,
      );
    await this.starting.get(key)?.catch(() => {});
    if (this.drafts.get(key) !== ticket) return;
    this.ready();
    await plugin.invalidateDraft?.(scope);
  }
  async discardSuitePreview(pluginId: string, previewId: string) {
    const key = pluginId + ":" + previewId;
    const ticket = this.previews.get(key);
    if (!ticket?.request.suite) return;
    this.previews.delete(key);
    if (ticket.context) this.drafts.delete(this.draftKey(pluginId, {
      ...ticket.context, chainId: ticket.request.chainId,
    }));
    await this.plugin(pluginId).discardPreview?.(previewId);
  }
  async preview(pluginId: string, input: TaskRequest, rawContext?: unknown, owner?: SuiteRunner) {
    this.ready();
    // Even an invalid edit revokes the previous permit for this draft. A
    // confirmed start is already pinned and is not in the permit map.
    const context =
      rawContext == null ? undefined : previewContextSchema.parse(rawContext);
    const scope = context
      ? draftScopeSchema.parse({ ...context, chainId: input?.chainId })
      : undefined;
    const draft = scope ? this.advance(pluginId, scope) : undefined;
    const request = requestSchema.parse(input);
    if (request.suite && owner !== this.suites)
      throw Error("集合步骤须由整轮入口预览");
    if (
      request.collection.pluginId !== pluginId ||
      request.collection.chainId !== request.chainId
    )
      throw new Error("用例集合归属不匹配");
    const chain = this.chain(pluginId, request.chainId);
    if (
      request.collection.groups !== undefined &&
      !chain?.supportsExecutionGroups
    )
      throw new Error("该链路不支持显式编组");
    if (
      chain?.supportsPrepareCases &&
      collectionMembers(request.collection).some(
        (m) => !m.caseRevision && !chain.cases.some((c) => c.id === m.caseId),
      )
    )
      throw new Error("动态成员缺少用例修订及对应定义快照");
    const automatic = request.target.buildMode === "automatic";
    if (pluginId === "creator-build") {
      // Older plugins may ignore explicit retention. Check the declared
      // capabilities here and leave default disposition to the executor.
      const { retainAfterBuild, versionItems } = request.target;
      const single = retainAfterBuild === true;
      if (
        single &&
        (!chain?.supportsSessionRefs ||
          context?.origin?.targets?.length !== 1 ||
          Array.isArray(versionItems))
      )
        throw new Error("单目标保留需要唯一的已确认版本项与现场引用能力");
      const retainVersion =
        Array.isArray(versionItems) &&
        versionItems.some((row) => row?.retainAfterBuild === true);
      if (
        (single || retainVersion) &&
        (!chain?.supportsTargetUses ||
          !chain.setupActions?.some((a) => a.id === "querySession") ||
          !chain.setupActions?.some((a) => a.id === "handoffSession"))
      )
        throw new Error("执行器未声明可核验的保留及交接能力");
    }
    if (automatic && (!chain?.supportsAutomaticBuild || !chain.caseTargets))
      throw new Error("当前链路未声明自动全平台构建");
    if (request.targetDefinitions && !chain?.caseTargets)
      throw new Error("当前链路未声明多目标用例能力");
    if (
      chain?.caseTargets &&
      Object.hasOwn(request.target, chain.caseTargets.itemsKey) &&
      !automatic &&
      !request.targetDefinitions
    )
      throw new Error("多目标请求缺少按项定义");
    const current = () => {
      this.ready();
      if (draft && this.drafts.get(draft.key) !== draft.ticket)
        throw new Error("预览已过期，请使用最新草稿");
    };
    if (draft) await this.starting.get(draft.key)?.catch(() => {});
    current();
    checkOrigin(request, context, chain?.caseTargets ?? chain?.targetQueue);
    if (scope?.origin?.targets)
      this.sessions.invalidateBindings(
        pluginId,
        scope.chainId,
        scope.draftId,
        scope.origin.targets,
        false,
      );
    this.operations++;
    let preview;
    try {
      if (request.suite && this.options.verifyBundledPlugins) {
        await this.options.verifyBundledPlugins([pluginId]);
        current();
      }
      this.checkStorage([pluginId]);
      preview = previewSchema.parse(
        await this.plugin(pluginId).preview(structuredClone(request), scope),
      );
    } finally {
      this.operations--;
    }
    current();
    if (
      preview.pluginId !== pluginId ||
      preview.requestId !== request.requestId ||
      preview.chainId !== request.chainId
    )
      throw new Error("预览不属于本次请求");
    // Enforce live capabilities only at confirmation. Archives use their frozen plan.
    validateGroupPlan(
      request,
      preview,
      chain?.caseTargets,
      chain?.supportsGroupVerification,
      chain?.supportsPlatformVerification === true,
      chain?.supportsItemVerification === true,
    );
    const key = pluginId + ":" + preview.id;
    if (this.issued.has(key)) {
      this.previews.delete(key);
      throw new Error("执行器重复使用预览编号，请重新预览");
    }
    this.issued.add(key);
    if (draft) draft.ticket.previewKey = key;
    this.previews.set(key, {
      ...structuredClone({ request, preview, context }),
      scope: confirmedScope(
        request,
        preview,
        !!chain?.targetQueue,
        chain?.caseTargets,
      ),
    });
    return context ? { ...preview, hostId: this.hostId } : preview;
  }
  async start(pluginId: string, previewId: string, raw?: unknown, owner?: SuiteRunner, continuation?: SuiteContinuation) {
    this.ready();
    const key = pluginId + ":" + previewId;
    const expected = this.previews.get(key);
    if (!expected) throw new Error("请先取得当前执行器的计划预览");
    const { request, preview, context, scope } = expected;
    if (request.suite && (owner !== this.suites || request.suite.followStepId !== continuation?.fromStepId))
      throw Error("集合步骤只能由整轮确认派发");
    if (!preview.canStart)
      throw new Error(preview.reason || "执行器未允许开始此计划");
    if (context || raw != null || preview.itemVerification) {
      const checked = confirmationSchema.safeParse(raw);
      if (!checked.success)
        throw new Error("缺少当前宿主的确认凭据，请重新预览");
      const confirmation = checked.data;
      if (
        !context ||
        confirmation.hostId !== this.hostId ||
        confirmation.chainId !== request.chainId ||
        confirmation.requestId !== request.requestId ||
        confirmation.draftId !== context.draftId ||
        confirmation.inputRev !== context.inputRev
      )
        throw new Error("确认与当前宿主、草稿或预览不一致");
    }
    const lane = context
      ? this.draftKey(pluginId, { ...context, chainId: request.chainId })
      : key;
    this.previews.delete(key);
    this.pendingStarts++;
    const work = this.dispatch({ request, preview, context }, scope, continuation);
    this.starting.set(lane, work);
    try {
      return await work;
    } finally {
      this.pendingStarts--;
      this.starting.delete(lane);
    }
  }

  private async dispatch(snapshot: StartSnapshot, scope?: ConfirmedScope, continuation?: SuiteContinuation) {
    const { preview, request } = snapshot;
    const ref = startRef(preview);
    const { pluginId, previewId } = ref;
    const plugin = this.plugin(pluginId);
    const descriptor = this.descriptors.find((p) => p.id === pluginId)!;
    const chain = this.chain(pluginId, ref.chainId);
    // Reserve the request before the first await, including when publication
    // fails and a different preview tries to reuse the number.
    const requestKey = pluginId + ":" + ref.requestId;
    if (this.attempted.has(requestKey))
      throw new Error("该请求已登记，请按原请求核对，不能重复启动");
    this.attempted.add(requestKey);
    // Even cancelling a Creator pin writes a receipt. Keep the host's
    // reservation, but check the installation before pinning that permit.
    const guarded = pluginId === "creator-build" && plugin.beginConfirmation && this.options.storage;
    if (!guarded) plugin.beginConfirmation?.({ ...ref });
    const source = this.sources.get(pluginId)!;
    let sourceFailure: string | undefined;
    try {
      if (!request.suite) await this.options.verifyBundledPlugins?.([pluginId]);
      await confirmSource(source.entry);
      this.checkStorage([pluginId]);
    } catch (error) {
      sourceFailure = "执行器来源无法确认，未派发：" + String(error);
    }
    if (guarded) {
      try {
        // A source error may have occurred before checkStorage ran.
        if (sourceFailure) guarded.data(this.options.dataDirectory, [pluginId]);
      } catch (error) {
        // No pin, publication or dispatch. Fence the matching draft in memory
        // before reporting a refusal. Never replace an existing start record.
        const context = snapshot.context;
        if (context && plugin.invalidateDraft) {
          await plugin.invalidateDraft({ ...context, chainId: ref.chainId });
          if (!(await this.ledger.read(ref)))
            this.cancellations.set(digest(ref), {
              plugin,
              rejection: {
                ...ref,
                status: "not-accepted",
                sealed: true,
                reason: String(error),
              },
            });
        }
        throw error;
      }
      plugin.beginConfirmation?.({ ...ref });
    }
    try {
      if (sourceFailure) throw new IntentWriteError(sourceFailure);
      await this.ledger.begin(
        snapshot,
        descriptor.version,
        source.entry,
        this.options.outputDirectory,
        !!chain?.supportsReportState,
        source,
      );
    } catch (error) {
      if (!plugin.cancelConfirmation) throw error;
      const key = digest(ref);
      // A duplicate intent belongs to the original writer. Never give its
      // cancellation a fallback route, even if the ledger later disappears.
      const failed = error instanceof IntentWriteError;
      let reply;
      try {
        reply = await plugin.cancelConfirmation({ ...ref });
      } catch (cancelError) {
        if (failed) this.cancellations.set(key, { plugin });
        throw new Error(
          String(error) + "；原确认引用释放待核对：" + String(cancelError),
        );
      }
      if (failed) {
        try {
          const result = parseStartResolution(ref, reply);
          if (result.status === "not-accepted")
            this.cancellations.set(key, {
              plugin,
              rejection: sourceFailure
                ? { ...result, reason: sourceFailure }
                : result,
            });
          else if (result.status === "unknown")
            this.cancellations.set(key, { plugin });
        } catch {
          // An inconsistent reply cannot establish a recovery route.
        }
      }
      throw error;
    }
    this.unsettled.add(digest(ref));
    const task = this.verify(
      taskSchema.parse(await plugin.start(previewId, continuation)),
      pluginId,
    );
    if (
      task.requestId !== request.requestId ||
      task.chainId !== request.chainId ||
      task.pluginVersion !== descriptor.version ||
      task.collectionId !== request.collection.id ||
      digest(task.requestedTarget) !== digest(request.target)
    )
      throw new Error("启动结果与本次预览身份或目标不一致");
    const key = pluginId + ":" + task.id;
    if (
      this.startedRequests.has(key) ||
      (await this.imported({ pluginId, taskId: task.id }))
    )
      throw new Error("任务编号与已有记录冲突，不能取得控制权");
    const result = parseStartResolution(
      ref,
      {
        ...ref,
        status: "accepted",
        taskId: task.id,
        ...(task.targetUses && { targetUses: task.targetUses }),
      },
      this.targetIds(snapshot),
    );
    this.unlinked.set(digest(ref), result);
    let existing;
    try {
      existing = await this.ledger.origin({ pluginId, taskId: task.id });
    } catch (error) {
      // The executor has already acknowledged the task. Preserve its identity
      // for reconciliation without granting control over an ambiguous ID.
      task.errors.push("任务已受理，正式来源待核对：" + String(error));
      return task;
    }
    if (
      existing &&
      (!isDeepStrictEqual(startRefSchema.parse(existing), ref) ||
        existing.requestDigest !== digest(request) ||
        existing.previewDigest !== digest(preview))
    )
      throw new Error("任务编号与原启动确认冲突，不能取得控制权");
    this.startedRequests.set(key, task.requestId);
    this.active.set(key, {
      ...snapshot,
      admittedUses: structuredClone(task.targetUses),
    });
    if (scope) {
      const receipt: ScopeReceipt = {
        ...ref,
        taskId: task.id,
        pluginVersion: task.pluginVersion,
        collectionId: task.collectionId,
        scope,
      };
      this.receipts.set(key, receipt);
      try {
        this.options.storage?.data(this.options.dataDirectory, [pluginId]);
        await atomicWrite(
          this.receiptPath({ pluginId, taskId: task.id }),
          json(receipt),
        );
      } catch (e) {
        task.errors.push("已发起本轮任务，确认范围凭据保存失败：" + String(e));
      }
    }
    try {
      await this.ledger.settle(result);
      this.unlinked.delete(digest(ref));
      this.unsettled.delete(digest(ref));
    } catch (e) {
      task.errors.push(
        "已发起本轮任务，启动关联保存失败，请按原请求核对：" + String(e),
      );
    }
    return this.reconcile(task);
  }
  private targetIds({ request, preview, context }: StartSnapshot) {
    const chain = this.chain(preview.pluginId, request.chainId);
    const descriptor = chain?.caseTargets ?? chain?.targetQueue;
    return descriptor && Object.hasOwn(request.target, descriptor.itemsKey)
      ? caseTargetIds(request.target, descriptor)
      : context?.origin?.targets?.map((t) => t.targetItemId);
  }
  listPendingStarts() {
    return this.ledger.pending();
  }
  confirmedStart(input: unknown) {
    return this.ledger.confirmed(startRefSchema.parse(input));
  }
  private async imported(ref: TaskRef) {
    try {
      await stat(join(this.directory(ref), ".qa-import.json"));
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw e;
    }
  }
  async resolveStart(input: unknown): Promise<StartResolution> {
    const ref = startRefSchema.parse(input);
    const { pluginId, chainId, requestId, previewId } = ref;
    try {
      const cancellation = this.cancellations.get(digest(ref));
      const saved = await this.ledger.read(ref).catch((error) => {
        // A file occupying the ledger directory prevents both publication
        // and lookup. Never suppress a corrupt or conflicting ledger entry.
        if (cancellation && error.code === "ENOTDIR") return;
        throw error;
      });
      if (
        !saved &&
        cancellation &&
        cancellation.plugin === this.plugin(pluginId)
      ) {
        const { plugin } = cancellation;
        if (cancellation.rejection) return { ...cancellation.rejection };
        if (
          this.chain(pluginId, chainId)?.supportsResolveStart &&
          plugin.resolveStart
        ) {
          const result = parseStartResolution(
            ref,
            await plugin.resolveStart(requestId, previewId),
          );
          // A task reported for an unpublished intent is a conflict. A
          // later refusal cannot safely override that observation.
          if (result.status === "accepted")
            this.cancellations.delete(digest(ref));
          if (result.status === "not-accepted") {
            cancellation.rejection = result;
            return { ...result };
          }
        }
        return unknownStart(ref, "原确认取消结果待核对");
      }
      if (!saved)
        return unknownStart(ref, "未找到本地启动意图，不能推断未受理");
      if (saved.resolution.status !== "unknown") {
        if (
          saved.resolution.status === "accepted" &&
          (await this.imported(saved.resolution))
        )
          return unknownStart(ref, "导入记录不能替代原任务");
        this.unsettled.delete(digest(ref));
        return saved.resolution;
      }
      const descriptor = this.descriptors.find((p) => p.id === pluginId);
      const current = this.sources.get(pluginId);
      if (
        !saved.snapshot ||
        saved.pluginVersion !== descriptor?.version ||
        saved.entry !== current?.entry ||
        (saved.pluginSource &&
          saved.pluginSource.codeDigest !== current.codeDigest) ||
        (saved.pluginSource?.workbenchBuild !== undefined &&
          saved.pluginSource.workbenchBuild !== current.workbenchBuild) ||
        !samePath(saved.output, this.options.outputDirectory)
      )
        return unknownStart(ref, "原执行器或输出位置已变化，请核对原记录");
      await this.options.verifyBundledPlugins?.([pluginId]);
      this.checkStorage([pluginId]);
      const plugin = this.plugin(pluginId);
      const route = this.chain(pluginId, chainId);
      let result: StartResolution;
      const original = this.unlinked.get(digest(ref));
      if (original) result = original;
      else if (route?.supportsResolveStart && plugin.resolveStart) {
        result = parseStartResolution(
          ref,
          await plugin.resolveStart(requestId, previewId),
          this.targetIds(saved.snapshot),
        );
      } else {
        // v1 may only have an attached immutable request. Never use an
        // archive discovered by scanning or a matching task number alone.
        const rows = (await plugin.list())
          .map((t) => taskSchema.parse(t))
          .filter(
            (t) =>
              t.pluginId === pluginId &&
              t.chainId === chainId &&
              t.requestId === requestId,
          );
        if (rows.length !== 1) return unknownStart(ref, "未唯一匹配原任务");
        const taskId = rows[0].id;
        if (await this.imported({ pluginId, taskId }))
          return unknownStart(ref, "导入记录不能作为受理凭据");
        const { record } = taskDetailSchema.parse(await plugin.detail(taskId));
        if (
          !record ||
          record.task.id !== taskId ||
          !matchesRecord(record, saved)
        )
          return unknownStart(ref, "缺少与原请求匹配的执行器归档");
        result = { ...ref, status: "accepted", taskId };
      }
      if (result.status === "accepted" && (await this.imported(result)))
        return unknownStart(ref, "原任务号与导入记录冲突");
      await this.ledger.settle(result);
      if (result.status !== "unknown") {
        this.unlinked.delete(digest(ref));
        this.unsettled.delete(digest(ref));
      }
      return result;
    } catch (error) {
      return unknownStart(ref, "受理核对失败：" + String(error));
    }
  }
  private async readBackendTasks() {
    const tasks: AutomationTask[] = [];
    const errors: string[] = [];
    for (const [pluginId, plugin] of this.plugins) {
      try {
        for (const raw of await plugin.list())
          tasks.push(this.verify(taskSchema.parse(raw), pluginId));
      } catch (e) {
        errors.push(pluginId + "：" + String(e));
      }
    }
    return { tasks, errors };
  }
  async assertCanChangeSettings() {
    const { tasks, errors } = await this.readBackendTasks();
    if (errors.length)
      throw new Error(
        "无法确认执行器的任务状态，未修改设置：" + errors.join("；"),
      );
    if (
      this.suites.busy ||
      this.pendingStarts ||
      this.operations ||
      this.unsettled.size ||
      tasks.some(
        (task) =>
          this.owns(task) &&
          ["preparing", "running", "stopping"].includes(task.lifecycle),
      )
    )
      throw new Error("请等待执行任务收尾后再修改设置");
    for (const [key, request] of this.active) {
      const task = tasks.find(
        (t) => t.pluginId + ":" + t.id === key && this.owns(t),
      );
      if (!task) throw new Error("无法确认执行器的任务状态，未修改设置");
      if (
        task.lifecycle === "unknown" ||
        this.chain(task.pluginId, request.preview.chainId)?.supportsReportState
      ) {
        const detail = await this.detail({
          pluginId: task.pluginId,
          taskId: task.id,
        });
        if (!detail.host?.archiveVerified)
          throw new Error("请等待执行任务收尾后再修改设置");
      }
    }
  }
  // After a restart there need not be a live task in this host. Check the
  // proposed environment against every outstanding original confirmation
  // before publishing preferences. Never attempt to settle or dispatch here.
  private async checkRecoverySources(
    refs: StartRef[],
    createTarget?: () => Promise<PluginHost>,
  ) {
    if (!refs.length) return;
    const blocked = new Error(
      "有任务尚未收尾，请恢复原执行器和输出位置，核对原请求后再切换，不要重新发起",
    );
    if (!createTarget) throw blocked;
    const target = await createTarget();
    const { outputDirectory, nodePath, workbenchBuild, verifyBundledPlugins } =
      target.options;
    // A manual picker retains Node. Only a verified bundle can restore its own.
    if (nodePath !== this.options.nodePath && !verifyBundledPlugins)
      throw blocked;
    const expectedSources = new Map<string, PluginSource>();
    const pending = [];
    for (const ref of refs) {
      const saved = await this.ledger.read(ref);
      const source = saved?.pluginSource;
      if (
        !saved?.snapshot ||
        !source ||
        source.entry !== saved.entry ||
        !samePath(saved.output, outputDirectory) ||
        (source.workbenchBuild !== undefined &&
          source.workbenchBuild !== workbenchBuild)
      )
        throw blocked;
      const previous = expectedSources.get(ref.pluginId);
      if (previous && !isDeepStrictEqual(previous, source)) throw blocked;
      expectedSources.set(ref.pluginId, source);
      pending.push({ ref, pluginVersion: saved.pluginVersion });
    }
    // Check only pinned plugins. Their actual descriptors also cover shared
    // dependencies that aren't part of the entry directory's fingerprint.
    try {
      const { plugins } = await target.load({
        pluginIds: [...expectedSources.keys()],
        expectedSources,
      });
      for (const { ref, pluginVersion } of pending) {
        const plugin = plugins.find((p) => p.id === ref.pluginId);
        if (
          plugin?.version !== pluginVersion ||
          !plugin.chains.some((chain) => chain.id === ref.chainId)
        )
          throw blocked;
      }
    } finally {
      await target.shutdown();
    }
  }
  async changeSettings<T>(
    apply: () => Promise<T>,
    timing: "reload" | "restart" = "reload",
    createTarget?: () => Promise<PluginHost>,
  ) {
    this.ready();
    this.closing = true;
    try {
      // Freeze admission before scanning. A failed first write can leave
      // the only cancellation receipt in memory.
      if (timing === "restart") {
        if (
          this.suites.busy ||
          this.pendingStarts ||
          this.operations ||
          this.active.size ||
          [...this.cancellations.values()].some((entry) => !entry.rejection)
        )
          throw Error("有任务尚未收尾，请先核对原请求，不要重新发起");
      }
      const refs = await this.listPendingStarts();
      if (timing === "restart") await this.suites.assertCanRestart();
      await this.assertCanChangeSettings();
      await this.checkRecoverySources(refs, createTarget);
      const next = await apply();
      if (timing === "reload") await this.shutdown();
      else this.closing = false;
      return next;
    } catch (error) {
      this.closing = false;
      throw error;
    }
  }
  async list(source?: "archive") {
    const tasks = new Map<string, AutomationTask>();
    const errors = [...this.errors];
    async function historyEntries(directory: string) {
      try {
        return await readdir(directory, { withFileTypes: true });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT")
          errors.push("历史目录无法读取：" + directory + "：" + String(e));
        return [];
      }
    }
    const outputRoots = [
      ...new Map(
        [
          this.options.outputDirectory,
          ...(this.options.outputDirectories || []),
        ].map((dir) => [normalizePathKey(dir), dir]),
      ).values(),
    ];
    for (const outputRoot of outputRoots) {
      const dirs = await historyEntries(outputRoot);
      for (const dir of dirs.filter((e) => e.isDirectory())) {
        const runs = await historyEntries(join(outputRoot, dir.name));
        for (const run of runs.filter((e) => e.isDirectory())) {
          try {
            const task = await this.archivedTask(
              join(outputRoot, dir.name, run.name),
            );
            this.verify(task, dir.name, run.name);
            const key = task.pluginId + ":" + task.id,
              directory = join(outputRoot, dir.name, run.name);
            if (
              this.directories.has(key) &&
              !samePath(this.directories.get(key), directory)
            )
              throw new Error("多个输出目录包含同一轮任务：" + key);
            this.directories.set(key, directory);
            tasks.set(
              key,
              this.observed(
                task,
                this.finishedSummaries.has(directory) || hasFinalReport(task),
              ),
            );
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== "ENOENT")
              errors.push(`${dir.name}/${run.name}：${String(e)}`);
          }
        }
      }
    }
    const result = () => ({
      tasks: [...tasks.values()].sort((a, b) =>
        b.startedAt.localeCompare(a.startedAt),
      ),
      errors,
    });
    if (source === "archive") return result();
    const backend = await this.readBackendTasks();
    for (const task of backend.tasks) {
      const key = task.pluginId + ":" + task.id,
        archived = tasks.get(key);
      if (
        archived &&
        archived.requestId === task.requestId &&
        this.finishedSummaries.has(this.directories.get(key)!)
      )
        continue;
      let summary = await this.reconcile(task);
      if (
        task.lifecycle === "finished" &&
        summary.phase.id !== "incomplete-results" &&
        (this.receipts.has(key) ||
          task.groups !== undefined ||
          this.attachedPlans.get(key) === task.requestId)
      ) {
        // No finished record on disk: the plugin may be the only source of
        // a differently truncated attached export. Never recurse via detail().
        try {
          const detail = await this.readPluginDetail(
            { pluginId: task.pluginId, taskId: task.id },
            this.plugin(task.pluginId),
          );
          if (
            detail.task.requestId !== task.requestId ||
            detail.task.chainId !== task.chainId ||
            detail.task.collectionId !== task.collectionId ||
            detail.task.pluginVersion !== task.pluginVersion
          )
            throw new Error("详情与列表中的任务身份不一致");
          if (detail.task.phase.id === "incomplete-results")
            summary = {
              ...summary,
              phase: detail.task.phase,
              outcome:
                summary.outcome === "passed" ? "unknown" : summary.outcome,
              errors: [...new Set([...summary.errors, ...detail.task.errors])],
            };
        } catch (e) {
          summary = accountResults(
            summary,
            undefined,
            "随附详情无法核对：" + String(e),
          );
        }
      }
      tasks.set(key, this.observed(summary));
    }
    errors.push(...backend.errors);
    return result();
  }
  async detail(ref: TaskRef): Promise<HostTaskDetail> {
    ref = taskRefSchema.parse(ref);
    const key = ref.pluginId + ":" + ref.taskId;
    if (!this.directories.has(key) && !this.startedRequests.has(key))
      await this.list("archive");
    const directory = this.directory(ref);
    const imported = await this.imported(ref);
    const issues: string[] = [];
    let origin;
    try {
      if (!imported) origin = await this.ledger.origin(ref);
    } catch (e) {
      issues.push("正式来源无法读取：" + String(e));
    }
    let record: AutomationRecord | undefined;
    try {
      const parsed = recordSchema.parse(
        await readJson(join(directory, "record.json")),
      );
      this.verify(parsed.task, ref.pluginId, ref.taskId);
      record = parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        issues.push("归档读取失败：" + String(error));
    }
    const active = this.active.get(key);
    const explicit =
      origin?.explicitReport ||
      (active &&
        this.chain(ref.pluginId, active.request.chainId)?.supportsReportState);
    const final =
      record &&
      (record.reportState === "final" ||
        (!record.reportState && !explicit && hasFinalReport(record.task)));
    const plugin = this.plugins.get(ref.pluginId);
    let detail: TaskDetail;
    let live = false;
    if (record && (final || imported || !this.owns(record.task))) {
      detail = {
        task: this.observed(
          await this.reconcile(record.task, record, directory),
          !!final,
        ),
        record,
        logs: record.logs,
        ...(record.reportState && {
          reportState: record.reportState,
          archive: { status: final ? "saved" : "unknown" },
        }),
      };
    } else if (plugin && active && !imported) {
      detail = await this.readPluginDetail(ref, plugin, issues.join("；"));
      live = this.owns(detail.task);
    } else {
      try {
        const task = this.verify(
          taskSchema.parse(await readJson(join(directory, "task.json"))),
          ref.pluginId,
          ref.taskId,
        );
        task.errors.push(...issues);
        detail = {
          task: this.observed(await this.reconcile(task, undefined, directory)),
          logs: "",
        };
        try {
          const failure = z
            .object({
              taskId: z.string(),
              requestId: z.string(),
              reason: z.string().min(1),
            })
            .parse(await readJson(join(directory, "archive-failure.json")));
          if (
            failure.taskId !== task.id ||
            failure.requestId !== task.requestId
          )
            throw new Error("归档错误凭据归属不符");
          detail.archive = { status: "failed", reason: failure.reason };
          detail.reportState = "final";
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT")
            issues.push(String(e));
        }
      } catch (e) {
        if (
          (e as NodeJS.ErrnoException).code !== "ENOENT" ||
          !plugin ||
          imported
        )
          throw e;
        detail = await this.readPluginDetail(ref, plugin, issues.join("；"));
      }
    }
    const task = detail.task;
    if (
      active &&
      (task.requestId !== active.request.requestId ||
        task.chainId !== active.request.chainId ||
        task.collectionId !== active.request.collection.id ||
        digest(task.requestedTarget) !== digest(active.request.target) ||
        task.pluginVersion !==
          this.descriptors.find((p) => p.id === ref.pluginId)?.version)
    )
      issues.push("任务与当前宿主持有的启动请求不一致");
    if (
      origin &&
      (task.requestId !== origin.requestId ||
        task.chainId !== origin.chainId ||
        task.pluginVersion !== origin.pluginVersion ||
        (detail.record && !matchesRecord(detail.record, origin)))
    )
      issues.push("任务或随附归档与正式来源不一致");
    if (task.phase.id === "incomplete-results") issues.push(task.phase.label);
    if (explicit && record && !record.reportState && !live)
      issues.push("缺少可核验的终报标记");
    if (detail.archive?.status === "saved" && !final) {
      detail.archive = { status: "unknown", reason: "尚未从任务目录核实终报" };
    }
    if (active && !imported && !issues.length && (live || final)) {
      try {
        this.sessions.observe(
          task,
          this.targetIds(active),
          active.admittedUses,
        );
      } catch (error) {
        issues.push("现场使用关系未核实：" + String(error));
      }
    }
    const archiveVerified = Boolean(final && !imported && !issues.length);
    if (archiveVerified && origin && record) {
      let compact = this.options.compactOnRead !== false;
      if (compact && this.options.storage) {
        try {
          this.options.storage.data(this.options.dataDirectory, [ref.pluginId]);
        } catch {
          // An unsafe cache destination does not invalidate the original record.
          compact = false;
        }
      }
      try {
        origin = await this.ledger.finish(origin, record, compact);
      } catch (e) {
        issues.push("确认缓存收尾失败：" + String(e));
      }
    }
    const canControl =
      live &&
      !this.closing &&
      !issues.length &&
      !imported &&
      ["preparing", "running", "stopping"].includes(task.lifecycle) &&
      detail.reportState !== "final";
    if (!canControl) delete detail.actions;
    if (archiveVerified && !issues.length) {
      this.active.delete(key);
      this.startedRequests.delete(key);
    }
    const host: NonNullable<HostTaskDetail["host"]> = {
      hostId: this.hostId,
      observedAt: new Date().toISOString(),
      source: imported
        ? "import"
        : final
          ? "archive"
          : live
            ? "live"
            : "last-known",
      archiveVerified,
      archiveReadable: !!record,
      canControl,
      issues,
      ...(origin && !issues.length && { origin }),
    };
    return { ...detail, host };
  }
  private async readPluginDetail(
    ref: TaskRef,
    plugin: AutomationPlugin,
    archiveError = "",
  ): Promise<TaskDetail> {
    const detail = taskDetailSchema.parse(await plugin.detail(ref.taskId));
    const task = this.verify(
      taskSchema.parse(detail.task),
      ref.pluginId,
      ref.taskId,
    );
    if (archiveError) task.errors.push(archiveError);
    let record: AutomationRecord | undefined;
    if (detail.record) {
      record = recordSchema.parse(detail.record);
      this.verify(record.task, ref.pluginId, ref.taskId);
      if (
        task.lifecycle === "finished" &&
        (record.preview.expectedItems ||
          record.request.collection.groups ||
          confirmedScope(
            record.request,
            record.preview,
            !!task.targetQueue,
            record.task.caseTargets,
          ))
      )
        this.attachedPlans.set(ref.pluginId + ":" + ref.taskId, task.requestId);
    }
    const actions =
      this.owns(task) && !hasFinalReport(task) && plugin.taskAction
        ? taskActionSchema.array().parse(detail.actions ?? [])
        : [];
    return {
      task: this.observed(await this.reconcile(task, record)),
      record,
      logs: detail.logs,
      ...(detail.reportState && { reportState: detail.reportState }),
      ...(detail.archive && { archive: detail.archive }),
      actions,
    };
  }
  private async controllable(ref: TaskRef, raw?: unknown, owner?: SuiteRunner) {
    this.ready();
    const key = ref.pluginId + ":" + ref.taskId;
    const snapshot = this.active.get(key);
    if (!snapshot || !this.startedRequests.has(key))
      throw new Error("当前宿主未持有这轮任务，不能停止或操作");
    if (raw != null || snapshot.context) {
      const checked = controlContextSchema.safeParse(raw);
      if (!checked.success)
        throw new Error("缺少本轮任务的控制凭据，请返回任务页重新核对");
      const control = checked.data;
      if (
        control.hostId !== this.hostId ||
        control.requestId !== snapshot.request.requestId
      )
        throw new Error("操作使用了已失效的任务身份");
    }
    const detail = await this.detail(ref);
    // Shutdown may have started during detail(). The same suite stop must
    // still pass the live check here and the original permit check below.
    if (!this.exiting || owner !== this.suites || !snapshot.request.suite)
      this.ready();
    if (!detail.host?.canControl)
      throw new Error("当前执行状态未核实或已结束，不能操作");
    return detail;
  }
  async taskAction(ref: TaskRef, input: unknown, control?: unknown) {
    ref = taskRefSchema.parse(ref);
    const request = taskActionRequestSchema.parse(input);
    const detail = await this.controllable(ref, control);
    const plugin = this.plugin(ref.pluginId);
    if (
      !plugin.taskAction ||
      !detail.actions?.some(
        (a) => a.id === request.actionId && a.targetId === request.targetId,
      )
    )
      throw new Error("当前任务未开放该项操作");
    this.sessions.track(
      ref.pluginId,
      detail.task.chainId,
      detail.task.requestId,
      request.requestId,
      { ref, request },
    );
    this.operations++;
    try {
      await plugin.taskAction(ref.taskId, request);
    } finally {
      this.operations--;
    }
  }
  async stop(ref: TaskRef, control?: unknown, owner?: SuiteRunner) {
    ref = taskRefSchema.parse(ref);
    const key = ref.pluginId + ":" + ref.taskId;
    const active = this.active.get(key);
    if (active?.request.suite && owner !== this.suites)
      throw Error("请通过整轮入口停止任务");
    if (!this.exiting || !active?.request.suite)
      await this.controllable(ref, control, owner);
    if (active?.request.suite) {
      const permit = controlContextSchema.parse(control);
      if (
        this.active.get(key) !== active ||
        permit.hostId !== this.hostId ||
        permit.requestId !== active.request.requestId ||
        this.startedRequests.get(key) !== permit.requestId
      )
        throw Error("整轮停止凭据与当前任务不一致");
    }
    this.operations++;
    try {
      await this.plugin(ref.pluginId).stop(ref.taskId);
    } finally {
      this.operations--;
    }
  }
  async importRecord(input: unknown) {
    this.ready();
    const record = recordSchema.parse(input);
    const existing = await this.list();
    const ref = { pluginId: record.task.pluginId, taskId: record.task.id },
      directory = this.directory(ref);
    if (
      existing.tasks.some(
        (task) => task.pluginId === ref.pluginId && task.id === ref.taskId,
      )
    )
      throw new Error("已有同编号任务，未替换原记录");
    this.options.storage?.output(dirname(dirname(directory)), [ref.pluginId]);
    await mkdir(dirname(directory), { recursive: true });
    try {
      // Reserve a new run directory; even an incomplete existing archive is owned elsewhere.
      await mkdir(directory);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST")
        throw new Error("已有同编号任务目录，未替换原记录");
      throw e;
    }
    await atomicWrite(join(directory, ".qa-import.json"), json(ref));
    await atomicWrite(join(directory, "record.json"), json(record));
    await atomicWrite(join(directory, "task.json"), json(record.task));
  }
  async artifact(ref: TaskRef, artifactId: string) {
    const detail = await this.detail(ref);
    const artifact = detail.record?.artifacts.find((a) => a.id === artifactId);
    if (!artifact?.path) throw new Error(artifact?.error || "本轮没有该文件");
    return (await this.readArtifact(this.directory(ref), artifact.path)).toString("utf8");
  }
  async verifySuiteFile(ref: TaskRef, file: string, sha256: string) {
    const bytes = await this.readArtifact(this.directory(ref), file);
    if (!bytes.length || createHash("sha256").update(bytes).digest("hex") !== sha256)
      throw Error("必要证据为空或摘要不符：" + file);
    return bytes;
  }
  private async readArtifact(directory: string, file: string) {
    const root = await realpath(directory),
      path = await realpath(resolve(root, file)),
      rel = relative(root, path);
    if (!rel || rel.startsWith("..") || isAbsolute(rel))
      throw new Error("文件不在本轮归档目录内");
    if ((await stat(path)).size > 32 * 1024 * 1024)
      throw new Error("文件过大，请从本轮目录查看");
    return readFile(path);
  }
  runDirectory(ref: TaskRef) {
    return this.directory(ref);
  }
  async shutdown() {
    this.exiting = true;
    await this.suites.shutdown();
    this.closing = true;
    await Promise.allSettled(this.starting.values());
    await Promise.all([...this.plugins.values()].map((p) => p.shutdown()));
  }
}
