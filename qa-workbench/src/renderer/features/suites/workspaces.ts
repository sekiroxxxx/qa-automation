import type { ComponentType } from "react";
import type {
  CaseDefinition,
  PluginDescriptor,
  Suite,
} from "@qa/automation-contracts";
import type { SuiteStepPlan, SuiteReport } from "../../../shared/suite";
import {
  suiteAdapterFor,
  suiteCapabilityProblem,
} from "../../../domain/automation/suite";
import {
  Builder,
  EditorCases,
  Overrides,
  type EditorProps,
} from "./StepEditor";
import { isBuildReport, PinkBuildSummary } from "./PinkBuildSummary";
import { member, uid, type Business, type Chain, type Step } from "./model";

// A workspace references actions. Only the plugin/chain pair identifies a
// saved step; page IDs, display labels and the installed order never do.
type ReportRow = SuiteReport["steps"][number];
type Action = {
  pluginId: string;
  chainId: string;
  product: string;
  name: string;
  unit: string;
  hint: string;
  Editor: ComponentType<EditorProps>;
  Parameters?: ComponentType<{ step: Step; definitions: CaseDefinition[] }>;
  summary?: (
    plan: SuiteStepPlan,
    row: ReportRow,
  ) => ComponentType<{ plan: SuiteStepPlan; row: ReportRow }> | undefined;
  initial: (
    chain: Chain,
  ) => Pick<Step["collection"], "cases" | "groups"> & Pick<Step, "options">;
  standalone: string;
  detached: (step: Step) => string;
  options?: (step: Step) => string;
  instance?: string;
  followByDefault?: (source: Action) => boolean;
};

const editor: Action = {
  pluginId: "pink-editor",
  chainId: "editor",
  product: "PinK",
  name: "编辑器",
  unit: "用例",
  hint: "选择用例后，先预览操作和检查项。",
  Editor: EditorCases,
  Parameters: Overrides,
  initial: (chain) => ({
    cases: chain.cases.length === 1 ? [member(chain.cases[0])] : [],
  }),
  instance: "pink",
  standalone: "仅接入已有实例",
  detached: () => "独立接入已有实例",
};
const build: Action = {
  pluginId: "pink-build",
  chainId: "build",
  product: "PinK",
  name: "构建",
  unit: "字段",
  hint: "选择平台和执行方式，可将多个字段放入同一组合。",
  Editor: Builder,
  initial: (chain) => ({
    cases: [],
    groups: [{ groupId: uid(), title: "组合 1", members: [] }],
    options: {
      mode: chain.targetDefaults.mode,
      platforms: Array.isArray(chain.targetDefaults.platforms)
        ? [...chain.targetDefaults.platforms]
        : [],
    },
  }),
  summary: (p, row) => (isBuildReport(p, row) ? PinkBuildSummary : undefined),
  instance: "pink",
  followByDefault: (previous) => previous === editor,
  standalone: "独立执行，可启动 PinK",
  detached: (step) =>
    step.options?.mode === "configuration"
      ? "改为独立配置检查，允许启动 PinK，不提交构建"
      : "改为独立构建，允许启动 PinK",
  options: (step) =>
    [
      (step.options?.platforms as string[]).join("、"),
      step.options?.mode === "configuration"
        ? "配置检查 · 恢复初态"
        : "真实构建 · 正常结束保留末组设置",
    ].join(" / "),
};

// These links deliberately keep the existing routes, button order, and
// draft keys. Installing a plugin alone does not add a route or grant access.
export const titleOf = (a: Action) => a.product + " " + a.name;
const actions: readonly Action[] = [editor, build];
export const workspaces = [
  { id: "editor", icon: "device", title: titleOf(editor), actions: [editor] },
  { id: "build", icon: "library", title: titleOf(build), actions: [build] },
] as const;
export const suiteWorkspace = { title: "测试集合", actions: [editor, build] };
export type Scope = (typeof workspaces)[number]["id"] | "suite" | "repeat";
export const scopeTitle = (scope: Scope) =>
  scope === "suite"
    ? suiteWorkspace.title
    : scope === "repeat"
      ? "复验草稿"
      : workspaces.find((w) => w.id === scope)!.title;

function actionFor(step: Step) {
  const { pluginId, chainId } = step.collection;
  return actions.find((a) => a.pluginId === pluginId && a.chainId === chainId);
}

// Historical explanations require a known shape, but never a live plugin.
export function recordedAction(step: Step) {
  const action = actionFor(step);
  if (!action) return;
  const adapter = suiteAdapterFor(action.pluginId, action.chainId);
  if (!adapter) return;
  try {
    adapter.options(step);
    return action;
  } catch {
    return;
  }
}

export function impact(action: Action, step: Step) {
  return [
    step.followStepId ? "仅续接上一步实例" : action.standalone,
    action.options?.(step),
  ]
    .filter(Boolean)
    .join(" / ");
}

export type Entry = { action: Action; business?: Business; problem?: string };
function resolveAction(
  action: Action,
  plugins: PluginDescriptor[],
  step?: Step,
): Entry {
  const adapter = suiteAdapterFor(action.pluginId, action.chainId);
  if (!adapter) return { action, problem: "缺少集合业务适配" };
  const matches = plugins.filter((p) => p.id === action.pluginId);
  if (matches.length > 1)
    return { action, problem: "执行器编号重复，请检查目录" };
  const [plugin] = matches;
  const problem = suiteCapabilityProblem(adapter, plugin, step);
  if (problem) return { action, problem };
  const chain = plugin.chains.find((c) => c.id === action.chainId)!;
  return { action, business: { plugin, chain } };
}

export function entriesFor(
  workspace: { actions: readonly Action[] },
  plugins: PluginDescriptor[],
) {
  return workspace.actions.map((action) => resolveAction(action, plugins));
}

export function stepEntry(step: Step, plugins: PluginDescriptor[]) {
  const action = actionFor(step);
  if (!action)
    return {
      problem: "未登记此业务的工作区",
      action: undefined,
      business: undefined,
    };
  return resolveAction(action, plugins, step);
}

export function createStep({ action, business }: Entry): Step {
  if (!business) throw Error("当前动作不可用");
  const { cases, groups, options } = action.initial(business.chain);
  return {
    stepId: uid(),
    collection: {
      id: uid(),
      pluginId: action.pluginId,
      chainId: action.chainId,
      title: titleOf(action),
      revision: business.chain.revision,
      cases,
      ...(groups && { groups }),
    },
    ...(options && { options }),
  };
}

// A compatible pair shares the current suite environment. Preserve the
// follow intent even when a revision is stale: it blocks preview separately
// and must never silently convert the next step into an independent launch.
export function canFollow(source: Step, next: Step) {
  const from = actionFor(source),
    to = actionFor(next);
  return !!from?.instance && from.instance === to?.instance;
}

export function appendStep(suite: Suite, step: Step) {
  const previous = suite.steps.at(-1);
  const next = { ...structuredClone(step), stepId: uid() };
  const action = actionFor(next);
  if (previous) {
    const source = actionFor(previous);
    if (
      source &&
      action?.followByDefault?.(source) &&
      canFollow(previous, next)
    )
      next.followStepId = previous.stepId;
  }
  return { ...suite, steps: [...suite.steps, next] };
}
