import { z } from "zod";
import {
  collectionMembers,
  suiteSchema,
  type CaseDefinition,
  type CollectionMember,
  type PluginDescriptor,
  type Suite,
} from "@qa/automation-contracts";
import { isAbsolutePath } from "../../../shared/platformPaths.js";
import {
  suiteInputSchema,
  suiteRequest,
} from "../../../domain/automation/suite";
import type { SuiteReport, SuitePlan } from "../../../shared/suite";
import {
  selectStableCase,
  selectedDefinitions,
  type StableCase,
} from "../../../domain/automation/stableCases";
export type Step = Suite["steps"][number];
export type Kind = "editor" | "build";
export type Scope = Kind | "suite" | "repeat";
export type Chain = PluginDescriptor["chains"][number];
export type Business = { kind: Kind; plugin: PluginDescriptor; chain: Chain };
export const names = {
  editor: "PinK 编辑器",
  build: "PinK 构建",
  suite: "测试集合",
  repeat: "复验草稿",
};
// Static product adapters. The installed descriptors own the case catalog.
// A workbench build (including Creator-only releases) needs only src/.
const adapters = {
  editor: { pluginId: "pink-editor", chainId: "editor" },
  build: { pluginId: "pink-build", chainId: "build" },
};
export const uid = () => crypto.randomUUID();
export const storageKey = (scope: Scope) => "pink-suite.v1." + scope;
export const environmentSchema = z.object({
  executable: z.string(),
  projectPath: z.string(),
  port: z.string(),
  version: z.string(),
  materialsPath: z.string(),
});
export type Environment = z.infer<typeof environmentSchema>;
export const emptyEnvironment = {
  executable: "",
  projectPath: "",
  port: "9222",
  version: "",
  materialsPath: "",
};
export function binding(env: Environment) {
  return suiteInputSchema.shape.environment.parse({
    executable: env.executable.trim(),
    projectPath: env.projectPath.trim(),
    port: Number(env.port),
    version: env.version.trim() || undefined,
    materialsPath: env.materialsPath.trim() || undefined,
  });
}
// An incomplete edit may have no steps yet. Validate the full contract on save,
// transfer and preview, not while the user is still selecting fields.
export const draftSchema = z.object({
  draftId: z.uuid(),
  inputRev: z.number().int().nonnegative(),
  suite: z.object({
    ...suiteSchema.shape,
    title: z.string(),
    steps: z.array(suiteSchema.shape.steps.element),
  }),
  repeatOf: z.uuid().optional(),
});
export type Draft = z.infer<typeof draftSchema>;
export function newDraft(
  suite: Suite = {
    schemaVersion: 1,
    id: uid(),
    title: "未命名集合",
    revision: 1,
    steps: [],
  },
  repeatOf?: string,
): Draft {
  return {
    draftId: uid(),
    inputRev: 0,
    suite: structuredClone(suite),
    repeatOf,
  };
}
export function catalog(plugins: PluginDescriptor[]): Business[] {
  return (["editor", "build"] as const).flatMap((kind) => {
    const { pluginId, chainId } = adapters[kind];
    const plugin = plugins.find((p) => p.id === pluginId);
    const chain = plugin?.chains.find(
      (c) =>
        c.id === chainId &&
        c.selectionMode === "cases" &&
        c.supportsSuite &&
        c.supportsResolveStart &&
        (kind === "editor"
          ? c.supportsItemVerification
          : c.supportsExecutionGroups && c.supportsPlatformVerification),
    );
    return plugin && chain ? [{ kind, plugin, chain }] : [];
  });
}
export function businessFor(available: Business[], step: Step) {
  return available.find(
    (b) =>
      b.plugin.id === step.collection.pluginId &&
      b.chain.id === step.collection.chainId,
  );
}
export const isEditor = (step: Step) =>
  step.collection.pluginId === adapters.editor.pluginId &&
  step.collection.chainId === adapters.editor.chainId;
export function member(def: CaseDefinition): CollectionMember {
  return {
    instanceId: uid(),
    caseId: def.id,
    caseRevision: def.revision,
    parameters: structuredClone(def.defaults),
  };
}
export function revisionDifferences(step: Step, chain: Chain) {
  const differences: string[] = [];
  if (step.collection.revision !== chain.revision)
    differences.push(
      "链路 " + step.collection.revision + " → " + chain.revision,
    );
  for (const m of collectionMembers(step.collection)) {
    const def = chain.cases.find((c) => c.id === m.caseId);
    if (!def || m.caseRevision !== def.revision)
      differences.push(
        (def?.title ?? m.caseId) +
          " " +
          m.caseRevision +
          " → " +
          (def?.revision ?? "目录中已移除"),
      );
  }
  return [...new Set(differences)];
}
export function missingCases(step: Step, chain: Chain) {
  return new Set(
    collectionMembers(step.collection)
      .filter((m) => !chain.cases.some((d) => d.id === m.caseId))
      .map((m) => m.caseId),
  );
}
export function updateRevision(
  step: Step,
  chain: Chain,
  removeMissing = false,
) {
  const next = structuredClone(step);
  next.collection.revision = chain.revision;
  if (removeMissing) {
    const missing = missingCases(step, chain);
    const keep = (m: CollectionMember) => !missing.has(m.caseId);
    next.collection.cases = next.collection.cases.filter(keep);
    for (const g of next.collection.groups ?? [])
      g.members = g.members.filter(keep);
  }
  for (const m of collectionMembers(next.collection)) {
    const def = chain.cases.find((c) => c.id === m.caseId);
    if (!def)
      throw Error(m.caseId + " 已移除，请先移除该用例或选择其他执行器。");
    m.caseRevision = def.revision;
  }
  return next;
}
export function createStep({ kind, plugin, chain }: Business): Step {
  return {
    stepId: uid(),
    collection: {
      id: uid(),
      pluginId: plugin.id,
      chainId: chain.id,
      title: names[kind],
      revision: chain.revision,
      cases:
        kind === "editor" && chain.cases.length === 1
          ? [member(chain.cases[0])]
          : [],
      ...(kind === "build" && {
        groups: [{ groupId: uid(), title: "组合 1", members: [] }],
      }),
    },
    ...(kind === "build" && {
      options: {
        mode: chain.targetDefaults.mode,
        platforms: Array.isArray(chain.targetDefaults.platforms)
          ? chain.targetDefaults.platforms
          : [],
      },
    }),
  };
}
export function appendStep(suite: Suite, step: Step) {
  const previous = suite.steps.at(-1);
  const next = { ...structuredClone(step), stepId: uid() };
  if (previous && !isEditor(next) && isEditor(previous))
    next.followStepId = previous.stepId;
  return { ...suite, steps: [...suite.steps, next] };
}
export function relationProblem(steps: Step[]) {
  return steps.findIndex(
    (s, i) =>
      (!!s.followStepId && s.followStepId !== steps[i - 1]?.stepId) ||
      s.requires?.some((k) => !steps.slice(0, i).some((p) => p.stepId === k)),
  );
}
export function valueText(value: unknown): string {
  return value === undefined
    ? "未上报"
    : typeof value === "string"
      ? value || "空字符串"
      : JSON.stringify(value);
}
export function problem(e: unknown) {
  if (e instanceof z.ZodError) {
    const issue = e.issues[0];
    const prefix =
      issue.path[0] === "steps" && typeof issue.path[1] === "number"
        ? "步骤 " + (issue.path[1] + 1) + " · "
        : "";
    return prefix + "请核对 " + issue.path.join(".") + " " + issue.message;
  }
  return e instanceof Error ? e.message : String(e);
}
export function portable(raw: unknown) {
  const suite = suiteSchema.parse(raw);
  // Reject dropped keys and paths, including those nested in business parameters.
  const serialized = JSON.stringify(suite, (_, v) => {
    if (
      typeof v === "string" &&
      (isAbsolutePath(v, "posix") ||
        isAbsolutePath(v, "win32") ||
        /^file:\/\//i.test(v))
    )
      throw Error("集合中含本机路径，请改用本机环境或材料引用。");
    return v;
  });
  if (!equalData(JSON.parse(serialized), raw))
    throw Error("集合含未识别的字段，未保存或载入。请核对文件版本。");
  if (!suite.title.trim()) throw Error("请填写集合名称。");
  for (const [i, s] of suite.steps.entries()) {
    const opt = s.options ?? {};
    if (
      isEditor(s)
        ? Object.keys(opt).length || s.collection.groups
        : typeof opt.mode !== "string" ||
          !["build", "configuration"].includes(opt.mode) ||
          !Array.isArray(opt.platforms) ||
          !opt.platforms.length ||
          opt.platforms.some((v) => typeof v !== "string") ||
          Object.keys(opt).some((k) => !["mode", "platforms"].includes(k))
    )
      throw Error("步骤 " + (i + 1) + " 的业务类型、平台或执行方式无效。");
    if (s.collection.groups?.some((g) => !g.members.length))
      throw Error("步骤 " + (i + 1) + " 有空组合，请选入字段。");
  }
  return suite;
}
export function equalData(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (
    !a ||
    !b ||
    typeof a !== "object" ||
    typeof b !== "object" ||
    Array.isArray(a) !== Array.isArray(b)
  )
    return false;
  const entries = (o: object) =>
    Object.entries(o).filter(([, v]) => v !== undefined);
  return (
    entries(a).length === entries(b).length &&
    entries(a).every(
      ([k, v]) =>
        Object.hasOwn(b, k) && equalData(v, (b as Record<string, unknown>)[k]),
    )
  );
}
export function edited(draft: Draft, suite: Suite, saved: Suite[]): Draft {
  const latest = saved
    .filter((s) => s.id === suite.id)
    .reduce((n, s) => Math.max(n, s.revision), 0);
  return {
    ...draft,
    inputRev: draft.inputRev + 1,
    suite: { ...suite, revision: Math.max(suite.revision, latest + 1) },
  };
}
export function stableSnapshot(
  step: Step,
  b: Business,
  title: string,
  previous?: StableCase,
): StableCase {
  const collection = {
    ...structuredClone(step.collection),
    id: uid(),
    title: title.trim(),
  };
  if (revisionDifferences(step, b.chain).length)
    throw Error("请先核对并更新当前步骤的目录修订。");
  const definitions = selectedDefinitions(collection, b.chain.cases);
  portable({
    ...newDraft().suite,
    steps: [{ ...step, collection }].map(
      ({ requires, followStepId, ...s }) => s,
    ),
  });
  return {
    collection,
    definitions: structuredClone(definitions),
    pluginName: b.plugin.name,
    target: { options: step.options, materialIds: step.materialIds },
    stable: {
      familyId: previous?.stable.familyId ?? uid(),
      revision: (previous?.stable.revision ?? 0) + 1,
      source: "PinK 工作区",
      ...(previous && { parentRevision: previous.stable.revision }),
    },
  };
}
export function applyStable(step: Step, b: Business, entry: StableCase): Step {
  const { collection, stable, target } = selectStableCase(entry, {
    pluginId: b.plugin.id,
    chainId: b.chain.id,
    revision: b.chain.revision,
    staticCases: b.chain.cases,
  });
  const candidate = {
    ...step,
    collection,
    source: { familyId: stable.familyId, revision: stable.revision },
    options:
      target.options === undefined
        ? step.options
        : z.record(z.string(), z.unknown()).parse(target.options),
    materialIds:
      target.materialIds === undefined
        ? undefined
        : z.array(z.string()).parse(target.materialIds),
  };
  const { requires, followStepId, ...standalone } = candidate;
  portable({ ...newDraft().suite, steps: [standalone] });
  return candidate;
}
// The host inspects the original settlement. Today's evidence cannot grant
// permission to repeat, even when all the projected step details look safe.
export function repeatBlock(report: SuiteReport) {
  if (report.canRepeat === true && report.finishedAt) return;
  return (
    report.repeatBlockedReason ||
    (report.canRepeat === undefined
      ? "宿主未提供复验资格，请更新宿主后重新核对。"
      : "原轮受理或收尾待核对，暂不可复验。")
  );
}
export function repeatSelection(suite: Suite, chosen: string[]) {
  const selected = new Set(chosen);
  // requires is a result dependency. Following a window is an independent choice.
  for (const s of [...suite.steps].reverse())
    if (selected.has(s.stepId)) s.requires?.forEach((k) => selected.add(k));
  const steps = suite.steps.filter((s) => selected.has(s.stepId));
  const detached = steps.filter(
    (s) => s.followStepId && !selected.has(s.followStepId),
  );
  return {
    steps: steps.map((s) =>
      detached.includes(s) ? { ...s, followStepId: undefined } : s,
    ),
    detached,
    dependencies: steps.filter((s) => !chosen.includes(s.stepId)),
  };
}
export function matchingPlan(
  plan: SuitePlan,
  input: SuitePlan["input"],
  available?: Business[],
) {
  const c = plan.confirmation;
  return (
    c.requestId === input.requestId &&
    c.draftId === input.draftId &&
    c.inputRev === input.inputRev &&
    plan.input.draftId === input.draftId &&
    plan.input.inputRev === input.inputRev &&
    plan.input.environment.port === input.environment.port &&
    plan.input.environment.version === input.environment.version &&
    plan.input.environment.materialsPath === input.environment.materialsPath &&
    equalData(plan.input.suite, input.suite) &&
    plan.input.requestId === input.requestId &&
    plan.input.repeatOf === input.repeatOf &&
    plan.steps.length === input.suite.steps.length &&
    plan.steps.every(({ request, preview }, i) => {
      const s = input.suite.steps[i];
      // The host resolves .app bundles and symlinks. Reuse its request mapper
      // with the resolved paths, but never use a current catalog for history.
      if (
        available &&
        !equalData(
          request,
          suiteRequest(
            plan.input,
            s,
            businessFor(available, s)?.plugin,
            request.requestId,
          ),
        )
      )
        return false;
      return (
        equalData(request.collection, s.collection) &&
        request.suite?.followStepId === s.followStepId &&
        request.target.port === plan.input.environment.port &&
        request.target.projectPath === plan.input.environment.projectPath &&
        request.target.executable === plan.input.environment.executable &&
        request.suite?.stepId === s.stepId &&
        request.suite.runId === c.requestId &&
        request.requestId === preview.requestId &&
        preview.pluginId === s.collection.pluginId &&
        preview.chainId === s.collection.chainId
      );
    })
  );
}
export function nameForStep(step: Step) {
  return step.collection.title;
}
