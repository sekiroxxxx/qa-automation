import { z } from "zod";

export const identifierSchema = z.string().regex(/^[a-zA-Z0-9][\w.-]{0,199}$/);
const id = identifierSchema;
const reason = z.string().refine((s) => s.trim().length > 0);

export const diagnosticSchema = z.object({
  code: reason,
  reason,
  status: z.enum(["blocked", "not-applicable", "unknown"]),
  targetItemId: id.optional(),
  platformId: id.optional(),
  groupId: id.optional(),
  instanceId: id.optional(),
  fieldId: reason.optional(),
});
export type Diagnostic = z.infer<typeof diagnosticSchema>;

// Optional lifecycle context for plugins that cache preview permits. Keep it
// outside TaskRequest so it cannot become part of the executable plan.
export const draftScopeSchema = z.object({
  chainId: id,
  draftId: z.string().refine((s) => s.trim().length > 0),
  inputRev: z.number().int().nonnegative(),
  bindingRev: z.number().int().nonnegative().optional(),
  origin: z
    .object({
      targets: z
        .array(
          z.object({
            targetItemId: id,
            bindingRev: z.number().int().nonnegative(),
          }),
        )
        .optional(),
    })
    .optional(),
});
export type DraftScope = z.infer<typeof draftScopeSchema>;

// The host routes by plugin and chain. Neither the draft nor the collection is
// the identity of a start. The same request may be queried after a host restart.
export const startRefSchema = z.object({
  pluginId: id,
  chainId: id,
  requestId: id,
  previewId: id,
});
export type StartRef = z.infer<typeof startRefSchema>;

// Nested in the task or its accepted receipt. A queued use protects the target
// before a Creator window exists. A reference is not a control capability.
const use = { targetItemId: id, referenceId: id };
export const targetUseSchema = z.discriminatedUnion("state", [
  z.strictObject({ ...use, state: z.literal("registered") }),
  z.strictObject({ ...use, state: z.literal("connected"), sessionId: id }),
  z.strictObject({ ...use, state: z.literal("released") }),
]);
export type TargetUse = z.infer<typeof targetUseSchema>;
export const targetUsesSchema = z
  .array(targetUseSchema)
  .refine(
    (rows) =>
      new Set(rows.map((row) => row.targetItemId)).size === rows.length &&
      new Set(rows.map((row) => row.referenceId)).size === rows.length,
    "任务使用关系中的目标项或引用重复",
  );

export const startResolutionSchema = z.discriminatedUnion("status", [
  z.strictObject({
    ...startRefSchema.shape,
    status: z.literal("accepted"),
    taskId: id,
    // Immutable admission evidence. A later task snapshot can include released
    // rows, including registration rolled back before publication.
    targetUses: targetUsesSchema
      .refine(
        (rows) => rows.every((row) => row.state !== "released"),
        "使用关系已解除的任务快照不能代替原受理凭据",
      )
      .optional(),
  }),
  // A negative answer is final only after the executor has fenced late starts.
  z.strictObject({
    ...startRefSchema.shape,
    status: z.literal("not-accepted"),
    sealed: z.literal(true),
    reason,
  }),
  z.strictObject({
    ...startRefSchema.shape,
    status: z.literal("unknown"),
    reason,
  }),
]);
export type StartResolution = z.infer<typeof startResolutionSchema>;

function checkIdentity<T extends Record<string, string>>(
  expected: T,
  actual: T,
  message: string,
) {
  for (const key of Object.keys(expected)) {
    if (actual[key] !== expected[key]) throw new Error(message);
  }
}

/** Validate a reply from the routed executor, never an imported task record.
 * A mismatch or a lookup failure leaves the original request unresolved. */
export function parseStartResolution(
  expected: StartRef & { taskId?: string },
  reply: unknown,
  targetItemIds?: readonly string[],
): StartResolution {
  const ref = startRefSchema.parse(expected);
  const result = startResolutionSchema.parse(reply);
  checkIdentity(ref, result, "受理回报与原启动请求不一致");
  if (
    expected.taskId !== undefined &&
    (result.status !== "accepted" || result.taskId !== expected.taskId)
  )
    throw new Error("受理回报与已关联的任务不一致");
  if (result.status === "accepted" && result.targetUses && targetItemIds) {
    const ids = new Set(targetItemIds);
    if (result.targetUses.some((row) => !ids.has(row.targetItemId)))
      throw new Error("任务使用关系超出原请求范围");
  }
  return result;
}

/** Only a checked receipt can prove an independent use. Not an authorization
 * to operate on the session or close the window. */
export function independentTargetUse(
  result: StartResolution,
  targetItemId: string,
  draftReferenceId: string,
) {
  if (result.status !== "accepted") return;
  return result.targetUses?.find(
    (row) =>
      row.targetItemId === targetItemId &&
      row.referenceId !== draftReferenceId &&
      row.state !== "released",
  );
}

// Creator-specific payloads for prepareCases and declared setupAction calls.
// The identifier on a release is a distinct, idempotent operation number.
export const sessionRefSchema = z.strictObject({
  sessionId: id,
  referenceId: id,
  observedAt: z.iso.datetime({ offset: true }),
});
export type SessionRef = z.infer<typeof sessionRefSchema>;
// A management binding has the same wire identity but never proves successful
// case preparation or admission to a business task.
export const instanceRefSchema = sessionRefSchema;
export type InstanceRef = z.infer<typeof instanceRefSchema>;
const preparation = { requestId: id, targetItemId: id };
export const preparationRefSchema = z.object(preparation);
export type PreparationRef = z.infer<typeof preparationRefSchema>;
export const preparationLookupSchema = z.discriminatedUnion("status", [
  z.strictObject({
    ...preparation,
    status: z.literal("found"),
    sessionRef: sessionRefSchema,
  }),
  z.strictObject({
    ...preparation,
    status: z.literal("instance"),
    instanceRef: instanceRefSchema,
  }),
  z.strictObject({ ...preparation, status: z.literal("unbound") }),
  z.strictObject({ ...preparation, status: z.literal("unknown"), reason }),
]);
export type PreparationLookup = z.infer<typeof preparationLookupSchema>;
export function parsePreparationLookup(
  expected: PreparationRef,
  reply: unknown,
): PreparationLookup {
  const result = preparationLookupSchema.parse(reply);
  checkIdentity(
    preparationRefSchema.parse(expected),
    result,
    "取例查询回报与原请求不一致",
  );
  return result;
}
export const releaseSessionRefSchema = z
  .strictObject({
    ...preparation,
    preparationRequestId: id,
    sessionId: id,
    referenceId: id,
  })
  .refine(
    (r) => r.requestId !== r.preparationRequestId,
    "解除引用须使用独立操作号",
  );
export type ReleaseSessionRef = z.infer<typeof releaseSessionRefSchema>;
export const releaseSessionResultSchema = z
  .discriminatedUnion("status", [
    z.strictObject({
      ...releaseSessionRefSchema.shape,
      status: z.literal("released"),
    }),
    z.strictObject({
      ...releaseSessionRefSchema.shape,
      status: z.enum(["blocked", "unknown"]),
      reason,
    }),
  ])
  .refine(
    (r) => r.requestId !== r.preparationRequestId,
    "解除引用须使用独立操作号",
  );
export type ReleaseSessionResult = z.infer<typeof releaseSessionResultSchema>;
export function parseReleaseSessionResult(
  expected: ReleaseSessionRef,
  reply: unknown,
): ReleaseSessionResult {
  const result = releaseSessionResultSchema.parse(reply);
  checkIdentity(
    releaseSessionRefSchema.parse(expected),
    result,
    "解除回报与指定引用不一致",
  );
  return result;
}

export const reportStateSchema = z.enum(["pending", "final", "unknown"]);
export type ReportState = z.infer<typeof reportStateSchema>;
export const archiveStateSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("writing") }),
  z.strictObject({ status: z.literal("saved") }),
  z.strictObject({ status: z.literal("failed"), reason }),
  z.strictObject({ status: z.literal("unknown"), reason: reason.optional() }),
]);
export type ArchiveState = z.infer<typeof archiveStateSchema>;
