import { z } from "zod";
import { identifierSchema as id } from "./coordination.js";

export const instanceIdentitySchema = z.strictObject({
  executable: z.string().min(1),
  projectPath: z.string().min(1),
  port: z.number().int().min(1024).max(65535),
  pid: z.number().int().positive(),
  startedAt: z.string().min(1),
  windowId: z.number().int().nonnegative(),
});
export type InstanceIdentity = z.infer<typeof instanceIdentitySchema>;

export const suiteStepRefSchema = z.strictObject({
  runId: id,
  stepId: id,
  followStepId: id.optional(),
});
export const suiteContinuationSchema = z.strictObject({
  fromStepId: id,
  fromTaskId: id,
  instance: instanceIdentitySchema,
});
export type SuiteContinuation = z.infer<typeof suiteContinuationSchema>;
export const suiteHandoffSchema = z.strictObject({
  instance: instanceIdentitySchema.optional(),
  pending: z.boolean(),
  restoration: z.enum(["restored", "retained", "unchanged", "unknown"]),
  released: z.boolean(),
  reason: z.string().optional(),
});
export type SuiteHandoff = z.infer<typeof suiteHandoffSchema>;
export const suiteMaterialsSchema = z
  .array(
    z.strictObject({
      id: z.string().min(1),
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
    }),
  )
  .refine(
    (rows) => new Set(rows.map((row) => row.id)).size === rows.length,
    "材料编号重复",
  );
