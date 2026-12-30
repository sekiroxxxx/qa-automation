import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import {
  collectionMembers,
  type PluginDescriptor,
  type Suite,
} from "@qa/automation-contracts";
import type { SuitePlan } from "../../../shared/suite";
import { stableRevisions } from "../../../domain/automation/stableCases";
import { chooseFile, download } from "../../browserBridge";
import { useDraft, useViewState } from "../../components/useDraft";
import { awaitDraftWrite } from "../../draftStore";
import { Dialog } from "../../components/Dialog";
import { StudioIcon } from "../automation/StudioIcon";
import {
  portableSuite,
  suiteStepError,
} from "../../../domain/automation/suite";
import {
  appendStep,
  canFollow,
  createStep,
  entriesFor,
  scopeTitle,
  stepEntry,
  suiteWorkspace,
  titleOf,
  workspaces,
  type Entry,
  type Scope,
} from "./workspaces";
import {
  EnvironmentDialog,
  SaveDialog,
  SavedSuites,
  StableDialog,
  type Library,
} from "./SuiteDialogs";
import { PlanReview } from "./PlanReview";
import { type Runs } from "./useSuiteRuns";
import {
  draftSchema,
  edited,
  emptyEnvironment,
  environmentSchema,
  equalData,
  matchingPlan,
  missingCases,
  newDraft,
  overrideFor,
  previewBindings,
  problem,
  relationProblem,
  repeatBlock,
  revisionDifferences,
  shelfSchema,
  storageKey,
  uid,
  updateRevision,
  withOverride,
  type Step,
  type Draft,
  type Environment,
  type LocalSuite,
} from "./model";

const shelfKey = "pink-suite.library.v1",
  envKey = "pink-suite.environment.v1";
type DialogName =
  | "copy"
  | "save"
  | "open"
  | "env"
  | "stepEnv"
  | "stable"
  | "revision"
  | "materials";
type Props = {
  scope: Scope;
  plugins: PluginDescriptor[];
  errors: string[];
  reload: () => void;
  library: Library;
  runs: Runs;
  showRun: (id: string) => void;
  join: (step: Step, environment?: Environment) => void;
  switchScope: (s: Scope) => void;
  hasRepeat: boolean;
};
export function SuiteDesk({
  scope,
  plugins,
  errors: pluginErrors,
  reload,
  library,
  runs,
  showRun,
  join,
  switchScope,
  hasRepeat,
}: Props) {
  const workspace = workspaces.find((w) => w.id === scope);
  const single = !!workspace;
  const direct = workspace && entriesFor(workspace, plugins)[0];
  const choices = entriesFor(suiteWorkspace, plugins);
  const errors = [
    ...pluginErrors,
    ...choices.flatMap(({ action, problem }) =>
      problem ? [titleOf(action) + " · " + problem] : [],
    ),
  ];
  const title = scopeTitle(scope);
  const key = storageKey(scope);
  const [initial] = useState(() => {
    const draft = newDraft();
    if (direct?.business)
      draft.suite = {
        ...draft.suite,
        title,
        steps: [createStep(direct)],
      };
    return draft;
  });
  const store = useDraft(key, initial, draftSchema);
  const shelf = useDraft<LocalSuite[]>(shelfKey, [], shelfSchema);
  const env = useDraft(envKey, emptyEnvironment, environmentSchema);
  const focus = useViewState(key + ".step", "", z.string());
  // Saving the environment with a missing plugin could persist an empty
  // single-workspace draft. Seed only that empty slot when it becomes usable.
  const draft =
    direct?.business && !store.draft.suite.steps.length
      ? { ...store.draft, suite: initial.suite }
      : store.draft;
  const { suite, repeatOf } = draft;
  const { steps } = suite;
  const step = steps.find((s) => s.stepId === focus.draft) ?? steps[0];
  const i = steps.indexOf(step);
  const override = step && overrideFor(draft, step.stepId);
  const target = override ?? env.draft;
  const local = { ...suite, stepEnvironments: draft.stepEnvironments };
  const entries = steps.map((s) => stepEntry(s, plugins));
  const entry = entries[i];
  const business = entry?.business;
  const action = entry?.action;
  const Editor = action?.Editor;
  const diff = business ? revisionDifferences(step, business.chain) : [];
  const missing = business
    ? missingCases(step, business.chain)
    : new Set<string>();
  // Never break the adjacency of an existing chain to insert a copy.
  let copyAfter = i;
  while (steps[copyAfter + 1]?.followStepId) copyAfter++;
  const [modal, dialog] = useState<DialogName>();
  const [error, fail] = useState("");
  const [message, inform] = useState("");
  const [busy, setBusy] = useState("");
  const [preview, review] = useState<SuitePlan>();
  const [repeatBase, setBase] = useState<SuitePlan>();
  const [replace, setReplace] = useState<Draft>();
  const live = useRef(true);
  const ticket = useRef(0);
  const scroll = useRef<HTMLDivElement>(null);
  const lock = useRef(false);
  const invalid = store.storageError || env.storageError || shelf.storageError;
  const problems = entries.map(({ business: b, problem, action }, n) => {
    if (problem || !b) return problem ?? "业务不可用";
    if (workspace && (workspace.actions[0] !== action || steps.length !== 1))
      return "原草稿与当前工作区不匹配";
    if (revisionDifferences(steps[n], b.chain).length)
      return "请先核对固定修订";
    if (steps[n].followStepId && (!n || !canFollow(steps[n - 1], steps[n])))
      return "无法确认续接来源与步骤兼容，请核对原配置";
    return undefined;
  });
  const stale = problems.findIndex(Boolean);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      ticket.current++;
    };
  }, []);
  useEffect(() => {
    scroll.current?.scrollTo(0, 0);
  }, [step?.stepId, preview]);
  function clear() {
    ticket.current++;
    review(undefined);
    fail("");
    inform("");
    setBusy("");
  }
  function edit(next: Suite, selected?: string, source = draft) {
    clear();
    store.setDraft(edited(source, next, shelf.draft));
    if (selected) focus.setDraft(selected);
  }
  function change(next: Step) {
    edit({ ...suite, steps: steps.map((s) => (s === step ? next : s)) });
  }
  function bindStep(value?: Environment) {
    clear();
    store.setDraft({
      ...withOverride(draft, step.stepId, value),
      inputRev: draft.inputRev + 1,
    });
  }
  function open(value: Draft, force = false) {
    if (
      !force &&
      steps.length &&
      !shelf.draft.some((s) => equalData(s, local))
    ) {
      dialog(undefined);
      setReplace(value);
      return;
    }
    clear();
    store.setDraft(value);
    if (value.suite.steps.length && !value.stepEnvironments)
      inform("使用本机默认环境。若各步目标不同，请逐步设置「步骤环境」。");
    focus.setDraft("");
    dialog(undefined);
    setReplace(undefined);
  }
  function add(b: Entry) {
    const next = appendStep(suite, createStep(b));
    const added = next.steps.at(-1)!;
    const from = added.followStepId && overrideFor(draft, added.followStepId);
    edit(
      next,
      added.stepId,
      from ? withOverride(draft, added.stepId, from) : draft,
    );
  }
  function arrange(action: "up" | "down" | "remove" | "copy") {
    const rows = steps.slice();
    let selected = step.stepId;
    if (action === "copy") {
      if (step.followStepId && !canFollow(steps[copyAfter], step)) {
        fail("无法核实副本的续接来源，请先核对步骤及执行器。");
        return;
      }
      const copy = {
        ...structuredClone(step),
        stepId: uid(),
        collection: {
          ...structuredClone(step.collection),
          title: step.collection.title + " · 副本",
        },
      };
      if ((step.followStepId || copyAfter !== i) && modal !== "copy") {
        dialog("copy");
        return;
      }
      if (copy.followStepId) copy.followStepId = steps[copyAfter].stepId;
      rows.splice(copyAfter + 1, 0, copy);
      dialog(undefined);
      selected = copy.stepId;
    } else if (action === "remove") {
      rows.splice(i, 1);
      selected = rows[Math.min(i, rows.length - 1)]?.stepId ?? "";
    } else {
      const at = i + (action === "up" ? -1 : 1);
      rows.splice(i, 1);
      rows.splice(at, 0, step);
    }
    const broken = relationProblem(rows);
    if (broken !== -1) {
      fail(
        "操作会改变「" +
          rows[broken].collection.title +
          "」的续接或通过条件。请先在该步骤取消相关关联。",
      );
      return;
    }
    const source =
      action === "copy"
        ? withOverride(draft, selected, override)
        : action === "remove"
          ? withOverride(draft, step.stepId)
          : draft;
    edit({ ...suite, steps: rows }, selected, source);
  }
  async function importSuite() {
    const before = ticket.current;
    try {
      const f = await chooseFile();
      if (!f) return;
      const next = portableSuite(
        JSON.parse((await f.text()).replace(/^\uFEFF/, "")),
      );
      if (!live.current) return;
      if (before !== ticket.current)
        throw Error("当前草稿有变化，请重新选择文件。");
      open(newDraft(next));
    } catch (e) {
      fail("导入失败，原草稿已保留。" + problem(e));
    }
  }
  function exportSuite() {
    try {
      const value = portableSuite(suite);
      download(value.id + "-r" + value.revision + ".json", value);
      inform("已请求导出集合，不含本机绑定。");
      fail("");
    } catch (e) {
      fail(problem(e));
    }
  }
  async function save(s: Suite) {
    const saved = draft.stepEnvironments
      ? { ...s, stepEnvironments: draft.stepEnvironments }
      : s;
    shelf.setDraft([saved, ...shelf.draft]);
    await awaitDraftWrite(shelfKey);
    if (!live.current) return;
    store.setDraft({ ...draft, suite: s, inputRev: draft.inputRev + 1 });
    clear();
    dialog(undefined);
    inform("已保存「" + s.title + "」修订 " + s.revision);
  }
  async function previewSuite() {
    if (lock.current || busy) return;
    if (!window.qa.previewSuite) {
      fail("请使用支持集合的工作台桌面版。");
      return;
    }
    if (stale >= 0) {
      focus.setDraft(steps[stale].stepId);
      fail(suiteStepError(stale, steps[stale], problems[stale]).message);
      return;
    }
    const missingTarget = steps.find((s) => {
      const value = overrideFor(draft, s.stepId) ?? env.draft;
      return !value.executable || !value.projectPath;
    });
    if (missingTarget) {
      focus.setDraft(missingTarget.stepId);
      dialog(overrideFor(draft, missingTarget.stepId) ? "stepEnv" : "env");
      return;
    }
    const id = ++ticket.current;
    try {
      fail("");
      inform("");
      if (
        !steps.length ||
        steps.some((s) => !collectionMembers(s.collection).length)
      )
        throw Error("请先为每个步骤选入用例或构建字段。");
      const input = {
        requestId: uid(),
        draftId: draft.draftId,
        inputRev: draft.inputRev,
        ...previewBindings(draft, env.draft),
        suite: portableSuite(suite),
        ...(repeatOf && { repeatOf }),
      };
      setBusy("正在核对安装、材料和各步预期…");
      await Promise.all([awaitDraftWrite(key), awaitDraftWrite(envKey)]);
      if (id !== ticket.current) return;
      const base = repeatOf
        ? await window.qa.suiteDetail?.(repeatOf)
        : undefined;
      if (id !== ticket.current) return;
      if (repeatOf && base?.runId !== repeatOf)
        throw Error("原轮次无法核对，请返回运行记录。");
      if (base) {
        const reason = repeatBlock(base);
        if (reason) throw Error("原轮只读 · " + reason);
      }
      const plan = await window.qa.previewSuite(input);
      if (id !== ticket.current) return;
      if (!matchingPlan(plan, input, plugins))
        throw Error("宿主返回的预览与草稿不一致，请重新预览。");
      setBase(base?.plan);
      review(plan);
    } catch (e) {
      if (id === ticket.current) {
        const message = problem(e);
        fail(message);
      }
    } finally {
      if (id === ticket.current) setBusy("");
    }
  }
  async function start() {
    if (lock.current || !preview?.canStart || busy) return;
    lock.current = true;
    setBusy("正在等待启动回执…");
    fail("");
    review(undefined);
    try {
      const id = await runs.start(preview);
      if (live.current) showRun(id);
    } catch (e) {
      if (live.current) fail(problem(e));
    } finally {
      lock.current = false;
      if (live.current) setBusy("");
    }
  }
  const configured = !!env.draft.executable && !!env.draft.projectPath;
  const envTitle = configured
    ? env.draft.projectPath
        .replace(/[\\/]+$/, "")
        .split(/[\\/]/)
        .at(-1)
    : "选择程序与测试工程";
  function openScope(s: Scope) {
    clear();
    switchScope(s);
  }
  const newest =
    step?.source &&
    stableRevisions(library.saved, undefined, step.collection).find(
      (r) => r.stable.familyId === step.source?.familyId,
    );
  const hasNew =
    !!newest && newest.stable.revision > (step.source?.revision ?? 0);
  const close = () => dialog(undefined);
  // Keep the host error intact. Localize only the step identifiers in a
  // follow diagnostic for display, never to determine permissions.
  const errorLabel = (n: number) =>
    "第 " + (n + 1) + " 步「" + steps[n].collection.title + "」";
  let feedback = error;
  if (error) {
    for (const [n, s] of steps.entries()) {
      if (!n || !s.followStepId) continue;
      const pair = "步骤 " + s.stepId + " 无法续接 " + s.followStepId;
      if (error.includes(pair + "，")) {
        feedback = error.replace(
          pair,
          () => errorLabel(n) + "无法续接" + errorLabel(n - 1),
        );
        break;
      }
    }
  }
  return (
    <>
      <div className="ps-title">
        <h1>{preview ? "确认执行计划" : title}</h1>
        {preview ? (
          <span className="ps-help">请先核对下面所有步骤，再一次确认执行</span>
        ) : (
          <>
            {!single && (
              <div className="ps-line ps-tabs">
                {scope === "repeat" && (
                  <button onClick={() => openScope("suite")}>返回主草稿</button>
                )}
                {hasRepeat && scope !== "repeat" && (
                  <button onClick={() => openScope("repeat")}>复验草稿</button>
                )}
              </div>
            )}
            <div className="ps-line">
              {scope === "suite" && (
                <>
                  <button onClick={() => open(newDraft())}>
                    <StudioIcon name="plus" />
                    新建集合
                  </button>
                  <button onClick={() => dialog("open")}>
                    <StudioIcon name="library" />
                    打开集合
                  </button>
                  <button onClick={() => void importSuite()}>导入集合</button>
                </>
              )}
              <button onClick={exportSuite} disabled={!steps.length}>
                导出集合
              </button>
              {!single && (
                <button
                  onClick={() => dialog("save")}
                  disabled={!steps.length || !!shelf.storageError}
                >
                  <StudioIcon name="save" />
                  保存集合
                </button>
              )}
            </div>
          </>
        )}
      </div>
      <div className="ps-layout">
        <aside className="ps-sidebar">
          {preview ? (
            <>
              <h3>计划范围</h3>
              <p>{steps.length} 个步骤 · 按顺序执行</p>
              {preview.steps.map(({ preview: p }, index) => (
                <button
                  key={steps[index].stepId}
                  className="ps-item"
                  onClick={() => {
                    const node =
                      scroll.current?.querySelectorAll<HTMLElement>(
                        ".ps-plan-step",
                      )[index];
                    node?.scrollIntoView({ block: "start" });
                    node?.focus({ preventScroll: true });
                  }}
                >
                  <b className="ps-num">{index + 1}</b>
                  <span>
                    {steps[index].collection.title}
                    <small>
                      {p.canStart
                        ? p.selectedCount +
                          " 项 · 提交 " +
                          p.plannedSubmissions +
                          " 次"
                        : "需要调整"}
                    </small>
                  </span>
                </button>
              ))}
              <p className="ps-help">
                普通断言失败时，现场安全且无通过依赖的步骤仍可继续。身份或收尾未确认时，停派受影响的步骤。
              </p>
            </>
          ) : (
            <>
              <button className="ps-env" onClick={() => dialog("env")}>
                <span className="ps-line">
                  <StudioIcon name="device" />
                  本机环境 · 默认 <StudioIcon name="next" />
                </span>
                <strong title={env.draft.projectPath}>{envTitle}</strong>
                <small>
                  {configured
                    ? (env.draft.version
                        ? "PinK " + env.draft.version
                        : "不限版本") +
                      " · 端口 " +
                      env.draft.port
                    : "未单独绑定的步骤共用"}
                </small>
              </button>
              {single ? (
                <>
                  <h3>独立测试</h3>
                  <p className="ps-help">{workspace.actions[0].hint}</p>
                  {step && (
                    <>
                      <div className="ps-summary">
                        <b>{collectionMembers(step.collection).length}</b> 已选
                        {workspace.actions[0].unit}
                        {step.collection.groups &&
                          " · " + step.collection.groups.length + " 组"}
                      </div>
                      <button
                        disabled={!business}
                        onClick={() => dialog("stable")}
                      >
                        <StudioIcon name="library" />
                        稳定用例库{hasNew ? " · 有更新" : ""}
                      </button>
                      <small>
                        {step.source
                          ? "来源修订 " + step.source.revision
                          : "临时配置，无需先保存"}
                      </small>
                    </>
                  )}
                </>
              ) : (
                <>
                  <label className="field">
                    集合名称
                    <input
                      value={suite.title}
                      onChange={(e) =>
                        edit({ ...suite, title: e.target.value })
                      }
                    />
                  </label>
                  <div className="ps-row">
                    <h3>执行步骤</h3>
                    <small>{steps.length} 步</small>
                  </div>
                  {steps.map((s, n) => (
                    <button
                      className="ps-item"
                      key={s.stepId}
                      aria-current={s === step ? "step" : undefined}
                      onClick={() => {
                        focus.setDraft(s.stepId);
                        fail("");
                        inform("");
                      }}
                    >
                      <b className="ps-num">{n + 1}</b>
                      <span>
                        <strong>{s.collection.title}</strong>
                        <small>
                          {entries[n].action?.name ?? "未登记业务"} ·{" "}
                          {collectionMembers(s.collection).length} 项
                          {entries[n].problem && " · 不可用"}
                          {s.followStepId ? " · 续接" : ""}
                          {s.requires?.length ? " · 有依赖" : ""}
                          {overrideFor(draft, s.stepId) && " · 单独绑定"}
                        </small>
                      </span>
                    </button>
                  ))}
                  <small>添加步骤</small>
                  {choices.map((b) => {
                    const a = b.action;
                    const label = titleOf(a);
                    return (
                      <button
                        className="ps-add"
                        aria-label={"添加" + label + "步骤"}
                        disabled={!b.business}
                        key={a.pluginId + "/" + a.chainId}
                        title={b.problem}
                        onClick={() => b.business && add(b)}
                      >
                        <StudioIcon name="plus" />
                        {label}
                        {!b.business && " · 不可用"}
                      </button>
                    );
                  })}
                </>
              )}
              {step && business && (
                <details className="ps-meta">
                  <summary>执行器信息</summary>
                  <p>
                    {business.plugin.name} · {business.plugin.version}
                  </p>
                  <p>
                    {business.chain.id} · {business.chain.revision}
                  </p>
                </details>
              )}
              {errors.length > 0 && (
                <details className="ps-meta">
                  <summary>目录诊断（{errors.length}）</summary>
                  {errors.map((s, i) => (
                    <p key={i}>{s}</p>
                  ))}
                </details>
              )}
              <button className="text-button" onClick={reload}>
                <StudioIcon name="refresh" />
                刷新目录
              </button>
            </>
          )}
        </aside>
        <div className="ps-pane">
          {(error || invalid || message || busy) && (
            <div
              role={error || invalid ? "alert" : "status"}
              title={feedback !== error ? error : undefined}
              className="ps-feedback"
            >
              {feedback || invalid || busy || message}
            </div>
          )}
          <div className="ps-scroll" ref={scroll}>
            <div className="ps-content">
              {preview ? (
                <PlanReview plan={preview} base={repeatBase} />
              ) : !step && !single ? (
                <div className="ps-empty">
                  <StudioIcon name="list" />
                  <h2>添加第一个测试步骤</h2>
                  <p>从左侧添加编辑器或构建步骤，也可打开已有集合。</p>
                  <button onClick={() => void importSuite()}>
                    从 JSON 文件导入
                  </button>
                </div>
              ) : (
                <>
                  {!single && step && (
                    <>
                      <div className="ps-row">
                        <h2>
                          {i + 1}. {step.collection.title}
                        </h2>
                        <div className="ps-line">
                          <button
                            disabled={i < 1}
                            onClick={() => arrange("up")}
                          >
                            上移
                          </button>
                          <button
                            disabled={i === steps.length - 1}
                            onClick={() => arrange("down")}
                          >
                            下移
                          </button>
                          <button
                            disabled={!business}
                            onClick={() => arrange("copy")}
                          >
                            复制步骤
                          </button>
                          <button
                            className="danger"
                            onClick={() => arrange("remove")}
                          >
                            移除步骤
                          </button>
                        </div>
                      </div>
                      <div className="ps-relations">
                        {i > 0 && (
                          <label className="ps-line">
                            <input
                              type="checkbox"
                              checked={!!step.followStepId}
                              disabled={
                                !step.followStepId &&
                                !canFollow(steps[i - 1], step)
                              }
                              onChange={(e) =>
                                change({
                                  ...step,
                                  followStepId: e.target.checked
                                    ? steps[i - 1].stepId
                                    : undefined,
                                })
                              }
                            />
                            续接上一步实例
                          </label>
                        )}
                        {i > 0 && (
                          <details>
                            <summary>
                              须先通过（{step.requires?.length ?? 0}）
                            </summary>
                            {steps.slice(0, i).map((s, n) => (
                              <label key={s.stepId} className="ps-line">
                                <input
                                  type="checkbox"
                                  checked={
                                    step.requires?.includes(s.stepId) ?? false
                                  }
                                  onChange={(e) => {
                                    const required = step.requires ?? [];
                                    change({
                                      ...step,
                                      requires: e.target.checked
                                        ? [...required, s.stepId]
                                        : required.filter(
                                            (k) => k !== s.stepId,
                                          ),
                                    });
                                  }}
                                />
                                {n + 1}. {s.collection.title}
                              </label>
                            ))}
                          </details>
                        )}
                        <button
                          className="text-button"
                          disabled={!business}
                          onClick={() => dialog("stable")}
                        >
                          <StudioIcon name="library" />
                          稳定用例库
                          {hasNew
                            ? " · 有更新"
                            : step.source
                              ? " · r" + step.source.revision
                              : ""}
                        </button>
                      </div>
                      {i > 0 && action && business && (
                        <p className="ps-help">
                          {step.followStepId
                            ? "仅接入原实例。续接要求现场可安全交接，前一步断言失败仍可继续。"
                            : action.standalone + "。"}
                          勾选「须先通过」会额外要求对应步骤通过。
                        </p>
                      )}
                    </>
                  )}
                  {step && (
                    <div className="ps-row ps-binding">
                      <div>
                        <strong>
                          {override ? "单独绑定" : "使用默认环境"}
                        </strong>
                        {target.projectPath
                          ? " · 端口 " +
                            target.port +
                            " · " +
                            target.projectPath
                          : override
                            ? " · 需重新绑定"
                            : " · 尚未配置"}
                      </div>
                      <button onClick={() => dialog("stepEnv")}>
                        <StudioIcon name="device" />
                        步骤环境
                      </button>
                    </div>
                  )}
                  {!business || !Editor ? (
                    <div className="ps-note warn">
                      <strong>
                        {step
                          ? step.collection.pluginId +
                            " / " +
                            step.collection.chainId
                          : title}
                        {" · "}
                        {entry?.problem ??
                          direct?.problem ??
                          "缺少可用的业务配置"}
                      </strong>
                      <p>
                        {errors.length
                          ? "请查看左侧「目录诊断」，核对执行器来源和版本。"
                          : "请检查执行器目录及版本。"}
                        修正后请等运行中的任务结束，再重开工作台加载执行器。
                        已有运行记录仍可查看。
                      </p>
                    </div>
                  ) : (
                    <>
                      {diff.length > 0 && (
                        <div className="ps-note warn">
                          已安装目录与步骤的固定修订不同。
                          <button onClick={() => dialog("revision")}>
                            查看修订差异
                          </button>
                        </div>
                      )}
                      {!diff.length && !!step.materialIds?.length && (
                        <div className="ps-note">
                          额外指定材料 · {step.materialIds.join("、")}
                          <button onClick={() => dialog("materials")}>
                            变更材料要求
                          </button>
                        </div>
                      )}
                      {!diff.length && (
                        <Editor
                          key={step.stepId + "." + step.collection.id}
                          step={step}
                          business={business}
                          change={change}
                        />
                      )}
                    </>
                  )}
                </>
              )}
            </div>
          </div>
          <footer className="ps-foot">
            {preview ? (
              <>
                <button onClick={clear}>
                  <StudioIcon name="back" />
                  返回调整
                </button>
                <span className="ps-spacer">
                  {!preview.canStart
                    ? "存在受阻步骤，请返回调整。"
                    : runs.watching
                      ? "等待当前轮次结束"
                      : "确认后按此计划执行"}
                </span>
                <button
                  className="primary"
                  disabled={
                    !preview.canStart || !!busy || !!runs.watching || runs.busy
                  }
                  onClick={() => void start()}
                >
                  确认并执行
                  <StudioIcon name="play" />
                </button>
              </>
            ) : (
              <>
                <span className="ps-spacer">
                  {store.saving
                    ? "正在保存草稿…"
                    : repeatOf
                      ? "关联复验 · " + repeatOf.slice(0, 8)
                      : store.hasDraft
                        ? "本机草稿已保存"
                        : "临时配置"}
                </span>
                {single && step && (
                  <button
                    disabled={!!busy || stale >= 0}
                    onClick={() => join(step, override)}
                  >
                    <StudioIcon name="plus" />
                    加入测试集合
                  </button>
                )}
                <button
                  className="primary"
                  disabled={!steps.length || !!busy || !!invalid || runs.busy}
                  onClick={() => void previewSuite()}
                >
                  预览整轮
                  <StudioIcon name="arrow" />
                </button>
              </>
            )}
          </footer>
        </div>
      </div>
      {modal === "env" && (
        <EnvironmentDialog
          value={env.draft}
          save={(v) => {
            env.setDraft(v);
            clear();
            if (!single || steps.length)
              store.setDraft({ ...draft, inputRev: draft.inputRev + 1 });
          }}
          close={close}
        />
      )}
      {modal === "stepEnv" && step && (
        <EnvironmentDialog
          stepTitle={i + 1 + ". " + step.collection.title}
          value={override ?? emptyEnvironment}
          useDefault={override ? () => bindStep() : undefined}
          save={bindStep}
          close={close}
        />
      )}
      {modal === "stable" && business && (
        <StableDialog
          step={step}
          business={business}
          library={library}
          apply={(s) => {
            change(s);
            close();
          }}
          close={close}
        />
      )}
      {modal === "save" && (
        <SaveDialog
          suite={suite}
          saved={shelf.draft}
          save={save}
          close={close}
        />
      )}
      {modal === "open" && (
        <SavedSuites
          suites={shelf.draft}
          open={(s) => open(newDraft(s))}
          close={close}
        />
      )}
      {modal === "revision" && business && (
        <Dialog
          title="核对目录修订"
          onClose={close}
          footer={
            <button
              className="primary"
              onClick={() => {
                try {
                  change(
                    updateRevision(step, business.chain, missing.size > 0),
                  );
                  close();
                } catch (e) {
                  close();
                  fail(problem(e));
                }
              }}
            >
              {missing.size ? "移除缺失项并更新" : "更新当前步骤"}
            </button>
          }
        >
          {diff.map((d) => (
            <p key={d}>{d}</p>
          ))}
          {!!step.materialIds?.length && (
            <p>
              保留额外指定材料 · {step.materialIds.join("、")}
              。若已更换用例，可在更新后单独变更材料要求。
            </p>
          )}
          {missing.size > 0 && (
            <p className="ps-note warn">
              将从本步骤的所有组中移除已下线用例{" "}
              {Array.from(missing).join("、")}
              。若留下空组合，需重新选择字段或移除该组。
            </p>
          )}
          <p>
            保留其余参数，使用当前目录的定义重新预览。其他步骤和原保存修订不会更新。
          </p>
        </Dialog>
      )}
      {modal === "materials" && (
        <Dialog
          title="解除额外材料要求？"
          onClose={close}
          footer={
            <>
              <button onClick={close}>取消</button>
              <button
                onClick={() => {
                  const next = { ...step };
                  delete next.materialIds;
                  change(next);
                  close();
                }}
              >
                解除额外要求
              </button>
            </>
          }
        >
          <p>仅当已更换场景或用例，原集合的额外要求不再适用时解除。</p>
          <p className="ps-note warn">{step.materialIds?.join("、")}</p>
          <p>
            仅修改当前草稿。本机文件保持不变，重新预览时仍会核验执行器要求的材料。
          </p>
        </Dialog>
      )}
      {modal === "copy" && (
        <Dialog
          title="核对副本位置"
          onClose={close}
          footer={
            <>
              <button onClick={close}>取消</button>
              <button className="primary" onClick={() => arrange("copy")}>
                确认复制
              </button>
            </>
          }
        >
          <p>
            副本将放在第 {copyAfter + 1} 步「{steps[copyAfter].collection.title}
            」之后，原有续接顺序不变。
          </p>
          {step.followStepId && (
            <p>
              副本将改为续接第 {copyAfter + 1}{" "}
              步的实例。原步骤的通过条件也会保留。
            </p>
          )}
        </Dialog>
      )}
      {replace && (
        <Dialog
          title="替换当前集合草稿？"
          onClose={() => setReplace(undefined)}
          footer={
            <>
              <button onClick={() => setReplace(undefined)}>取消</button>
              <button onClick={() => open(replace, true)}>替换草稿</button>
            </>
          }
        >
          <p>
            当前草稿有未另存的编辑。可取消并先保存集合。原来的运行记录不受影响。
          </p>
        </Dialog>
      )}
    </>
  );
}
