import { useEffect, useState } from "react";
import { z } from "zod";
import type { SuiteReport, SuiteStepPlan } from "../../../shared/suite";
import { equalData } from "./model";

type Row = SuiteReport["steps"][number];
type Summary = { count?: number; reason?: string; fields?: string };

// Only read the facts recorded by the PinK build executor. In particular the
// raw file's top-level outcome is not the workbench task's original verdict.
const result = z.object({
  kind: z.literal("pink-configuration-steps-result"),
  schemaVersion: z.literal(2),
  lifecycle: z.literal("finished"),
  suite: z.unknown(),
  continuation: z.unknown().optional(),
  handoff: z.unknown(),
  fatal: z.string().optional(),
  buildAttempted: z.boolean(),
  buildSubmitted: z.boolean(),
  taskMayStillBeRunning: z.boolean().optional(),
  groups: z.array(z.object({ taskIds: z.array(z.string()) })).optional(),
  cases: z
    .array(
      z.object({
        platform: z.string(),
        outcome: z.string(),
        tasks: z
          .array(
            z.object({
              attempted: z.boolean(),
              collected: z.boolean(),
              taskId: z.string().min(1).optional(),
            }),
          )
          .optional(),
      }),
    )
    .min(1),
});

export function isBuildReport(p: SuiteStepPlan, row?: Row) {
  return (
    !!row?.taskRef &&
    p.preview.pluginId === "pink-build" &&
    p.request.chainId === "build" &&
    p.request.target.mode === "build"
  );
}

function fields(plan: SuiteStepPlan, row: Row) {
  const items = row.task?.items ?? [];
  const planned = plan.preview.expectedItems ?? [];
  if (
    !planned.length ||
    items.length !== planned.length ||
    !planned.every((p) =>
      items.some((i) => i.id === p.id && i.instanceId === p.instanceId),
    )
  )
    return;
  const titles = items.map(
    (i) =>
      plan.request.definitions?.find((d) => d.id === i.caseId)?.title ??
      i.title,
  );
  const names =
    titles.length <= 3 ? titles.join("、") : titles.length + " 个字段";
  if (items.every((i) => i.status === "skipped" && !i.checks.length))
    return names + "未执行，缺少逐项结论";
  if (
    items.every((i) => {
      const readback = i.checks.filter((c) => c.id === "readback");
      return readback.length === 1 && readback[0].status === "passed";
    })
  )
    return names + "的配置回读通过";
}

async function readSummary(plan: SuiteStepPlan, row: Row): Promise<Summary> {
  const { taskRef, task, handoff, verifiedResultArtifactId: id } = row;
  const { request, preview } = plan;
  const files = row.artifacts?.filter((f) => f.id === id);
  const file = files?.length === 1 ? files[0] : undefined;
  if (
    !id ||
    !file?.required ||
    file.kind !== "result" ||
    !file.path ||
    file.error ||
    !file.sha256 ||
    !taskRef ||
    taskRef.pluginId !== preview.pluginId ||
    !task ||
    task.id !== taskRef.taskId ||
    task.pluginId !== taskRef.pluginId ||
    task.requestId !== request.requestId ||
    task.lifecycle !== "finished" ||
    !request.suite ||
    request.suite.stepId !== row.stepId ||
    !handoff
  )
    return {};

  // readArtifact is a second read. The host's verification refers to the
  // earlier snapshot, so check the exact text we are about to interpret.
  const text = await window.qa.readArtifact(taskRef, id);
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  const hash = Array.from(new Uint8Array(bytes), (v) =>
    v.toString(16).padStart(2, "0"),
  ).join("");
  if (hash !== file.sha256) return {};
  const raw = result.parse(JSON.parse(text));
  if (
    !equalData(raw.suite, { ...request.suite, taskId: taskRef.taskId }) ||
    !equalData(raw.continuation, row.continuation) ||
    !equalData(raw.handoff, handoff)
  )
    return {};

  // A submission flag describes the entire execution, not a count per
  // field. Only quantify a single settled group on a single platform.
  const platforms = request.target.platforms;
  if (
    handoff.pending ||
    !handoff.released ||
    handoff.restoration === "unknown" ||
    raw.taskMayStillBeRunning ||
    preview.plannedSubmissions !== 1 ||
    !Array.isArray(platforms) ||
    platforms.length !== 1 ||
    (request.collection.groups?.length ?? 1) !== 1 ||
    (task.groups?.length ?? 1) !== 1 ||
    (raw.groups?.length ?? 1) !== 1 ||
    raw.cases.length !== 1 ||
    raw.cases[0].platform !== platforms[0]
  )
    return { reason: "请按组核对提交记录和现场收尾。" };
  const groupIds = raw.groups?.[0].taskIds ?? [];
  const attempts = raw.cases[0].tasks ?? [];
  const native = [...(task.groups ?? []), ...task.items].flatMap(
    (item) => item.nativeTasks ?? [],
  );
  const ids = new Set(native.map((t) => t.id));
  const reason =
    raw.fatal ||
    task.groups?.find((g) => g.reason)?.reason ||
    task.items.find((i) => i.reason)?.reason;
  if (
    !raw.buildAttempted &&
    !raw.buildSubmitted &&
    !ids.size &&
    !groupIds.length &&
    attempts.every((a) => !a.attempted && !a.collected && !a.taskId) &&
    ["skipped", "blocked", "stopped", "failed"].includes(
      raw.cases[0].outcome,
    ) &&
    ["failed", "blocked", "stopped"].includes(row.originalOutcome ?? "")
  ) {
    return {
      count: 0,
      reason: reason || "未发起构建提交",
      fields: fields(plan, row),
    };
  }
  const [attempt] = attempts;
  if (
    raw.buildAttempted &&
    raw.buildSubmitted &&
    attempts.length === 1 &&
    attempt.attempted &&
    attempt.collected &&
    attempt.taskId &&
    ids.size === 1 &&
    ids.has(attempt.taskId) &&
    groupIds.length === 1 &&
    groupIds[0] === attempt.taskId
  ) {
    return { count: 1, reason, fields: fields(plan, row) };
  }
  return {};
}

export function PinkBuildSummary({
  plan,
  row,
}: {
  plan: SuiteStepPlan;
  row: Row;
}) {
  const [snapshot, set] = useState<{ row: Row; summary: Summary }>();
  useEffect(() => {
    let current = true;
    void readSummary(plan, row)
      .catch((): Summary => ({}))
      .then((summary) => {
        if (current) set({ row, summary });
      });
    return () => {
      current = false;
    };
  }, [plan, row]);
  const summary = snapshot?.row === row ? snapshot.summary : undefined;
  return (
    <>
      <small className="ps-submitted">
        执行器已受理　·　计划提交 {plan.preview.plannedSubmissions ?? "待定"}{" "}
        次　·　
        <b>
          {!summary
            ? "正在核对原件…"
            : summary.count === undefined
              ? "实际提交次数待核对"
              : "实际提交 " + summary.count + " 次"}
        </b>
      </small>
      {summary && (summary.reason || summary.count === undefined) && (
        <small className="ps-cause">
          {summary.reason ??
            "本次读取无法核实构建原件或提交记录，请点「重新核对」。"}
        </small>
      )}
      {summary?.fields && <small>{summary.fields}</small>}
    </>
  );
}
