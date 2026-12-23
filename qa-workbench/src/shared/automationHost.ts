import { z } from "zod";
import {
  identifierSchema as id,
  startRefSchema,
  type StartResolution,
  type TaskRequest,
  type TaskPreview,
  type TaskDetail,
} from "@qa/automation-contracts";

const revision = z.number().int().nonnegative();
const key = z.string().min(1).max(2000);
// Workbench provenance only. The plugin consumes the expanded request.
export const stableOriginSchema = z.strictObject({
  familyId: key,
  revision: revision.positive(),
  parentRevision: revision.optional(),
  title: z.string().optional(),
  collectionId: key.optional(),
  adjusted: z.boolean().optional(),
});
export type StableOrigin = z.infer<typeof stableOriginSchema>;
export const originInputSchema = z.strictObject({
  stable: z
    .strictObject({
      familyId: key,
      revision: revision.positive(),
      parentRevision: revision.optional(),
    })
    .optional(),
  targets: z
    .array(
      z.strictObject({
        targetItemId: id,
        bindingRev: revision,
        stable: stableOriginSchema.optional(),
      }),
    )
    .optional(),
  members: z
    .array(
      z.strictObject({
        targetItemId: id.optional(),
        groupId: id.optional(),
        instanceId: id,
        sourceGroupId: key.optional(),
        sourceInstanceId: key.optional(),
      }),
    )
    .optional(),
});
export const previewContextSchema = z.strictObject({
  draftId: key,
  inputRev: revision,
  origin: originInputSchema.optional(),
});
export const preparationContextSchema = previewContextSchema
  .omit({ origin: true })
  .extend({
    bindingRev: revision,
  });
export const confirmationSchema = previewContextSchema
  .omit({ origin: true })
  .extend({
    hostId: id,
    chainId: id,
    requestId: id,
  });
export const controlContextSchema = z.strictObject({
  hostId: id,
  requestId: id,
});
export const pluginSourceSchema = z.object({
  entry: z.string(),
  codeDigest: z.string(),
  workbenchBuild: z.string().optional(),
  bundled: z.boolean(),
});
export type PluginSource = z.infer<typeof pluginSourceSchema>;
export const taskOriginSchema = startRefSchema.extend({
  taskId: id,
  requestDigest: key,
  previewDigest: key,
  pluginVersion: z.string(),
  pluginSource: pluginSourceSchema.optional(),
  explicitReport: z.boolean().optional(),
  draftId: key.optional(),
  inputRev: revision.optional(),
  ...originInputSchema.shape,
  executions: z.array(
    z.object({
      executionItemId: id,
      platformId: id.optional(),
      targetItemId: id.optional(),
      groupId: id.optional(),
      instanceId: id.optional(),
    }),
  ),
});
export type PreviewContext = z.infer<typeof previewContextSchema>;
export type PreparationContext = z.infer<typeof preparationContextSchema>;
export type StartConfirmation = z.infer<typeof confirmationSchema>;
export type ControlContext = z.infer<typeof controlContextSchema>;
export type TaskOrigin = z.infer<typeof taskOriginSchema>;
export type ConfirmedStart = {
  request: TaskRequest;
  preview: TaskPreview;
  origin?: TaskOrigin;
  resolution: StartResolution;
};
export type HostTaskDetail = TaskDetail & {
  host?: {
    hostId: string;
    source: "live" | "archive" | "import" | "last-known";
    observedAt: string;
    canControl: boolean;
    archiveReadable: boolean;
    archiveVerified: boolean;
    issues: string[];
    origin?: TaskOrigin;
  };
};
