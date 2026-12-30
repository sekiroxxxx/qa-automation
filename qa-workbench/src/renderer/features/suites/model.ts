import { z } from "zod";
import {
  collectionMembers,
  identifierSchema,
  suiteSchema,
  type CaseDefinition,
  type CollectionMember,
  type PluginDescriptor,
  type Suite,
} from "@qa/automation-contracts";

import {
  portableSuite,
  resolveStepEnvironment,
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
export type Chain = PluginDescriptor["chains"][number];
export type Business = { plugin: PluginDescriptor; chain: Chain };
export const uid = () => crypto.randomUUID();
export const storageKey = (scope: string) => "pink-suite.v1." + scope;
export const environmentSchema = z.object({
  executable: z.string(),
  projectPath: z.string(),
  port: z.string(),
  version: z.string(),
  materialsPath: z.string(),
});
export type Environment = z.infer<typeof environmentSchema>;
const stepEnvironments = z
  .record(identifierSchema, environmentSchema)
  .optional();
// A saved local revision may carry machine-specific overrides. The public
// v1 suite stays strict and is always stored separately in an editing draft.
export const shelfSchema = z.array(
  suiteSchema.safeExtend({ stepEnvironments }),
);
export type LocalSuite = z.infer<typeof shelfSchema>[number];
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
  stepEnvironments,
});
export type Draft = z.infer<typeof draftSchema>;
export function newDraft(
  local: LocalSuite = {
    schemaVersion: 1,
    id: uid(),
    title: "未命名集合",
    revision: 1,
    steps: [],
  },
  repeatOf?: string,
): Draft {
  const { stepEnvironments, ...suite } = structuredClone(local);
  return {
    draftId: uid(),
    inputRev: 0,
    suite,
    stepEnvironments,
    repeatOf,
  };
}
export function overrideFor(
  local: Pick<Draft, "stepEnvironments">,
  id: string,
) {
  const map = local.stepEnvironments;
  return map && Object.hasOwn(map, id) ? map[id] : undefined;
}

export function withOverride(
  draft: Draft,
  id: string,
  env?: Environment,
): Draft {
  const map = { ...draft.stepEnvironments };
  if (env) map[id] = { ...env };
  else delete map[id];
  return {
    ...draft,
    stepEnvironments: Object.keys(map).length ? map : undefined,
  };
}

export function previewBindings(draft: Draft, fallback: Environment) {
  const overrides = Object.entries(draft.stepEnvironments ?? {}).map(
    ([id, value]) => [id, binding(value)] as const,
  );
  // The transport always requires a default. Don't depend on an unrelated
  // installation when every step has its own complete binding.
  const usesDefault = draft.suite.steps.some(
    (s) => !overrideFor(draft, s.stepId),
  );
  return {
    environment:
      usesDefault || !overrides.length ? binding(fallback) : overrides[0][1],
    ...(overrides.length && {
      stepEnvironments: Object.fromEntries(overrides),
    }),
  };
}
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
  latest?: StableCase,
): StableCase {
  if (
    latest &&
    (!step.source ||
      latest.stable.familyId !== step.source.familyId ||
      latest.stable.revision < step.source.revision ||
      latest.collection.pluginId !== b.plugin.id ||
      latest.collection.chainId !== b.chain.id)
  )
    throw Error("当前步骤的来源与待保存的修订不一致。");
  const collection = {
    ...structuredClone(step.collection),
    id: uid(),
    title: title.trim(),
  };
  if (revisionDifferences(step, b.chain).length)
    throw Error("请先核对并更新当前步骤的目录修订。");
  const definitions = selectedDefinitions(collection, b.chain.cases);
  portableSuite({
    ...newDraft().suite,
    steps: [{ ...step, collection }].map(
      ({ requires, followStepId, ...s }) => s,
    ),
  });
  return {
    collection,
    definitions: structuredClone(definitions),
    pluginName: b.plugin.name,
    target: structuredClone({
      options: step.options,
      materialIds: step.materialIds,
    }),
    stable: {
      familyId: latest?.stable.familyId ?? uid(),
      revision: (latest?.stable.revision ?? 0) + 1,
      source: "PinK 工作区",
      ...(latest && { parentRevision: step.source?.revision }),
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
  portableSuite({ ...newDraft().suite, steps: [standalone] });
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
  plugins?: PluginDescriptor[],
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
    equalData(
      Object.keys(plan.input.stepEnvironments ?? {}).sort(),
      Object.keys(input.stepEnvironments ?? {}).sort(),
    ) &&
    equalData(plan.input.suite, input.suite) &&
    plan.input.requestId === input.requestId &&
    plan.input.repeatOf === input.repeatOf &&
    plan.steps.length === input.suite.steps.length &&
    plan.steps.every(({ request, preview }, i) => {
      const s = input.suite.steps[i];
      const wanted = resolveStepEnvironment(input, s.stepId);
      const resolved = resolveStepEnvironment(plan.input, s.stepId);
      // The host resolves .app bundles and symlinks. Reuse its request mapper
      // with the resolved paths, but never use a current catalog for history.
      if (
        plugins &&
        !equalData(
          request,
          suiteRequest(
            plan.input,
            s,
            plugins.find((plugin) => plugin.id === s.collection.pluginId),
            request.requestId,
          ),
        )
      )
        return false;
      return (
        equalData(request.collection, s.collection) &&
        request.suite?.followStepId === s.followStepId &&
        resolved.port === wanted.port &&
        resolved.version === wanted.version &&
        resolved.materialsPath === wanted.materialsPath &&
        request.target.port === resolved.port &&
        request.target.projectPath === resolved.projectPath &&
        request.target.executable === resolved.executable &&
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
