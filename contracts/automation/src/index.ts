import { z } from "zod";
import {
  archiveStateSchema,
  diagnosticSchema,
  identifierSchema as id,
  instanceRefSchema,
  reportStateSchema,
  sessionRefSchema,
  targetUsesSchema,
  type DraftScope,
  type StartResolution,
} from "./coordination.js";
export * from "./coordination.js";
import { suiteStepRefSchema, suiteHandoffSchema, suiteMaterialsSchema, type SuiteContinuation } from "./handoff.js";
export * from "./handoff.js";

export type ParameterSchema = {
  type?: string;
  title?: string;
  description?: string;
  format?: string;
  enumLabels?: Record<string, string>;
  const?: unknown;
  enum?: unknown[];
  oneOf?: ParameterSchema[];
  properties?: Record<string, ParameterSchema>;
  additionalProperties?: boolean | ParameterSchema;
  items?: ParameterSchema;
  required?: string[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  pattern?: string;
  "x-reference"?: string;
};
const text = z.string();
const values = z.record(z.string(), z.unknown());
const schema = values as z.ZodType<ParameterSchema>;
export const caseSchema = z.object({
  id,
  title: text,
  summary: text,
  revision: text,
  parameters: schema,
  fieldGroups: z
    .array(z.object({ title: text, fieldIds: z.array(text) }))
    .optional(),
  groupScopes: z.array(z.object({ id, title: text.min(1) })).optional(),
  defaults: values,
  steps: z.array(z.object({ title: text, action: text, expected: text })),
  platforms: z.array(text).optional(),
  source: z.object({ kind: z.literal("prepared"), context: values }).optional(),
});
export type CaseDefinition = z.infer<typeof caseSchema>;
export const targetDefinitionsSchema = z.object({
  targetItemId: id,
  definitions: z.array(caseSchema),
});
export type TargetDefinitions = z.infer<typeof targetDefinitionsSchema>;
const preparationIdentity = {
  targetItemId: id.optional(),
  requestId: id.optional(),
};
function hasPreparationIdentityPair(value: {
  targetItemId?: string;
  requestId?: string;
}) {
  return (value.targetItemId === undefined) === (value.requestId === undefined);
}
export const prepareCasesRequestSchema = z
  .object({
    ...preparationIdentity,
    chainId: id,
    target: values,
  })
  .refine(hasPreparationIdentityPair, "按项目准备必须关联版本项和请求编号");
export type PrepareCasesRequest = z.infer<typeof prepareCasesRequestSchema>;
// Evidence only. Commands must be checked against the current host and operation.
export const lifecycleObservationSchema = z.object({
  operationId: text.min(1),
  requestId: text.optional(),
  taskId: text.optional(),
  targetItemId: text.optional(),
  stage: text.min(1),
  probe: text.optional(),
  version: text.optional(),
  projectPath: text.optional(),
  pid: z.number().int().positive().optional(),
  elapsedMs: z.number().nonnegative().optional(),
  historical: z.boolean().optional(),
  dispatch: z.enum(["not-opened", "open-issued", "not-submitted", "submitted", "unknown"]).optional(),
  scope: z.enum(["project", "shared"]).optional(),
  reason: text.optional(),
  detail: text.optional(),
  recovery: text.optional(),
  actions: z.array(z.enum(["recheck", "stop"])),
});
export type LifecycleObservation = z.infer<typeof lifecycleObservationSchema>;
export const prepareCasesResultSchema = z
  .object({
    ...preparationIdentity,
    sessionRef: sessionRefSchema.optional(),
    instanceRef: instanceRefSchema.optional(),
    dispatchHold: z.object({ reason: text.min(1), lifecycle: lifecycleObservationSchema.optional() }).optional(),
    status: z.enum(["ready", "partial", "failed"]),
    actualTarget: values.optional(),
    definitions: z.array(caseSchema),
    diagnostics: z.array(
      diagnosticSchema.partial({ code: true }).extend({
        targetId: text.optional(),
        reason: text.min(1),
      }),
    ),
  })
  .refine(hasPreparationIdentityPair, "按项目准备回报必须关联版本项和请求编号")
  .superRefine((result, ctx) => {
    if ((result.sessionRef || result.instanceRef) && !result.requestId)
      ctx.addIssue({ code: "custom", message: "现场引用缺少取例请求及目标项" });
    if (result.sessionRef && result.instanceRef)
      ctx.addIssue({ code: "custom", message: "业务取例引用与实例管理引用不能混用" });
    if (result.sessionRef && result.status === "failed")
      ctx.addIssue({ code: "custom", message: "失败取例不得签发业务取例引用" });
    if (result.instanceRef && result.status === "ready")
      ctx.addIssue({ code: "custom", message: "实例管理引用不能代替成功取例引用" });
    if (
      result.diagnostics.some(
        (d) => d.targetItemId && d.targetItemId !== result.targetItemId,
      )
    )
      ctx.addIssue({ code: "custom", message: "取例诊断与目标项不一致" });
    if (
      new Set(result.definitions.map((d) => d.id)).size !==
      result.definitions.length
    )
      ctx.addIssue({ code: "custom", message: "准备用例含重复编号" });
    if (result.status !== "ready" && !result.diagnostics.length)
      ctx.addIssue({ code: "custom", message: "准备未完成时需要给出原因" });
  });
export type PrepareCasesResult = z.infer<typeof prepareCasesResultSchema>;
export const memberSchema = z.object({
  instanceId: id,
  caseId: id,
  caseRevision: text.min(1).optional(),
  parameters: values,
});
export type CollectionMember = z.infer<typeof memberSchema>;
const executionGroupSchema = z.object({
  groupId: id,
  targetItemId: id.optional(),
  title: text.min(1),
  scopeId: id.optional(),
  members: z.array(memberSchema),
});
export type ExecutionGroup = z.infer<typeof executionGroupSchema>;
export function collectionMembers(collection: {
  cases: CollectionMember[];
  groups?: ExecutionGroup[];
}): CollectionMember[] {
  return (
    collection.groups?.flatMap((group) => group.members) ?? collection.cases
  );
}
export const collectionSchema = z
  .object({
    id,
    title: text.min(1),
    pluginId: id,
    chainId: id,
    revision: text,
    cases: z.array(memberSchema),
    groups: z.array(executionGroupSchema).optional(),
  })
  .superRefine((collection, ctx) => {
    if (collection.groups !== undefined) {
      if (collection.cases.length)
        ctx.addIssue({
          code: "custom",
          path: ["cases"],
          message: "编组集合仅在组内保存成员",
        });
      const groupIds = collection.groups.map((group) => group.groupId);
      if (new Set(groupIds).size !== groupIds.length)
        ctx.addIssue({
          code: "custom",
          path: ["groups"],
          message: "组合编号重复",
        });
    }
    const members = collectionMembers(collection);
    if (new Set(members.map((m) => m.instanceId)).size !== members.length)
      ctx.addIssue({ code: "custom", message: "集合内的成员实例编号重复" });
  });
export type Collection = z.infer<typeof collectionSchema>;

// A saved suite carries business inputs and pinned revisions, never a task permit.
export const suiteSchema = z.strictObject({
  schemaVersion: z.literal(1),
  id, title: text.min(1), revision: z.number().int().positive(),
  steps: z.array(z.strictObject({
    stepId: id,
    collection: collectionSchema,
    source: z.strictObject({ familyId: text.min(1), revision: z.number().int().positive() }).optional(),
    options: values.optional(),
    materialIds: z.array(text.min(1)).optional(),
    followStepId: id.optional(),
    requires: z.array(id).optional(),
  })).min(1),
}).superRefine(({steps}, ctx) => {
  const seen = new Set<string>();
  for (const [i, step] of steps.entries()) {
    if (seen.has(step.stepId) || step.requires?.some(key => !seen.has(key)) ||
        (step.followStepId && steps[i-1]?.stepId !== step.followStepId))
      ctx.addIssue({ code: "custom", message: "步骤编号重复、依赖非前序步骤或续接来源非上一步", path: ["steps",i] });
    const members = collectionMembers(step.collection);
    if (!members.length || members.some(m => !m.caseRevision))
      ctx.addIssue({ code: "custom", message: "需要固定用例及修订", path: ["steps",i] });
    seen.add(step.stepId);
  }
});
export type Suite = z.infer<typeof suiteSchema>;
export const queueDescriptorSchema = z.object({
  itemsKey: id,
  itemIdKey: id,
  resultFields: z
    .array(
      z.object({
        key: id,
        title: text,
        labels: z.record(text, text).optional(),
      }),
    )
    .optional(),
});
export type TargetQueue = z.infer<typeof queueDescriptorSchema>;
export type CaseTargets = TargetQueue;

/** Preserve the descriptor's row order. Labels, version numbers and paths are not identities. */
export function caseTargetIds(
  target: Record<string, unknown>,
  descriptor: CaseTargets,
): string[] {
  const rows = target[descriptor.itemsKey];
  if (!Array.isArray(rows) || !rows.length)
    throw new Error("多目标请求缺少目标项");
  const ids = rows.map((row) => id.parse(row?.[descriptor.itemIdKey]));
  if (new Set(ids).size !== ids.length) throw new Error("目标项编号重复");
  return ids;
}
export const setupActionRequestSchema = z.object({
  chainId: id,
  actionId: id,
  input: values,
});
export const setupActionResultSchema = z.object({
  lifecycle: z.array(lifecycleObservationSchema).optional(),
  hostId: id.optional(),
  message: text,
  items: z.array(z.object({ title: text, values })).optional(),
});
export type SetupActionRequest = z.infer<typeof setupActionRequestSchema>;
export type SetupActionResult = z.infer<typeof setupActionResultSchema>;
export const taskActionRequestSchema = z.object({
  requestId: id,
  actionId: id,
  targetId: id.optional(),
});
export type TaskActionRequest = z.infer<typeof taskActionRequestSchema>;
export const taskActionSchema = z.object({
  id,
  title: text,
  targetId: id.optional(),
});
export const pluginSchema = z.object({
  kind: z.literal("qa-automation-plugin"),
  protocolVersion: z.literal(1),
  id,
  name: text,
  version: text,
  chains: z.array(
    z
      .object({
        id,
        title: text,
        description: text,
        revision: text,
        selectionMode: z.enum(["cases", "target"]),
        supportsPrepareCases: z.boolean().optional(),
        supportsExecutionGroups: z.boolean().optional(),
        supportsGroupVerification: z.boolean().optional(),
        // One observation per selected instance, without a native submission.
        supportsItemVerification: z.boolean().optional(),
        // Each selected instance expands once per target.platforms entry.
        supportsPlatformVerification: z.boolean().optional(),
        supportsAutomaticBuild: z.boolean().optional(),
        supportsDiagnostics: z.boolean().optional(),
        supportsDraftScope: z.boolean().optional(),
        supportsResolveStart: z.boolean().optional(),
        supportsSuite: z.boolean().optional(),
        supportsReportState: z.boolean().optional(),
        supportsTargetUses: z.boolean().optional(),
        supportsSessionRefs: z.boolean().optional(),
        supportsDiscoveryReuse: z.boolean().optional(),
        targetQueue: queueDescriptorSchema.optional(),
        caseTargets: queueDescriptorSchema.optional(),
        setupActions: z
          .array(z.object({ id, title: text, inputSchema: schema }))
          .optional(),
        targetSchema: schema,
        targetDefaults: values,
        cases: z.array(caseSchema),
        presets: z.array(collectionSchema),
      })
      .refine(
        (chain) =>
          !chain.caseTargets ||
          (chain.selectionMode === "cases" && !chain.targetQueue),
        "按项用例与仅接入队列须分别声明",
      )
      .refine(
        (chain) => !chain.supportsItemVerification ||
          (chain.selectionMode === "cases" && !chain.supportsGroupVerification &&
            !chain.supportsPlatformVerification && !chain.supportsExecutionGroups &&
            !chain.caseTargets && !chain.targetQueue && !chain.supportsAutomaticBuild),
        "单项观察不能混用构建、平台展开或分组能力",
      )
      .refine(
        (chain) => !chain.supportsPlatformVerification ||
          (chain.selectionMode === "cases" && !chain.supportsGroupVerification &&
            !chain.caseTargets && !chain.targetQueue && !chain.supportsAutomaticBuild),
        "按平台展开的验证链路不能混用目标队列或组级验证",
      ),
  ),
});
export type PluginDescriptor = z.infer<typeof pluginSchema>;
function checkSnapshots(
  members: CollectionMember[],
  definitions: CaseDefinition[],
  requireRevision: boolean,
  ctx: z.RefinementCtx,
) {
  const byId = new Map(definitions.map((d) => [d.id, d]));
  if (byId.size !== definitions.length)
    ctx.addIssue({ code: "custom", message: "定义快照编号重复" });
  for (const member of members) {
    const snapshot = byId.get(member.caseId);
    if (
      (requireRevision || member.caseRevision !== undefined || snapshot) &&
      (!snapshot || snapshot.revision !== member.caseRevision)
    )
      ctx.addIssue({
        code: "custom",
        message: "成员与定义快照修订不一致：" + member.caseId,
      });
  }
  if (definitions.some((d) => !members.some((m) => m.caseId === d.id)))
    ctx.addIssue({ code: "custom", message: "请求中含未选用的定义快照" });
}
export const requestSchema = z
  .object({
    requestId: id,
    title: text.min(1),
    chainId: id,
    target: values,
    collection: collectionSchema,
    suite: suiteStepRefSchema.optional(),
    definitions: z.array(caseSchema).optional(),
    targetDefinitions: z.array(targetDefinitionsSchema).optional(),
  })
  .superRefine((request, ctx) => {
    if (
      request.target.buildMode === "automatic" &&
      (request.collection.cases.length ||
        request.collection.groups !== undefined ||
        request.definitions !== undefined ||
        request.targetDefinitions !== undefined)
    )
      ctx.addIssue({ code: "custom", message: "自动构建仅接受目标队列与规则" });
    const groups = request.collection.groups;
    if (!request.targetDefinitions) {
      if (groups?.some((g) => g.targetItemId !== undefined))
        ctx.addIssue({ code: "custom", message: "按项组合缺少按项目录" });
      checkSnapshots(
        collectionMembers(request.collection),
        request.definitions ?? [],
        false,
        ctx,
      );
      return;
    }
    if (request.definitions !== undefined || !groups) {
      ctx.addIssue({
        code: "custom",
        message: "按项定义须与按项组合一起提交，不能混用单目标定义",
      });
      return;
    }
    const byTarget = new Map(
      request.targetDefinitions.map((d) => [d.targetItemId, d.definitions]),
    );
    if (
      byTarget.size !== request.targetDefinitions.length ||
      groups.some((g) => !g.targetItemId || !byTarget.has(g.targetItemId))
    )
      ctx.addIssue({ code: "custom", message: "组合缺少唯一的目标项目录" });
    for (const [itemId, defs] of byTarget) {
      const members = groups
        .filter((g) => g.targetItemId === itemId)
        .flatMap((g) => g.members);
      checkSnapshots(members, defs, true, ctx);
    }
  });
export type TaskRequest = z.infer<typeof requestSchema>;
const previewStatus = z.enum(["ready", "blocked", "not-applicable", "pending"]);
const submissionCount = z.number().int().nonnegative().nullable();
// The platform plan validates build vs configuration against the requested
// mode. Creator's group and single-item manifests always require native proof.
export const executionVerificationSchema = z.object({
  checks: z.array(z.object({
    id: text.regex(/\S/),
    title: text.regex(/\S/),
    required: z.boolean(),
    expected: z.unknown().optional(),
  })).refine(
    (rows) => new Set(rows.map((row) => row.id)).size === rows.length &&
      rows.some((row) => row.required),
    "验证清单须包含必需检查，且检查编号不能重复",
  ),
  uncovered: z.array(text.min(1)).optional(),
});
const expectedItemSchema = z.object({
  id,
  platformId: id.optional(),
  verification: executionVerificationSchema.optional(),
  targetItemId: id.optional(),
  groupId: id.optional(),
  instanceId: id.optional(),
  title: text.optional(),
});
export type ExpectedItem = z.infer<typeof expectedItemSchema>;
export const automaticPlanSchema = z.object({
  platformScope: z.literal("all"),
  groupingRevision: text.min(1),
  // Persist the requirement before the groups exist, including for offline readers.
  requiresGroupVerification: z.literal(true).optional(),
  targets: z
    .array(
      z.object({
        targetItemId: id,
        project: z.discriminatedUnion("source", [
          z.object({
            source: z.literal("template"),
            template: text.min(1),
            expectedProjectPath: text.min(1),
          }),
          z.object({ source: z.literal("existing"), projectPath: text.min(1) }),
        ]),
      }),
    )
    .min(1),
});
export type AutomaticPlan = z.infer<typeof automaticPlanSchema>;
// The surrounding sealed discovery supplies the target, platform, group and
// execution identities. This describes the instruction, never historical values.
export const discoveryReuseSchema = z.strictObject({
  version: z.literal(1),
  useCurrentConfiguration: z.literal(true),
  caseRevision: text.min(1),
  definition: caseSchema,
});
export type DiscoveryReuse = z.infer<typeof discoveryReuseSchema>;
// Frozen before dispatch, either in the confirmed preview or at platform discovery.
export const verificationSchema = executionVerificationSchema.refine(
  ({ checks }) => checks.some((row) => row.id === "native-build" && row.required),
  "验证清单须包含必需的原生构建检查",
);
export type Verification = z.infer<typeof verificationSchema>;
export const discoverySchema = z.object({
  targetItemId: id,
  status: z.enum(["pending", "complete", "interrupted"]),
  reason: text.optional(),
  platforms: z.array(
    z.object({
      platformId: id,
      title: text.min(1),
      groups: z.array(
        z.object({
          groupId: id,
          title: text.min(1),
          verification: verificationSchema.optional(),
          expectedItems: z.array(
            z.object({
              id,
              instanceId: id,
              caseId: id,
              reuse: discoveryReuseSchema.optional(),
            }),
          ),
        }),
      ),
      status: z
        .enum(["blocked", "skipped", "not-applicable", "unknown"])
        .optional(),
      reason: text.optional(),
    }),
  ),
});
export type TargetDiscovery = z.infer<typeof discoverySchema>;
export const discoveryCheckpointSchema = discoverySchema.extend({
  taskId: id,
  requestId: id,
});
// Check eligibility separately from reading a record. A legacy or inconsistent
// declaration is still useful to a human, but cannot supply a reusable case.
// The host must also compare this declaration with the original checkpoint.
export const reusableDiscoverySchema = discoveryCheckpointSchema.superRefine(
  (declaration, ctx) => {
    const seen = new Set<string>();
    for (const platform of declaration.platforms) {
      for (const group of platform.groups) {
        for (const item of group.expectedItems) {
          const reuse = item.reuse;
          const definition = reuse?.definition;
          const current =
            definition?.parameters.properties?.useCurrentConfiguration;
          const source = definition?.source?.context.platform;
          if (
            !reuse ||
            !definition ||
            seen.has(item.id) ||
            definition.id !== item.caseId ||
            definition.revision !== reuse.caseRevision ||
            !definition.groupScopes?.some(
              (scope) => scope.id === platform.platformId,
            ) ||
            !source ||
            typeof source !== "object" ||
            !("platformId" in source) ||
            source.platformId !== platform.platformId ||
            current?.type !== "boolean" ||
            current.enum?.length !== 1 ||
            current.enum[0] !== true ||
            Object.keys(definition.defaults).length
          )
            ctx.addIssue({
              code: "custom",
              message: "缺少匹配的沿用配置定义：" + item.id,
            });
          seen.add(item.id);
        }
      }
    }
    if (!seen.size || declaration.status !== "complete")
      ctx.addIssue({ code: "custom", message: "没有已完成发现的可复用成员" });
  },
);
export const previewSchema = z.object({
  id,
  requestId: id,
  pluginId: id,
  chainId: id,
  title: text,
  canStart: z.boolean(),
  reason: text,
  diagnostics: z.array(diagnosticSchema).optional(),
  automaticPlan: automaticPlanSchema.optional(),
  selectedCount: z.number().int().nonnegative(),
  resolvedCount: z.number().int().nonnegative().nullable(),
  plannedSubmissions: submissionCount,
  materials: suiteMaterialsSchema.optional(),
  itemVerification: z.literal(true).optional(),
  expectedItems: z.array(expectedItemSchema).optional(),
  groups: z
    .array(
      z.object({
        targetItemId: id.optional(),
        groupId: id,
        title: text.optional(),
        verification: verificationSchema.optional(),
        status: previewStatus,
        reason: text.optional(),
        plannedSubmissions: submissionCount,
      }),
    )
    .optional(),
  items: z.array(
    z.object({
      id,
      title: text,
      targetItemId: id.optional(),
      platformId: id.optional(),
      groupId: id.optional(),
      instanceId: id.optional(),
      verification: verificationSchema.optional(),
      status: previewStatus,
      reason: text.optional(),
    }),
  ),
});
export type TaskPreview = z.infer<typeof previewSchema>;
export const statusSchema = z.enum([
  "pending",
  "running",
  "passed",
  "failed",
  "blocked",
  "stopped",
  "skipped",
  "not-applicable",
  "unknown",
]);
export const taskRefSchema = z.object({ pluginId: id, taskId: id });
export type TaskRef = z.infer<typeof taskRefSchema>;
const checks = z.array(
  z.object({
    id: text,
    title: text,
    status: statusSchema,
    expected: z.unknown().optional(),
    actual: z.unknown().optional(),
    reason: text.optional(),
  }),
);
const nativeTasks = z.array(
  z.object({
    id: text,
    platformId: id.optional(),
    state: text,
    progress: z.number().min(0).max(1).optional(),
  }),
);
const evidence = z.array(
  z.object({
    title: text,
    path: text.optional(),
    error: text.optional(),
  }),
);
export const taskSchema = z.object({
  id,
  pluginId: id,
  pluginVersion: text,
  chainId: id,
  collectionId: id,
  requestId: id,
  title: text,
  startedAt: text,
  finishedAt: text.optional(),
  lifecycle: z.enum([
    "preparing",
    "running",
    "stopping",
    "finished",
    "unknown",
  ]),
  outcome: statusSchema,
  phase: z.object({ id: text, label: text }),
  counts: z.object({
    total: z.number().int().nonnegative().nullable(),
    completed: z.number().int().nonnegative(),
  }),
  requestedTarget: values,
  handoff: suiteHandoffSchema.optional(),
  actualTarget: values.optional(),
  targetUses: targetUsesSchema.optional(),
  diagnostics: z.array(diagnosticSchema).optional(),
  targetQueue: queueDescriptorSchema.optional(),
  caseTargets: queueDescriptorSchema.optional(),
  discoveries: z.array(discoverySchema).optional(),
  groups: z
    .array(
      z.object({
        targetItemId: id.optional(),
        groupId: id,
        platformId: id.optional(),
        title: text.min(1),
        status: statusSchema,
        reason: text.optional(),
        checks: checks.optional(),
        nativeTasks: nativeTasks.optional(),
        evidence: evidence.optional(),
      }),
    )
    .optional(),
  items: z.array(
    z.object({
      id,
      caseId: text,
      platformId: id.optional(),
      instanceId: id.optional(),
      targetItemId: id.optional(),
      groupId: id.optional(),
      title: text,
      target: text,
      status: statusSchema,
      reason: text.optional(),
      checks,
      nativeTasks,
      evidence,
    }),
  ),
  errors: z.array(text),
});
export type AutomationTask = z.infer<typeof taskSchema>;
export const recordSchema = z
  .object({
    kind: z.literal("qa-automation-record"),
    schemaVersion: z.literal(1),
    // The same marker may be present in memory before the file is written.
    // Only a verified on-disk record can establish offline finality.
    reportState: reportStateSchema.optional(),
    plugin: pluginSchema.pick({ id: true, name: true, version: true }),
    request: requestSchema,
    preview: previewSchema,
    task: taskSchema,
    cases: z.array(caseSchema),
    logs: text,
    artifacts: z.array(
      z.object({
        id: text,
        title: text,
        kind: z.enum(["report", "result", "log", "evidence"]),
        sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
        required: z.boolean().optional(),
        path: text.optional(),
        error: text.optional(),
      }),
    ),
  })
  .superRefine((record, context) => {
    const { task, request, preview, plugin } = record;
    if (
      record.reportState === "final" &&
      !["finished", "unknown"].includes(task.lifecycle)
    )
      context.addIssue({ code: "custom", message: "执行中快照不能标记为终报" });
    if (
      plugin.id !== task.pluginId ||
      plugin.version !== task.pluginVersion ||
      request.collection.pluginId !== plugin.id ||
      preview.pluginId !== plugin.id ||
      request.chainId !== task.chainId ||
      request.collection.chainId !== task.chainId ||
      request.collection.id !== task.collectionId ||
      preview.chainId !== task.chainId ||
      request.requestId !== task.requestId ||
      preview.requestId !== task.requestId
    )
      context.addIssue({
        code: "custom",
        message: "归档的执行器、链路或请求身份不一致",
      });
    if (request.target.buildMode === "automatic") {
      // Live declarations and result rows are reconciled by the host. Preserve a
      // damaged report so QA can still inspect its diagnostics and evidence.
      if (record.cases.length)
        context.addIssue({
          code: "custom",
          message: "自动归档不能混入手工用例快照",
        });
      return;
    }
    if (request.targetDefinitions !== undefined) {
      if (!task.caseTargets || record.cases.length || !preview.expectedItems) {
        context.addIssue({
          code: "custom",
          message: "多目标归档缺少目标描述、确认清单或混入单目标定义",
        });
      } else {
        try {
          const ids = new Set(caseTargetIds(request.target, task.caseTargets));
          if (
            request.targetDefinitions.some(
              (bucket) => !ids.has(bucket.targetItemId),
            )
          )
            context.addIssue({
              code: "custom",
              message: "定义目录超出归档目标范围",
            });
        } catch {
          context.addIssue({ code: "custom", message: "归档目标项编号无效" });
        }
      }
      return;
    }
    if (
      task.caseTargets &&
      Object.hasOwn(request.target, task.caseTargets.itemsKey)
    )
      context.addIssue({ code: "custom", message: "多目标归档缺少按项定义" });
    const definitions = new Set(record.cases.map((c) => c.id));
    const members = new Map(
      collectionMembers(request.collection).map((m) => [m.instanceId, m]),
    );
    // With a frozen manifest, mismatched result rows are useful evidence. The
    // host reports them alongside the missing rows without discarding the archive.
    const hasManifest = preview.expectedItems !== undefined;
    if (
      (!hasManifest &&
        task.items.some(
          (item) =>
            item.instanceId !== undefined &&
            members.get(item.instanceId)?.caseId !== item.caseId,
        )) ||
      request.definitions?.some(
        (d) =>
          !record.cases.some((c) => c.id === d.id && c.revision === d.revision),
      )
    )
      context.addIssue({
        code: "custom",
        message: "归档的执行项或定义与当轮选择不一致",
      });
    if (
      definitions.size !== record.cases.length ||
      (hasManifest
        ? [...members.values()].some(
            (member) => !definitions.has(member.caseId),
          )
        : task.items.some((item) => !definitions.has(item.caseId)))
    )
      context.addIssue({
        code: "custom",
        message: "归档缺少明确的当轮用例定义",
      });
  });
export type AutomationRecord = z.infer<typeof recordSchema>;
export const taskDetailSchema = z
  .object({
    task: taskSchema,
    record: recordSchema.optional(),
    logs: text,
    actions: z.array(taskActionSchema).optional(),
    reportState: reportStateSchema.optional(),
    archive: archiveStateSchema.optional(),
  })
  .superRefine(({ task, record, reportState, archive }, ctx) => {
    if (archive && archive.status !== "unknown" && reportState !== "final")
      ctx.addIssue({
        code: "custom",
        message: "终报未形成，不能确认终报写入状态",
      });
    if (
      reportState === "final" &&
      !["finished", "unknown"].includes(task.lifecycle)
    )
      ctx.addIssue({ code: "custom", message: "执行中不能回报终报已形成" });
    if (!record) return;
    const attached = record.task;
    if (
      attached.pluginId !== task.pluginId ||
      attached.pluginVersion !== task.pluginVersion ||
      attached.id !== task.id ||
      attached.chainId !== task.chainId ||
      attached.requestId !== task.requestId ||
      attached.collectionId !== task.collectionId
    )
      ctx.addIssue({ code: "custom", message: "随附归档与详情任务不一致" });
    if (archive?.status === "saved" && record.reportState !== "final")
      ctx.addIssue({ code: "custom", message: "随附快照缺少已保存的终报标记" });
  });
export type TaskDetail = z.infer<typeof taskDetailSchema>;
export type PluginContext = {
  dataDirectory: string;
  outputDirectory: string;
  nodePath: string;
};
export interface AutomationPlugin {
  describe(): Promise<PluginDescriptor>;
  prepareCases?(
    request: PrepareCasesRequest,
    scope?: DraftScope,
  ): Promise<PrepareCasesResult>;
  setupAction?(request: SetupActionRequest): Promise<SetupActionResult>;
  taskAction?(taskId: string, request: TaskActionRequest): Promise<void>;
  preview(request: TaskRequest, scope?: DraftScope): Promise<TaskPreview>;
  invalidateDraft?(scope: DraftScope): void | Promise<void>;
  beginConfirmation?(ref: { requestId: string; previewId: string }): void;
  cancelConfirmation?(ref: {
    requestId: string;
    previewId: string;
  }): Promise<StartResolution>;
  discardPreview?(previewId: string): void | Promise<void>;
  start(previewId: string, continuation?: SuiteContinuation): Promise<AutomationTask>;
  resolveStart?(requestId: string, previewId: string): Promise<StartResolution>;
  list(): Promise<AutomationTask[]>;
  detail(taskId: string): Promise<TaskDetail>;
  stop(taskId: string): Promise<void>;
  shutdown(): Promise<void>;
}
export type PluginFactory = (
  context: PluginContext,
) => Promise<AutomationPlugin>;
