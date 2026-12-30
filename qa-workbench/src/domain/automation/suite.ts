import { z } from "zod";
import {
  identifierSchema,
  suiteSchema,
  requestSchema,
  type PluginDescriptor,
  type Suite,
} from "@qa/automation-contracts";
import { suiteAdapterFor, suiteCapabilityProblem } from "./suiteAdapters.js";
export {
  suiteAdapters,
  suiteAdapterFor,
  suiteCapabilityProblem,
  type SuiteAdapter,
} from "./suiteAdapters.js";
import { selectedDefinitions } from "./stableCases.js";
import { isAbsolutePath, samePath } from "../../shared/platformPaths.js";

const absolute = z
  .string()
  .refine((s) => isAbsolutePath(s), "需要本机绝对路径");
const environmentSchema = z.strictObject({
  executable: absolute,
  projectPath: absolute,
  port: z.number().int().min(1024).max(65535),
  version: z.string().trim().min(1).optional(),
  materialsPath: absolute.optional(),
});
export const suiteInputSchema = z.strictObject({
  requestId: z.uuid(),
  draftId: identifierSchema,
  inputRev: z.number().int().nonnegative(),
  suite: suiteSchema,
  environment: environmentSchema,
  // A record parser can discard reserved keys. Never let a supplied binding
  // silently disappear and send the step to the default project.
  stepEnvironments: z
    .unknown()
    .refine(
      (map) => !map || !Object.hasOwn(map, "__proto__"),
      "本机环境含无效的步骤编号",
    )
    .pipe(z.record(identifierSchema, environmentSchema))
    .optional(),
  // A repeat is a separate request, including when only one step is selected.
  repeatOf: z.uuid().optional(),
});
export type SuiteInput = z.infer<typeof suiteInputSchema>;

type Step = Suite["steps"][number];

export function resolveStepEnvironment(
  input: Pick<SuiteInput, "environment" | "stepEnvironments">,
  stepId: string,
): SuiteInput["environment"] {
  const map = input.stepEnvironments;
  return map && Object.hasOwn(map, stepId) ? map[stepId] : input.environment;
}

// Compare already-bound targets. Reopening a plan never probes the current
// machine, loads an adapter or adds fields to a legacy confirmation.
export function bindingProblem(input: SuiteInput) {
  const { steps } = input.suite;
  const ids = new Set(steps.map((s) => s.stepId));
  for (const id of Object.keys(input.stepEnvironments ?? {}))
    if (!ids.has(id)) return "本机环境绑定了集合中不存在的步骤：" + id;
  for (const { stepId, followStepId } of steps) {
    if (!followStepId) continue;
    const from = resolveStepEnvironment(input, followStepId);
    const to = resolveStepEnvironment(input, stepId);
    if (
      !samePath(from.executable, to.executable) ||
      !samePath(from.projectPath, to.projectPath) ||
      from.port !== to.port ||
      (from.version && to.version && from.version !== to.version)
    )
      return `步骤 ${stepId} 无法续接 ${followStepId}，请核对程序、工程、端口及版本要求。`;
  }
}

function operation(step: Step) {
  const { pluginId, chainId } = step.collection;
  const adapter = suiteAdapterFor(pluginId, chainId);
  if (!adapter) throw Error("未登记集合业务：" + pluginId + " / " + chainId);
  if (step.collection.groups?.some((g) => !g.members.length))
    throw Error("有空组合，请选入字段。");
  return adapter;
}

export function suiteStepError(index: number, step: Step, error: unknown) {
  const { pluginId, chainId } = step.collection;
  const reason =
    error instanceof z.ZodError
      ? "业务参数无效：" + error.issues[0].message
      : error instanceof Error
        ? error.message
        : String(error);
  return Error(`步骤 ${index + 1}（${pluginId} / ${chainId}）：${reason}`, {
    cause: error,
  });
}

// Check the original JSON before any nested schema can strip unknown keys.
// Archived plans use suiteInputSchema directly and never need a live adapter.
function portableJson(value: unknown) {
  return JSON.stringify(value, (_, v) => {
    if (
      typeof v === "string" &&
      (isAbsolutePath(v, "win32") ||
        isAbsolutePath(v, "posix") ||
        v.startsWith("\\") ||
        /^file:(?:[a-z]:)?[\\/]/i.test(v))
    )
      throw Error("集合中含本机路径，请改用本机环境或材料引用。");
    return v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v;
  });
}

export function portableSuite(raw: unknown): Suite {
  const parsed = suiteSchema.safeParse(raw);
  if (!parsed.success) {
    const { path, message } = parsed.error.issues[0];
    const i = path[0] === "steps" ? path[1] : undefined;
    throw Error(
      (typeof i === "number" ? "步骤 " + (i + 1) + " · " : "") +
        "请核对 " +
        path.join(".") +
        " " +
        message,
    );
  }
  const suite = parsed.data;
  if (!suite.title.trim()) throw Error("请填写集合名称。");
  const { steps, ...header } = suite;
  portableJson(header);
  for (const [i, step] of steps.entries()) {
    try {
      if (portableJson(step) !== portableJson((raw as Suite).steps[i]))
        throw Error("集合含未识别的字段，请核对文件版本。");
      operation(step).options(step);
    } catch (error) {
      throw suiteStepError(i, step, error);
    }
  }
  return suite;
}

export const previewInputSchema = suiteInputSchema.extend({
  suite: z.unknown().transform(portableSuite),
});

export function suiteRequest(
  input: SuiteInput,
  step: Step,
  plugin: PluginDescriptor | undefined,
  requestId: string,
) {
  const { collection, stepId, followStepId } = step;
  const adapter = operation(step);
  const issue = suiteCapabilityProblem(adapter, plugin, step);
  if (issue) throw Error(issue);
  const chain = plugin!.chains.find((c) => c.id === collection.chainId)!;
  if (chain.revision !== collection.revision)
    throw Error("链路修订变化，请核对后显式更新");
  portableJson(step);
  const { executable, projectPath, port, version, materialsPath } =
    resolveStepEnvironment(input, stepId);
  if (version && !chain.targetSchema.properties?.version)
    throw Error("当前执行器不支持核验指定版本，请更新后重新预览");
  const target = {
    executable,
    projectPath,
    port,
    ...adapter.options(step),
    ...(version && { version }),
    ...(materialsPath &&
      chain.targetSchema.properties?.materialsPath && { materialsPath }),
  };
  return requestSchema.parse({
    requestId,
    chainId: chain.id,
    title: collection.title,
    collection,
    definitions: selectedDefinitions(collection, chain.cases),
    target,
    suite: {
      runId: input.requestId,
      stepId,
      ...(followStepId && { followStepId }),
    },
  });
}
