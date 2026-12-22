import type { HostTaskDetail } from "../../../shared/bridge";
import { reportFacts, stageLabel } from "./taskStatus";
import { useId, useState, type ReactNode } from "react";
import type { AutomationTask } from "@qa/automation-contracts";
import { statusLabels } from "./presentation";
import {
  versionTitle,
  versionValue,
  versionWindowStatus,
  type BuildTaskVersion,
} from "./BuildVersionTargets";
import type { Progress } from "./BuildProgress";
import {
  automaticVersionStatus,
  creatorVersionProgress,
} from "./automaticBuildProgress";
import { StudioIcon } from "./StudioIcon";

export function ResultTable({ children }: { children: ReactNode }) {
  return (
    <table className="creator-table creator-results" aria-label="执行结果">
      <thead>
        <tr>
          <th>平台</th>
          <th>执行组合</th>
          <th>状态</th>
          <th>诊断</th>
          <th>操作</th>
        </tr>
      </thead>
      {children}
    </table>
  );
}
type Status = AutomationTask["outcome"];
export function ResultRow({
  platform,
  title,
  status,
  diagnostic,
  children,
}: {
  platform: string;
  title: string;
  status: Status;
  diagnostic?: string;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false),
    id = useId();
  return (
    <tbody className="creator-result" data-result={status}>
      <tr tabIndex={-1}>
        <td>{platform}</td>
        <td>{title}</td>
        <td>
          <span className={"review-state " + status}>
            {statusLabels[status] ?? status}
          </span>
        </td>
        <td>
          {diagnostic || (status === "failed" ? "执行器未提供失败原因" : "—")}
        </td>
        <td>
          {children && (
            <button
              type="button"
              className="text-button"
              aria-expanded={open}
              aria-controls={id}
              onClick={() => setOpen(!open)}
            >
              {open ? "收起" : "详情"}
            </button>
          )}
        </td>
      </tr>
      {children && (
        <tr id={id} hidden={!open}>
          <td colSpan={5}>{open && children}</td>
        </tr>
      )}
    </tbody>
  );
}

const terminal = new Set([
  "finished",
  "failed",
  "blocked",
  "passed",
  "skipped",
  "stopped",
  "not-applicable",
]);
export function versionSummary(task: AutomationTask, row: BuildTaskVersion) {
  const groups = task.groups?.filter((g) => g.targetItemId === row.id) ?? [];
  const failed = groups.filter((g) => g.status === "failed").length;
  const reported = automaticVersionStatus(row, task);
  const conflict =
    failed > 0 &&
    (row.actual?.status === "passed" || row.actual?.outcome === "passed");
  const fraction = groups
    .find((g) => g.status === "running")
    ?.nativeTasks?.find((t) => t.progress !== undefined)?.progress;
  return {
    groups,
    failed,
    conflict,
    reported,
    fraction,
    status: conflict ? "结果不一致" : reported,
    project: versionValue(row.actual?.projectPath ?? row.target.projectPath),
  };
}

// A planned path or a closed window cannot prove dispatch or archival.
export function versionProgress(
  detail: Pick<HostTaskDetail, "task" | "record" | "reportState" | "archive">,
  row: BuildTaskVersion,
  error: string,
): Progress {
  const current = creatorVersionProgress(detail, row, error);
  const status = row.actual?.status ?? row.actual?.state;
  const milestones = { ...current.milestones };
  if (detail.archive?.status !== "saved") delete milestones.archive;
  if (status === "pending" || status === "skipped") {
    return {
      ...current,
      milestones: { plan: milestones.plan },
      stage: "connect",
      labels: {
        ...current.labels,
        connect: status === "skipped" ? "未派发" : "等待派发",
      },
    };
  }
  if (
    detail.archive?.status === "failed" &&
    current.stage === "archive" &&
    current.tone === "done"
  ) {
    return {
      ...current,
      milestones,
      tone: "blocked",
      current: "已有执行结果，终报保存失败",
      next: "查看归档诊断",
    };
  }
  return { ...current, milestones };
}

export function VersionStage({
  task,
  row,
  progress,
}: {
  task: AutomationTask;
  row: BuildTaskVersion;
  progress: Progress;
}) {
  const { groups, failed, conflict, status, project } = versionSummary(
    task,
    row,
  );
  const complete = groups.filter((g) => terminal.has(g.status)).length;
  const finished = progress.tone === "done";
  const issue =
    failed > 0 ||
    ["blocked", "unknown"].includes(progress.tone) ||
    row.actual?.status === "failed" ||
    row.actual?.outcome === "failed";
  const failure = conflict
    ? "执行器将版本标为通过，但有 " + failed + " 组失败，请核对下方诊断。"
    : failed + " 组失败，请查看下方诊断。";
  const details = [
    project,
    groups.length ? complete + " / " + groups.length + " 组结束" : "",
    windowReport(row.actual),
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <section
      className="build-progress-panel version-stage"
      aria-label="当前阶段工作区"
      data-tone={progress.tone}
      data-issue={issue}
    >
      <div role="status" aria-atomic="true">
        <header>
          <h2>{versionTitle(row.target)}</h2>
          <strong>
            {status}
            {progress.fraction !== undefined &&
              " " + Math.round(progress.fraction * 100) + "%"}
          </strong>
        </header>
        <p>{finished && failed ? failure : progress.current}</p>
        {progress.fraction !== undefined && (
          <progress
            aria-label="当前原生构建进度"
            max={1}
            value={progress.fraction}
          />
        )}
        {!finished && progress.confirmed && <small>{progress.confirmed}</small>}
        {!finished &&
          ["unknown", "blocked", "skipped", "stopped"].includes(
            progress.tone,
          ) && <small>{progress.next}</small>}
        {details && <small title={details}>{details}</small>}
      </div>
    </section>
  );
}
export function RoundProgress({
  task,
  versions,
  locate,
}: {
  task: AutomationTask;
  versions: BuildTaskVersion[];
  locate: (target?: string) => void;
}) {
  const done = versions.filter((row) =>
    terminal.has(String(row.actual?.status ?? row.actual?.state)),
  ).length;
  const failures = task.groups?.filter((g) => g.status === "failed") ?? [];
  const total = task.counts.total;
  return (
    <section className="round-meter" aria-label="整轮进度">
      <div>
        <strong>整轮进度</strong>
        {!!versions.length && (
          <span>
            {done} / {versions.length} 版本结束
          </span>
        )}
        <span>
          {task.counts.completed} / {total ?? "待发现"} 项完成
        </span>
        <small>
          {task.phase.label}
          {["finished", "unknown"].includes(task.lifecycle) &&
            " · " + statusLabels[task.outcome]}
        </small>
        {!!failures.length && (
          <button
            className="text-button"
            onClick={() => locate(failures[0].targetItemId)}
          >
            {failures.length} 组失败 · 定位失败组 <StudioIcon name="next" />
          </button>
        )}
      </div>
      {total !== null && total > 0 && (
        <progress
          value={task.counts.completed}
          max={total}
          aria-label="执行项完成进度"
        />
      )}
    </section>
  );
}

export function windowReport(actual?: Record<string, unknown>) {
  const state = versionWindowStatus(actual);
  if (actual?.cleanupState === "retained") return "收尾时已保留窗口";
  if (state && (actual?.state === "finished" || actual?.outcome))
    return "收尾回报 · " + state;
  return state;
}

export function TaskStages({ detail }: { detail: HostTaskDetail }) {
  const task = detail.task;
  const execution = stageLabel(task);
  const success = execution === "执行构建" && !reportFacts(detail).inconsistent;
  return (
    <header className="creator-stage-bar">
      <ol className="creator-route" aria-label="整轮流程">
        {["本轮配置", "整轮预览", execution, "测试结果"].map((label, i) => (
          <li key={i} aria-current={i === 3 ? "step" : undefined}>
            <span>
              {(i < 2 && detail.record?.preview.canStart) ||
              (i === 2 && success) ? (
                <StudioIcon name="check" />
              ) : (
                "0" + (i + 1)
              )}
            </span>
            {label}
          </li>
        ))}
      </ol>
    </header>
  );
}

export function ReportStatus({
  detail,
  error,
  observedAt,
  historical,
  refresh,
}: {
  detail: HostTaskDetail;
  error: string;
  observedAt?: number;
  historical: boolean;
  refresh: () => unknown;
}) {
  const { host, reportState, archive, record } = detail;
  const { legacy, verified, history, inconsistent, terminal, final } =
    reportFacts(detail);
  const stale = !!error || host?.source === "last-known";
  const source =
    host?.source === "import"
      ? "导入记录 · 只读"
      : stale
        ? "上次回报 · 实时状态待核对"
        : historical
          ? "历史回看 · 只读"
          : host?.source === "archive"
            ? "归档回看"
            : "";
  const stamp =
    stale && observedAt ? new Date(observedAt).toLocaleTimeString() : "";
  const state = verified
    ? "终报已保存并核对"
    : legacy
      ? terminal
        ? history
          ? "已有记录"
          : "终报待核对"
        : record
          ? "已有部分记录"
          : ""
      : [
          final
            ? "终报已形成"
            : reportState === "pending"
              ? "终报待形成"
              : "终报待核对",
          archive?.status === "failed"
            ? "保存失败 · " + archive.reason
            : archive?.status === "writing"
              ? "正在保存"
              : archive?.status === "saved"
                ? host?.archiveVerified
                  ? "已核对归档"
                  : "落盘回报已收到，宿主待核对"
                : archive?.reason || (final ? "保存状态待确认" : ""),
        ]
          .filter(Boolean)
          .join(" · ");
  const retry = stale || (!history && !verified && (terminal || inconsistent));
  const origin = host?.origin?.stable;
  const text = [
    source,
    stamp,
    state,
    origin && "稳定用例修订 " + origin.revision,
  ]
    .filter(Boolean)
    .join(" · ");
  if (!text && !inconsistent && !retry) return null;
  return (
    <div
      className={
        archive?.status === "failed" || inconsistent
          ? "operation-problem"
          : "hint"
      }
      role="status"
    >
      {text}
      {retry && (
        <button type="button" className="text-button" onClick={() => refresh()}>
          重新核对
        </button>
      )}
      {!!host?.issues.length && <div>{host.issues.join(" · ")}</div>}
    </div>
  );
}
