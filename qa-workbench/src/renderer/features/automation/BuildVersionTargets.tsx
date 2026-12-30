import type {
  AutomationTask,
  CaseTargets,
  TaskDetail,
  TaskRequest,
} from "@qa/automation-contracts";
import { useId, useState, type ReactNode } from "react";
import { targetQueueRows } from "./TargetQueueResults";
import { statusLabels } from "./presentation";
import type { BuildTarget } from "./buildStudioModel";

export function buildVersionRows(
  target: BuildTarget | undefined,
  descriptor: CaseTargets,
) {
  return targetQueueRows(target, descriptor.itemsKey).flatMap((row) => {
    const id = row[descriptor.itemIdKey];
    return typeof id === "string" && id ? [{ id, target: row }] : [];
  });
}

export function versionValue(value: unknown) {
  return typeof value === "string" ? value : "";
}

export function versionTitle(target: BuildTarget) {
  const version = versionValue(target.version);
  return version ? "Creator " + version : "Creator 版本待选择";
}

// A settlement explains the original window disposition. It cannot tell us
// which operations (if any) are still available from the current host.
export function retentionReason(target?: BuildTarget) {
  const retention = target?.retention;
  return retention && typeof retention === "object" && "reason" in retention
    ? versionValue(retention.reason).trim()
    : "";
}

export function versionWindowStatus(target?: BuildTarget) {
  const state = versionValue(target?.sessionState ?? target?.state);
  if (target?.cleanupState === "unconfirmed" || state === "unknown")
    return "窗口状态待确认";
  if (state === "closed" || target?.processState === "closed")
    return "窗口已关闭";
  if (state === "handed-off") return "窗口已交给 QA";
  if (state === "connected") return "已连接";
  if (state === "disconnected")
    return target?.processState === "running"
      ? "已断开连接，窗口保留"
      : "工作台已断开连接";
  return "";
}

export function versionProject(target: BuildTarget) {
  return versionValue(target.projectPath);
}

type VersionRow = ReturnType<typeof buildVersionRows>[number];

export function versionLabel(row: VersionRow, position: number) {
  return position + 1 + ". " + versionTitle(row.target);
}

export type VersionPreview = {
  request: Pick<TaskRequest, "target" | "targetDefinitions">;
  descriptor: CaseTargets;
};

export function buildTaskVersions(task: AutomationTask) {
  const descriptor = task.caseTargets;
  if (!descriptor) return [];
  const actualById = new Map(
    buildVersionRows(task.actualTarget, descriptor).map(({ id, target }) => [
      id,
      target,
    ]),
  );
  return buildVersionRows(task.requestedTarget, descriptor).map((row) => ({
    ...row,
    actual: actualById.get(row.id),
  }));
}

export type BuildTaskVersion = ReturnType<typeof buildTaskVersions>[number];

export function versionTaskStatus(
  version: BuildTaskVersion,
  lifecycle: AutomationTask["lifecycle"],
) {
  const status = versionValue(version.actual?.status ?? version.actual?.state);
  const labels: Record<string, string> = {
    ...statusLabels,
    pending: "等待派发",
    opening: "正在接入",
    preparing: "正在接入",
    connecting: "正在接入",
    finished: "已结束",
    closing: "正在收尾",
  };
  const outcome = versionValue(version.actual?.outcome);
  return (
    (status === "finished" && outcome
      ? statusLabels[outcome]
      : (labels[status] ?? status)) ||
    (lifecycle === "finished" || lifecycle === "unknown"
      ? "待确认"
      : "等待回报")
  );
}

export function BuildTaskVersions({
  detail,
  rows,
  selected,
  choose,
  invoke,
  busy,
  summarize,
  showReportedActions = false,
}: {
  detail: TaskDetail;
  rows: BuildTaskVersion[];
  selected: string;
  choose: (id: string) => void;
  invoke: (action: NonNullable<TaskDetail["actions"]>[number]) => void;
  busy: boolean;
  summarize?: (row: BuildTaskVersion) => {
    status: string;
    project?: string;
    fraction?: number;
    conflict?: boolean;
  };
  showReportedActions?: boolean;
}) {
  const [folded, fold] = useState(false);
  const listId = useId();
  const lifecycle = detail.task.lifecycle;
  const active = lifecycle === "preparing" || lifecycle === "running";
  return (
    <section className="build-version-list" aria-label="本轮版本结果">
      <div className="build-version-disclosure">
        <button
          type="button"
          className="studio-rail-disclosure"
          aria-expanded={!folded}
          aria-controls={listId}
          onClick={() => fold(!folded)}
        >
          <span aria-hidden="true">{folded ? "›" : "⌄"}</span>
          <strong>本轮版本</strong>
          <small>{rows.length} 项</small>
          <small>{folded ? "展开队列" : "收起队列"}</small>
        </button>
      </div>
      <ol id={listId}>
        {rows.map((row, index) => {
          const summary = summarize?.(row) ?? {
            project: versionProject(row.target),
            status: versionTaskStatus(row, lifecycle),
          };
          const project = summary.project;
          return (
            <li key={row.id} hidden={folded && row.id !== selected}>
              <button
                type="button"
                aria-pressed={row.id === selected}
                onClick={() => choose(row.id)}
              >
                <strong>{versionLabel(row, index)}</strong>
                <small
                  data-result-status={
                    summary.conflict
                      ? "failed"
                      : versionValue(row.actual?.outcome ?? row.actual?.status)
                  }
                >
                  {summary.status}
                </small>
                {project && (
                  <small title={project}>
                    {project.split(/[\\/]/).filter(Boolean).at(-1)}
                  </small>
                )}
                {summary.fraction !== undefined && (
                  <progress
                    aria-label="当前构建进度"
                    value={summary.fraction}
                    max={1}
                  />
                )}
              </button>
              {row.id === selected && (active || showReportedActions) && (
                <div className="build-version-actions">
                  {detail.actions
                    ?.filter((action) => action.targetId === row.id)
                    .map((action) => (
                      <button
                        key={action.id}
                        type="button"
                        disabled={busy}
                        onClick={() => invoke(action)}
                      >
                        {action.title}
                      </button>
                    ))}
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

export function BuildVersionFacts({
  planned,
  actual,
  children,
}: {
  planned: BuildTarget;
  actual?: BuildTarget;
  children?: ReactNode;
}) {
  const version = versionValue(actual?.actualVersion ?? actual?.creatorVersion);
  const project =
    version || actual?.verified === true || actual?.creationReceiptId
      ? versionValue(actual?.projectPath)
      : "";
  return (
    <dl className="build-version-facts">
      <div>
        <dt>目标版本</dt>
        <dd>{versionTitle(planned)}</dd>
      </div>
      <div>
        <dt>目标工程</dt>
        <dd>{versionProject(planned) || "待选择"}</dd>
      </div>
      {actual && (
        <>
          <div>
            <dt>实际版本</dt>
            <dd>{version || "等待执行器回报"}</dd>
          </div>
          <div>
            <dt>实际工程</dt>
            <dd>{project || "等待执行器回报"}</dd>
          </div>
          {versionWindowStatus(actual) && (
            <div>
              <dt>
                {actual.cleanupState === "retained"
                  ? "收尾时的窗口"
                  : "Creator 窗口"}
              </dt>
              <dd>{versionWindowStatus(actual)}</dd>
            </div>
          )}
        </>
      )}
      {children}
    </dl>
  );
}
