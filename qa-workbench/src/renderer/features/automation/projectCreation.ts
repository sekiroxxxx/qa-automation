import { useRef, useState } from "react";
import { z } from "zod";
import type { SetupActionResult } from "@qa/automation-contracts";
import type { BuildTarget } from "./buildStudioModel";
import { targetFingerprint } from "../../../domain/automation/targetDrafts";
import { message } from "./presentation";
import { sameInstallation, samePath } from "../../../shared/platformPaths.js";

const pairPlatform = (left: unknown, right: unknown) => {
  const isWin = (value: unknown) =>
    typeof value === "string" &&
    (value.includes("\\") || /^[A-Za-z]:/.test(value.trim()));
  return isWin(left) || isWin(right) ? "win32" : "darwin";
};

const field = z.string().min(1);
const templateSchema = z.enum(["hello-world", "gi"]);
export const projectTemplateOptionSchema = z.object({
  template: templateSchema,
  status: z.enum(["available", "unavailable", "unknown"]),
  reason: z.string().optional(),
  creatorPath: field.optional(),
  version: field.optional(),
});
export type ProjectTemplate = z.infer<typeof templateSchema>;

const installationSchema = z.object({
  dashboardPath: field,
  creatorPath: field,
  version: field,
});
export type ProjectInstallation = z.infer<typeof installationSchema>;

const inputSchema = installationSchema.extend({
  requestId: field,
  targetItemId: field.optional(),
  template: templateSchema,
  parentDirectory: field,
  projectName: field,
});

const responseIdentity = z.object({
  requestId: field,
  targetItemId: field.optional(),
  expectedProjectPath: field.optional(),
});
const creationResultSchema = z.discriminatedUnion("status", [
  responseIdentity.extend({ status: z.literal("creating") }),
  responseIdentity.extend({
    status: z.literal("created"),
    creationReceiptId: field,
    projectPath: field,
    version: field,
  }),
  responseIdentity.extend({
    status: z.enum(["blocked", "unknown"]),
    reason: field,
    reasonCode: field.optional(),
  }),
]);
export type ProjectCreationResult = z.infer<typeof creationResultSchema>;
export type CreatedProject = Extract<
  ProjectCreationResult,
  { status: "created" }
>;

const operationSchema = z.object({
  roundId: field,
  input: inputSchema,
  originalProjectPath: z.string(),
  expectedProjectPath: field,
  result: creationResultSchema,
  superseded: z.boolean().optional(),
  applied: z.boolean().optional(),
});
const journalSchema = z.array(operationSchema);
export type ProjectCreationAttempt = z.infer<typeof operationSchema>;

export function projectInstallation(
  target: BuildTarget,
): ProjectInstallation | undefined {
  if (target.launchMode !== "dashboard") return undefined;
  const parsed = installationSchema.safeParse(target);
  return parsed.success ? parsed.data : undefined;
}

export function matchesCreationTarget(
  attempt: ProjectCreationAttempt,
  target: BuildTarget,
) {
  const installation = projectInstallation(target);
  const currentProject = String(target.projectPath ?? "");
  const projectMatches =
    currentProject === "" && attempt.originalProjectPath === ""
      ? true
      : samePath(
          currentProject,
          attempt.originalProjectPath,
          pairPlatform(currentProject, attempt.originalProjectPath),
        );
  return (
    !!installation &&
    sameInstallation(
      installation.dashboardPath,
      attempt.input.dashboardPath,
      pairPlatform(installation.dashboardPath, attempt.input.dashboardPath),
    ) &&
    sameInstallation(
      installation.creatorPath,
      attempt.input.creatorPath,
      pairPlatform(installation.creatorPath, attempt.input.creatorPath),
    ) &&
    installation.version === attempt.input.version &&
    projectMatches
  );
}

export function matchesCreatedReceipt(
  attempt: ProjectCreationAttempt,
  target: BuildTarget,
) {
  const result = attempt.result;
  return (
    result.status === "created" &&
    result.creationReceiptId === target.creationReceiptId &&
    samePath(
      result.projectPath,
      target.projectPath,
      pairPlatform(result.projectPath, target.projectPath),
    ) &&
    matchesCreationTarget(attempt, {
      ...target,
      projectPath: attempt.originalProjectPath,
    })
  );
}

export function projectCreationResult(
  response: SetupActionResult,
  attempt: ProjectCreationAttempt,
  checking: boolean,
): ProjectCreationResult {
  const parsed = creationResultSchema.safeParse(response.items?.[0]?.values);
  if (response.items?.length !== 1 || !parsed.success)
    throw new Error("执行器未返回可核对的建项结果。");
  const result = parsed.data;
  const { requestId, targetItemId, version } = attempt.input;
  if (
    result.requestId !== requestId ||
    (result.targetItemId !== targetItemId &&
      !(checking && result.status === "unknown" && !result.targetItemId))
  )
    throw new Error("回报与原建项请求不匹配。");
  if (result.status === "created" && result.version !== version)
    throw new Error("创建回报的 Creator 版本与原请求不一致。");
  return result;
}

export function creationNeedsReview(attempt: ProjectCreationAttempt) {
  return (
    attempt.result.status === "creating" ||
    attempt.result.status === "unknown" ||
    (attempt.result.status === "created" && !attempt.applied)
  );
}

function readJournal(key: string) {
  const saved = localStorage.getItem(key);
  if (saved != null) return journalSchema.parse(JSON.parse(saved));
  // The first v2 write copies the validated journal together with the change.
  // A failed write leaves the old source untouched and readable on retry.
  const legacy = localStorage.getItem(
    key.replace("project-creation.v2:", "project-creation.v1:"),
  );
  if (legacy == null) return [];
  const requests = new Map<string, ProjectCreationAttempt>();
  for (const attempt of journalSchema.parse(JSON.parse(legacy))) {
    const id = attempt.input.requestId;
    const previous = requests.get(id);
    if (
      id !== attempt.result.requestId ||
      (previous && targetFingerprint(previous) !== targetFingerprint(attempt))
    ) {
      throw new Error("建项记录中的原请求与回执不一致，保留原件待核对。");
    }
    requests.set(id, attempt);
  }
  return [...requests.values()];
}

// A request is recorded synchronously before native work starts. The native
// receipt is still authoritative, including after a renderer reload.
export function useProjectCreationJournal(storage: string, ownerId: string) {
  const key = "qa.creator.project-creation.v2:" + storage;
  const supersededRequests = useRef(new Set<string>());
  const [state, setState] = useState(() => {
    try {
      return { attempts: readJournal(key), error: "" };
    } catch (error) {
      return { attempts: [], error: "建项记录无法读取：" + message(error) };
    }
  });

  function update(
    change: (attempts: ProjectCreationAttempt[]) => ProjectCreationAttempt[],
  ) {
    try {
      const previous = readJournal(key);
      const attempts = change(previous);
      if (attempts !== previous) {
        localStorage.setItem(key, JSON.stringify(attempts));
        setState({ attempts, error: "" });
      }
      return attempts;
    } catch (error) {
      const reason = "建项记录保存失败：" + message(error);
      setState((previous) => ({ ...previous, error: reason }));
      throw new Error(reason);
    }
  }

  function record(attempt: ProjectCreationAttempt) {
    const id = attempt.input.requestId;
    if (supersededRequests.current.has(id))
      attempt = { ...attempt, superseded: true };
    if (attempt.roundId !== ownerId)
      throw new Error("建项请求不属于当前草稿。");
    return update((previous) => {
      const stored = previous.find((entry) => entry.input.requestId === id);
      if (stored) {
        if (
          stored.roundId !== ownerId ||
          targetFingerprint(stored.input) !== targetFingerprint(attempt.input)
        )
          throw new Error("建项请求号已用于其他目标，保留原记录。");
        if (stored.result.status === "created") {
          if (attempt.result.status !== "created") return previous;
          if (
            stored.result.creationReceiptId !==
              attempt.result.creationReceiptId ||
            !samePath(
              stored.result.projectPath,
              attempt.result.projectPath,
              pairPlatform(
                stored.result.projectPath,
                attempt.result.projectPath,
              ),
            )
          )
            throw new Error("建项回执与原结果不一致，保留原记录。");
        }
      }
      return stored
        ? previous.map((entry) =>
            entry.input.requestId === id
              ? {
                  ...attempt,
                  superseded: stored.superseded || attempt.superseded,
                  applied: stored.applied || attempt.applied,
                }
              : entry,
          )
        : [...previous, attempt];
    }).find((entry) => entry.input.requestId === id)!;
  }

  function supersede(isStale: (attempt: ProjectCreationAttempt) => boolean) {
    const stale = state.attempts.filter(
      (attempt) =>
        attempt.roundId === ownerId && !attempt.superseded && isStale(attempt),
    );
    if (!stale.length) return;
    for (const attempt of stale)
      supersededRequests.current.add(attempt.input.requestId);
    try {
      update((previous) =>
        previous.map((attempt) =>
          attempt.roundId === ownerId && !attempt.superseded && isStale(attempt)
            ? { ...attempt, superseded: true }
            : attempt,
        ),
      );
    } catch {
      // The toolbar reports the storage failure and keeps the stale binding
      // unavailable in this renderer.
      setState((previous) => ({
        ...previous,
        attempts: previous.attempts.map((attempt) =>
          attempt.roundId === ownerId && isStale(attempt)
            ? { ...attempt, superseded: true }
            : attempt,
        ),
      }));
    }
  }

  return {
    ...state,
    attempts: state.attempts.filter((attempt) => attempt.roundId === ownerId),
    record,
    supersede,
  };
}
