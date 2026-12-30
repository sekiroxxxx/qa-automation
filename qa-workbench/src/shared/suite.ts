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

// Both desktop IPC and the local web service carry errors as plain messages.
// Recognize only these final, host-issued refusals. Transport and storage
// failures must still be reconciled by the original request UUID.
export const suiteRefusal = {
  superseded: "整轮未受理，草稿已更新，请重新预览",
  busy: "整轮未受理，已有任务正在执行或收尾，请结束后重新预览",
  unavailable: "整轮未受理，宿主正在切换或退出，请刷新后重新预览",
  notReady: "整轮未受理，预览包含不可执行的步骤，请修改后重新预览",
  unpublished: "整轮未受理，无法写入启动记录，请检查存储空间和权限后重新预览",
} as const;
// Only this host-issued envelope carries a variable original-run reason.
export const repeatRefusalPrefix = "整轮未受理，复验条件已变化。";
export function suiteStartRejection(error: unknown): string | undefined {
  // An exception from the isolated preload may have a different prototype.
  const message =
    error && typeof error === "object" && "message" in error
      ? error.message
      : error;
  if (
    typeof message === "string" &&
    message.startsWith(repeatRefusalPrefix) &&
    message.length > repeatRefusalPrefix.length
  )
    return message;
  return Object.values(suiteRefusal).find((value) => value === message);
}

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
// Only directory metadata and a diagnostic. An unreadable file is not a run.
export type SuiteHistoryIssue = { fileName: string; reason: string };
export type SuiteHistory = {
  rows: SuiteSummary[];
  issues: SuiteHistoryIssue[];
};
export type SuiteReport = Omit<SuiteRun, "steps"> & {
  runId: string;
  canStop: boolean;
  // Eligibility to derive a new plan from the original run, not a start permit.
  canRepeat?: boolean;
  repeatBlockedReason?: string;
  hostId: string;
  outcome: "passed" | "failed" | "unknown" | "stopped" | "running" | "blocked";
  steps: (SuiteProgress & {
    task?: AutomationTask;
    artifacts?: AutomationRecord["artifacts"];
    // Read-only replay of the original result, independent of step completeness.
    // Recheck the artifact's sha256 against the bytes displayed by the reader.
    verifiedResultArtifactId?: string;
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
  listSuiteHistory(): Promise<SuiteHistory>;
  suiteDetail(runId: string): Promise<SuiteReport>;
  stopSuite(runId: string, hostId: string): Promise<void>;
}
