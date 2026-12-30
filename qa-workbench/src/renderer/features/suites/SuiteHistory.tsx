import { useEffect, useState } from "react";
import type { Suite } from "@qa/automation-contracts";
import type { SuiteReport } from "../../../shared/suite";
import { Dialog } from "../../components/Dialog";
import { readStoredDraft } from "../../draftStore";
import { StudioIcon } from "../automation/StudioIcon";
import {
  draftSchema,
  emptyEnvironment,
  newDraft,
  overrideFor,
  repeatSelection,
  storageKey,
  uid,
  withOverride,
  type Draft,
} from "./model";
import { recordedAction, workspaces } from "./workspaces";
import { useReport, type Runs } from "./useSuiteRuns";
import { PlanReview, StepStatus } from "./PlanReview";

function RepeatDialog({
  report,
  close,
  create,
}: {
  report: SuiteReport;
  close: () => void;
  create: (draft: Draft) => void;
}) {
  const [chosen, set] = useState<string[]>([]);
  const [allow, setAllow] = useState(false);
  const { suite, draftId, stepEnvironments } = report.plan.input;
  // Only the original local draft can supply current overrides. A historical
  // binding marks the need to rebind when the local value is unavailable.
  const [local] = useState(() =>
    ["suite", "repeat", ...workspaces.map((w) => w.id)]
      .map(
        (scope) =>
          draftSchema.safeParse(readStoredDraft(storageKey(scope))).data,
      )
      .find((candidate) => candidate?.draftId === draftId),
  );
  function localEnvironment(id: string) {
    return (
      (local && overrideFor(local, id)) ??
      (stepEnvironments && Object.hasOwn(stepEnvironments, id)
        ? emptyEnvironment
        : undefined)
    );
  }
  const { steps, detached, dependencies } = repeatSelection(suite, chosen);
  const unavailable = steps.some((step) => !recordedAction(step));
  const uncertain = dependencies.length > 0 || detached.length > 0;
  function repeat() {
    const copy: Suite = {
      ...suite,
      id: uid(),
      revision: 1,
      title: suite.title + " · 复验",
      steps,
    };
    let draft = newDraft(copy, report.runId);
    for (const { stepId } of steps) {
      const env = localEnvironment(stepId);
      if (env) draft = withOverride(draft, stepId, env);
    }
    create(draft);
  }
  return (
    <Dialog
      title="创建复验"
      onClose={close}
      footer={
        <>
          <button onClick={close}>取消</button>
          <button
            className="primary"
            disabled={!chosen.length || unavailable || (uncertain && !allow)}
            onClick={repeat}
          >
            生成复验草稿（{steps.length} 步）
          </button>
        </>
      }
    >
      <p className="ps-help">
        勾选需要重测的步骤。将沿用原计划配置，使用当前本机环境，重新预览后才能执行。
        {stepEnvironments &&
          "原来单独绑定的步骤只读取本机原草稿，找不到时请重新绑定。"}
      </p>
      {suite.steps.map((s, i) => {
        const auto = dependencies.includes(s);
        const action = recordedAction(s);
        const binding = localEnvironment(s.stepId);
        return (
          <label key={s.stepId} className="ps-choice">
            <input
              type="checkbox"
              disabled={auto || !action}
              checked={auto || chosen.includes(s.stepId)}
              onChange={(e) => {
                setAllow(false);
                set(
                  e.target.checked
                    ? [...chosen, s.stepId]
                    : chosen.filter((x) => x !== s.stepId),
                );
              }}
            />
            <span>
              {i + 1}. {s.collection.title}
              {auto && "（必要依赖）"}
              {!action && "（缺少匹配的业务适配，无法复验）"}
              <small className="ps-meta">
                <br />
                {binding
                  ? binding.projectPath
                    ? "本机步骤环境 · " +
                      binding.projectPath +
                      " · 端口 " +
                      binding.port
                    : "需重新绑定"
                  : "使用本机默认环境"}
              </small>
            </span>
            <StepStatus row={report.steps[i]} />
          </label>
        );
      })}
      {unavailable ? (
        <p role="alert">所选步骤的必要依赖不可用，请核对原执行器与链路。</p>
      ) : (
        uncertain && (
          <div className="ps-note warn">
            {dependencies.map((s) => (
              <p key={s.stepId}>
                必须重跑「{s.collection.title}」，因后续步骤要求它通过。
              </p>
            ))}
            {detached.map((s) => (
              <p key={s.stepId}>
                未选续接来源。「{s.collection.title}」将
                {recordedAction(s)?.detached(s)}
                。如需续接，请同时勾选来源步骤。
              </p>
            ))}
            <label className="ps-line">
              <input
                type="checkbox"
                checked={allow}
                onChange={(e) => setAllow(e.target.checked)}
              />
              已核对上述复验范围和现场变化
            </label>
          </div>
        )
      )}
    </Dialog>
  );
}

export function SuiteHistory({
  runs,
  id,
  open,
  hasRepeat,
  create,
  back,
}: {
  runs: Runs;
  id?: string;
  open: (id: string) => void;
  hasRepeat: boolean;
  create: (d: Draft) => void;
  back: () => void;
}) {
  useEffect(() => {
    void runs.list();
  }, [runs.list, id]);
  // A recently observed run can have a host diagnostic before (or without)
  // a readable file. Never carry a listed report's dialogs into that lookup.
  const listed = runs.rows.some((row) => row.runId === id);
  const direct =
    !!id &&
    (id === runs.watching ||
      id === runs.refusal?.id ||
      id === runs.last?.runId);
  const hasIssues = runs.issues.length > 0;
  return (
    <div className="ps-layout">
      <aside className="ps-sidebar">
        <div className="ps-row">
          <h2>PinK 运行记录</h2>
          <button
            className="icon-button"
            aria-label="刷新记录"
            onClick={() => void runs.list()}
          >
            <StudioIcon name="refresh" />
          </button>
        </div>
        {runs.listError && (
          <p role="alert">
            读取运行记录失败。{runs.listError}
            {(runs.rows.length > 0 || hasIssues) && (
              <>
                <br />
                下方保留上次读取的结果。
              </>
            )}
          </p>
        )}
        {hasIssues && (
          <section
            className="ps-note warn ps-history-issues"
            aria-label="异常记录"
          >
            <strong role="status">{runs.issues.length} 份记录无法读取</strong>
            <p>
              原件未改动。不能据此判断任务状态、停止任务或创建复验。请核对原请求，勿重复提交。
            </p>
            数据目录 → <bdi>plugins/.suite-runs/</bdi>
            <ul tabIndex={0} aria-label="文件名和原因">
              {runs.issues.map(({ fileName, reason }) => (
                <li key={fileName}>
                  <bdi>{fileName}</bdi>
                  <div>{reason}</div>
                </li>
              ))}
            </ul>
          </section>
        )}
        {!runs.rows.length &&
          !hasIssues &&
          !runs.listError &&
          !runs.watching &&
          !direct && (
            <p className="ps-help">
              {runs.loading ? "读取记录中…" : "暂无运行记录"}
            </p>
          )}
        {runs.rows.map((r) => (
          <button
            key={r.runId}
            className="ps-item"
            aria-current={r.runId === id ? "page" : undefined}
            onClick={() => open(r.runId)}
          >
            <span>
              <strong>{r.title}</strong>
              <small>{new Date(r.startedAt).toLocaleString()}</small>
              <small>
                {r.runId.slice(0, 8)} ·{" "}
                {r.finishedAt
                  ? r.stopRequested
                    ? "已结束 · 曾请求停止"
                    : "已结束"
                  : r.stopRequested
                    ? "停止待核对"
                    : "查看进度"}
              </small>
            </span>
            <StudioIcon name="next" />
          </button>
        ))}
      </aside>
      {id && (listed || direct) ? (
        <Report
          key={listed ? id + "-" + runs.listRecovery : "direct-" + id}
          id={id}
          listed={listed}
          runs={runs}
          hasRepeat={hasRepeat}
          create={create}
          back={back}
        />
      ) : (
        <div className="ps-empty">
          <StudioIcon name="history" />
          {runs.listError ? (
            <>
              <h2>无法读取运行记录</h2>
              <p>请检查数据目录和读取权限，再刷新记录。</p>
            </>
          ) : hasIssues ? (
            <>
              <h2>
                {runs.rows.length ? "所选记录当前不可用" : "没有可回看的记录"}
              </h2>
              <p>
                请按文件名核对原件。
                {runs.rows.length > 0 && "仍可查看其他运行记录。"}
              </p>
            </>
          ) : (
            <>
              <h2>查看整轮记录</h2>
              <p>选择一次运行，核对当时的计划、实际结果和收尾情况。</p>
            </>
          )}
          <button onClick={back}>返回工作区</button>
        </div>
      )}
    </div>
  );
}

function Report({
  id,
  listed,
  runs,
  hasRepeat,
  create,
  back,
}: {
  id: string;
  listed: boolean;
  runs: Runs;
  hasRepeat: boolean;
  create: (d: Draft) => void;
  back: () => void;
}) {
  const { report, error, refresh, canRepeat, repeatBlockedReason, refused } =
    useReport(id, runs, listed);
  const [repeat, set] = useState(false);
  // Both confirmations belong to this report and expire with it.
  const [replacement, setReplacement] = useState<Draft>();
  return (
    <section className="ps-pane">
      <div className="ps-scroll">
        <div className="ps-content">
          {error && <p role="alert">{error}</p>}
          {report ? (
            <PlanReview plan={report.plan} report={report} />
          ) : (
            <p role="status">
              {refused
                ? "请返回工作区调整后重新预览"
                : error
                  ? "请按原运行号核对"
                  : "正在核对原任务…"}{" "}
              {id}
            </p>
          )}
        </div>
      </div>
      <footer className="ps-foot">
        <button onClick={back}>
          <StudioIcon name="back" />
          返回编辑
        </button>
        <span className="ps-spacer">
          {repeatBlockedReason && "只读 · " + repeatBlockedReason}
        </span>
        <button onClick={refresh}>
          <StudioIcon name="refresh" />
          重新核对
        </button>
        {canRepeat && (
          <button className="primary" onClick={() => set(true)}>
            创建复验
          </button>
        )}
      </footer>
      {report && canRepeat && repeat && (
        <>
          <RepeatDialog
            report={report}
            close={() => set(false)}
            create={hasRepeat ? setReplacement : create}
          />
          {replacement && (
            <Dialog
              title="替换已有的复验草稿？"
              onClose={() => setReplacement(undefined)}
              footer={
                <>
                  <button onClick={() => setReplacement(undefined)}>
                    取消
                  </button>
                  <button
                    onClick={() => {
                      setReplacement(undefined);
                      create(replacement);
                    }}
                  >
                    替换复验草稿
                  </button>
                </>
              }
            >
              <p>只替换上次的复验草稿。主集合、已保存修订与原报告均保留。</p>
            </Dialog>
          )}
        </>
      )}
    </section>
  );
}
