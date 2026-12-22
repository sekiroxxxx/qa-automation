// The legacy multi-module entry is dormant. Its theme must never enter the Creator bundle.
import "../styles.css";
import "../workspace.css";
import "../features/manual/routes/routes.css";
import "../features/pages.css";
import "../features/workspace/shell.css";
import "../features/automation/buildEditor.css";
import "../features/automation/buildStudio.css";
import { WorkbenchActions } from "../features/workspace/WorkbenchMenu";
import {
  lastPositions,
  moduleOf,
  rememberChain,
  storePositions,
  type WorkPositions,
  type WorkModule,
} from "../features/workspace/navigationMemory";
import { StudioIcon } from "../features/automation/StudioIcon";
import { ManualTarget } from "./ManualTarget";
import { RecordsPage } from "../features/records/RecordsPage";
import {
  createManualRun,
  createAutomationFollowUp,
} from "../../domain/manual/sessions";
import { Suspense, useEffect, useRef, useState } from "react";
import type {
  AutomationRecord,
  AutomationTask,
  TaskRef,
} from "@qa/automation-contracts";
import { initializeDraftStore } from "../draftStore";
import { PersistenceError } from "../localDatabase";
import type {
  Bootstrap,
  Route,
  Run,
  State,
  Environment,
} from "../../shared/model";
import type { TestContent, Mount } from "../../shared/content";
import { ProjectChooser } from "../features/targets/ProjectChooser";
import { ProjectDialog } from "../features/targets/ProjectDialog";
import { SettingsDialog } from "../features/workspace/SettingsDialog";
import { ManualRun } from "../features/manual/ManualRun";
import { ManualEntry } from "../features/manual/ManualEntry";
import { ContinueTests } from "../features/manual/ContinueTests";
import { Memo } from "../features/workspace/Memo";
import { ChainWorkspace } from "../features/manual/ChainWorkspace";
import { taskStarts, taskObserver } from "../features/automation/taskRuntime";
import { reconcilePreparations } from "../features/automation/buildReferences";
import {
  HistoricalReport,
  RememberVersion,
} from "../features/automation/useTasks";
import { StartRecovery } from "../features/automation/StartRecovery";
import { AutomationWorkspace } from "../features/automation/Workspace";
import {
  ManualPreparation,
  type PreparedSelection,
} from "../features/manual/Preparation";
import {
  returnLabel,
  type RecordMode,
  type Page,
  type Preparation,
  type CaseLocation,
} from "../features/navigation";
import { Dialog } from "../components/Dialog";
import { Feedback } from "../components/Feedback";
import {
  hasHostAccess,
  browserMode,
  exportBeforeRestoreBackup,
} from "../browserBridge";
import {
  MountDialog,
  contentSteps,
  fromRoute,
} from "../features/manual/ContentWorkspace";

function pageKey(page: Page) {
  if (page.kind === "automation-entry")
    return "automation:" + JSON.stringify(page.automation ?? { view: "new" });
  if (page.kind === "automation-run")
    return "task:" + page.pluginId + ":" + page.id;
  if (page.kind === "automation-report")
    return "automation-report:" + page.pluginId + ":" + page.id;
  if (page.kind === "records")
    return "records:" + page.sourceId + ":" + page.mode;
  if ("location" in page)
    return page.kind + ":" + page.location.mode + ":" + page.location.mountId;
  return page.kind + ("id" in page ? ":" + page.id : "");
}
function definitionItems(run: Run) {
  return run.items.map(
    ({
      status: _status,
      reviews: _reviews,
      definitionHistory: _history,
      ...item
    }) => item,
  );
}
export function Workbench() {
  const [catalogRevision, setCatalogRevision] = useState(0);
  const [draftIssue, setDraftIssue] = useState("");
  const [bootstrap, setBootstrap] = useState<Bootstrap | null>(null);
  const [state, setState] = useState<State | null>(null);
  // Returning through the studio replaces the navigation entry. Keep the last
  // selected version per actual task, separate from history and editor focus.
  const taskVersions = useRef(new Map<string, string>());
  const ready = !!state && !!bootstrap;
  useEffect(() => {
    if (!ready) return;
    const stopObserver = taskObserver.mount();
    const stopRecovery = taskStarts.mount(reconcilePreparations);
    return () => {
      stopRecovery();
      stopObserver();
      taskVersions.current.clear();
    };
  }, [catalogRevision, ready]);
  const bookmarks = useRef<WorkPositions | null>(null);
  if (!bookmarks.current) bookmarks.current = lastPositions();
  const positions = bookmarks.current;
  const [page, setPage] = useState<Page>(() => positions[positions.active]);
  const autoVisible = moduleOf(page) === "automatic";
  const autoVisited = useRef(autoVisible);
  if (autoVisible) autoVisited.current = true;
  const visiblePage = useRef(page);
  visiblePage.current = page;
  const buildRoute =
    page.kind === "automation-entry" &&
    page.automation &&
    "pluginId" in page.automation &&
    ["creator-build", "pink-build"].includes(page.automation.pluginId ?? "");
  useEffect(() => {
    if (!import.meta.env.DEV || !buildRoute) return;
    const previous = document.title;
    document.title = "QA 工作台 · 自动化构建开发版";
    return () => {
      document.title = previous;
    };
  }, [buildRoute]);
  const [modal, setModal] = useState<
    | ""
    | "project"
    | "project-settings"
    | "memo"
    | "backup"
    | "mount"
    | "settings"
  >("");
  const [preparation, setPreparation] = useState<Preparation | null>(null);
  const [theme, setTheme] = useState(
    () => localStorage.getItem("qa-theme") || "light",
  );
  const [feedback, setFeedback] = useState<{
    text: string;
    error: boolean;
    action?: { label: string; page: Page };
    detail?: string;
  }>({ text: "", error: false });
  const [busy, setBusy] = useState(false);
  const [progressSave, setProgressSave] = useState<{
    runId: string;
    status: "saving" | "saved" | "error";
  } | null>(null);
  const busyRef = useRef(false),
    started = useRef(false);
  const scrollPositions = useRef(new Map<string, number>());
  function navigate(next: Page) {
    if (pageKey(page) !== pageKey(next))
      scrollPositions.current.set(pageKey(page), window.scrollY);
    const module = moduleOf(next);
    if (module) {
      positions[module] = next;
      positions.active = module;
      if (next.kind === "automation-entry" && next.automation)
        rememberChain(next.automation);
      storePositions(positions);
    }
    setPage(next);
    setFeedback({ text: "", error: false });
  }
  function switchModule(module: WorkModule) {
    if (moduleOf(page) === module) {
      if (
        module === "automatic" &&
        page.kind === "automation-run" &&
        page.pluginId !== "creator-build"
      )
        navigate(
          page.back.kind === "automation-entry"
            ? page.back
            : { kind: "automation-entry" },
        );
      if (module === "manual" && page.kind !== "manual-entry")
        navigate({ kind: "manual-entry" });
      return;
    }
    navigate(positions[module]);
  }
  function openAutomationReport(ref: TaskRef, back: Page = page) {
    navigate({
      kind: "automation-report",
      id: ref.taskId,
      pluginId: ref.pluginId,
      back,
    });
  }
  useEffect(() => {
    window.document.documentElement.dataset.theme = theme;
    localStorage.setItem("qa-theme", theme);
  }, [theme]);
  const locationKey = pageKey(page);
  useEffect(() => {
    window.scrollTo({ top: scrollPositions.current.get(locationKey) || 0 });
  }, [locationKey]);
  const notify = (text: string) => setFeedback({ text, error: false });
  const fail = (error: unknown) =>
    setFeedback({
      text: error instanceof Error ? error.message : String(error),
      error: true,
      detail: error instanceof PersistenceError ? error.detail : undefined,
    });
  async function task<T>(
    action: () => Promise<T>,
    onError: (error: unknown) => void = fail,
  ): Promise<T | undefined> {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setFeedback({ text: "", error: false });
    try {
      return await action();
    } catch (error) {
      onError(error);
      return;
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }
  async function readDrafts() {
    try {
      await initializeDraftStore();
      setDraftIssue("");
    } catch (e) {
      setDraftIssue(e instanceof Error ? e.message : String(e));
    }
  }
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void readDrafts();
    void window.qa
      .bootstrap()
      .then((value) => {
        setBootstrap(value);
        setState(value.state);
        const remembered = positions.manual;
        if (
          remembered.kind === "manual-run" &&
          !value.state.runs.some((r) => r.id === remembered.id)
        ) {
          positions.manual = { kind: "manual-entry" };
          if (positions.active === "manual") navigate(positions.manual);
        }
      })
      .catch(fail);
  }, []);
  useEffect(() => {
    if (!feedback.text || feedback.error || feedback.action) return;
    const timer = setTimeout(
      () => setFeedback({ text: "", error: false }),
      4000,
    );
    return () => clearTimeout(timer);
  }, [feedback]);
  async function commit(next: State, onError?: (error: unknown) => void) {
    if (!state) return false;
    const saved = await task(
      () => window.qa.saveState(next, state.revision),
      onError,
    );
    if (!saved) return false;
    setState(saved);
    return true;
  }
  async function launchSelected(environment: Environment) {
    const result = await task(() =>
      window.qa.launchTarget({
        executable: environment.softwarePath,
        projectPath: environment.projectPath,
        mode: environment.launchMode || "editor",
      }),
    );
    if (result) notify(result.message);
    return !!result;
  }
  async function saveProgress(
    id: string,
    action: () => Promise<boolean | null>,
  ) {
    const previous = progressSave;
    setProgressSave({ runId: id, status: "saving" });
    const saved = await action();
    setProgressSave(
      saved === null
        ? previous
        : { runId: id, status: saved ? "saved" : "error" },
    );
    return saved === true;
  }
  function viewCases(
    mode: CaseLocation["mode"],
    mountId: string,
    nodeId?: string,
  ) {
    navigate({ kind: "case-view", location: { mode, mountId, nodeId } });
  }
  function editCases(
    mode: CaseLocation["mode"],
    mountId: string,
    nodeId?: string,
    resumeDraft?: boolean,
  ) {
    navigate({
      kind: "case-edit",
      location: { mode, mountId, nodeId, resumeDraft },
    });
  }
  function showRecords(sourceId = "", mode: RecordMode = "all") {
    setModal("");
    setPreparation(null);
    navigate({
      kind: "records",
      sourceId,
      mode,
      back: page.kind === "records" ? page.back : page,
    });
  }
  function openRun(id: string, type: "manual") {
    navigate({
      kind: "manual-run",
      id,
      back: page,
    });
  }
  function prepare(mount: Mount, ids: string[], content = mount.content) {
    setPreparation({
      id: crypto.randomUUID(),
      mode: "manual",
      title: mount.name,
      content,
      mount,
      candidates: ids,
      returnTo: page,
    });
  }
  function emptyManual() {
    const content = fromRoute({
      id: crypto.randomUUID(),
      name: "探索测试",
      items: [],
    });
    setPreparation({
      id: crypto.randomUUID(),
      mode: "manual",
      title: "探索测试",
      content,
      candidates: [],
      blank: true,
      returnTo: page,
    });
  }
  function newRound(run: Run) {
    const content = fromRoute({
      id: run.id,
      name: run.title,
      items: definitionItems(run),
    });
    setPreparation({
      id: crypto.randomUUID(),
      mode: "manual",
      title: run.title,
      content,
      candidates: content.groups.flatMap((g) => g.units.map((u) => u.id)),
      blank: !run.items.length,
      snapshot: true,
      snapshotItems: structuredClone(definitionItems(run)),
      returnTo: page,
      target: {
        project: structuredClone(run.project),
        environment: structuredClone(run.environment),
      },
    });
  }
  async function begin(selection: PreparedSelection) {
    if (!state || !preparation) return false;
    const testEnvironment = {
      ...selection.environment,
      version: selection.version,
      lastUsedAt: new Date().toISOString(),
    };
    const environments = state.environments.some(
      (env) => env.id === testEnvironment.id,
    )
      ? state.environments.map((env) =>
          env.id === testEnvironment.id ? testEnvironment : env,
        )
      : [...state.environments, testEnvironment];
    const projects = state.projects.some(
      (project) => project.id === selection.project.id,
    )
      ? state.projects
      : [...state.projects, selection.project];
    const nextBase = {
      ...state,
      projects,
      environments,
      selectedProjectId: selection.project.id,
      selectedEnvironmentId: testEnvironment.id,
    };
    const run = createManualRun({
      title: preparation.title,
      content: preparation.content,
      ids: selection.ids,
      project: selection.project,
      environment: testEnvironment,
      version: selection.version,
      blank: preparation.blank,
      snapshotItems: preparation.snapshotItems,
      sourceId: preparation.mount?.id,
    });
    if (await commit({ ...nextBase, runs: [...state.runs, run] })) {
      navigate({
        kind: "manual-run",
        id: run.id,
        back: preparation.returnTo,
      });
      return true;
    }
    return false;
  }
  async function mountContent(content: TestContent, sourceName: string) {
    if (!state) return false;
    const mount = {
      id: crypto.randomUUID(),
      name: content.name,
      sourceName,
      content,
    };
    if (await commit({ ...state, mounts: [...state.mounts, mount] })) {
      viewCases("manual", mount.id);
      return true;
    }
    return false;
  }
  async function followRecord(
    record: AutomationRecord,
    item: AutomationTask["items"][number],
  ) {
    if (!state) return;
    const run = createAutomationFollowUp(record, item);
    if (await commit({ ...state, runs: [...state.runs, run] }))
      navigate({ kind: "manual-run", id: run.id, back: page });
  }
  async function saveTarget(next: State) {
    if (!(await commit(next))) return false;
    setPreparation((value) => (value ? { ...value, target: undefined } : null));
    return true;
  }
  const currentProject = state?.projects.find(
    (project) => project.id === state.selectedProjectId,
  );
  const currentEnvironment = state?.environments.find(
    (env) => env.id === state.selectedEnvironmentId,
  );
  const run =
    page.kind === "manual-run"
      ? state?.runs.find((item) => item.id === page.id)
      : undefined;
  const location = "location" in page ? page.location : undefined;
  const continueTests = (mode?: "manual" | "automation") =>
    state && (
      <ContinueTests
        state={state}
        mode={mode}
        open={openRun}
        all={() => showRecords("", mode || "all")}
      />
    );
  if (!state || !bootstrap)
    return (
      <div className="startup">
        <h1>QA 工作台</h1>
        <p role="alert">{feedback.text || "正在读取本机记录…"}</p>
        {feedback.detail && (
          <details>
            <summary>错误详情</summary>
            <p>{feedback.detail}</p>
          </details>
        )}
        <p className="hint">记录读取失败时不会覆盖原数据。</p>
      </div>
    );
  const recordsSource = page.kind === "records" ? page.sourceId : "";
  const recordMode = page.kind === "records" ? page.mode : "all";
  const recordSource = state.mounts.find((item) => item.id === recordsSource);
  const recordTitle = recordsSource
    ? (recordSource?.name || "来源已移除") + " · 运行记录"
    : "测试记录";
  const backPage: Page = "back" in page ? page.back : { kind: "manual-entry" };
  const autoPage = positions.automatic;
  const autoLocation =
    autoPage.kind === "automation-entry" ? autoPage.automation : undefined;
  function navigateAuto(next: Page) {
    if (moduleOf(visiblePage.current) === "automatic") navigate(next);
    else {
      positions.automatic = next;
      if (next.kind === "automation-entry" && next.automation)
        rememberChain(next.automation);
      storePositions(positions);
    }
  }
  function rememberVersion(ref: TaskRef, id: string) {
    const active = positions.automatic;
    if (
      active.kind !== "automation-run" ||
      active.id !== ref.taskId ||
      active.pluginId !== ref.pluginId
    )
      return;
    taskVersions.current.set(ref.pluginId + ":" + ref.taskId, id);
    positions.automatic = { ...active, versionItemId: id };
    storePositions(positions);
  }
  const moduleLinks = (
    <>
      {" "}
      <button
        aria-current={moduleOf(page) === "manual" ? "page" : undefined}
        onClick={() => switchModule("manual")}
      >
        <StudioIcon name="manual" />
        自己测试
      </button>
      <button
        aria-current={moduleOf(page) === "automatic" ? "page" : undefined}
        onClick={() => switchModule("automatic")}
      >
        <StudioIcon name="library" />
        自动化测试
      </button>
      <div className="dock-spacer" />
      <button
        aria-label="测试记录"
        aria-current={
          page.kind === "records" || page.kind === "automation-report"
            ? "page"
            : undefined
        }
        onClick={() => {
          if (page.kind === "automation-report" && page.back.kind === "records")
            navigate(page.back);
          else if (page.kind !== "records")
            showRecords(
              "",
              positions.active === "manual" ? "manual" : "automation",
            );
        }}
      >
        <StudioIcon name="history" />
        记录
      </button>
    </>
  );
  const utilities = (
    <>
      {" "}
      <button onClick={() => setModal("memo")}>备忘录</button>
      <button onClick={() => setModal("settings")}>设置</button>
      <button onClick={() => setModal("backup")}>备份与恢复</button>
      <button onClick={() => setTheme(theme === "light" ? "dark" : "light")}>
        切换深浅主题
      </button>
    </>
  );
  const content = (
    <Feedback.Provider value={feedback}>
      <Suspense
        fallback={
          <p role="status">
            {draftIssue ? "读取草稿后可以继续编辑。" : "正在读取草稿…"}
          </p>
        }
      >
        <main className="main" data-page={page.kind}>
          {autoVisible && (
            <StartRecovery
              open={(ref) =>
                navigate({
                  kind: "automation-run",
                  pluginId: ref.pluginId,
                  id: ref.taskId,
                  back:
                    autoPage.kind === "automation-run"
                      ? autoPage.back
                      : autoPage,
                })
              }
            />
          )}
          {feedback.text && (
            <div
              role={feedback.error ? "alert" : "status"}
              className={"feedback " + (feedback.error ? "error" : "")}
            >
              <span className="feedback-message">
                {feedback.text}
                {feedback.action && (
                  <button
                    className="text-button"
                    onClick={() => navigate(feedback.action!.page)}
                  >
                    {feedback.action.label}
                  </button>
                )}
              </span>
              {feedback.detail && (
                <details>
                  <summary>错误详情</summary>
                  <small>{feedback.detail}</small>
                </details>
              )}
              <button
                aria-label="关闭提示"
                onClick={() => setFeedback({ text: "", error: false })}
              >
                ×
              </button>
            </div>
          )}
          {page.kind === "manual-entry" && (
            <>
              <ManualEntry
                continuation={
                  <>
                    {continueTests("manual")}
                    <ManualTarget
                      state={state}
                      selectTarget={() => setModal("project")}
                      selectEnvironment={(environment) =>
                        void commit({
                          ...state,
                          selectedProjectId: environment.projectId,
                          selectedEnvironmentId: environment.id,
                        })
                      }
                      launch={(environment) => void launchSelected(environment)}
                    />
                  </>
                }
                state={state}
                view={(id, unit) => viewCases("manual", id, unit)}
                edit={(id, unit) => editCases("manual", id, unit)}
                start={(mount, ids) => prepare(mount, ids)}
                blank={emptyManual}
                importContent={() => setModal("mount")}
              />
            </>
          )}
          {autoVisited.current && (
            <div hidden={!autoVisible} className="automation-page-slot">
              <Suspense
                fallback={
                  <p role="status">
                    {draftIssue ? "读取草稿后可以继续编辑。" : "正在读取草稿…"}
                  </p>
                }
              >
                <RememberVersion.Provider value={rememberVersion}>
                  <AutomationWorkspace
                    visible={autoVisible}
                    showHistory={() => showRecords("", "automation")}
                    key={catalogRevision}
                    location={autoLocation}
                    navigate={(automation) =>
                      navigateAuto({ kind: "automation-entry", automation })
                    }
                    back={() =>
                      navigate(
                        autoPage.kind === "automation-run"
                          ? autoPage.back
                          : { kind: "automation-entry" },
                      )
                    }
                    reference={
                      autoPage.kind === "automation-run"
                        ? { pluginId: autoPage.pluginId, taskId: autoPage.id }
                        : undefined
                    }
                    initialVersionId={
                      autoPage.kind === "automation-run"
                        ? autoPage.versionItemId
                        : undefined
                    }
                    saved={state.automationCollections}
                    save={(automationCollections) =>
                      commit({ ...state, automationCollections })
                    }
                    openTask={(ref, versionItemId) => {
                      // A late start can finish after QA has left this editor.
                      if (
                        moduleOf(visiblePage.current) !== "automatic" ||
                        positions.automatic !== autoPage
                      )
                        return;
                      if (
                        autoLocation?.view === "history" ||
                        (autoLocation &&
                          "studioPage" in autoLocation &&
                          autoLocation.studioPage === "history")
                      ) {
                        openAutomationReport(ref, autoPage);
                      } else {
                        navigateAuto({
                          kind: "automation-run",
                          id: ref.taskId,
                          pluginId: ref.pluginId,
                          back: autoPage,
                          versionItemId:
                            versionItemId ??
                            taskVersions.current.get(
                              ref.pluginId + ":" + ref.taskId,
                            ),
                        });
                      }
                    }}
                    follow={(record, item) => void followRecord(record, item)}
                  />
                </RememberVersion.Provider>
              </Suspense>
            </div>
          )}
          {location?.mode === "manual" && (
            <ChainWorkspace
              key={page.kind + ":" + location.mountId}
              state={state}
              mountId={location.mountId}
              unitId={location.nodeId}
              editing={page.kind === "case-edit"}
              resume={location.resumeDraft}
              save={commit}
              back={() => navigate({ kind: "manual-entry" })}
              view={(id, unit) => viewCases("manual", id, unit)}
              edit={(id, unit, resume) => editCases("manual", id, unit, resume)}
              prepare={(mount, ids) => prepare(mount, ids)}
              importContent={() => setModal("mount")}
            />
          )}
          {page.kind === "records" && (
            <RecordsPage
              state={state}
              mode={recordMode}
              title={recordTitle}
              back={() => navigate(page.back)}
              backLabel={returnLabel(page.back)}
              filter={(mode) => navigate({ ...page, mode })}
              openManual={(id) => openRun(id, "manual")}
              newRound={newRound}
              automation={
                <AutomationWorkspace
                  recordsOnly
                  back={() => navigate(page.back)}
                  saved={state.automationCollections}
                  save={(automationCollections) =>
                    commit({ ...state, automationCollections })
                  }
                  openTask={(ref) => openAutomationReport(ref)}
                  follow={(record, item) => void followRecord(record, item)}
                />
              }
            />
          )}
          {page.kind === "automation-report" && (
            <HistoricalReport.Provider value={true}>
              <AutomationWorkspace
                reference={{ pluginId: page.pluginId, taskId: page.id }}
                backLabel={
                  page.back.kind === "records" ? "返回测试记录" : "返回运行记录"
                }
                back={() => navigate(page.back)}
                navigate={(automation) =>
                  navigate({ kind: "automation-entry", automation })
                }
                saved={state.automationCollections}
                save={(automationCollections) =>
                  commit({ ...state, automationCollections })
                }
                openTask={(ref) => openAutomationReport(ref, page.back)}
                follow={(record, item) => void followRecord(record, item)}
              />
            </HistoricalReport.Provider>
          )}
          {run && (
            <ManualRun
              key={run.id}
              run={run}
              reviewing={page.kind === "manual-run" && !!page.reviewing}
              setReviewing={(reviewing) => {
                if (page.kind === "manual-run")
                  navigate({ ...page, reviewing });
              }}
              selectedId={page.kind === "manual-run" ? page.itemId : undefined}
              selectItem={(itemId) => {
                if (page.kind === "manual-run") navigate({ ...page, itemId });
              }}
              back={() => navigate(backPage)}
              backLabel={returnLabel(backPage)}
              finished={() => {
                navigate(backPage);
                setFeedback({
                  text: "本轮测试已结束",
                  error: false,
                  action: {
                    label: "查看结果",
                    page: { kind: "manual-run", id: run.id, back: backPage },
                  },
                });
              }}
              newRound={() => newRound(run)}
              saveStatus={
                progressSave?.runId === run.id ? progressSave.status : "saved"
              }
              viewSource={() => {
                if (run.automationSource)
                  navigate({
                    kind: "automation-run",
                    id: run.automationSource.taskId,
                    pluginId: run.automationSource.pluginId,
                    back: page,
                  });
              }}
              update={(value) =>
                saveProgress(value.id, () =>
                  commit({
                    ...state,
                    runs: state.runs.map((item) =>
                      item.id === value.id ? value : item,
                    ),
                  }),
                )
              }
              attach={async (issueId) => {
                await saveProgress(run.id, async () => {
                  const next = await task(() =>
                    window.qa.addAttachment(run.id, issueId, state.revision),
                  );
                  if (next) {
                    setState(next);
                    notify("证据已保存，可随个人备份携带");
                  }
                  return next === null ? null : !!next;
                });
              }}
              openAttachment={(issueId, attachmentId) => {
                void task(() =>
                  window.qa.openAttachment(run.id, issueId, attachmentId),
                );
              }}
              exportRun={() => {
                void task(() => window.qa.exportRun(run.id)).then((path) => {
                  if (path) notify("结果已导出；完整附件请使用个人备份");
                });
              }}
              report={notify}
              saveRoute={(route: Route) =>
                commit({
                  ...state,
                  mounts: [
                    ...state.mounts,
                    {
                      id: route.id,
                      name: route.name,
                      sourceName: "从本轮记录保存",
                      content: fromRoute(route),
                    },
                  ],
                })
              }
            />
          )}
        </main>
        {preparation && (
          <ManualPreparation
            key={preparation.id}
            context={preparation}
            state={state}
            suspended={!!modal}
            close={() => setPreparation(null)}
            target={() => setModal("project")}
            start={begin}
          />
        )}
        {modal === "mount" && (
          <MountDialog save={mountContent} close={() => setModal("")} />
        )}
        {modal === "project" && (
          <ProjectChooser
            state={state}
            save={saveTarget}
            close={() => setModal("")}
            advanced={() => setModal("project-settings")}
            launch={launchSelected}
          />
        )}
        {modal === "project-settings" && (
          <ProjectDialog
            state={state}
            save={saveTarget}
            close={() => setModal("")}
          />
        )}
        {modal === "memo" && (
          <Memo
            value={state.memo}
            close={() => setModal("")}
            save={async (memo) => {
              return commit({ ...state, memo });
            }}
          />
        )}
        {modal === "settings" && (
          <SettingsDialog
            close={() => setModal("")}
            backup={() => setModal("backup")}
            saved={() => {
              setCatalogRevision((n) => n + 1);
              setModal("");
              notify("设置已保存，仅对新计划生效");
            }}
          />
        )}
        {modal === "backup" && (
          <Dialog title="个人备份与恢复" onClose={() => setModal("")}>
            <p>
              备份包含项目、目标、已保存用例、备忘录、人工记录和自动化个人集合及证据。外部报告和本机真实执行目录请另外保留。
            </p>
            <p className="hint">
              恢复前会保留当前记录副本{browserMode && "，可在此导出"}
              。未保存的编辑草稿仍留在本机，请先保存重要草稿再导出。
            </p>
            <code className="path-block">{bootstrap.dataPath}</code>
            <footer className="dialog-actions">
              <button
                onClick={() => {
                  void task(() => window.qa.exportBackup()).then((path) => {
                    if (path) notify("个人备份已保存");
                  });
                }}
              >
                导出个人备份
              </button>
              {browserMode && (
                <button
                  onClick={() => {
                    void task(exportBeforeRestoreBackup).then((path) => {
                      if (path) notify("恢复前副本已导出");
                    });
                  }}
                >
                  导出恢复前副本
                </button>
              )}
              <button
                onClick={() => {
                  void task(() => window.qa.restoreBackup(state.revision)).then(
                    (next) => {
                      if (next) {
                        setState(next);
                        setCatalogRevision((n) => n + 1);
                        navigate({ kind: "manual-entry" });
                        setPreparation(null);
                        setModal("");
                        notify("记录已恢复，请核对本机目标路径");
                      }
                    },
                  );
                }}
              >
                从备份恢复
              </button>
            </footer>
          </Dialog>
        )}
      </Suspense>
    </Feedback.Provider>
  );
  return (
    <fieldset
      className="application"
      disabled={busy}
      aria-busy={busy}
      onClick={(event) => {
        (event.target as HTMLElement)
          .closest("button")
          ?.closest("details.more-menu")
          ?.removeAttribute("open");
      }}
    >
      <nav className="workbench-dock" aria-label="工作台导航">
        <span className="dock-mark" title="QA 工作台" aria-label="QA 工作台">
          ✓
        </span>
        {moduleLinks}
        <details className="more-menu dock-menu">
          <summary aria-label="更多功能">
            <StudioIcon name="more" />
            更多
          </summary>
          <div>{utilities}</div>
        </details>
      </nav>
      {draftIssue && (
        <div className="notice" role="alert">
          {draftIssue}{" "}
          <button onClick={() => void readDrafts()}>重试读取草稿</button>
        </div>
      )}
      <WorkbenchActions.Provider
        value={
          <>
            {moduleLinks}
            {utilities}
          </>
        }
      >
        {content}
      </WorkbenchActions.Provider>
    </fieldset>
  );
}
