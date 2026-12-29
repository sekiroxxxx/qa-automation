import { z } from "zod";
import {
  identifierSchema,
  type PluginDescriptor,
  type Suite,
} from "@qa/automation-contracts";

type Step = Suite["steps"][number];
const editorOptions = z.strictObject({});
const buildOptions = z.strictObject({
  mode: z.enum(["build", "configuration"]),
  platforms: z.array(identifierSchema).min(1),
});

// The plugin and chain identify the operation. Capabilities only tell us
// whether this installation can carry it out with the expected evidence.
export const suiteAdapters = [
  {
    kind: "editor",
    pluginId: "pink-editor",
    chainId: "editor",
    grouped: false,
    verification: "supportsItemVerification",
    options(step: Step) {
      if (step.collection.groups) throw Error("编辑器步骤不支持编组");
      return editorOptions.parse(step.options ?? {});
    },
  },
  {
    kind: "build",
    pluginId: "pink-build",
    chainId: "build",
    grouped: true,
    verification: "supportsPlatformVerification",
    options(step: Step) {
      return buildOptions.parse(step.options);
    },
  },
] as const;
export type SuiteAdapter = (typeof suiteAdapters)[number];

export function suiteAdapterFor(pluginId: string, chainId: string) {
  return suiteAdapters.find(
    (a) => a.pluginId === pluginId && a.chainId === chainId,
  );
}

export function suiteCapabilityProblem(
  adapter: SuiteAdapter,
  plugin: PluginDescriptor | undefined,
  step?: Step,
): string | undefined {
  if (!plugin) return "未加载执行器：" + adapter.pluginId;
  if (plugin.id !== adapter.pluginId) return "执行器与业务不匹配";
  const chains = plugin.chains.filter((c) => c.id === adapter.chainId);
  if (chains.length !== 1) return "执行链路缺失或重复：" + adapter.chainId;
  const [chain] = chains;
  if (chain.selectionMode !== "cases" || !chain.supportsSuite)
    return "链路不支持整轮用例执行";
  if (!chain.supportsResolveStart) return "缺少原请求受理核对能力";
  if (!chain[adapter.verification]) return "缺少本业务要求的核验能力";
  // A new build draft starts grouped. Existing flat requests remain valid.
  if (
    (step ? step.collection.groups : adapter.grouped) &&
    !chain.supportsExecutionGroups
  )
    return "链路不支持编组执行";
}
