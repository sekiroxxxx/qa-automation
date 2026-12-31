import { useEffect, useState, type ReactNode } from "react";
import type { PluginCatalog } from "../../../shared/bridge";
import { DialogTaskAction } from "../../components/Dialog";
import { ExecutionEnvironment, OpenEnvironment } from "../../components/ExecutionEnvironment";
import { hasHostAccess } from "../../browserBridge";
import { readStoredDraft, writeStoredDraft } from "../../draftStore";
import { StudioIcon } from "../automation/StudioIcon";
import { SuiteDesk } from "./SuiteDesk";
import type { Library } from "./SuiteDialogs";
import { SuiteHistory } from "./SuiteHistory";
import { label } from "./PlanReview";
import { useSuiteRuns } from "./useSuiteRuns";
import { appendStep, scopeTitle, workspaces, type Scope } from "./workspaces";
import {
  draftSchema,
  edited,
  newDraft,
  problem,
  storageKey,
  withOverride,
  type Draft,
  type Environment,
  type Step,
} from "./model";

type Page = Scope | "creator" | "history";
const tabs = [
  ["creator", "Creator 构建", "work"],
  ...workspaces.map(({ id, title, icon }) => [id, title, icon] as const),
  ["suite", scopeTitle("suite"), "list"],
  ["history", "PinK 运行记录", "history"],
] as const;
export function WorkbenchShell({
  children,
  library,
}: {
  children: ReactNode;
  library: Library;
}) {
  const [page, go] = useState<Page>("creator");
  const [environment, showEnvironment] = useState(false);
  const openEnvironment = hasHostAccess ? () => showEnvironment(true) : undefined;
  const [origin, from] = useState<Scope>("suite");
  const [plugins, setPlugins] = useState<PluginCatalog>();
  const [revision, reload] = useState(0);
  const [id, setId] = useState<string>();
  const [error, fail] = useState("");
  const runs = useSuiteRuns();
  const active = runs.report;
  const current =
    active?.steps.findIndex(
      (s) => s.state === "running" || s.state === "dispatching",
    ) ?? -1;
  const hasRepeat = !!readStoredDraft(storageKey("repeat"));
  const tab = page === "repeat" ? "suite" : page;
  const editing = page !== "history" && page !== "creator";
  useEffect(() => {
    if (!editing) {
      setPlugins(undefined);
      return;
    }
    let live = true;
    void window.qa.plugins().then(
      (p) => {
        if (live) setPlugins(p);
      },
      (e) => {
        if (live) setPlugins({ plugins: [], errors: [problem(e)] });
      },
    );
    return () => {
      live = false;
    };
  }, [editing, revision]);
  function navigate(next: Page) {
    fail("");
    if (next === "history") {
      if (editing) from(page);
      setId(runs.watching ?? runs.rows[0]?.runId);
      void runs.list();
    }
    go(next);
  }
  function showRun(runId: string) {
    if (editing) from(page);
    setId(runId);
    go("history");
  }
  function create(draft: Draft) {
    const error = writeStoredDraft(storageKey("repeat"), draft);
    if (error) fail(error);
    else navigate("repeat");
  }
  function join(step: Step, environment?: Environment) {
    try {
      const key = storageKey("suite");
      const value = readStoredDraft(key);
      const draft = value ? draftSchema.parse(value) : newDraft();
      const next = appendStep(draft.suite, step);
      const addedId = next.steps.at(-1)!.stepId;
      const saved = readStoredDraft("pink-suite.library.v1");
      const failure = writeStoredDraft(
        key,
        edited(
          withOverride(draft, addedId, environment),
          next,
          Array.isArray(saved) ? saved : [],
        ),
      );
      if (failure) throw Error(failure);
      writeStoredDraft("view:" + key + ".step", addedId, false);
      navigate("suite");
    } catch (e) {
      fail(problem(e));
    }
  }
  const stopLabel = runs.stopping ? "正在请求停止…" : "停止整轮";
  // Creator wraps its entire workspace, including modals, in a disabled
  // fieldset while saving. The modal's independent task action must remain
  // operable there, even though all native form controls are disabled.
  const modalStop = active?.canStop && (
    <span
      className="ps-modal-stop"
      role="button"
      aria-disabled={!runs.canStop}
      tabIndex={runs.canStop ? 0 : -1}
      onClick={() => void runs.stop()}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          if (!e.repeat) void runs.stop();
        }
      }}
    >
      {stopLabel}
    </span>
  );
  const stopButton = active?.canStop && (
    <button
      className="danger"
      disabled={!runs.canStop}
      onClick={() => void runs.stop()}
    >
      {stopLabel}
    </button>
  );
  return (
    <DialogTaskAction.Provider value={modalStop}>
      <div className="application ps-shell">
        <header className="ps-header">
          <div className="ps-brand">
            <span>
              <StudioIcon name="check" />
            </span>
            QA Workbench
          </div>
          <nav aria-label="业务工作区">
            {tabs.map(([p, title, icon]) => (
              <button
                key={p}
                aria-current={p === tab ? "page" : undefined}
                onClick={() => navigate(p)}
              >
                <StudioIcon name={icon} />
                {title}
              </button>
            ))}
            {openEnvironment && (
              <button onClick={openEnvironment} aria-haspopup="dialog">
                <StudioIcon name="environment" />
                执行环境
              </button>
            )}
          </nav>
        </header>
        {environment && (
          <ExecutionEnvironment
            onClose={() => showEnvironment(false)}
            watching={!!runs.watching || runs.busy}
          />
        )}
        {runs.watching && (
          <div className="ps-live">
            <button
              className="text-button"
              onClick={() => showRun(runs.watching!)}
            >
              <strong>
                {active?.plan.input.suite.title ??
                  runs.pending?.title ??
                  "本轮测试"}
              </strong>
              <span role="status">
                {runs.notice
                  ? "回执待核对"
                  : active?.stopRequested
                    ? "已请求停止，等待收尾"
                    : active
                      ? current >= 0
                        ? "第 " +
                          (current + 1) +
                          " / " +
                          active.steps.length +
                          " 步 · " +
                          active.plan.input.suite.steps[current].collection
                            .title
                        : label(active.outcome)
                      : "确认启动中…"}
              </span>
              <StudioIcon name="next" />
            </button>
            {runs.notice && <button onClick={runs.refresh}>核对原请求</button>}
            {stopButton}
            {runs.stopError && <span role="alert">{runs.stopError}</span>}
          </div>
        )}
        {error && (
          <div className="ps-feedback" role="alert">
            {error}
          </div>
        )}
        <div className="ps-creator" hidden={page !== "creator"}>
          <OpenEnvironment.Provider value={openEnvironment}>
            {children}
          </OpenEnvironment.Provider>
        </div>
        {page === "history" && (
          <SuiteHistory
            runs={runs}
            hasRepeat={hasRepeat}
            id={id ?? runs.rows[0]?.runId}
            open={showRun}
            back={() => navigate(origin)}
            create={create}
          />
        )}
        {editing &&
          (plugins ? (
            <SuiteDesk
              key={page}
              scope={page}
              runs={runs}
              plugins={plugins.plugins}
              errors={plugins.errors}
              library={library}
              hasRepeat={hasRepeat}
              join={join}
              showRun={showRun}
              switchScope={navigate}
              reload={() => {
                setPlugins(undefined);
                reload((n) => n + 1);
              }}
            />
          ) : (
            <p role="status">正在读取 PinK 执行器目录…</p>
          ))}
      </div>
    </DialogTaskAction.Provider>
  );
}
