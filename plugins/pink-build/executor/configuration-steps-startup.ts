import { selectedStepCases } from "./step-preflight.js";
import type { SuiteContinuation, SuiteHandoff, TaskRequest } from "@qa/automation-contracts";
import { beforeSession, verifyFollow } from "../connectors/step.js";
import { PinkInstallationError, readPinkProduct } from "../connectors/pink-installation.js";
import { createStepBuildPort } from "./build-steps-runtime.js";
import { ConfigurationOperationError } from "./configuration-context.js";
import { readFile, realpath, stat, mkdir, writeFile } from "node:fs/promises";
import { type ExecutionStop, checkExecutionStop } from "./execution-stop.js";
import { ConfigurationRunSession, restorationSummary, stepsSettled } from "./configuration-run-session.js";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import type { Builder } from "./builder.js";
import { BuilderConfiguration } from "./configuration-runtime.js";
import { ExecutionContext } from "./configuration-context.js";
import {
  configurationStepsPlan,
  type LoadedConfigurationSteps,
} from "./configuration-steps-contract.js";
import { runConfigurationSteps, type ConfigurationStepCaseResult } from "./configuration-steps.js";
import { openPink, engineSelection, resolvePinkInstallation, verifyPageUse } from "../connectors/index.js";
import { sealPlan, valueHash, contentHash } from "./plan-integrity.js";
import { WaitTimeoutError, type Options } from "./common.js";
import { ambiguousPanel } from "./cdp.js";
import { builderEntryTab } from "./builder-entries.js";
import { readForm, type FormView } from "./configuration-page.js";
import { createResultCheckpoint, type CheckpointWriteError } from "./result-checkpoint.js";
import { platformEntry } from "./platform-catalog.js";
import { platformCardNames } from "./platform-ui-names.js";
import { catalogStepResults } from "./catalog-steps-loader.js";
import { configurationErrorDetail } from "./configuration-diagnostics.js";
import { buildRunProgress, createProgressOutput } from "./run-progress.js";
import { readBuilderHome, type BuilderTarget } from "./builder-checks.js";
import { getExecutorIdentity, verifyExecutorIdentity } from "./executor-identity.js";
import {
  discoverBuilderRoutes,
  platformRouteScope,
  type DiscoveredBuilder,
} from "./builder-routing.js";

const appleTargets = new Set(["ios", "mac"]);

function hostPreflight(loaded: LoadedConfigurationSteps) {
  const host = process.platform;
  const rows = selectedStepCases(loaded);
  if (loaded.document.schemaVersion !== 2) return rows;
  const windowsDialogCases = new Set(
    loaded.document.cases
      .filter((item) =>
        [...item.steps, ...item.finally].some((step) => step.op === "input.cancel-file"),
      )
      .map((item) => item.caseId),
  );
  return rows.map((row) => {
    const platform = row.platform ?? row.target?.representativePlatform;
    const requiredHost =
      platform && appleTargets.has(platform)
        ? "darwin"
        : platform === "windows"
          ? "win32"
          : undefined;
    if (requiredHost && host !== requiredHost) {
      const name = requiredHost === "darwin" ? "macOS" : "Windows";
      return {
        ...row,
        status: "not-applicable" as const,
        gaps: [{ kind: "host-os", reason: `目标 ${platform} 适用于 ${name} 宿主` }],
      };
    }
    if (row.status === "ready" && host !== "win32" && windowsDialogCases.has(row.caseId))
      return {
        ...row,
        status: "blocked" as const,
        gaps: [{ kind: "host-operation", reason: "文件选择器取消操作目前仅适配 Windows 宿主" }],
      };
    return row;
  });
}

export async function configurationStepsLaunchPlan(
  loaded: LoadedConfigurationSteps,
  input: {
    pink: string;
    project: string;
    port: number;
    configurationTimeoutMs: number;
    timeoutMs?: number;
    queueTimeoutMs?: number;
    resultsRoot: string;
    suite?: NonNullable<TaskRequest["suite"]> & { taskId: string };
  },
) {
  const steps = configurationStepsPlan(loaded, hostPreflight(loaded));
  const readyIds = new Set(
    steps.preflight.filter((c) => c.status === "ready").map((c) => c.caseId),
  );
  if (
    loaded.document.schemaVersion === 1 &&
    new Set(loaded.document.cases.map((c) => c.platform)).size !== 1
  )
    throw new Error("v1 步骤启动一次仅操作一个平台；跨平台调度请使用 v2");
  if (
    loaded.document.schemaVersion === 1 &&
    loaded.document.cases.some(
      (c) =>
        readyIds.has(c.caseId) &&
        !["web-desktop", "web-mobile"].includes(c.platform) &&
        !loaded.document.targets?.some((target) => target.id === c.platform),
    )
  )
    throw new Error("步骤启动需要已适配平台或文件中声明的新标准平台");
  const timeoutMs = input.timeoutMs ?? 600_000;
  const queueTimeoutMs = input.queueTimeoutMs ?? 1_800_000;
  if (
    !Number.isInteger(input.port) ||
    input.port < 1024 ||
    input.port > 65535 ||
    [input.configurationTimeoutMs, timeoutMs, queueTimeoutMs].some(
      (value) => !Number.isFinite(value) || value < 1000,
    )
  )
    throw new Error("端口或配置、排队、构建超时无效");
  const { executable: pink, productFile } = await resolvePinkInstallation(input.pink),
    project = await realpath(resolve(input.project));
  const manifest = join(project, "package.json");
  const contents = await readFile(manifest, "utf8");
  let projectPackage: unknown;
  try {
    projectPackage = JSON.parse(contents.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error(`工程清单不是有效 JSON，请检查 ${manifest}`);
  }
  if (!projectPackage || typeof projectPackage !== "object" || Array.isArray(projectPackage))
    throw new Error(`工程清单应为 JSON 对象，请检查 ${manifest}`);
  const projectMarkers = ["pink", "creator"].filter((key) => Object.hasOwn(projectPackage, key));
  const productBytes = await readFile(productFile);
  const product = JSON.parse(productBytes.toString("utf8").replace(/^\uFEFF/, ""));
  if (loaded.inputs?.preview.project && loaded.inputs.preview.project !== project)
    throw new Error("步骤场景与启动工程不一致，请重新加载步骤文件");
  if (!(await stat(project)).isDirectory()) throw new Error("工程路径不是目录");
  const platforms = [
    ...new Set(
      loaded.document.cases.flatMap((c) => {
        if (!readyIds.has(c.caseId)) return [];
        const platform = "target" in c && c.target ? c.target.representativePlatform : c.platform;
        return platform ? [platform] : [];
      }),
    ),
  ].map((id) => loaded.document.targets?.find((target) => target.id === id) ?? platformEntry(id));
  return sealPlan({
    kind: "pink-configuration-steps-launch-plan",
    schemaVersion: 1,
    phase: "offline",
    runtimeVerified: false,
    buildSubmitted: false,
    ...(input.suite && { suite: input.suite }),
    executor: await getExecutorIdentity(),
    startup: {
      pink,
      project,
      projectMarkers,
      hostPlatform: process.platform,
      port: input.port,
      configurationTimeoutMs: input.configurationTimeoutMs,
      timeoutMs,
      queueTimeoutMs,
      resultsRoot: resolve(input.resultsRoot),
      productSha256: contentHash(productBytes),
      version: product.pinkVersion as string | undefined,
      commit: product.commit as string | undefined,
    },
    steps,
    platforms,
  });
}
type LaunchPlan = Awaited<ReturnType<typeof configurationStepsLaunchPlan>>;

/** These are configuration observations, not proof of the engine loaded by PinK. */
export function builderBlockReason(
  error: ConfigurationOperationError,
  startup: Pick<LaunchPlan["startup"], "project" | "projectMarkers">,
  engine: Awaited<ReturnType<typeof engineSelection>>,
) {
  if (error.diagnostic?.phase !== "entry-readiness") return error.message;
  const markers = startup.projectMarkers.length
    ? "包含 " + startup.projectMarkers.join("、") + " 字段"
    : "未见 pink 或 creator 字段";
  const selection =
    engine.basis === "unavailable"
      ? "无法读取引擎设置"
      : `引擎设置为 ${engine.type || "类型未指定"} / ${engine.version || "版本未指定"}`;
  return `${error.message}。工程 ${startup.project} 的 package.json ${markers}。${selection}，请核对实际加载的引擎和 Builder 首页。`;
}

class InstallationMismatch extends Error {
  constructor(readonly approved: LaunchPlan) {
    super("PinK 安装与已确认计划不符，未执行操作，请重新预览");
  }
}

export async function verifyConfigurationStepsPlan(file: string, current: LaunchPlan) {
  const value = JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, ""));
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("步骤预期计划格式无效");
  const { integrity, ...body } = value;
  if (
    body.kind !== current.kind ||
    body.schemaVersion !== 1 ||
    integrity?.algorithm !== "sha256" ||
    valueHash(body) !== integrity.sha256
  )
    throw new Error("步骤文件、程序、工程或启动条件与预览计划不符，请重新预览");
  if (!body.executor) throw new Error("旧预览计划缺少执行器身份，请重新预览");
  await verifyExecutorIdentity(body.executor);
  if (current.integrity.sha256 === integrity.sha256) return;
  // The worker may see a new product after the parent accepted a suite
  // step. Only a product-only difference can be reported under the old plan.
  if (current.suite && body.startup) {
    const { version, commit, productSha256 } = current.startup;
    const updated = { ...body, startup: { ...body.startup, version, commit, productSha256 } };
    if (valueHash(updated) === current.integrity.sha256) throw new InstallationMismatch(value);
  }
  throw new Error("步骤文件、程序、工程或启动条件与预览计划不符，请重新预览");
}

async function fileHash(file: string) {
  try {
    return contentHash(await readFile(file));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
function hasSensitiveControls(view: FormView) {
  return [...view.fields, ...view.unkeyedFields].some((field) =>
    field.controls.some((control) => control.redacted),
  );
}

function formValues(view: FormView) {
  return {
    fields: view.fields
      .map((f) => ({
        key: f.key,
        controls: f.controls.map((c) => ({ type: c.type, value: c.value })),
      }))
      .sort((a, b) => a.key.localeCompare(b.key)),
    custom: view.unkeyedFields
      .map((f) => ({
        label: f.label,
        controls: f.controls.map((c) => ({ type: c.type, value: c.value })),
      }))
      .sort((a, b) => a.label.localeCompare(b.label)),
  };
}

/** Config-only startup using the existing verified session, Builder and operation adapters. */
export async function runConfigurationStepsFromStartup(
  loaded: LoadedConfigurationSteps,
  plan: LaunchPlan,
  stopControl?: ExecutionStop,
  continuation?: SuiteContinuation,
  expectedPlanFile?: string,
) {
  let refused: LaunchPlan["startup"] | undefined;
  if (expectedPlanFile) {
    try {
      await verifyConfigurationStepsPlan(expectedPlanFile, plan);
    } catch (error) {
      if (!(error instanceof InstallationMismatch)) throw error;
      refused = plan.startup;
      plan = error.approved;
    }
  }
  verifyFollow(plan.suite?.followStepId, continuation);
  await verifyExecutorIdentity(plan.executor);
  const v2 = loaded.document.schemaVersion === 2;
  const readyIds = new Set(
    plan.steps.preflight.filter((c) => c.status === "ready").map((c) => c.caseId),
  );
  const readyCases = loaded.document.cases.filter((c) => readyIds.has(c.caseId));
  let executionPreflight = plan.steps.preflight;
  let buildRuntime: Awaited<ReturnType<typeof createStepBuildPort>> | undefined;
  const options: Options = {
    pink: plan.startup.pink,
    project: plan.startup.project,
    port: plan.startup.port,
    configurationTimeoutMs: plan.startup.configurationTimeoutMs,
    timeoutMs: plan.startup.timeoutMs,
    queueTimeoutMs: plan.startup.queueTimeoutMs,
    resultsRoot: plan.startup.resultsRoot,
  };
  const directory = join(
    options.resultsRoot,
    new Date().toISOString().replaceAll(":", "-") + "-steps",
  );
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "plan.json"), JSON.stringify(plan, null, 2));
  let builder: Builder | undefined, session: ExecutionContext | undefined;
  let baseline: ReturnType<typeof formValues> | undefined;
  let legacyConfiguration: BuilderConfiguration | undefined;
  const warnings: string[] = [];
  const protectedFiles = {
    tasks: join(options.project, "temp/pink-builder/tasks.json"),
    globalSettings: join(homedir(), ".pink/settings.json"),
    projectSettings: join(options.project, ".pink/settings.json"),
  };
  const hashes = async () =>
    Object.fromEntries(
      await Promise.all(
        Object.entries(protectedFiles).map(async ([key, file]) => [key, await fileHash(file)]),
      ),
    );
  const before = await hashes();
  let tasksBeforeOpen = before.tasks;
  let unexpectedChange = false;
  const configuredEngine = await engineSelection(options.project);
  const run = new ConfigurationRunSession(stopControl);
  const stop = run.stop;
  const data: Record<string, unknown> = {
    kind: "pink-configuration-steps-result",
    schemaVersion: loaded.document.schemaVersion,
    runId: directory,
    ...(plan.suite && { suite: plan.suite, continuation }),
    sourceSha256: loaded.sourceSha256,
    documentSha256: loaded.documentSha256,
    executor: plan.executor,
    executorSha256: plan.executor.implementationSha256,
    executorFiles: plan.executor.files,
    planSha256: plan.integrity.sha256,
    project: options.project,
    hostPlatform: plan.startup.hostPlatform,
    pink: { path: options.pink, version: plan.startup.version, commit: plan.startup.commit },
    configuredEngine,
    evidenceKind: "runtime",
    buildSubmitted: false,
    buildAttempted: false,
    preflight: plan.steps.preflight,
    ...(plan.steps.catalog ? { catalog: plan.steps.catalog } : {}),
    startedAt: new Date().toISOString(),
    outcome: "incomplete",
    lifecycle: "running",
    phase: "preflight",
    processes: { workerPid: process.pid, supervisorPid: process.ppid },
    warnings,
    cases: catalogStepResults(loaded, [], plan.steps.preflight),
  };
  const checkpointWarning = (error: CheckpointWriteError) => {
    if (!warnings.includes("运行检查点写出失败")) warnings.push("运行检查点写出失败");
    const errors = (data.checkpointErrors ??= []) as unknown[];
    errors.push({
      ...configurationErrorDetail(error),
      phase: error.phase,
      systemCode: error.systemCode,
    });
  };
  async function checkProtectedFiles() {
    const after = await hashes().catch(() => undefined);
    data.protectedFiles = {
      before,
      after,
      unchanged: !!after && valueHash(before) === valueHash(after),
    };
    const engineUnchanged =
      !!after &&
      before.globalSettings === after.globalSettings &&
      before.projectSettings === after.projectSettings;
    data.engineSettingsUnchanged = engineUnchanged;
    if (!unexpectedChange && engineUnchanged &&
        ((v2 && data.buildAttempted === true) || before.tasks === after?.tasks))
      return true;
    data.outcome = "failed";
    warnings.push("任务文件存在非预期变化或引擎设置改变，需要核查");
    return false;
  }
  const checkpoint = createResultCheckpoint(join(directory, "result.json"), checkpointWarning);
  const handoff: SuiteHandoff = { pending: true, released: false, restoration: "unknown" };
  let attempt: AbortSignal | undefined;
  if (plan.suite) data.handoff = handoff;
  const outputProgress = createProgressOutput();
  let sequence = 0;
  const publish = async (render = false) => {
    const progress = buildRunProgress(loaded, data, ++sequence, executionPreflight);
    data.progress = progress;
    await checkpoint.publish(data, render);
    outputProgress(progress);
  };
  run.subscribe(() => {
    data.interruption = stop.requestInfo;
    data.lifecycle = "stopping";
    void publish(true).catch(() => {}); // The publisher records the error before draining.
  });
  try {
    await publish(true);
    console.log(`运行结果：${join(directory, "result.json")}`);
    checkExecutionStop(stop.signal);
    if (refused) {
      data.evidenceKind = "offline-preflight";
      data.installationBlocked = true;
      data.pink = { path: refused.pink, version: refused.version, commit: refused.commit,
        basis: "installation-product.json", sha256: refused.productSha256 };
      throw Error("受理后 PinK 安装清单已变化，未接入，请重新预览");
    }
    await loaded.verifySource?.();
    await loaded.inputs?.verify();
    if (!readyCases.length) {
      data.evidenceKind = "offline-preflight";
      throw new ConfigurationOperationError(
        "precondition",
        "所选用例均受阻或不适用，未启动或连接 PinK",
        "blocked",
      );
    }
    data.phase = "connecting";
    await publish();
    const expectedInstallation = plan.suite
      ? { executable: options.pink, sha256: plan.startup.productSha256 } : undefined;
    attempt = run.workSignal;
    const connection = await openPink({
      pink: options.pink,
      project: options.project,
      port: options.port,
      signal: attempt,
      expectedInstallation,
      taskId: plan.suite?.taskId ?? directory,
      attachOnly: !!continuation,
      continuation,
      onLaunch(info) {
        data.launch = info;
      },
    });
    // Entry discovery is read-only. Once case execution starts, only the
    // final native task and restoration evidence can authorize handoff.
    let settled = true;
    let disposition: SuiteHandoff["restoration"] = "unchanged";
    run.ownBrowser({
      async close() {
        const intact = await checkProtectedFiles();
        await connection.finish(settled && intact);
        handoff.released = true;
        handoff.pending = false;
        handoff.restoration = disposition;
      },
    });
    const { page, identity } = connection;
    data.runtimeIdentity = identity;
    handoff.instance = {
      executable: identity.executable, projectPath: identity.project, port: options.port,
      pid: connection.pid, startedAt: connection.startedAt, windowId: identity.windowId!,
    };
    session = new ExecutionContext(identity, connection.verify);
    run.ownContext(session);
    const platformDefinitions = new Map(
      plan.platforms.map((definition) => [definition.id, definition]),
    );
    const descriptor = (platform: string) => {
      const definition = platformDefinitions.get(platform);
      if (!definition) throw new Error(`计划缺少平台定义：${platform}`);
      return definition;
    };
    data.phase = "connecting";
    await publish();
    if (expectedInstallation) {
      const actual = await readPinkProduct(await resolvePinkInstallation(options.pink), expectedInstallation);
      data.pink = { path: actual.executable, ...actual };
    }
    const observations = new Map<string, unknown>();
    const discovery = await discoverBuilderRoutes(
      page,
      connection.endpoint,
      session,
      run.workSignal,
      options.configurationTimeoutMs,
      plan.platforms,
      async (binding) => {
        builder = binding.builder;
        run.ownBuilder(binding.entry.key, binding.builder);
        observations.set(binding.entry.key, { entry: binding.entry, home: binding.home });
        data.entryDiscovery = { entries: [...observations.values()] };
        await publish();
      },
      run.cleanupSignal,
    );
    const routes = new Map<string, ReturnType<typeof discovery.resolve>>();
    const probeScopes = new Map<string, DiscoveredBuilder>();
    const unsupported = new Map<string, ConfigurationOperationError>();
    for (const definition of plan.platforms) {
      const platform = definition.id;
      try {
        routes.set(platform, discovery.resolve(definition));
      } catch (error) {
        if (!(error instanceof ConfigurationOperationError) || error.disposition !== "blocked")
          throw error;
        unsupported.set(platform, error);
        // An incomplete entry cannot prove that a platform is absent.
        if (error.diagnostic?.phase !== "runtime-capability") continue;
        const target = loaded.document.targets?.find((target) => target.id === platform);
        const platformCases = readyCases.filter((c) => c.platform === platform);
        const onlyProbe =
          platformCases.length > 0 &&
          platformCases.every((c) =>
            c.steps.every((s) => s.op === "platform.probe" || s.op === "assert"),
          );
        const readyLabels = target?.homeScope?.readyLabels;
        const scopes =
          onlyProbe && readyLabels?.length
            ? platformRouteScope(discovery.bindings, target?.categoryId).filter(
                (binding) =>
                  binding.home.complete &&
                  readyLabels.every(
                    (label) =>
                      binding.home.cards.filter((card) => card.label === label).length === 1,
                  ),
              )
            : [];
        if (scopes.length === 1) probeScopes.set(platform, scopes[0]);
      }
    }
    data.runtimeCapabilities = plan.platforms.map(({ id: platform }) => {
      const binding = routes.get(platform)?.binding ?? probeScopes.get(platform);
      const error = unsupported.get(platform);
      return {
        platform,
        kind: "execution-support",
        status: binding ? "ready" : "blocked",
        ...(binding
          ? { entry: binding.entry }
          : {
              reason: error && builderBlockReason(error, plan.startup, configuredEngine),
              diagnostic: error?.diagnostic,
            }),
      };
    });
    if (v2) {
      executionPreflight = plan.steps.preflight.map((row) => {
        const platform = row.target?.representativePlatform ?? row.platform;
        if (row.status !== "ready" || !platform || (!row.target && probeScopes.has(platform)))
          return row;
        const error = unsupported.get(platform);
        if (!error) return row;
        return {
          ...row,
          status: "blocked",
          gaps: [
            {
              kind:
                error.diagnostic?.phase === "entry-readiness"
                  ? "runtime-readiness"
                  : "execution-support",
              reason: builderBlockReason(error, plan.startup, configuredEngine),
            },
          ],
        };
      });
    }
    const executableIds = new Set(
      executionPreflight.filter((row) => row.status === "ready").map((row) => row.caseId),
    );
    const executableCases = readyCases.filter((c) => executableIds.has(c.caseId));
    await publish();
    const routeFor = (platform: string) => {
      const route = routes.get(platform);
      if (!route)
        throw (
          unsupported.get(platform) ??
          new ConfigurationOperationError("context", "平台缺少已核对的运行时入口", "stop")
        );
      return route;
    };
    const activateBinding = async (binding: DiscoveredBuilder) => {
      await discovery.activate(binding);
      builder = binding.builder;
    };
    // A negative probe's absence scope cannot stand in for a public target's actual card.
    const publicBinding = (target: BuilderTarget) =>
      routeFor(target.representativePlatform).binding;
    if (
      v2 &&
      executableCases.some((c) =>
        c.steps.some((s) => s.op === "build.submit" || s.op.startsWith("stage.")),
      )
    ) {
      const keys = executableCases.flatMap((c) => {
        const submit = c.steps.find((step) => step.op === "build.submit");
        if (submit?.op !== "build.submit") return [];
        return [
          ...Object.values(submit.verification?.parameters ?? {}),
          ...Object.keys(submit.verification?.capturedParameters ?? {}),
        ];
      });
      const observedPlatforms = new Set(
        executableCases.flatMap((c) =>
          c.platform && c.steps.some((s) => s.op === "build.submit" || s.op.startsWith("stage."))
            ? [c.platform]
            : [],
        ),
      );
      buildRuntime = await createStepBuildPort(
        discovery.bindings.map((binding) => ({
          builder: binding.builder,
          entryKey: binding.entry.key,
          platforms: [...routes]
            .filter(
              ([platform, route]) => observedPlatforms.has(platform) && route.binding === binding,
            )
            .map(([platform]) => platform),
          activate: () => activateBinding(binding),
        })),
        session,
        options.project,
        keys,
        run.cleanupSignal,
        undefined,
        options,
      );
      run.ownTaskObserver(buildRuntime);
      data.taskObservationInitialization = buildRuntime.initialization;
    } else if (v2 && executableCases.some((c) => c.platform === "openpaas")) {
      if (routes.has("openpaas")) {
        const binding = routeFor("openpaas").binding;
        await activateBinding(binding);
        await binding.builder.installProbe([], true);
      }
    }
    if (v2) {
      const physicsPlatforms = new Set(
        executableCases.flatMap((c) =>
          c.platform &&
          c.steps.some(
            (s) =>
              (s.op === "set" || s.op === "config.select") &&
              s.field === "overwriteProjectSettings.includeModules.physics",
          )
            ? [c.platform]
            : [],
        ),
      );
      const observed = new Set<Builder>();
      for (const platform of physicsPlatforms) {
        const binding = routes.get(platform)?.binding;
        if (binding && !observed.has(binding.builder)) {
          await activateBinding(binding);
          await binding.builder.observeEngineModules();
          observed.add(binding.builder);
        }
      }
    }
    data.phase = "executing";
    await publish();
    settled = false;
    const result = await runConfigurationSteps(loaded, {
      stopSignal: stop.signal,
      onProgress: async (progress) => {
        Object.assign(data, progress, {
          cases: catalogStepResults(loaded, progress.cases, executionPreflight),
        });
        await publish().catch(() => {}); // Keep recovery running; the publisher retains diagnostics.
      },
      session,
      verifyTaskSource: connection.verifyTaskSource,
      verifySource: loaded.verifySource,
      evidenceKind: "runtime",
      preflight: executionPreflight,
      build: buildRuntime?.port,
      confirmHomeAfterOpenFailure: async (platform, error) => {
        const readFailure = error instanceof ConfigurationOperationError &&
          error.code === "context" && error.diagnostic?.phase === "configuration-open" &&
          (ambiguousPanel(error.cause) || error.cause instanceof WaitTimeoutError);
        if (!readFailure && !ambiguousPanel(error)) return false;
        const current = await hashes().catch(() => undefined);
        unexpectedChange ||= !current || current.tasks !== tasksBeforeOpen ||
          current.projectSettings !== before.projectSettings || current.globalSettings !== before.globalSettings;
        if (unexpectedChange) return false;
        const { binding } = routeFor(platform);
        if (builder !== binding.builder) return false;
        await verifyPageUse(page);
        const tab = builderEntryTab(page, binding.entry);
        if (await tab.count() !== 1 || await tab.getAttribute("aria-expanded") !== "true")
          return false;
        const home = await builder.discoverHome();
        if (!home.ready || home.categoryId !== binding.home.categoryId ||
            valueHash(home.cards) !== valueHash(binding.home.cards)) return false;
        const controls = await builder.caseDom(readBuilderHome);
        if (!controls.ready || controls.buttons.history.disabled !== false ||
            (await builder.caseDom(readForm)).state !== "awaiting-dialog") return false;
        if (await builder.caseDom((doc) =>
          [...doc.querySelectorAll('.history-page,.pk-build-inner,[role="dialog"],.builder-application-page')]
            .some((node) => node.getClientRects().length))) return false;
        await buildRuntime?.poll();
        return true;
      },
      checkCapabilities: async (operations, steps) => {
        if (!(operations instanceof BuilderConfiguration))
          throw new Error("缺少运行时配置能力检查适配");
        return operations.checkCapabilities(steps);
      },
      builderUi: {
        open: async (target) => {
          await session!.verify();
          await activateBinding(publicBinding(target));
          if ((await builder!.caseDom(readForm)).state !== "awaiting-dialog")
            throw new ConfigurationOperationError(
              "context",
              "公共检查不能接管已有配置弹窗",
              "stop",
            );
          await builder!.home(() => session!.verify());
        },
        read: async (target) => {
          await session!.verify();
          const binding = publicBinding(target);
          if (builder !== binding.builder)
            throw new ConfigurationOperationError("context", "公共检查所在入口已经改变", "stop");
          return {
            representativePlatform: target.representativePlatform,
            entryKey: binding.entry.key,
            ...(await builder!.caseDom(readBuilderHome)),
          };
        },
        home: async (target) => {
          await session!.verify();
          await activateBinding(publicBinding(target));
          if ((await builder!.caseDom(readForm)).state !== "awaiting-dialog")
            throw new ConfigurationOperationError(
              "context",
              "公共检查收尾时出现外来配置弹窗",
              "stop",
            );
          await builder!.home(() => session!.verify());
        },
      },
      probePlatform: async (platform) => {
        await session!.verify();
        const route = routes.get(platform);
        await activateBinding(
          route?.binding ?? probeScopes.get(platform) ?? routeFor(platform).binding,
        );
        await builder!.home(() => session!.verify());
        const target = loaded.document.targets?.find((t) => t.id === platform);
        const definition = descriptor(platform);
        const observed = await builder!.probePlatform(
          route?.card.label ?? definition.label,
          target?.homeScope?.readyLabels,
          target?.categoryId === undefined
            ? undefined
            : { categoryId: target.categoryId, id: platform, names: platformCardNames(definition) },
        );
        await session!.verify();
        return observed;
      },
      closeConfiguration: async (operations) => {
        if (!(operations instanceof BuilderConfiguration))
          throw new Error("关闭操作缺少真实页面适配");
        await operations.close();
      },
      captureFailure: async (caseId, step) => {
        await session!.verify();
        const identity = await connection.verify();
        const view = await builder!.caseDom(readForm);
        const stem = `${caseId}-${step.stepId}-failure`;
        const scene = `${stem}.json`;
        await writeFile(
          join(directory, scene),
          JSON.stringify(
            { capturedAt: new Date().toISOString(), identity, view, diagnostic: step.diagnostic },
            null,
            2,
          ),
        );
        if (hasSensitiveControls(view))
          return { scene, unavailable: "页面含敏感控件，仅保存脱敏 DOM 现场，不截图" };
        const screenshot = `${stem}.png`;
        try {
          await page.screenshot({ path: join(directory, screenshot), timeout: 5000 });
          return { screenshot, scene };
        } catch {
          return { scene, unavailable: "失败瞬间截图不可用，脱敏 DOM 现场已保留" };
        }
      },
      openConfiguration: async (platform) => {
        console.log(`[steps] 打开配置：${platform}`);
        const route = routeFor(platform);
        // Completed builds may already have changed tasks.json. Compare the read-only
        // open against its own starting point, never rebase the engine settings.
        if (v2 && data.buildAttempted === true)
          tasksBeforeOpen = await fileHash(protectedFiles.tasks);
        const previous = legacyConfiguration;
        legacyConfiguration = undefined;
        await previous?.close();
        await activateBinding(route.binding);
        const target = loaded.document.targets?.find((p) => p.id === platform);
        const form = await BuilderConfiguration.open(
          builder!,
          session!,
          platform,
          run.cleanupSignal,
          target,
          route.target,
          descriptor(platform),
        );
        if (v2) return form;
        legacyConfiguration = form;
        const current = formValues(await builder!.configurationPage());
        if (!baseline) {
          baseline = current;
          data.configurationBefore = baseline;
        } else if (valueHash(current) !== valueHash(baseline))
          throw new Error("上一项结束后配置与运行初态不符，停止后续输入");
        return form;
      },
    });
    Object.assign(data, result);
    if (loaded.catalog) {
      data.catalog = plan.steps.catalog;
      data.cases = catalogStepResults(loaded, result.cases, executionPreflight);
      data.outcome = (data.cases as ConfigurationStepCaseResult[]).every(
        (c) => c.outcome === "passed" || c.outcome === "not-applicable",
      )
        ? "passed"
        : "failed";
    }
    const cases = result.cases;
    const safe = cases.every((c) =>
      ["passed", "not-required", "not-recorded"].includes(c.restoration),
    );
    if (v2) {
      const restored = restorationSummary(cases);
      if (restored !== undefined) data.configurationRestored = restored;
    }
    if (!v2 && safe && baseline && legacyConfiguration) {
      await legacyConfiguration.context.verify();
      const view = await builder!.configurationPage();
      const after = formValues(view);
      data.configurationAfter = after;
      data.configurationRestored = valueHash(baseline) === valueHash(after);
      if (!data.configurationRestored) throw new Error("最终配置与原配置不一致，保留现场");
      const sensitive = hasSensitiveControls(view);
      if (!sensitive)
        await page
          .screenshot({ path: join(directory, "restored.png"), timeout: 5000 })
          .catch(() => warnings.push("最终恢复现场截图不可用"));
      for (const c of cases as Array<
        ConfigurationStepCaseResult & { screenshotOmittedReason?: string }
      >)
        c.screenshotOmittedReason = sensitive
          ? "页面含敏感控件，未截取最终恢复现场"
          : "配置步骤未截图断言瞬间；最终恢复现场为同目录 restored.png";
      // A policy stop after successful recovery is safe to close; hard failures retain the page.
      if (!result.stopped || cases.some((c) => c.stopReason?.code === "case-policy"))
        await legacyConfiguration.close();
    }
    settled = stepsSettled(result);
    disposition = cases.some(c => c.restoration === "not-required" && c.steps.some(s => s.writeAttempted))
      ? "retained" : cases.some(c => c.restoration === "passed") ? "restored" : "unchanged";
  } catch (error) {
    if (!handoff.instance) Object.assign(handoff, beforeSession(error, attempt));
    if (data.phase === "connecting" && run.workSignal.aborted && error === run.workSignal.reason)
      data.cancelledDuringDiscovery = true;
    if (error instanceof PinkInstallationError) {
      data.pink = { path: options.pink, ...error.actual };
      data.installationBlocked = true;
    }
    data.fatal = error instanceof Error ? error.message : "步骤启动或收尾失败";
    data.fatalDiagnostic = configurationErrorDetail(error);
    data.outcome = "failed";
  } finally {
    data.phase = "cleanup";
    await publish().catch(() => {});
    data.cleanup = run.cleanup;
    await run.finish(async (cleanup) => {
      for (const entry of cleanup)
        if (entry.outcome === "failed") {
          handoff.pending = true;
          handoff.reason = entry.reason || entry.resource + "释放失败";
          warnings.push(entry.code === "PINK_USAGE_UNRESOLVED"
            ? `PinK 使用状态待核对：${entry.reason}`
            : `${entry.resource}释放失败`);
          data.outcome = "failed";
        }
      await checkpoint.drain();
      if (!data.protectedFiles) await checkProtectedFiles();
      if (stop.requestInfo) {
        data.interruption = stop.requestInfo;
        data.outcome = "failed";
        data.stopped = true;
      }
      data.lifecycle = "finished";
      data.phase = "finished";
      data.finishedAt = new Date().toISOString();
      await publish(true);
      console.log(`结果：${join(directory, "result.json")}`);
      console.log(`报告：${join(directory, "report.html")}`);
    });
  }
  return { directory, outcome: data.outcome };
}
