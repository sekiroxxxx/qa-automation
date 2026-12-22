import { DashboardReadStatus } from "./BuildEnvironment";
import { useTask } from "./useTasks";
import { taskObserver } from "./taskRuntime";
import { refOf } from "./taskStatus";
import { SessionControls, type SessionOwner } from "./SessionControls";
import { matchesBuildTarget } from "./taskStatus";
import type { ReactNode } from "react";
import type { AutomationTask } from "@qa/automation-contracts";
import { sameCreatorTarget, type BuildTarget } from "./buildStudioModel";
import { targetQueueRows } from "./TargetQueueResults";
import { buildTaskVersions, BuildVersionFacts } from "./BuildVersionTargets";
import { BuildProgressPanel } from "./BuildProgress";
import { versionProgress } from "./CreatorResults";

const sessionStates: Record<string, string> = {
  pending: "排队中",
  connecting: "正在接入",
  connected: "已连接",
  disconnected: "已断开连接",
  closing: "正在关闭",
  closed: "已关闭",
  "handed-off": "已交接",
  blocked: "接入受阻",
  skipped: "已跳过",
  unknown: "待确认",
};
const processStates: Record<string, string> = {
  running: "运行中",
  closed: "已关闭",
  unknown: "待确认",
};

function value(input: unknown) {
  return typeof input === "string" ? input : "";
}
function ProjectPath({ label, path }: { label: string; path: string }) {
  return (
    <details className="creator-project-path">
      <summary title={path}>
        {label} · {path.split(/[\\/]/).filter(Boolean).at(-1) || path}
      </summary>
      <code>{path}</code>
    </details>
  );
}
function TargetRow({
  target,
  actual,
  queued = false,
  currentLabel,
  current = false,
  next,
  controls,
}: {
  target: BuildTarget;
  actual?: BuildTarget;
  queued?: boolean;
  currentLabel?: string;
  current?: boolean;
  next?: BuildTarget;
  controls?: ReactNode;
}) {
  const state = value(actual?.state) || (queued && !actual ? "unknown" : "");
  const version = value(actual?.actualVersion) || value(actual?.creatorVersion);
  const project = value(actual?.projectPath);
  const verified = queued ? actual?.verified === true : !!version;
  const process = value(actual?.processState);
  return (
    <li aria-current={current ? "step" : undefined}>
      {currentLabel && (
        <small className="queue-current-label">{currentLabel}</small>
      )}
      <div className="creator-target-line">
        <strong>
          {target.version ? "Creator " + target.version : "版本待选"}
        </strong>
        {state && <span>{sessionStates[state] || state}</span>}
      </div>
      {value(target.projectPath) ? (
        <ProjectPath label="目标工程" path={value(target.projectPath)} />
      ) : (
        <div>目标工程 · 待选择</div>
      )}
      {verified && version ? (
        <>
          <div>实际 Creator · {version}</div>
          {project ? (
            <ProjectPath label="实际工程" path={project} />
          ) : (
            <div>实际工程 · 待执行器回报</div>
          )}
        </>
      ) : (
        <small>
          实际 Creator 和工程
          {["blocked", "skipped", "unknown"].includes(state)
            ? "未核验"
            : "待核验"}
        </small>
      )}
      {process && (
        <small>
          Creator 进程 · {processStates[process] || process}
          {typeof actual?.pid === "number" && ` · PID ${actual.pid}`}
        </small>
      )}
      {!!actual?.reason && <small>{value(actual.reason)}</small>}
      {controls}
      {next && (
        <div className="queue-next-item">
          <small>下一项</small>
          <strong>Creator {value(next.version) || "待选择"}</strong>
          {value(next.projectPath) ? (
            <ProjectPath label="目标工程" path={value(next.projectPath)} />
          ) : (
            <small>工程待选择</small>
          )}
        </div>
      )}
    </li>
  );
}

export function CreatorTaskTargets({
  task,
  controls,
  lastKnown = false,
}: {
  task: AutomationTask;
  controls?: (id: string) => ReactNode;
  lastKnown?: boolean;
}) {
  const queue = task.targetQueue;
  const historical =
    lastKnown || task.lifecycle === "finished" || task.lifecycle === "unknown";
  const requested = queue
    ? targetQueueRows(task.requestedTarget, queue.itemsKey)
    : [];
  const actualRows = queue
    ? targetQueueRows(task.actualTarget, queue.itemsKey)
    : [];
  const checkpoint = task.actualTarget?.queueCheckpoint;
  const reportedId =
    checkpoint &&
    typeof checkpoint === "object" &&
    "versionItemId" in checkpoint
      ? value(checkpoint.versionItemId)
      : "";
  const actualById = new Map(
    actualRows.map((row) => [queue && row[queue.itemIdKey], row]),
  );
  const currentIndex =
    queue && reportedId
      ? requested.findIndex((row) => row[queue.itemIdKey] === reportedId)
      : -1;
  const next =
    queue &&
    !historical &&
    task.lifecycle === "running" &&
    currentIndex >= 0 &&
    actualById.get(reportedId)?.state !== "unknown"
      ? requested
          .slice(currentIndex + 1)
          .find(
            (row) => actualById.get(row[queue.itemIdKey])?.state === "pending",
          )
      : undefined;
  return (
    <div className="creator-task-targets">
      <strong>
        {historical ? "上次执行器回报" : "执行器回报"} · {task.phase.label}
      </strong>
      {queue &&
        !historical &&
        currentIndex < 0 &&
        task.lifecycle !== "stopping" && (
          <small>
            {task.lifecycle === "preparing"
              ? "等待派发版本项"
              : "等待执行器回报当前版本项"}
          </small>
        )}
      <ol>
        {queue ? (
          requested.map((row, index) => {
            const id = value(row[queue.itemIdKey]);
            const isReported = currentIndex === index;
            return (
              <TargetRow
                key={id}
                target={row}
                queued
                controls={id && !historical ? controls?.(id) : undefined}
                current={isReported && !historical}
                currentLabel={
                  isReported
                    ? `${historical ? "上次记录的版本项" : "当前版本项"} · ${index + 1} / ${requested.length}`
                    : undefined
                }
                next={isReported ? next : undefined}
                actual={actualById.get(id)}
              />
            );
          })
        ) : (
          <TargetRow target={task.requestedTarget} actual={task.actualTarget} />
        )}
      </ol>
    </div>
  );
}

function SessionQueue({
  task,
  visible,
}: {
  task: AutomationTask;
  visible: boolean;
}) {
  const { detail, canAct, canStop, error, actionError, invoke, refresh } =
    useTask(refOf(task), visible);
  const current = detail?.task ?? task;
  const commands = (id?: string) =>
    canAct &&
    detail?.actions
      ?.filter((a) => a.targetId === id)
      .map((a) => (
        <button type="button" key={a.id} onClick={() => invoke(a)}>
          {a.title}
        </button>
      ));
  return (
    <>
      <CreatorTaskTargets
        task={current}
        lastKnown={!!error || detail?.host?.source === "last-known"}
        controls={(id) => (
          <div className="queue-scene-controls">{commands(id)}</div>
        )}
      />
      <div className="queue-scene-controls">
        {commands()}
        {canStop && <button onClick={() => invoke()}>结束本轮</button>}
        {error && <button onClick={() => void refresh()}>重新核对</button>}
      </div>
      {error && <p role="alert">{error}</p>}
      {actionError && <p role="alert">{actionError}</p>}
    </>
  );
}

export function DashboardSessionPanel({
  target,
  collectionId,
  draftId,
  bindingRev,
  preparationRef,
  preparationNotice,
  onPreparationEnded,
  targetItemId,
  preparation,
  visible,
  recent,
  tasks,
  openTask,
}: {
  target: BuildTarget;
  collectionId: string;
  draftId?: string;
  bindingRev?: number;
  preparationRef?: SessionOwner;
  preparationNotice?: string;
  onPreparationEnded?: (status: string) => void;
  targetItemId?: string;
  preparation?: BuildTarget;
  visible: boolean;
  recent?: AutomationTask;
  tasks: AutomationTask[];
  openTask: (task: AutomationTask, versionItemId?: string) => void;
}) {
  const path = value(target.dashboardPath);
  const candidates =
    recent &&
    !tasks.some((t) => t.id === recent.id && t.pluginId === recent.pluginId)
      ? [recent, ...tasks]
      : tasks;
  const currentBuild = (task: AutomationTask) => {
    if (task.chainId !== "build" || task.pluginId !== "creator-build")
      return false;
    const planned = task.caseTargets
      ? buildTaskVersions(task).find((row) => row.id === targetItemId)?.target
      : task.requestedTarget;
    if (!planned || !sameCreatorTarget(planned, target)) return false;
    const observed = taskObserver.get(refOf(task));
    return matchesBuildTarget({
      task,
      detail: observed.detail,
      collectionId,
      draftId,
      targetItemId,
      bindingRev,
    });
  };
  const active = candidates.filter((t) => {
    if (t.pluginId !== "creator-build") return false;
    if (recent && t.id === recent.id && t.requestId === recent.requestId)
      return true;
    if (!["preparing", "running", "stopping"].includes(t.lifecycle))
      return false;
    if (t.chainId === "build") return currentBuild(t);
    if (!t.targetQueue) return false;
    return targetQueueRows(t.requestedTarget, t.targetQueue.itemsKey).some(
      (row) =>
        target.launchMode === "dashboard"
          ? !!path &&
            row.launchMode === "dashboard" &&
            row.dashboardPath === path
          : sameCreatorTarget(row, target),
    );
  });
  const current = active.some(currentBuild);
  return (
    <section
      id="dashboard-session-panel"
      tabIndex={-1}
      className="creator-session-panel"
      aria-label={
        target.launchMode === "dashboard"
          ? "Dashboard 启动面板"
          : "Creator 启动面板"
      }
    >
      <div className="studio-scene-app">
        <small>当前配置</small>
        <code>
          {String(
            target.launchMode === "dashboard"
              ? target.dashboardPath
              : target.creatorPath,
          )}
        </code>
      </div>
      {target.launchMode === "dashboard" && <DashboardReadStatus path={path} />}
      {((!current && preparation) || preparationRef || preparationNotice) && (
        <>
          <h4>获取用例时的回报</h4>
          {!current && preparation && (
            <>
              <small>上次观察，仅供参考</small>
              <ol>
                <TargetRow target={target} actual={preparation} />
              </ol>
            </>
          )}
          {preparationNotice && (
            <small role="status">{preparationNotice}</small>
          )}
          {preparationRef && visible && targetItemId && (
            <SessionControls
              owner={preparationRef}
              targetItemId={targetItemId}
              onEnded={onPreparationEnded}
            />
          )}
        </>
      )}
      {active.map((t) => {
        const version = t.caseTargets
          ? buildTaskVersions(t).find((row) => row.id === targetItemId)
          : undefined;
        const readError = taskObserver.get(refOf(t)).error;
        return (
          <section key={t.id}>
            <button
              className="text-button"
              onClick={() => openTask(t, version?.id)}
            >
              {t.targetQueue ? "接入队列" : "构建任务"} · {t.title} →
            </button>
            {version ? (
              <>
                <BuildVersionFacts
                  planned={version.target}
                  actual={version.actual}
                />
                <BuildProgressPanel
                  progress={versionProgress({ task: t }, version, readError)}
                />
              </>
            ) : t.targetQueue ? (
              <SessionQueue task={t} visible={visible} />
            ) : (
              <CreatorTaskTargets task={t} />
            )}
          </section>
        );
      })}
    </section>
  );
}
