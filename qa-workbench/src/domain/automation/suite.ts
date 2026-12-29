import { z } from "zod";
import {
  identifierSchema,
  suiteSchema,
  requestSchema,
  type PluginDescriptor,
  type Suite,
} from "@qa/automation-contracts";
import { selectedDefinitions } from "./stableCases.js";
import { isAbsolutePath } from "../../shared/platformPaths.js";

const absolute = z
  .string()
  .refine((s) => isAbsolutePath(s), "需要本机绝对路径");
export const suiteInputSchema = z.strictObject({
  requestId: z.uuid(),
  draftId: identifierSchema,
  inputRev: z.number().int().nonnegative(),
  suite: suiteSchema,
  environment: z.strictObject({
    executable: absolute,
    projectPath: absolute,
    port: z.number().int().min(1024).max(65535),
    version: z.string().trim().min(1).optional(),
    materialsPath: absolute.optional(),
  }),
  // A repeat is a separate request, including when only one step is selected.
  repeatOf: z.uuid().optional(),
});
export type SuiteInput = z.infer<typeof suiteInputSchema>;

// First adapter: PinK static chains. No local bindings from a shared file.
const buildOptions = z.strictObject({
  mode: z.enum(["build", "configuration"]),
  platforms: z.array(identifierSchema).min(1),
});
export function suiteRequest(
  input: SuiteInput,
  step: Suite["steps"][number],
  plugin: PluginDescriptor | undefined,
  requestId: string,
) {
  const { collection, stepId, options, followStepId } = step;
  const chain = plugin?.chains.find((c) => c.id === collection.chainId);
  if (
    !chain?.supportsSuite ||
    !chain.supportsResolveStart ||
    !(chain.supportsItemVerification || chain.supportsPlatformVerification)
  )
    throw Error(stepId + " 缺少整轮执行、核验或受理查询能力");
  if (chain.revision !== collection.revision)
    throw Error(stepId + " 链路修订变化，请核对后显式更新");
  const business = chain.supportsPlatformVerification
    ? buildOptions.parse(options)
    : z.strictObject({}).parse(options ?? {});
  for (const value of [collection, step.materialIds]) {
    JSON.stringify(value, (_, v) => {
      if (
        typeof v === "string" &&
        (isAbsolutePath(v, "win32") ||
          isAbsolutePath(v, "posix") ||
          /^file:\/\//i.test(v))
      )
        throw Error("请从本机绑定绝对路径");
      return v;
    });
  }
  const { executable, projectPath, port, version, materialsPath } =
    input.environment;
  if (version && !chain.targetSchema.properties?.version)
    throw Error(stepId + " 当前执行器不支持核验指定版本，请更新后重新预览");
  const target = {
    executable,
    projectPath,
    port,
    ...business,
    ...(version && { version }),
    ...(materialsPath &&
      chain.targetSchema.properties?.materialsPath && { materialsPath }),
  };
  const definitions = selectedDefinitions(collection, chain.cases);
  return requestSchema.parse({
    requestId,
    chainId: chain.id,
    title: collection.title,
    collection,
    definitions,
    target,
    suite: {
      runId: input.requestId,
      stepId,
      ...(followStepId && { followStepId }),
    },
  });
}
