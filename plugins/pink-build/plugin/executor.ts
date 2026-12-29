import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, stat } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import type { SuiteContinuation } from "@qa/automation-contracts";
import { atomicWrite, hash, json, readJson, Serial } from "./internal/files.js";
import { verifyNodeRuntime } from "./internal/nodeRuntime.js";
import { distinctDirectories } from "./internal/directories.js";
import {
  ProgressLines,
  readAutomationResult,
  automationTargetSchema,
} from "./internal/automation.js";

import { executorIdentitySchema, nativeContract, type ExecutorIdentity } from "./nativeContract.js";
import {
  executionRequestSchema,
  type ExecutionDetail,
  type ExecutionPreview,
  type ExecutionState,
} from "./internal/execution.js";

const preflightCaseSchema = z.object({
  caseId: z.string(),
  title: z.string().optional(),
  group: z.string().optional(),
  platform: z.string().optional(),
  target: automationTargetSchema.optional(),
  status: z.enum(["ready", "blocked", "not-applicable"]),
  gaps: z.array(z.object({ kind: z.string(), reason: z.string() })),
  sourceCaseIds: z.array(z.string()).optional(),
});
const planSchema = z.object({
  kind: z.literal("pink-configuration-steps-launch-plan"),
  schemaVersion: z.literal(1),
  executor: executorIdentitySchema.optional(),
  integrity: z.object({ algorithm: z.literal("sha256"), sha256: z.string() }),
  startup: z.object({ pink: z.string(), project: z.string(), version: z.string().nullish(),
    productSha256: z.string(), port: z.number() }),
  steps: z.object({
    sourceSha256: z.string(),
    inputs: z.object({
      projectPackageSha256: z.string().optional(),
      materialsSha256: z.string().optional(),
      files: z.array(z.object({ reference: z.string(), sha256: z.string().nullable() })),
    }).optional(),
    execution: z.object({ willSubmit: z.boolean() }).optional(),
    preflight: z.array(preflightCaseSchema).optional(),
    catalog: z
      .object({
        cases: z.array(preflightCaseSchema),
      })
      .optional(),
    cases: z.array(
      z.object({
        caseId: z.string(),
        title: z.string().optional(),
        group: z.string().optional(),
        platform: z.string().optional(),
        target: automationTargetSchema.optional(),
        precondition: preflightCaseSchema
          .pick({ status: true, gaps: true })
          .extend({ status: z.enum(["blocked", "not-applicable"]) })
          .optional(),
        steps: z.array(z.object({ op: z.string() })),
        finally: z.array(z.object({ op: z.string() })).optional(),
      }),
    ),
  }),
});
const currentPlanSchema = planSchema.extend({
  executor: executorIdentitySchema,
});
type Prepared = {
  preview: ExecutionPreview;
  suite: boolean;
  args: string[];
  cli: string;
  node: string;
  files: Record<string, string>;
  cwd: string;
  executor: ExecutorIdentity;
};

// Backend-owned native process protocol. The public plugin adapter exposes only
// the versioned task/record contract to the workbench.
export class PinkBuildExecutor {
  private prepared = new Map<string, Prepared>();
  private children = new Map<string, ChildProcess>();
  private states = new Map<string, ExecutionState>();
  private writes = new Serial();
  private starting = false;
  private closing = false;
  private directories = new Map<string, string>();
  constructor(
    readonly root: string,
    private moduleRoot: () => string,
    private options: {
      outputRoot?: () => string;
      historyRoots?: () => string[];
      nodePath?: () => string;
      onState?: (state: ExecutionState) => Promise<void>;
    } = {},
  ) {}
  private directory(id: string) {
    if (!/^[\da-f-]{36}$/.test(id)) throw new Error("执行记录标识无效");
    return this.directories.get(id) || resolve(this.root, id);
  }
  private async persist(state: ExecutionState) {
    const snapshot = structuredClone(state);
    await this.writes.run(() =>
      atomicWrite(join(this.directory(state.id), "session.json"), json(snapshot)),
    );
    if (snapshot.status !== "starting") await this.options.onState?.(snapshot);
  }
  private process(node: string, cli: string, args: string[], cwd: string, ipc = false) {
    const env = { ...process.env };
    delete env.PINK_BUILD_STEPS_WORKER;
    return spawn(node, [cli, ...args], {
      cwd,
      shell: false,
      windowsHide: true,
      env,
      stdio: ipc ? ["ignore", "pipe", "pipe", "ipc"] : ["ignore", "pipe", "pipe"],
    });
  }
  private async inspectPlan(node: string, cli: string, args: string[], cwd: string) {
    await new Promise<void>((resolve, reject) => {
      const child = this.process(node, cli, args, cwd);
      let output = "";
      child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
        output = (output + chunk).slice(-24000);
      });
      child.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
        output = (output + chunk).slice(-24000);
      });
      child.once("error", reject);
      child.once("close", (code) =>
        code === 0 ? resolve() : reject(new Error("计划预览或复核失败：" + output)),
      );
    });
  }
  async preview(value: unknown): Promise<ExecutionPreview> {
    const request = executionRequestSchema.parse(value);
    if (request.moduleId !== "pink-build") throw new Error("该模块尚未接入真实执行器");
    if (!isAbsolute(request.executable) || !isAbsolute(request.projectPath))
      throw new Error("真实执行需要编辑器和工程的完整本机路径");
    const node = this.options.nodePath?.() || process.env.QA_AUTOMATION_NODE || "node";
    const cwd = this.moduleRoot();
    const contract = await nativeContract(cwd);
    const input = request.document;
    const caseIds = request.caseIds;
    const format = contract.identifyNativeDocument(input);
    if (format.format !== "steps") throw new Error("字段集合必须先装配为执行步骤");
    const document = contract.validateNativeDocument(input).document;
    if (format.format === "steps") {
      const nativeIds = (document.cases as { caseId: string }[]).map((item) => item.caseId);
      if (JSON.stringify(caseIds) !== JSON.stringify(nativeIds))
        throw new Error("步骤文件按完整链路顺序执行，不支持部分筛选；请重新确认范围。");
    }
    const outputRoot = this.options.outputRoot?.() || this.root;
    await verifyNodeRuntime(node);
    const id = randomUUID(),
      directory = resolve(outputRoot, id);
    this.directories.set(id, directory);
    await mkdir(directory, { recursive: true });
    const source = join(directory, "cases.json"),
      planPath = join(directory, "preview.json");
    await atomicWrite(source, json(document));
    const cli = join(cwd, "dist/executor/configuration-steps-cli.js");
    await stat(cli);
    const args = [
      "--input",
      source,
      "--pink",
      request.executable,
      "--project",
      request.projectPath,
      "--results",
      join(directory, "results"),
    ];
    if (request.materialsPath) args.push("--materials", request.materialsPath);
    if (request.port !== undefined) args.push("--port", String(request.port));
    if (request.suite) args.push("--suite-step", JSON.stringify({ ...request.suite, taskId: id }));
    await this.inspectPlan(node, cli, [...args, "--preview", "--output", planPath], cwd);
    const bytes = await readFile(planPath),
      plan = currentPlanSchema.parse(JSON.parse(bytes.toString("utf8")));
    await contract.verifyExecutorIdentity(plan.executor);
    // Compare the sealed installation metadata. The worker rechecks this plan before connecting.
    const expectedVersion = request.version.trim();
    if (request.port !== undefined && request.port !== plan.startup.port)
      throw Error("预览端口与本次目标不一致");
    if (expectedVersion && plan.startup.version !== expectedVersion)
      throw new Error(
        `PinK 预期版本为 ${expectedVersion}，安装版本${plan.startup.version ? "为 " + plan.startup.version : "无法确认"}。请核对目标安装后重新预览。`,
      );
    const building = request.executionMode === "build";
    const preflight = plan.steps.preflight;
    if (!preflight) throw new Error("执行计划缺少完整预检清单");
    const requested = new Set(caseIds);
    const expectedOrder = JSON.stringify(caseIds);
    if (
      requested.size !== caseIds.length ||
      JSON.stringify(preflight.map((item) => item.caseId)) !== expectedOrder
    )
      throw new Error("预检清单与本轮完整选择或顺序不一致，未允许执行。");
    const plannedIds = plan.steps.cases.map((item) => item.caseId);
    if (
      new Set(plannedIds).size !== plannedIds.length ||
      plannedIds.some((id) => !requested.has(id)) ||
      (format.format === "steps" && JSON.stringify(plannedIds) !== expectedOrder)
    )
      throw new Error("步骤计划与本轮完整选择或顺序不一致，未允许执行。");
    const readyIds = new Set(
      preflight.filter((item) => item.status === "ready").map((item) => item.caseId),
    );
    const runnableCases = plan.steps.cases.filter((item) => readyIds.has(item.caseId));
    if (runnableCases.length !== readyIds.size)
      throw new Error("预检标记为可执行的用例缺少完整步骤，未允许执行。");
    const operations = runnableCases.flatMap((item) => [...item.steps, ...(item.finally || [])]);
    const reportOnly =
      preflight.length > 0 &&
      preflight.every((item) => item.status !== "ready") &&
      plan.steps.execution?.willSubmit === false;
    const canStart =
      reportOnly ||
      (runnableCases.length > 0 &&
        (building
          ? plan.steps.execution?.willSubmit === true &&
            operations.some((s) => s.op === "build.submit")
          : plan.steps.execution?.willSubmit === false &&
            !operations.some((s) => s.op.startsWith("build."))));
    const inputs = plan.steps.inputs;
    const preview: ExecutionPreview = {
      id,
      title: request.title,
      sourceId: request.sourceId,
      version: request.version,
      executable: plan.startup.pink,
      projectPath: plan.startup.project,
      planPath,
      planHash: plan.integrity.sha256,
      ...(request.suite && { materials: [
        { id: "product.json", sha256: plan.startup.productSha256 },
        { id: "cases.json", sha256: plan.steps.sourceSha256 },
        ...(inputs?.projectPackageSha256 ? [{ id: "package.json", sha256: inputs.projectPackageSha256 }] : []),
        ...(inputs?.materialsSha256 ? [{ id: "materials", sha256: inputs.materialsSha256 }] : []),
        ...(inputs?.files.flatMap(f => f.sha256 ? [{ id: "file:" + f.reference, sha256: f.sha256 }] : []) ?? []),
      ] }),
      canStart,
      ...(reportOnly ? { reportOnly: true } : {}),
      executionMode: request.executionMode,
      reason: reportOnly
        ? "所选用例均受阻或不适用；仅生成预检报告，不启动或连接编辑器，不提交构建。"
        : canStart
          ? building
            ? "执行器确认：将提交真实构建，等待任务结果，并按用例定义完成核验与收尾。"
            : "执行器确认：仅配置检查，不提交构建。"
          : building
            ? "所选范围没有可执行的构建提交，或计划未明确提交构建；请核对用例与受阻原因。"
            : "配置检查不能包含构建操作；请调整范围，或明确选择真实构建后重新预览。",
      cases: preflight.map((item) => ({
        ...item,
        operations: runnableCases
          .filter((entry) => entry.caseId === item.caseId)
          .flatMap((entry) => [...entry.steps, ...(entry.finally || [])])
          .map((step) => step.op),
      })),
    };
    const files = {
      [source]: hash(await readFile(source)),
      [planPath]: hash(bytes),
      [cli]: hash(await readFile(cli)),
    };
    this.prepared.set(id, {
      preview,
      suite: !!request.suite,
      args,
      cli,
      node,
      files,
      cwd,
      executor: structuredClone(plan.executor),
    });
    return preview;
  }
  discardPreview(id: string) {
    if (!this.prepared.delete(id)) return false;
    this.directories.delete(id);
    return true;
  }
  async start(
    id: string, continuation?: SuiteContinuation, accept?: () => Promise<void>,
    decline?: (reason: string) => Promise<void>,
  ): Promise<ExecutionState> {
    const prepared = this.prepared.get(id);
    if (!prepared?.preview.canStart) throw new Error("请先生成与本轮运行方式一致且允许执行的计划");
    if (this.closing || this.starting || this.children.size) {
      const reason = this.closing ? "工作台正在退出，未启动执行" : "已有真实执行正在运行或收尾，未启动新任务";
      this.discardPreview(id);
      await decline?.(reason);
      throw new Error(reason);
    }
    this.starting = true;
    this.prepared.delete(id);
    try {
      try {
        for (const [path, expected] of Object.entries(prepared.files))
          if (hash(await readFile(path)) !== expected)
            throw new Error("预览后用例、计划或执行入口已变化，请重新预览");
        const contract = await nativeContract(prepared.cwd);
        await contract.verifyExecutorIdentity(prepared.executor);
        // A known refusal before admission must not be confused with a lost
        // receipt after submission. The worker also rechecks before connecting.
        if (prepared.suite)
          await this.inspectPlan(prepared.node, prepared.cli,
            [...prepared.args, "--check-plan", "--expected-plan", prepared.preview.planPath], prepared.cwd);
      } catch (error) {
        await decline?.(String(error));
        throw error;
      }
      const state: ExecutionState = {
        id,
        preview: prepared.preview,
        status: "starting",
        startedAt: new Date().toISOString(),
      };
      await this.persist(state);
      this.states.set(id, state);
      try {
        await accept?.();
      } catch (error) {
        state.status = "error";
        state.finishedAt = new Date().toISOString();
        state.error = "受理回执写入失败，未启动构建进程：" + String(error);
        await this.persist(state);
        throw error;
      }
      if (this.closing) {
        state.status = "error";
        state.error = "工作台在启动前退出，本轮没有连接编辑器。";
        await this.persist(state);
        throw new Error(state.error);
      }
      const logs = createWriteStream(join(this.directory(id), "execution.log"), { flags: "a" });
      const parser = new ProgressLines();
      const child = this.process(
        prepared.node,
        prepared.cli,
        [...prepared.args, "--run", "--expected-plan", prepared.preview.planPath,
          ...(continuation ? ["--continue-instance", JSON.stringify(continuation)] : [])],
        prepared.cwd,
        true,
      );
      this.children.set(id, child);
      const receive = (chunk: string, end = false) => {
        try {
          for (const progress of parser.push(chunk, end)) {
            state.progress = progress;
            state.status = state.status === "stopping" ? "stopping" : "running";
          }
          void this.persist(state).catch((e: Error) => {
            state.error = "记录保存失败：" + e.message;
            this.requestStop(id);
          });
        } catch (error) {
          state.error = "进度协议错误：" + String(error);
          this.requestStop(id);
        }
      };
      logs.on("error", (error) => {
        state.error = "日志保存失败：" + error.message;
        this.requestStop(id);
      });
      child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
        logs.write(chunk);
        receive(chunk);
      });
      child.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
        logs.write(chunk);
      });
      child.once("error", (error) => {
        state.error = "执行器启动失败：" + error.message;
      });
      child.once("close", (code) => {
        receive("", true);
        logs.end();
        void this.finish(state, code)
          .catch((error: Error) => {
            state.status = "error";
            state.error = error.message;
            void this.persist(state).catch(() => {});
          })
          .finally(() => this.children.delete(id));
      });
      return structuredClone(state);
    } finally {
      this.starting = false;
    }
  }
  private owned(id: string, path: string) {
    const rel = relative(this.directory(id), path);
    if (!rel || rel.startsWith("..") || isAbsolute(rel))
      throw new Error("执行器产出不在本轮目录内");
    return path;
  }
  private async finish(state: ExecutionState, code: number | null) {
    state.exitCode = code;
    state.finishedAt = new Date().toISOString();
    if (state.progress?.lifecycle === "finished") {
      const bytes = await readFile(this.owned(state.id, state.progress.artifacts.result));
      const result = readAutomationResult(
        JSON.parse(bytes.toString("utf8")),
        "本机独立执行器",
        state.preview.title,
      );
      if (result.result.planSha256 !== state.preview.planHash ||
          JSON.stringify(result.progress) !== JSON.stringify(state.progress))
        throw new Error("最终结果与进度通知不一致，未标记报告就绪");
      state.resultSha256 = hash(bytes);
      await stat(this.owned(state.id, state.progress.artifacts.report));
      if (code !== 0 && state.progress.outcome === "passed")
        state.error = "用例上报通过，但执行进程异常退出，请核对收尾日志";
      state.status = state.error ? "error" : "finished";
    } else {
      state.status = "error";
      state.error ||= "执行器未提供完整终态，不能判定测试通过。请查看启动或执行日志。";
    }
    await this.persist(state);
  }
  private requestStop(id: string) {
    const child = this.children.get(id),
      state = this.states.get(id);
    if (!child || !state) return;
    state.status = "stopping";
    if (child.connected)
      child.send({ type: "pink-steps-stop" }, (error) => {
        if (error) state.error = "停止请求未送达：" + error.message;
      });
  }
  async stop(id: string) {
    if (!this.children.get(id)?.connected)
      throw new Error("停止请求未送达：该轮执行进程没有可用的控制连接，请核对现场状态");
    this.requestStop(id);
    const state = this.states.get(id);
    if (state) await this.persist(state);
  }
  get active() {
    return this.starting || this.children.size > 0;
  }
  async shutdown() {
    this.closing = true;
    await Promise.all([...this.children.keys()].map((id) => this.stop(id)));
  }
  async list(): Promise<ExecutionState[]> {
    const roots = distinctDirectories([
      this.root,
      this.options.outputRoot?.() || this.root,
      ...(this.options.historyRoots?.() || []),
      ...[...this.directories.values()].map(dirname),
    ]);
    const list = new Map<string, ExecutionState>();
    for (const root of roots) {
      const entries = await readdir(root, { withFileTypes: true }).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return [];
          throw error;
        },
      );
      for (const entry of entries.filter((e) => e.isDirectory() && /^[\da-f-]{36}$/.test(e.name))) {
        const directory = resolve(root, entry.name),
          previous = this.directories.get(entry.name);
        if (previous && distinctDirectories([previous, directory]).length !== 1)
          throw new Error("多个输出目录存在相同编号的执行记录，请核对：" + entry.name);
        this.directories.set(entry.name, directory);
        let state = this.states.get(entry.name);
        if (!state) {
          try {
            state = (await readJson(
              join(this.directory(entry.name), "session.json"),
            )) as ExecutionState;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
            throw error;
          }
          if (state.id !== entry.name) throw new Error("执行记录编号与目录不一致：" + entry.name);
          if (["starting", "running", "stopping"].includes(state.status)) {
            state.status = "interrupted";
            state.error = "工作台上次退出时未确认收尾；保留原结果，不自动重跑。";
          }
          this.states.set(state.id, state);
        }
        list.set(state.id, structuredClone(state));
      }
    }
    return [...list.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }
  async runDirectory(id: string) {
    if (!(await this.list()).some((state) => state.id === id)) throw new Error("执行记录不存在");
    return this.directory(id);
  }
  async detail(id: string): Promise<ExecutionDetail> {
    const state = (await this.list()).find((state) => state.id === id);
    if (!state) throw new Error("执行记录不存在");
    const logs = (
      await readFile(join(this.directory(id), "execution.log"), "utf8").catch(() => "")
    ).slice(-48000);
    let record;
    if (state.progress) {
      const bytes = await readFile(this.owned(id, state.progress.artifacts.result));
      if (state.resultSha256 && state.resultSha256 !== hash(bytes))
        throw Error("构建原始结果已变化");
      record = readAutomationResult(
        JSON.parse(bytes.toString("utf8")),
        "本机独立执行器",
        state.preview.title,
      );
      if (record.result.planSha256 !== state.preview.planHash)
        throw new Error("结果不属于本轮执行计划");
      if (
        ["finished", "error"].includes(state.status) &&
        JSON.stringify(record.progress) !== JSON.stringify(state.progress)
      )
        throw new Error("结果与本轮终态不一致");
    }
    return { ...state, logs, record };
  }
}
