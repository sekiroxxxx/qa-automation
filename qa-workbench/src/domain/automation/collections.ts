import { stableOriginSchema } from "../../shared/automationHost.js";
import { z } from "zod";
import {
  collectionSchema,
  caseSchema,
  queueDescriptorSchema,
} from "@qa/automation-contracts";
import { targetCaseDraftSchema } from "./targetDrafts.js";
export const savedCollectionSchema = z.object({
  collection: collectionSchema,
  // The chain revision and the QA-authored revision have independent lifetimes.
  stable: z
    .object({
      familyId: z.string().min(1),
      revision: z.number().int().positive(),
      source: z.string(),
      parentRevision: z.number().int().positive().optional(),
      taskId: z.string().optional(),
      versions: z.array(z.string()).optional(),
      groupSources: z
        .array(
          z.object({
            groupId: z.string(),
            targetItemId: z.string().optional(),
            stable: stableOriginSchema.optional(),
            sourceGroupId: z.string().optional(),
          }),
        )
        .optional(),
    })
    .optional(),
  pluginName: z.string(),
  definitions: z.array(caseSchema),
  caseTargets: queueDescriptorSchema.optional(),
  targetDrafts: z.array(targetCaseDraftSchema).optional(),
  target: z.record(z.string(), z.unknown()),
});
export type SavedCollection = z.infer<typeof savedCollectionSchema>;
