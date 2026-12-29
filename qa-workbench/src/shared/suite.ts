import { z } from "zod";
import {
  previewSchema,
  requestSchema,
  taskRefSchema,
  suiteHandoffSchema,
  suiteContinuationSchema,
  type AutomationRecord,
  type AutomationTask,
} from "@qa/automation-contracts";
import {
  suiteInputSchema,
  type SuiteInput,
} from "../domain/automation/suite.js";
import { pluginSourceSchema, previewContextSchema } from "./automationHost.js";

export const suiteConfirmationSchema = z.strictObject({
  requestId: z.uuid(),
  planId: z.uuid(),
  hostId: z.uuid(),
  draftId: z.string(),
  inputRev: z.number().int().nonnegative(),
  digest: z.string().length(64),
});
export const suiteStepPlanSchema = z.object({
  request: requestSchema,
  preview: previewSchema,
  context: previewContextSchema,
  pluginVersion: z.string(),
  source: pluginSourceSchema,
});
export const suitePlanSchema = z.object({
  confirmation: suiteConfirmationSchema,
  input: suiteInputSchema,
  steps: z.array(suiteStepPlanSchema),
  canStart: z.boolean(),
});
export const suiteProgressSchema = z.object({
  stepId: z.string(),
  state: z.enum([
    "waiting",
    "dispatching",
    "running",
    "finished",
    "blocked",
    "skipped",
    "unknown",
    "not-run",
  ]),
  taskRef: taskRefSchema.optional(),
  continuation: suiteContinuationSchema.optional(),
  handoff: suiteHandoffSchema.optional(),
  originalOutcome: z.string().optional(),
  recordDigest: z.string().optional(),
  reason: z.string().optional(),
});
export const suiteRunSchema = z.object({
  plan: suitePlanSchema,
  startedAt: z.string(),
  finishedAt: z.string().optional(),
  stopRequested: z.boolean(),
  error: z.string().optional(),
  steps: z.array(suiteProgressSchema),
});
export type SuitePlan = z.infer<typeof suitePlanSchema>;
export type SuiteStepPlan = z.infer<typeof suiteStepPlanSchema>;
export type SuiteRun = z.infer<typeof suiteRunSchema>;
export type SuiteProgress = z.infer<typeof suiteProgressSchema>;
export type SuiteConfirmation = z.infer<typeof suiteConfirmationSchema>;
export type SuiteSummary = {
  runId: string;
  title: string;
  startedAt: string;
  finishedAt?: string;
  stopRequested: boolean;
};
export type SuiteReport = Omit<SuiteRun, "steps"> & {
  runId: string;
  canStop: boolean;
  hostId: string;
  outcome: "passed" | "failed" | "unknown" | "stopped" | "running" | "blocked";
  steps: (SuiteProgress & {
    task?: AutomationTask;
    artifacts?: AutomationRecord["artifacts"];
    directory?: string;
    issues: string[];
    verified: boolean;
    safe: boolean;
  })[];
};
export interface SuiteBridge {
  previewSuite(input: SuiteInput): Promise<SuitePlan>;
  startSuite(confirmation: SuiteConfirmation): Promise<{ runId: string }>;
  listSuiteRuns(): Promise<SuiteSummary[]>;
  suiteDetail(runId: string): Promise<SuiteReport>;
  stopSuite(runId: string, hostId: string): Promise<void>;
}
