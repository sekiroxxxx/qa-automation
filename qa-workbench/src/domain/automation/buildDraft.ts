import { z } from "zod";
import {
  caseSchema,
  independentTargetUse,
  parseStartResolution,
  setupActionResultSchema,
  startRefSchema,
  type StartRef,
  collectionSchema,
  queueDescriptorSchema,
} from "@qa/automation-contracts";
import { creatorSettingsSchema } from "./automaticBuild.js";
import { stableBindingSchema } from "./stableCases.js";
import { targetCaseDraftSchema } from "./targetDrafts.js";

export const editorDraftSchema = z.object({
  target: z.record(z.string(), z.unknown()),
  stableEditing: z.boolean().optional(),
  collection: collectionSchema,
  definitions: z.array(caseSchema).optional(),
  caseTargets: queueDescriptorSchema.optional(),
  targetDrafts: z.array(targetCaseDraftSchema).optional(),
});

const replayOriginSchema = z.object({
  pluginId: z.string().min(1),
  chainId: z.string().min(1),
  taskId: z.string().min(1),
  requestId: z.string().min(1),
  intent: z.enum(["round", "failed", "project"]),
  targetItemId: z.string().min(1).optional(),
});
export type ReplayOrigin = z.infer<typeof replayOriginSchema>;

const preparationUseSchema = z.object({
  draftId: z.string().min(1),
  targetItemId: z.string().min(1),
  requestId: z.string().min(1),
  bindingRev: z.number().int().nonnegative(),
  hostId: z.string().min(1).optional(),
  // Only the original request metadata is saved. A management binding cannot
  // enter confirmation or authorize draft operations.
  managementOnly: z.literal(true).optional(),
  awaitingResult: z.literal(true).optional(),
  releaseId: z.string().min(1).optional(),
  confirmation: startRefSchema
    .extend({ taskId: z.string().optional() })
    .optional(),
});
export type PreparationUse = z.infer<typeof preparationUseSchema>;
export const buildDraftSchema = editorDraftSchema.extend({
  // Existing drafts and creation journals used collection.id as the round ID.
  draftId: z.string().min(1).optional(),
  replayOf: replayOriginSchema.optional(),
  toolReadbacks: z
    .record(
      z.string(),
      z.object({ target: z.string(), report: setupActionResultSchema }),
    )
    .optional(),
  preparationUses: z.array(preparationUseSchema).optional(),
  inputRev: z.number().int().nonnegative().optional(),
  bindingRevisions: z
    .record(z.string(), z.number().int().nonnegative())
    .optional(),
  // Keep single-target definitions in their original slot. This local identity
  // follows the target into a queue, never into a single-target preview.
  singleItem: targetCaseDraftSchema.omit({ definitions: true }).optional(),
  origins: z
    .record(
      z.string(),
      z.object({
        label: z.string(),
        parameters: z.record(z.string(), z.unknown()),
      }),
    )
    .optional(),
  excluded: z.array(z.string()).optional(),
  creatorSettings: creatorSettingsSchema.optional(),
  // Legacy rounds use one binding. Explicit workspaces keep both edits per slot.
  stable: stableBindingSchema.optional(),
  choices: z
    .record(
      z.string(),
      z.object({
        checked: z.boolean(),
        source: z.enum(["config", "stable"]),
        binding: stableBindingSchema.optional(),
      }),
    )
    .optional(),
});
export type BuildDraft = z.infer<typeof buildDraftSchema>;

export function draftIdentity(draft: BuildDraft) {
  return draft.draftId ?? draft.collection.id;
}

export function sameReplay(origin: ReplayOrigin, draft: BuildDraft) {
  const previous = draft.replayOf;
  return (
    !!previous &&
    draft.creatorSettings?.retry === true &&
    origin.pluginId === draft.collection.pluginId &&
    origin.chainId === draft.collection.chainId &&
    origin.pluginId === previous.pluginId &&
    origin.chainId === previous.chainId &&
    origin.taskId === previous.taskId &&
    origin.requestId === previous.requestId &&
    origin.intent === previous.intent &&
    origin.targetItemId === previous.targetItemId
  );
}

export function originalProjectTarget(
  draft: BuildDraft,
  descriptor: BuildDraft["caseTargets"],
  attempt: { roundId: string; input: { targetItemId?: string } },
) {
  if (draftIdentity(draft) !== attempt.roundId) return;
  const rows = descriptor && draft.target[descriptor.itemsKey];
  if (attempt.input.targetItemId) {
    if (descriptor && Array.isArray(rows))
      return rows.find(
        (row) => row[descriptor.itemIdKey] === attempt.input.targetItemId,
      ) as BuildDraft["target"] | undefined;
    return;
  }
  if (!Array.isArray(rows) || !rows.length) return draft.target;
}

// An unrelated draft has no say over the disposition of a pending creation.
export function creationIsStale(
  draft: BuildDraft,
  descriptor: BuildDraft["caseTargets"],
  attempt: {
    roundId: string;
    input: { targetItemId?: string };
    applied?: boolean;
  },
  matches: (target: BuildDraft["target"]) => boolean,
) {
  if (attempt.applied || attempt.roundId !== draftIdentity(draft)) return false;
  const target = originalProjectTarget(draft, descriptor, attempt);
  return !target || !matches(target);
}

// S1 is a decision on already verified host evidence. This does not confer
// control, request a release or imply that a Creator instance is connected.
export function canRetireDraftUse(
  pending: StartRef & {
    targetItemId: string;
    referenceId: string;
    taskId?: string;
  },
  evidence: unknown,
) {
  try {
    const receipt = parseStartResolution(pending, evidence);
    return (
      receipt.status === "not-accepted" ||
      !!independentTargetUse(receipt, pending.targetItemId, pending.referenceId)
    );
  } catch {
    // A missing, inconsistent or snapshot-only reply is still unresolved.
    return false;
  }
}
