import { z } from "zod";
import { suiteStepRefSchema } from "@qa/automation-contracts";
import type { AutomationProgress, AutomationTarget, RecordedAutomation } from "./automation.js";
export const executionRequestSchema = z.object({
  moduleId: z.literal("pink-build"),
  sourceId: z.string(),
  title: z.string(),
  document: z.record(z.string(), z.unknown()),
  caseIds: z.array(z.string()).min(1),
  executable: z.string(),
  projectPath: z.string(),
  version: z.string(),
  materialsPath: z.string(),
  port: z.number().int().min(1024).max(65535).optional(),
  suite: suiteStepRefSchema.optional(),
  executionMode: z.enum(["configuration", "build"]),
});
export type ExecutionRequest = z.infer<typeof executionRequestSchema>;
export type ExecutionPreview = {
  id: string;
  title: string;
  sourceId: string;
  version: string;
  executable: string;
  projectPath: string;
  planPath: string;
  planHash: string;
  materials?: { id: string; sha256: string }[];
  canStart: boolean;
  reportOnly?: boolean;
  reason: string;
  executionMode: ExecutionRequest["executionMode"];
  cases: {
    caseId: string;
    title?: string;
    group?: string;
    platform?: string;
    target?: AutomationTarget;
    status?: "ready" | "blocked" | "not-applicable";
    gaps?: { kind: string; reason: string }[];
    operations: string[];
  }[];
};
export type ExecutionState = {
  id: string;
  preview: ExecutionPreview;
  status: "starting" | "running" | "stopping" | "finished" | "error" | "interrupted";
  startedAt: string;
  finishedAt?: string;
  progress?: AutomationProgress;
  error?: string;
  exitCode?: number | null;
  resultSha256?: string;
};
export type ExecutionDetail = ExecutionState & { logs: string; record?: RecordedAutomation };
