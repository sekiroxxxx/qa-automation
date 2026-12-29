import { useEffect, useState } from "react";
import type { Suite } from "@qa/automation-contracts";
import type { SuiteReport } from "../../../shared/suite";
import { Dialog } from "../../components/Dialog";
import { StudioIcon } from "../automation/StudioIcon";
import { repeatSelection, uid, type Draft, newDraft } from "./model";
import { recordedAction } from "./workspaces";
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
  const { suite } = report.plan.input;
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
    create(newDraft(copy, report.runId));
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
      </p>
      {suite.steps.map((s, i) => {
        const auto = dependencies.includes(s);
        const action = recordedAction(s);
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
  create,
  back,
}: {
  runs: Runs;
  id?: string;
  open: (id: string) => void;
  create: (d: Draft) => void;
  back: () => void;
}) {
  useEffect(() => {
    void runs.list();
  }, [runs.list, id]);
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
        {runs.listError && <p role="alert">{runs.listError}</p>}
        {!runs.rows.length && (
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
      {id ? (
        <Report key={id} id={id} runs={runs} create={create} back={back} />
      ) : (
        <div className="ps-empty">
          <StudioIcon name="history" />
          <h2>查看整轮记录</h2>
          <p>选择一次运行，核对当时的计划、实际结果和收尾情况。</p>
          <button onClick={back}>返回工作区</button>
        </div>
      )}
    </div>
  );
}

function Report({
  id,
  runs,
  create,
  back,
}: {
  id: string;
  runs: Runs;
  create: (d: Draft) => void;
  back: () => void;
}) {
  const { report, error, refresh, canRepeat, repeatBlockedReason, refused } =
    useReport(id, runs);
  const [repeat, set] = useState(false);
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
        <RepeatDialog
          report={report}
          close={() => set(false)}
          create={create}
        />
      )}
    </section>
  );
}
