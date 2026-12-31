import { CreatorLifecycle } from "./CreatorLifecycle";
import { CreatorDirectory } from "./CreatorFrame";
import { sessionRefSchema } from "@qa/automation-contracts";
import { SessionControls } from "./SessionControls";
import { RememberVersion, useTask, useConfirmedStart } from "./useTasks";
import { reportFacts } from "./taskStatus";
import {
  CreatorNav,
  ReportNavigation,
  reportWindowKey,
  type RetainedReport,
} from "./CreatorWorkspace";
import { CreatorReport } from "./CreatorReport";
import { ReportStatus } from "./CreatorResults";
import { RoundProgress, VersionStage, versionSummary } from "./CreatorResults";
import { StudioIcon } from "./StudioIcon";
import {
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { SaveStableDialog, type StableStore } from "./StableCases";
import { reportSource, clearPlan } from "./stableSources";
import type { CaseSource } from "../../../domain/automation/stableCases";
import { isBuildStudio } from "./buildStudioModel";
import { ExecutionResults } from "./ExecutionResults";
import { AutomaticBuildResults } from "./AutomaticBuildResults";
import { versionProgress } from "./CreatorResults";
import {
  automaticRetryVersion,
  type AutomaticBuildRetry,
} from "./automaticBuildDraft";
import { CollectionSnapshot } from "./CollectionSnapshot";
import { TargetQueueResults } from "./TargetQueueResults";
import { CreatorTaskTargets } from "./CreatorSessionPanel";
import {
  BuildTaskVersions,
  BuildVersionFacts,
  buildTaskVersions,
  retentionReason,
  versionLabel,
  versionProject,
  versionTaskStatus,
  versionTitle,
  versionValue,
} from "./BuildVersionTargets";
import {
  BuildProgressHeader,
  BuildProgressPanel,
  buildTaskProgress,
} from "./BuildProgress";
import type {
  TaskRef,
  AutomationRecord,
  AutomationTask,
} from "@qa/automation-contracts";
import { Dialog } from "../../components/Dialog";
import { download } from "../../browserBridge";
import type {
  HostTaskDetail,
  TaskOrigin,
} from "../../../shared/automationHost";

import { statusLabels, message } from "./presentation";

// A direct V4 draft uses unscoped groups and a single frozen binding.
// Do not turn it into a version queue or reuse the preparation's reference.
function directWindow(task: AutomationTask, origin?: TaskOrigin) {
  const { requestedTarget: target, actualTarget: actual, targetUses } = task;
  if (
    task.caseTargets ||
    task.targetQueue ||
    target.launchMode !== "direct" ||
    target.versionItems !== undefined ||
    actual?.versionItems !== undefined ||
    actual?.cleanupState !== "retained"
  )
    return;
  const binding =
    origin?.draftId && origin.targets?.length === 1
      ? origin.targets[0].targetItemId
      : undefined;
  const id =
    binding &&
    targetUses?.length === 1 &&
    targetUses[0].targetItemId === binding &&
    [target.versionItemId, actual.versionItemId, actual.targetItemId].every(
      (v) => v === undefined || v === binding,
    ) &&
    actual.actualVersion === target.version
      ? binding
      : undefined;
  return { id, target, actual };
}

function windowReference(
  task: AutomationTask,
  row?: { id?: string; actual?: AutomationTask["actualTarget"] },
) {
  if (!row?.id) return;
  const use = task.targetUses?.find((u) => u.targetItemId === row.id);
  const ref = sessionRefSchema.safeParse(row.actual?.sessionRef).data;
  if (use && (use.state !== "connected" || use.sessionId === ref?.sessionId))
    return ref;
}

function displayedVersion(
  versions: ReturnType<typeof buildTaskVersions>,
  preferred?: string,
  creator = true,
) {
  const selected = versions.find((row) => row.id === preferred);
  if (selected || !creator) return selected ?? versions[0];
  return (
    versions.find((row) =>
      ["opening", "connecting", "preparing", "running", "unknown"].includes(
        versionValue(row.actual?.status ?? row.actual?.state),
      ),
    ) ?? versions[0]
  );
}

// Keep only candidate IDs in display preference order. Returning still
// requires a fresh task read and the host's live session check.
export function retainedReport(
  detail: HostTaskDetail,
  preferred?: string,
): RetainedReport | undefined {
  const { task, host } = detail;
  const facts = reportFacts(detail);
  if (
    task.pluginId !== "creator-build" ||
    task.chainId !== "build" ||
    !host?.origin ||
    !facts.terminal ||
    facts.history ||
    facts.inconsistent ||
    (!facts.verified && host.source !== "live")
  )
    return;
  const versions = buildTaskVersions(task);
  const selected = displayedVersion(versions, preferred);
  const candidates = selected
    ? [selected, ...versions.filter((row) => row !== selected)]
    : [directWindow(task, host.origin)];
  const targetItemIds = candidates.flatMap((v) =>
    v?.id && v.actual?.cleanupState === "retained" && windowReference(task, v)
      ? [v.id]
      : [],
  );
  if (!targetItemIds.length) return;
  return {
    hostId: host.hostId,
    taskId: task.id,
    requestId: task.requestId,
    startedAt: task.startedAt,
    targetItemIds,
  };
}

export function OriginalReport({
  html,
  title,
  close,
}: {
  html: string;
  title: string;
  close: () => void;
}) {
  const document = new DOMParser().parseFromString(html, "text/html");
  document
    .querySelectorAll("script,base,form,meta[http-equiv='refresh']")
    .forEach((e) => e.remove());
  document.querySelectorAll("a").forEach((e) => e.removeAttribute("href"));
  return (
    <Dialog title={title} onClose={close} wide>
      <iframe
        title="原始报告"
        className="original-report"
        sandbox=""
        srcDoc={document.documentElement.outerHTML}
      />
    </Dialog>
  );
}
export function TaskView({
  lifecycleHost,
  reference,
  backLabel = "返回本轮配置",
  showHistory,
  stableStore,
  retryGroups,
  retryRound,
  initialVersionId = "",
  back,
  follow,
  studioNavigate,
  retryAutomatic,
  visible = true,
}: {
  lifecycleHost?: string;
  reference: TaskRef;
  backLabel?: string;
  showHistory?: () => void;
  stableStore?: StableStore;
  retryRound?: (
    record: AutomationRecord,
    origin?: import("../../../shared/automationHost").TaskOrigin,
  ) => void;
  retryGroups?: (source: CaseSource, requestId: string) => void;
  initialVersionId?: string;
  visible?: boolean;
  studioNavigate?: (
    page: "work" | "library" | "history",
    chainId: string,
  ) => void;
  retryAutomatic?: (row: AutomaticBuildRetry, requestId: string) => void;
  back: () => void;
  follow?: (
    record: AutomationRecord,
    item: AutomationTask["items"][number],
  ) => void;
}) {
  const [capture, setCapture] = useState<{
    source: CaseSource;
    failed: boolean;
  }>();
  const [savedMessage, setSavedMessage] = useState("");
  const observation = useTask(reference, visible);
  const { detail, error, canStop, refresh } = observation;
  const navigation = useContext(ReportNavigation);
  const expected = navigation.returning;
  const historical =
    observation.historical ||
    !!(
      expected &&
      detail &&
      (detail.host?.hostId !== expected.hostId ||
        detail.task.id !== expected.taskId ||
        detail.task.requestId !== expected.requestId)
    );
  const canAct = observation.canAct && !historical;
  const invoke: typeof observation.invoke = (action) => {
    if (!historical) observation.invoke(action);
  };
  const confirmed = useConfirmedStart(detail);
  const facts = detail && reportFacts(detail);
  const canReplay = !!facts?.canReplay && !error;
  const remember = useContext(RememberVersion);
  const [report, setReport] = useState<{ title: string; html: string }>();
  const [textArtifact, setTextArtifact] = useState<{
    title: string;
    text: string;
  }>();
  const [busy, setBusy] = useState(false);
  const commandPending = useRef(false);
  const [actionError, setActionError] = useState("");

  const [selectedResult, setSelectedResult] = useState("");
  const [selectedVersionId, setSelectedVersionId] = useState(initialVersionId);
  useEffect(() => {
    if (detail?.task.pluginId === "creator-build" && facts?.verified)
      clearPlan(detail.task);
  }, [detail?.task.id, detail?.task.requestId, facts?.verified]);
  function chooseVersion(id: string) {
    setSelectedVersionId(id);
    setSelectedResult("");
    remember?.(reference, id);
  }
  async function perform(action: () => Promise<void>) {
    if (commandPending.current) return;
    commandPending.current = true;
    setBusy(true);
    setActionError("");
    try {
      await action();
    } catch (e) {
      setActionError(message(e));
    } finally {
      commandPending.current = false;
      setBusy(false);
    }
  }
  function openArtifact(artifact: AutomationRecord["artifacts"][number]) {
    void perform(async () => {
      const content = await window.qa.readArtifact(reference, artifact.id);
      if (artifact.kind === "report")
        setReport({ title: artifact.title, html: content });
      else setTextArtifact({ title: artifact.title, text: content });
    });
  }
  const task = detail?.task;
  const creatorBuild =
    task?.pluginId === "creator-build" && task.chainId === "build";
  const automatic = task?.requestedTarget.buildMode === "automatic";
  const creatorQueue =
    task?.pluginId === "creator-build" &&
    task.chainId === "connect" &&
    task.targetQueue;
  const build =
    task && (task.caseTargets || isBuildStudio(task.pluginId, task.chainId));
  const versions = task ? buildTaskVersions(task) : [];
  const version = displayedVersion(versions, selectedVersionId, creatorBuild);
  const windowRow =
    version ??
    (creatorBuild ? directWindow(task, detail?.host?.origin) : undefined);
  const windowReason = retentionReason(windowRow?.actual);
  const selectedReport =
    !expected ||
    (versions.length
      ? versions.some((v) => v.id === expected.targetItemId)
      : windowRow?.id === expected.targetItemId);
  const currentWindow =
    creatorBuild &&
    !historical &&
    !navigation.restored &&
    selectedReport &&
    visible &&
    !error &&
    !facts?.history &&
    !facts?.inconsistent &&
    detail?.host?.origin;
  const owner =
    currentWindow && detail?.host
      ? {
          taskId: detail.task.id,
          requestId: detail.task.requestId,
          hostId: detail.host.hostId,
          startedAt: detail.task.startedAt,
        }
      : undefined;
  const windowKey =
    owner && windowRow?.id ? reportWindowKey(owner, windowRow.id) : undefined;
  const ended = windowKey && navigation.ended?.get(windowKey);
  const session =
    currentWindow && task && !ended
      ? windowReference(task, windowRow)
      : undefined;
  const targets =
    currentWindow && detail ? retainedReport(detail, windowRow?.id) : undefined;
  const { follow: followReport, remember: rememberReport } = navigation;
  useLayoutEffect(() => {
    if (!owner || !detail?.host) return;
    if (targets) rememberReport?.(targets);
    else if (
      !facts?.terminal &&
      detail.host.source === "live" &&
      detail.host.canControl
    )
      followReport?.(owner);
  }, [detail, currentWindow, selectedVersionId, followReport, rememberReport]);
  const source =
    creatorBuild &&
    stableStore &&
    detail &&
    !facts?.history &&
    !facts?.inconsistent &&
    (!error || facts?.verified)
      ? reportSource(detail, version?.id, stableStore.saved, confirmed)
      : undefined;
  const retry =
    automatic && task && version && retryAutomatic && canReplay
      ? automaticRetryVersion(task, version)
      : undefined;
  const progress =
    creatorBuild && detail && version
      ? versionProgress(detail, version, error)
      : detail && creatorBuild && !task.caseTargets
        ? buildTaskProgress(detail, error, observation.observedAt)
        : undefined;
  const groupList = (task?.groups ?? []).filter(
    (group) => !version || group.targetItemId === version.id,
  );
  const submitted = detail?.record?.request ?? confirmed?.request;
  const plannedGroups = submitted?.collection.groups ?? [];
  const frozen = plannedGroups.filter(
    (group) => !version || group.targetItemId === version.id,
  );
  const items = (task?.items ?? []).filter((item) => {
    if (!version) return true;
    const original = plannedGroups.find(
      (group) => group.groupId === item.groupId,
    );
    return (
      item.targetItemId === version.id &&
      (!original || original.targetItemId === version.id)
    );
  });
  const collected = submitted?.collection;
  const paths = new Set(
    [...groupList, ...items]
      .flatMap(
        (entry) => entry.evidence?.map((evidence) => evidence.path) ?? [],
      )
      .filter(Boolean),
  );
  const artifacts = detail?.record?.artifacts.filter(
    (artifact) =>
      !version ||
      paths.has(artifact.path) ||
      artifact.kind === "log" ||
      !!artifact.error,
  );
  const hold = task?.actualTarget?.dispatchHold;
  const holdReason =
    hold &&
    typeof hold === "object" &&
    "reason" in hold &&
    typeof hold.reason === "string"
      ? hold.reason
      : automatic && task?.lifecycle === "unknown"
        ? versionValue(
            versions.find((row) => row.actual?.status === "unknown")?.actual
              ?.reason,
          ) ||
          task.errors.at(-1) ||
          task.phase.label
        : "";
  const automaticDiagnostics = automatic
    ? (task?.errors ?? []).filter((reason) => reason !== holdReason)
    : [];
  const grouped = !!(groupList.length || frozen.length);
  const rows =
    task && build && !automatic
      ? [
          ...[
            ...frozen,
            ...groupList.filter(
              (g) => !frozen.some((f) => f.groupId === g.groupId),
            ),
          ].map((g) => {
            const result = groupList.find((t) => t.groupId === g.groupId);
            return {
              key: "group:" + g.groupId,
              title: g.title || g.groupId,
              status: result?.status ?? ("unknown" as const),
            };
          }),
          ...items
            .filter(
              (i) =>
                !grouped ||
                !i.groupId ||
                ![...groupList, ...frozen].some((g) => g.groupId === i.groupId),
            )
            .map((i) => ({
              key: "item:" + i.id,
              title: i.title,
              status: i.status,
            })),
        ]
      : [];
  const selected =
    rows.find((r) => r.key === selectedResult) ??
    rows.find((r) => ["failed", "blocked", "unknown"].includes(r.status)) ??
    rows.find((r) => r.status === "running") ??
    rows[0];
  const stopControl = task &&
    !historical &&
    ["preparing", "running", "stopping"].includes(task.lifecycle) && (
      <button disabled={!canStop} onClick={() => invoke()}>
        {task.lifecycle === "stopping"
          ? "等待收尾…"
          : task.targetQueue
            ? "结束本轮"
            : "停止后续执行"}
      </button>
    );
  const versionQueue = detail && version && (
    <BuildTaskVersions
      detail={detail}
      rows={versions}
      selected={version.id}
      choose={chooseVersion}
      busy={observation.busy || !canAct}
      invoke={invoke}
      summarize={creatorBuild ? (row) => versionSummary(task, row) : undefined}
      showReportedActions={automatic}
    />
  );
  const settled =
    task?.lifecycle === "finished" || task?.lifecycle === "unknown";
  const resultArea = useRef<HTMLDivElement>(null);
  function locateFailure(id?: string) {
    if (id) chooseVersion(id);
    requestAnimationFrame(() => {
      const row = resultArea.current?.querySelector<HTMLElement>(
        '[data-result="failed"] tr',
      );
      row?.focus({ preventScroll: true });
      row?.scrollIntoView({ block: "nearest" });
    });
  }
  const monitor = build && !creatorBuild && (
    <aside className="studio-run-monitor">
      {!creatorBuild && versionQueue}
      {!automatic && (
        <>
          <h2>{version ? "此版本执行项" : "本轮执行项"}</h2>
          <div>
            {rows.map((r, i) => (
              <button
                key={r.key}
                aria-pressed={selected?.key === r.key}
                onClick={() => setSelectedResult(r.key)}
              >
                <strong>
                  {i + 1}. {r.title}
                </strong>
                <small>{statusLabels[r.status]}</small>
              </button>
            ))}
          </div>
        </>
      )}
      {stopControl}
    </aside>
  );
  const showingReport = creatorBuild && settled;
  return (
    <section
      data-v4={creatorBuild || undefined}
      data-report={showingReport || undefined}
      className={
        "automation-record" +
        (build && !creatorBuild ? " studio-task" : "") +
        (creatorBuild ? " creator-task" : "")
      }
      data-page="automation-run"
      data-stage-progress={!!progress}
    >
      {creatorBuild && task && (
        <CreatorNav
          page={showingReport ? "history" : "work"}
          go={(p) => {
            if (studioNavigate) studioNavigate(p, task.chainId);
            else if (p === "history" && showHistory) showHistory();
            else back();
          }}
        />
      )}
      {showingReport ? null : creatorBuild && task ? (
        <CreatorDirectory task context={task.id}>
          {versionQueue ?? (
            <div className="single-target">
              {versionTitle(task.requestedTarget)}
            </div>
          )}
        </CreatorDirectory>
      ) : (
        build && (
          <aside className="studio-task-navigation">
            <small>自动化构建</small>
            <strong>{detail?.record?.plugin.name || task.pluginId}</strong>
            {!creatorBuild && (
              <nav className="studio-navigation">
                {task.pluginId !== "creator-build" &&
                  studioNavigate &&
                  (["work", "library", "history"] as const).map((v, i) => (
                    <button
                      key={v}
                      aria-current={v === "history" ? "page" : undefined}
                      onClick={() => studioNavigate(v, task.chainId)}
                    >
                      {["本轮构建", "用例与草稿", "运行记录"][i]}
                    </button>
                  ))}
              </nav>
            )}
            <button onClick={back}>← 返回</button>
          </aside>
        )
      )}
      {!creatorBuild && (
        <>
          <button className="text-button" onClick={back}>
            ← 返回
          </button>
          <div className="page-heading">
            <div>
              <p>
                {detail?.record?.plugin.name || task?.pluginId}{" "}
                {task?.pluginVersion}
              </p>
              <h1>{task?.title || "正在读取任务…"}</h1>
              {versions.length > 0 ? (
                <small>本轮 {versions.length} 个版本</small>
              ) : (
                build &&
                task && (
                  <small>
                    本轮目标 ·{" "}
                    {[
                      task.requestedTarget.launchMode === "dashboard"
                        ? "Dashboard"
                        : task.requestedTarget.launchMode === "direct"
                          ? "Creator 直启"
                          : undefined,
                      task.requestedTarget.version,
                      task.requestedTarget.projectPath,
                    ]
                      .filter((v) => typeof v === "string" && v)
                      .join(" · ")}
                  </small>
                )
              )}
            </div>
            <div className="toolbar">
              {!build && stopControl}
              <button
                disabled={busy}
                onClick={() =>
                  void perform(() => window.qa.openTaskDirectory(reference))
                }
              >
                打开本轮目录
              </button>
              {detail?.record && (
                <button
                  onClick={() =>
                    download("automation-record.json", detail.record)
                  }
                >
                  导出本轮记录
                </button>
              )}
              {creatorQueue && task && !detail?.record && (
                <button
                  onClick={() =>
                    download("creator-queue-status.json", {
                      kind: "qa-queue-status-report",
                      schemaVersion: 1,
                      exportedAt: new Date().toISOString(),
                      task,
                    })
                  }
                >
                  导出队列状态报告
                </button>
              )}
            </div>
          </div>
        </>
      )}
      {!showingReport && progress && (
        <BuildProgressHeader progress={progress} />
      )}
      {(actionError || observation.actionError || error) && (
        <p role="alert" className="error-text">
          {[actionError, observation.actionError, error]
            .filter(Boolean)
            .join(" · ")}
          {!task && (
            <button type="button" onClick={() => void refresh()}>
              重新读取
            </button>
          )}
        </p>
      )}
      {task && (
        <div className={build ? "studio-result-layout" : undefined}>
          <div ref={resultArea}>
            {showingReport ? (
              <>
                <CreatorReport
                  detail={detail}
                  request={submitted}
                  origin={detail.host?.origin ?? confirmed?.origin}
                  error={error}
                >
                  <button
                    disabled={busy}
                    onClick={() =>
                      void perform(() => window.qa.openTaskDirectory(reference))
                    }
                  >
                    <StudioIcon name="materials" />
                    打开结果目录
                  </button>
                </CreatorReport>
                {savedMessage && <p role="status">{savedMessage}</p>}
              </>
            ) : (
              creatorBuild && (
                <>
                  <div className="section-heading run-heading">
                    <div>
                      <small>
                        {task.title} ·{" "}
                        {new Date(task.startedAt).toLocaleString()}
                      </small>
                      <h1>{settled ? "测试报告" : "正在构建"}</h1>
                    </div>
                    <div className="toolbar">
                      {showHistory && !settled && (
                        <button className="text-button" onClick={showHistory}>
                          <StudioIcon name="history" /> 运行记录
                        </button>
                      )}
                      <details className="more-menu">
                        <summary aria-label="报告与文件">•••</summary>
                        <div>
                          <button
                            disabled={busy}
                            onClick={() =>
                              void perform(() =>
                                window.qa.openTaskDirectory(reference),
                              )
                            }
                          >
                            打开本轮目录
                          </button>
                          {detail.record && (
                            <button
                              onClick={() =>
                                download(
                                  "automation-record.json",
                                  detail.record,
                                )
                              }
                            >
                              导出本轮记录
                            </button>
                          )}
                        </div>
                      </details>
                    </div>
                  </div>
                  <RoundProgress
                    task={task}
                    versions={versions}
                    locate={locateFailure}
                  />
                  {savedMessage && (
                    <p role="status" className="notice">
                      {savedMessage}
                    </p>
                  )}
                </>
              )
            )}
            {visible &&
              lifecycleHost &&
              !historical &&
              !facts?.history &&
              !facts?.inconsistent && (
                <CreatorLifecycle
                  key={[lifecycleHost, task.id, task.lifecycle].join("/")}
                  hostId={lifecycleHost}
                  taskId={task.id}
                  waiting={!settled}
                />
              )}
            <ReportStatus
              detail={detail}
              historical={historical}
              error={error}
              observedAt={observation.observedAt}
              refresh={refresh}
            />
            {automatic && holdReason && (
              <p role="status" className="operation-problem">
                后续派发已暂停 · {holdReason}
              </p>
            )}
            {showingReport && (
              <div className="v4-more">
                {detail.record && (
                  <button
                    className="text-button"
                    onClick={() =>
                      download("automation-record.json", detail.record)
                    }
                  >
                    导出原始记录
                  </button>
                )}
                {versionQueue}
              </div>
            )}
            {creatorBuild &&
              windowRow &&
              (session || windowRow.actual?.cleanupState === "retained") && (
                <section
                  className="version-window-report"
                  aria-label="本轮版本窗口"
                >
                  <strong>
                    {version
                      ? versionLabel(version, versions.indexOf(version))
                      : versionTitle(windowRow.target)}{" "}
                    · {versionProject(windowRow.target)}
                  </strong>
                  {windowRow.actual?.cleanupState === "retained" && (
                    <p>
                      收尾记录 · 已保留窗口
                      {windowReason && "。" + windowReason}
                    </p>
                  )}
                  {ended ? (
                    <small role="status">
                      {ended === "closed"
                        ? "窗口已关闭"
                        : ended === "handed-off"
                          ? "已交给 QA"
                          : "本次绑定已解除"}
                    </small>
                  ) : session && detail.host && windowRow.id && windowKey ? (
                    <SessionControls
                      owner={{
                        hostId: detail.host.hostId,
                        requestId: task.requestId,
                        sessionRef: session,
                      }}
                      targetItemId={windowRow.id}
                      onEnded={(status) =>
                        navigation.forget?.(windowKey, status)
                      }
                    />
                  ) : (
                    <small>
                      {historical || navigation.restored || facts?.history
                        ? "只读回看，收尾记录不代表当前窗口状态。"
                        : error ||
                            facts?.inconsistent ||
                            !detail.host?.origin ||
                            !windowRow.id ||
                            windowRow.actual?.sessionRef
                          ? "任务或窗口归属待核对，暂不可管理。请核对原 Creator 窗口。"
                          : "未取得本轮该版本的窗口管理引用，请核对原 Creator 窗口。"}
                    </small>
                  )}
                </section>
              )}
            {!showingReport && (
              <>
                {" "}
                {progress ? (
                  !version && <BuildProgressPanel progress={progress} />
                ) : (
                  <>
                    <p role="status" className={"task-verdict " + task.outcome}>
                      {task.phase.label} · {statusLabels[task.outcome]} · 已完成{" "}
                      {task.counts.completed} / {task.counts.total ?? "待确认"}
                    </p>
                    {task.counts.total === null ? (
                      <progress aria-label="等待范围确认" />
                    ) : (
                      <progress
                        max={Math.max(1, task.counts.total)}
                        value={task.counts.completed}
                        aria-label="任务进度"
                      />
                    )}
                  </>
                )}
              </>
            )}
            {!automatic && !!holdReason && (
              <p role="status" className="operation-problem">
                后续派发已暂停 · {holdReason}
              </p>
            )}
            {version && !automatic && (
              <section
                className="review-group build-version-review"
                aria-label="当前查看的版本"
              >
                {showingReport ? null : creatorBuild && progress ? (
                  <VersionStage task={task} row={version} progress={progress} />
                ) : (
                  <>
                    <h2>{versionTitle(version.target)}</h2>
                    <p role="status">
                      {versionTaskStatus(version, task.lifecycle)}
                    </p>
                  </>
                )}
                <details>
                  <summary>工程与接入详情</summary>
                  <BuildVersionFacts
                    planned={version.target}
                    actual={version.actual}
                  />
                </details>
              </section>
            )}
            {!showingReport && !automatic && task.errors.length > 0 && (
              <div role="alert" className="operation-problem">
                <strong>执行诊断</strong>
                {task.errors.map((e, i) => (
                  <p key={i}>{e}</p>
                ))}
              </div>
            )}
            {task.pluginId === "creator-build" &&
              task.chainId === "build" &&
              !task.caseTargets &&
              task.requestedTarget.launchMode === "dashboard" && (
                <section
                  className="creator-session-panel"
                  aria-label="Dashboard 启动面板"
                >
                  <h3>Dashboard 启动面板</h3>
                  <CreatorTaskTargets
                    task={task}
                    lastKnown={historical || facts?.history || !!error}
                  />
                </section>
              )}
            {task.targetQueue && (
              <TargetQueueResults
                task={task}
                queue={task.targetQueue}
                actions={detail.actions ?? []}
                busy={observation.busy || !canAct}
                invoke={invoke}
              />
            )}
            {automatic && version ? (
              <AutomaticBuildResults
                progress={progress}
                confirmed={confirmed}
                detail={detail}
                version={version}
                openArtifact={openArtifact}
                busy={busy}
                holdReason={holdReason}
                retry={
                  retry && retryAutomatic
                    ? () =>
                        void perform(async () =>
                          retryAutomatic(retry, task.requestId),
                        )
                    : undefined
                }
                retryDisabled={busy || !!error}
              />
            ) : (
              (!showingReport || !task.groups?.length) && (
                <ExecutionResults
                  key={version?.id}
                  compact={creatorBuild}
                  confirmed={confirmed}
                  focusKey={creatorBuild ? undefined : selected?.key}
                  targetItemId={version?.id}
                  detail={detail}
                  follow={follow}
                  openArtifact={openArtifact}
                  busy={busy}
                />
              )
            )}
            {creatorBuild &&
              detail.actions?.some(
                (action) => action.targetId == null || !version,
              ) && (
                <div className="toolbar automatic-result-actions">
                  {detail.actions
                    .filter(
                      (action) =>
                        action.targetId == null ||
                        (!version && action.targetId),
                    )
                    .map((action) => (
                      <button
                        disabled={!canAct}
                        key={action.id}
                        onClick={() => invoke(action)}
                      >
                        {action.title}
                      </button>
                    ))}
                </div>
              )}
            {automaticDiagnostics.length > 0 && (
              <details>
                <summary>本轮诊断（{automaticDiagnostics.length} 项）</summary>
                {automaticDiagnostics.map((reason, index) => (
                  <p key={index}>{reason}</p>
                ))}
              </details>
            )}
            <details>
              <summary>原始选择与实际目标</summary>
              <h3>QA 选择</h3>
              <pre>{JSON.stringify(task.requestedTarget, null, 2)}</pre>
              <h3>执行器确认</h3>
              <pre>
                {task.actualTarget
                  ? JSON.stringify(task.actualTarget, null, 2)
                  : "尚未确认实际目标"}
              </pre>
            </details>
            {!automatic && submitted && collected && (
              <details>
                <summary>
                  {version ? "此版本的组合与取值快照" : "本轮集合与取值快照"}
                </summary>
                <p>{collected.title}</p>
                <CollectionSnapshot
                  collection={
                    version ? { ...collected, groups: frozen } : collected
                  }
                  definitions={
                    version
                      ? (submitted.targetDefinitions?.find(
                          (bucket) => bucket.targetItemId === version.id,
                        )?.definitions ?? [])
                      : (submitted.definitions ?? detail.record?.cases ?? [])
                  }
                />
              </details>
            )}
            {!!artifacts?.length && (
              <section>
                <h2>原始报告与文件</h2>
                {artifacts.map((a) => (
                  <div key={a.id}>
                    <span>{a.title}</span>
                    {a.error ? (
                      <p className="error-text">{a.error}</p>
                    ) : (
                      <button disabled={busy} onClick={() => openArtifact(a)}>
                        查看
                      </button>
                    )}
                  </div>
                ))}
              </section>
            )}
            <details>
              <summary>执行日志</summary>
              <pre className="raw-result">{detail.logs || "尚无日志"}</pre>
            </details>
          </div>
          {monitor}
        </div>
      )}
      {creatorBuild && (
        <footer className="creator-run-actions">
          <button className="text-button" onClick={back}>
            <StudioIcon name="back" />
            {backLabel}
          </button>
          {showHistory && backLabel !== "返回运行记录" && (
            <button
              className="text-button"
              onClick={() =>
                studioNavigate
                  ? studioNavigate("history", task.chainId)
                  : showHistory()
              }
            >
              <StudioIcon name="history" />
              运行记录
            </button>
          )}
          {retryRound && canReplay && detail?.record && (
            <button
              onClick={() =>
                void perform(async () =>
                  retryRound(
                    detail.record!,
                    detail.host?.origin ?? confirmed?.origin,
                  ),
                )
              }
              disabled={busy}
            >
              <StudioIcon name="refresh" />
              重新测试
            </button>
          )}
          {source && (
            <>
              {retryGroups &&
                !automatic &&
                canReplay &&
                !!source.failed?.length && (
                  <button
                    disabled={busy}
                    className="primary"
                    onClick={() =>
                      void perform(async () =>
                        retryGroups(source, task.requestId),
                      )
                    }
                  >
                    <StudioIcon name="refresh" />
                    重试失败项
                  </button>
                )}
              <button onClick={() => setCapture({ source, failed: false })}>
                保存为稳定用例
              </button>
              {!!source.failed?.length && (
                <button onClick={() => setCapture({ source, failed: true })}>
                  保存失败组
                </button>
              )}
            </>
          )}
          {capture && stableStore && (
            <SaveStableDialog
              {...stableStore}
              source={capture.source}
              failuresOnly={capture.failed}
              pluginName={detail?.record?.plugin.name ?? "Creator 构建"}
              close={() => setCapture(undefined)}
              done={(v) => {
                setCapture(undefined);
                setSavedMessage(
                  "已保存「" + v.collection.title + "」到稳定用例库",
                );
              }}
            />
          )}

          {stopControl}
        </footer>
      )}
      {report && (
        <OriginalReport {...report} close={() => setReport(undefined)} />
      )}
      {textArtifact && (
        <Dialog
          title={textArtifact.title}
          onClose={() => setTextArtifact(undefined)}
          wide
        >
          <pre className="raw-result">{textArtifact.text}</pre>
        </Dialog>
      )}
    </section>
  );
}
