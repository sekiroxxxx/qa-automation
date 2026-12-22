import type { AutomationTask, TaskRef } from "@qa/automation-contracts";
import type { HostTaskDetail } from "../../../shared/bridge";

export const keyOf = (ref: TaskRef) => ref.pluginId + ":" + ref.taskId;
export const refOf = (task: AutomationTask): TaskRef => ({
  pluginId: task.pluginId,
  taskId: task.id,
});
export const executing = (task: AutomationTask) =>
  ["preparing", "running", "stopping"].includes(task.lifecycle);

export function sameRun(task: AutomationTask, other: AutomationTask) {
  return (
    task.pluginId === other.pluginId &&
    task.id === other.id &&
    task.requestId === other.requestId &&
    task.chainId === other.chainId &&
    task.pluginVersion === other.pluginVersion &&
    task.collectionId === other.collectionId
  );
}

export function checkedDetail(
  ref: TaskRef,
  detail: HostTaskDetail,
  requestId?: string,
) {
  const { task, record, host } = detail;
  const origin = host?.origin;
  if (
    keyOf(refOf(task)) !== keyOf(ref) ||
    (requestId && task.requestId !== requestId) ||
    (record &&
      (!sameRun(record.task, task) ||
        record.request.requestId !== task.requestId ||
        record.request.chainId !== task.chainId ||
        record.request.collection.id !== task.collectionId ||
        record.request.collection.pluginId !== task.pluginId)) ||
    (origin &&
      (origin.pluginId !== task.pluginId ||
        origin.taskId !== task.id ||
        origin.requestId !== task.requestId ||
        origin.chainId !== task.chainId ||
        (record && origin.previewId !== record.preview.id)))
  )
    throw new Error("本次详情与原任务身份不一致，请重新核对。");
  return detail;
}

// Availability, completion and persistence are independent. A running PinK
// task can already have a record, and Creator may publish one before writing it.
export function reportFacts(detail: HostTaskDetail) {
  const { task, record, reportState, archive, host } = detail;
  const terminal = !executing(task);
  const legacy = !reportState && !archive && !record?.reportState;
  const final =
    terminal &&
    (reportState === "final" ||
      (!reportState && record?.reportState === "final"));
  const trusted =
    !!record &&
    !!host?.archiveVerified &&
    host.archiveReadable &&
    host.source !== "import" &&
    host.source !== "last-known" &&
    !host.issues.length;
  // v1 may finish writing from inside detail(). Its first attached record
  // predates the host's independent directory read. Wait for that read.
  const legacyComplete =
    legacy && terminal && trusted && host?.source === "archive";
  const verified =
    legacyComplete || (final && trusted && archive?.status === "saved");
  const history = host?.source === "import" || host?.source === "last-known";
  const inconsistent =
    !!host?.issues.length || task.phase.id === "incomplete-results";
  const canReplay =
    task.lifecycle === "finished" &&
    task.outcome !== "unknown" &&
    !task.actualTarget?.dispatchHold &&
    !history &&
    !inconsistent &&
    verified;
  const awaiting =
    !history &&
    !verified &&
    archive?.status !== "failed" &&
    (executing(task) || !inconsistent || host?.source === "live");
  return {
    terminal,
    final,
    legacy,
    legacyComplete,
    history,
    inconsistent,
    verified,
    awaiting,
    canReplay,
  };
}

export function stageLabel(task: AutomationTask) {
  const rows = task.actualTarget?.versionItems;
  if (Array.isArray(rows) && rows.length) {
    const skipped = rows.filter((r) => (r?.status ?? r?.state) === "skipped");
    if (skipped.length === rows.length) return "未派发";
    if (skipped.length) return "部分未派发";
  }
  if (task.lifecycle === "unknown" || task.outcome === "unknown")
    return "执行待核对";
  if (task.outcome === "stopped") return "已停止";
  if (task.outcome === "blocked") return "执行受阻";
  if (task.outcome === "failed") return "执行失败";
  if (task.actualTarget?.dispatchHold) return "派发暂停";
  if (
    task.outcome === "passed" &&
    [...(task.groups ?? []), ...task.items].some(
      (r) => r.status === "passed" || r.nativeTasks?.length,
    )
  )
    return "执行构建";
  return "未确认构建";
}

/** The same stable collection can be reused with different draft and task IDs.
 * Match only the already compared requested target, never a version label. */
export function matchesBuildTarget({
  task,
  detail,
  draftId,
  bindingRev,
  targetItemId,
  collectionId,
}: {
  task: AutomationTask;
  detail?: HostTaskDetail;
  draftId?: string;
  bindingRev?: number;
  targetItemId?: string;
  collectionId: string;
}) {
  if (
    detail &&
    (!sameRun(task, detail.task) ||
      detail.host?.source === "import" ||
      detail.host?.source === "last-known" ||
      detail.host?.issues.length)
  )
    return false;
  const origin = detail?.host?.origin;
  if (origin?.draftId && draftId && origin.draftId !== draftId) return false;
  if (origin?.targets?.length) {
    const match = origin.targets.find(
      (row) => row.targetItemId === targetItemId,
    );
    return !!match && match.bindingRev === (bindingRev ?? 0);
  }
  // v1 has no binding revision. Never reattach a previous generation.
  if (bindingRev) return false;
  return (
    !!(task.caseTargets && targetItemId) ||
    task.collectionId === collectionId ||
    (!!origin?.draftId && origin.draftId === draftId)
  );
}
