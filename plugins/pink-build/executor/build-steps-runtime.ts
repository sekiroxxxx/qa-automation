import type { Builder } from "./builder.js";
import { ExecutionContext, ConfigurationOperationError } from "./configuration-context.js";
import { discoverScenes, type SceneCandidate } from "./case-inputs.js";
import { TaskObserver } from "./task-observer.js";
import { waitForPanel } from "./cdp.js";
import { WaitTimeoutError } from "./common.js";
import { fieldFingerprint } from "./existing-platforms.js";
import { sensitiveConfigurationField } from "./configuration-steps-contract.js";
import type { BuildStepsPort } from "./build-steps.js";
import { stepObservationFields } from "./configuration-step-values.js";
import { assertBuildOnly } from "./configuration-stages.js";
import { readStageUi } from "./stage-ui.js";
import { readForm } from "./configuration-page.js";
import { readBuildPreferences } from "./build-preferences.js";

export function scenePathForLabel(label: unknown, candidates: SceneCandidate[]) {
  const matches = candidates.filter(({ path }) => path.split("/").at(-1)?.replace(/\.scene$/, "") === label);
  if (matches.length !== 1)
    throw new ConfigurationOperationError("precondition", "场景显示名无法唯一对应工程资源，停止提交", "blocked");
  return matches[0].path;
}

export interface StepBuilderBinding {
  builder: Builder;
  platforms: string[];
  entryKey?: string;
  activate?(): Promise<void>;
}

export async function createStepBuildPort(
  builder: Builder | StepBuilderBinding[],
  session: ExecutionContext,
  project: string,
  fields: string[],
  signal: AbortSignal,
  platform?: string,
  timeouts: { timeoutMs: number; queueTimeoutMs: number } = {
    timeoutMs: 600_000,
    queueTimeoutMs: 1_800_000,
  },
) {
  if (Array.isArray(builder) && !builder.length) throw new Error("缺少构建分类适配");
  const bindings = Array.isArray(builder)
    ? builder.filter((binding) => binding.platforms.length > 0)
    : [{ builder, platforms: platform ? [platform] : [] }];
  const platformBuilders = new Map<string, Builder>();
  for (const binding of bindings)
    for (const id of binding.platforms) {
      if (platformBuilders.has(id)) throw new Error(`平台重复绑定构建分类：${id}`);
      platformBuilders.set(id, binding.builder);
    }
  const forPlatform = (id: string) => {
    const selected =
      platformBuilders.get(id) ??
      (bindings.length === 1 && bindings[0].platforms.length === 0
        ? bindings[0].builder
        : undefined);
    if (!selected)
      throw new ConfigurationOperationError("context", "目标平台缺少构建分类适配", "stop");
    return selected;
  };
  const scenes = await discoverScenes(project);
  await session.verify();
  const baselineIds = new Set<string>();
  let initialIds: string | undefined;
  const initialization: Array<{ phase: string; entryKey?: string; platforms: string[] }> = [];
  const prepare = async <T>(
    binding: StepBuilderBinding | undefined,
    phase: string,
    action: () => Promise<T>,
  ) => {
    const step = { phase, entryKey: binding?.entryKey, platforms: binding?.platforms ?? [] };
    try {
      const result = await action();
      initialization.push(step);
      return result;
    } catch (cause) {
      const probe = binding
        ? await binding.builder.probeEvidence().catch((error: unknown) => ({
            unavailable: error instanceof Error ? error.message : "无法读取观察器现场",
          }))
        : undefined;
      throw new ConfigurationOperationError(
        "task",
        `任务观察初始化失败（${binding?.entryKey ?? "任务来源"}/${phase}）：${cause instanceof Error ? cause.message : "未知错误"}`,
        "stop",
        {
          cause,
          diagnostic: {
            phase: "task-observer-initialization",
            observations: { ...step, completed: initialization, probe },
          },
        },
      );
    }
  };
  // Only participating categories are observed. Each still reads the complete project queue.
  for (const binding of bindings) {
    await session.verify();
    await prepare(binding, "activate", async () => binding.activate?.());
    await prepare(binding, "install", () =>
      binding.builder.installProbe([], binding.platforms.includes("openpaas"), [
        ...new Set(fields),
      ]),
    );
    const baseline = await prepare(binding, "baseline", () => binding.builder.baseline(true));
    const ids = JSON.stringify(baseline.map((t) => t.id).sort());
    if (initialIds !== undefined && ids !== initialIds)
      throw new Error("两类面板的完整任务基线不一致");
    initialIds = ids;
    for (const task of baseline) baselineIds.add(task.id);
  }
  const observer = new TaskObserver(
    bindings.map((binding) => binding.builder),
    bindings.map((binding) => binding.platforms),
  );
  await prepare(undefined, "initial-poll", () => observer.poll());
  observer.start(() => {});
  const port: BuildStepsPort = {
    source: observer,
    baselineIds,
    signal,
    queueTimeoutMs: timeouts.queueTimeoutMs,
    buildTimeoutMs: timeouts.timeoutMs,
    readSavedOutputName: async (platform) => {
      await session.verify();
      const preferences = await readBuildPreferences(project, true);
      const value = Object.hasOwn(preferences, platform)
        ? preferences[platform].outputName
        : undefined;
      if (value !== undefined && typeof value !== "string")
        throw new Error("PinK 保存的输出名称不是文本");
      await session.verify();
      // PinK treats an absent name and an empty name as the same unset preference.
      return value ?? "";
    },
    capture: async (operations, selectedFields, supplement, verification) => {
      await operations.context.verify();
      const builder = forPlatform(operations.platform);
      const stages = await builder.caseDom(readStageUi);
      assertBuildOnly(stages);
      const snapshot = await operations.snapshot([...new Set(["outputName", ...selectedFields])]);
      const values = Object.fromEntries(
        Object.entries(snapshot.fields)
          .filter(([key]) => !Object.hasOwn(stepObservationFields, key) || key === "bundleConfigs")
          .map(([key, control]) => {
            if (!control)
              throw new ConfigurationOperationError(
                "precondition",
                `提交快照缺少字段：${key}`,
                "blocked",
              );
            if (control.sceneLabels) {
              const resolve = (value: unknown) => scenePathForLabel(value, scenes.candidates);
              return [key, Array.isArray(control.value) ? control.value.map(resolve) : resolve(control.value)];
            }
            return [
              key,
              sensitiveConfigurationField(key) && typeof control.value === "string"
                ? fieldFingerprint(control.value)
                : structuredClone(control.value),
            ];
          }),
      );
      for (const [key, value] of Object.entries(supplement?.values ?? {}))
        if (!Object.hasOwn(values, key))
          values[key] =
            sensitiveConfigurationField(key) && typeof value === "string"
              ? fieldFingerprint(value)
              : structuredClone(value);
      await operations.assertSnapshotCurrent(snapshot);
      builder.bindHistoryPlatformTitle(operations.platform, operations.context.title);
      const resolveScenes = Object.values(verification?.capturedParameters ?? {}).some(
        ({ comparison }) => comparison === "scene-identity" || comparison === "scene-selection",
      );
      const outputName = values.outputName;
      if (typeof outputName !== "string" || !outputName.trim())
        throw new ConfigurationOperationError(
          "precondition",
          "无法读取用于关联任务的输出名",
          "blocked",
        );
      return {
        configuration: { outputName },
        values,
        ...(resolveScenes ? { sceneCandidates: structuredClone(scenes.candidates) } : {}),
        stages: stages.groups,
        ...(supplement ? { preserved: supplement.preserved } : {}),
      };
    },
    click: async (operations, verify, onDispatch) => {
      const builder = forPlatform(operations.platform);
      if (!(await operations.primaryBuildEnabled())) {
        const view = await builder.caseDom(readForm);
        throw new ConfigurationOperationError(
          "precondition",
          "PinK 禁用了构建按钮，未提交任务",
          "blocked",
          { diagnostic: { phase: "build-before-click", observations: { alerts: view.alerts } } },
        );
      }
      return builder.clickBuild(async () => {
        await observer.poll();
        assertBuildOnly(await builder.caseDom(readStageUi));
        await verify();
      }, onDispatch);
    },
    assertCard: async (task) => {
      const builder = forPlatform(task.platform);
      let located = false;
      try {
        await session.verify();
        await bindings.find((binding) => binding.builder === builder)?.activate?.();
        await builder.revealTask(task);
        located = true;
        await waitForPanel(
          "本次卡片成功",
          () => builder.successText(task.outputName!, task.platform),
          15_000,
          signal,
        );
      } catch (cause) {
        if (cause instanceof ConfigurationOperationError && cause.disposition === "stop")
          throw cause;
        // A timeout looking for the batch does not establish a card verdict.
        if (signal.aborted || !located || !(cause instanceof WaitTimeoutError))
          throw new ConfigurationOperationError(
            "context",
            "无法确认本次成功卡片，停止后续操作",
            "stop",
            {
              cause,
            },
          );
        throw new ConfigurationOperationError("assertion", "本次成功卡片核验失败", "failed", {
          cause,
          diagnostic: {
            phase: "history-card",
            observations: { taskId: task.id, ...builder.historyCardEvidence() },
          },
        });
      }
    },
  };
  return { port, initialization, poll: () => observer.poll(), stop: () => observer.stop() };
}
