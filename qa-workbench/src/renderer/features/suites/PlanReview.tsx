import { useState } from "react";
import {
  collectionMembers,
  type AutomationTask,
} from "@qa/automation-contracts";
import type {
  SuitePlan,
  SuiteStepPlan,
  SuiteReport,
} from "../../../shared/suite";
import { Dialog } from "../../components/Dialog";
import { resolveStepEnvironment } from "../../../domain/automation/suite";
import { statusLabels } from "../../components/statusLabels";
import { StudioIcon } from "../automation/StudioIcon";
import { impact, recordedAction, titleOf } from "./workspaces";
import { equalData, problem, valueText, type Step } from "./model";
type Row = SuiteReport["steps"][number];
const states = {
  waiting: "等待派发",
  dispatching: "正在核对受理",
  running: "执行中",
  finished: "已结束",
  blocked: "受阻",
  skipped: "已跳过",
  unknown: "待核对",
  "not-run": "未派发",
};
const restoration = {
  restored: "已恢复",
  unchanged: "未改变",
  retained: "保留配置",
  unknown: "恢复待核对",
};
export const label = (s: string) => statusLabels[s] ?? s;
export function Badge({ status, text }: { status: string; text?: string }) {
  return (
    <span className="ps-badge" data-status={status}>
      {text ?? label(status)}
    </span>
  );
}
export function StepStatus({ row }: { row: Row }) {
  return (
    <Badge
      status={row.originalOutcome ?? row.state}
      text={
        row.originalOutcome
          ? "原判" + label(row.originalOutcome)
          : states[row.state]
      }
    />
  );
}
function facts(p: SuiteStepPlan) {
  return {
    version: p.pluginVersion,
    source: p.source,
    materials: p.preview.materials,
    submissions: p.preview.plannedSubmissions,
    checks: p.preview.expectedItems?.map((i) => ({
      title: i.title,
      platform: i.platformId,
      verification: i.verification,
    })),
  };
}
function origin(step: Step) {
  return step.source
    ? step.source.familyId + " · r" + step.source.revision
    : "无";
}

function targetText(env: SuitePlan["input"]["environment"]) {
  return [
    env.executable,
    env.projectPath,
    "端口 " + env.port,
    env.version ? "预期 PinK " + env.version : "不限版本",
    env.materialsPath && "构建材料清单 " + env.materialsPath,
  ]
    .filter(Boolean)
    .join(" · ");
}

function Comparison({ plan, base }: { plan: SuitePlan; base: SuitePlan }) {
  const changes: string[] = [];
  const previous = base.input.suite.steps;
  const steps = plan.input.suite.steps;
  const positions = steps
    .map((s) => previous.findIndex((p) => p.stepId === s.stepId) + 1)
    .filter((n) => n > 0);
  if (positions.some((n, i) => i > 0 && n < positions[i - 1]))
    changes.push("执行顺序已调整，原步骤的新顺序为 " + positions.join(" → "));
  for (const [i, s] of steps.entries()) {
    const j = previous.findIndex((v) => v.stepId === s.stepId);
    if (j === -1) {
      changes.push("新增步骤 · " + s.collection.title);
      continue;
    }
    const old = previous[j],
      a = facts(base.steps[j]),
      b = facts(plan.steps[i]);
    const before = resolveStepEnvironment(base.input, s.stepId);
    const now = resolveStepEnvironment(plan.input, s.stepId);
    const required = (step: Step) => [...new Set(step.materialIds)].sort();
    const differences = [
      !equalData(before, now) &&
        "本机绑定变化（原绑定 " +
          targetText(before) +
          " → " +
          targetText(now) +
          "）",
      !equalData(old.source, s.source) &&
        "稳定用例来源 " + origin(old) + " → " + origin(s),
      !equalData(required(old), required(s)) &&
        "额外材料要求 " +
          (old.materialIds?.join("、") || "无") +
          " → " +
          (s.materialIds?.join("、") || "无"),
      old.followStepId !== s.followStepId &&
        (s.followStepId ? "改为续接前一步" : "不再续接原实例"),
      !equalData(old.requires, s.requires) && "通过条件",
      !equalData(old.collection, s.collection) && "用例或参数",
      !equalData(old.options, s.options) && "执行方式或平台",
      !equalData(a.materials, b.materials) && "材料",
      (!equalData(a.source, b.source) || a.version !== b.version) &&
        "执行器来源",
      !equalData(a.checks, b.checks) && "检查或预期",
      a.submissions !== b.submissions &&
        "提交 " + a.submissions + " → " + b.submissions + " 次",
    ].filter(Boolean);
    if (differences.length)
      changes.push(
        "第 " +
          (i + 1) +
          " 步 " +
          s.collection.title +
          " · " +
          differences.join("、"),
      );
  }
  for (const [i, old] of previous.entries())
    if (!steps.some((s) => s.stepId === old.stepId))
      changes.push("未选入 · 原第 " + (i + 1) + " 步 " + old.collection.title);
  return (
    <div className="ps-note warn">
      <strong>关联复验 · {base.input.requestId.slice(0, 8)}</strong>
      　将重新执行本次列出的 {steps.length} 步。
      {changes.map((s, i) => (
        <p key={i}>{s}</p>
      ))}
    </div>
  );
}
function Evidence({
  row,
  showDiagnostics,
}: {
  row: Row;
  showDiagnostics: boolean;
}) {
  const [content, setContent] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function access(id?: string) {
    if (!row.taskRef || busy) return;
    setBusy(true);
    setError("");
    try {
      if (id) setContent(await window.qa.readArtifact(row.taskRef, id));
      else await window.qa.openTaskDirectory(row.taskRef);
    } catch (e) {
      setError(problem(e));
    } finally {
      setBusy(false);
    }
  }
  const handoff = row.handoff;
  const actual = handoff?.instance;
  return (
    <div className="ps-evidence">
      <div className="ps-row">
        <h4>现场与证据</h4>
        {row.taskRef && (
          <button disabled={busy} onClick={() => void access()}>
            <StudioIcon name="materials" />
            打开任务目录
          </button>
        )}
      </div>
      {handoff && (
        <p>
          现场 {restoration[handoff.restoration]}　·　
          {handoff.released ? "已释放" : "未确认释放"}　·　
          {handoff.pending ? "操作未决" : "无未决操作"}　{handoff.reason}
        </p>
      )}
      {actual && (
        <p>
          实际实例　PID {actual.pid} · 窗口 {actual.windowId} · 端口{" "}
          {actual.port} · 启动于 {actual.startedAt}
          <br />
          {actual.executable}　{actual.projectPath}
        </p>
      )}
      {row.continuation && <p>续接自任务 {row.continuation.fromTaskId}</p>}
      {row.taskRef && <p>任务号　{row.taskRef.taskId}</p>}
      {showDiagnostics &&
      (row.reason || row.issues.length || !!row.task?.errors.length) ? (
        <details className="ps-meta">
          <summary>宿主诊断与执行项编号</summary>
          {row.reason && <p>{row.reason}</p>}
          {[...row.issues, ...(row.task?.errors ?? [])]
            .filter((issue) => !row.reason?.includes(issue))
            .map((issue, i) => (
              <p key={i}>{issue}</p>
            ))}
        </details>
      ) : (
        row.issues.map((issue, i) => (
          <p className="error-text" key={i}>
            {issue}
          </p>
        ))
      )}
      {row.artifacts?.map((a) => (
        <div className="ps-asset" key={a.id}>
          <div>
            <strong>{a.title}</strong> {a.required && <small>必需</small>}
            <small>{a.error ?? a.path}</small>
          </div>
          {a.path && !a.error && (
            <button disabled={busy} onClick={() => void access(a.id)}>
              查看原文
            </button>
          )}
        </div>
      ))}
      {error && <p role="alert">{error}</p>}
      {content && (
        <Dialog title="原始证据 · 只读" wide onClose={() => setContent("")}>
          <pre>{content}</pre>
        </Dialog>
      )}
    </div>
  );
}
function NativeTasks({
  tasks,
}: {
  tasks?: AutomationTask["items"][number]["nativeTasks"];
}) {
  return (
    <>
      {tasks?.map((t) => (
        <p key={t.id}>
          原生任务 {t.id} · {t.platformId} · {t.state}{" "}
          {t.progress !== undefined && Math.round(100 * t.progress) + "%"}
        </p>
      ))}
    </>
  );
}
function Overview({ plan, report }: { plan: SuitePlan; report?: SuiteReport }) {
  return (
    <div className="ps-overview" aria-label="逐步摘要">
      {plan.steps.map(({ preview }, index) => {
        const s = plan.input.suite.steps[index];
        const target = resolveStepEnvironment(plan.input, s.stepId);
        const row = report?.steps[index];
        const action = recordedAction(s);
        const Summary =
          report?.finishedAt && row
            ? action?.summary?.(plan.steps[index], row)
            : undefined;
        const failure = row?.task?.items
          .flatMap((it) => it.checks)
          .find((c) => c.status === "failed");
        const checks = (preview.expectedItems ?? []).reduce(
          (n, it) => n + (it.verification?.checks.length ?? 0),
          0,
        );
        const gap = [
          ...new Set(
            preview.expectedItems?.flatMap(
              (it) => it.verification?.uncovered ?? [],
            ),
          ),
        ];
        return (
          <button
            key={s.stepId}
            onClick={(e) => {
              const target = e.currentTarget
                .closest(".ps-plan")
                ?.querySelectorAll<HTMLElement>(".ps-plan-step")[index];
              target?.scrollIntoView({ block: "start" });
              target?.focus({ preventScroll: true });
            }}
          >
            <b className="ps-num">{index + 1}</b>
            <span>
              <strong>{s.collection.title}</strong>
              {plan.input.stepEnvironments && (
                <small>
                  计划工程　{target.projectPath} · 端口 {target.port}
                </small>
              )}
              {!action && (
                <small className="error-text">
                  缺少匹配的业务适配，仅显示原记录 · {s.collection.pluginId} /{" "}
                  {s.collection.chainId}
                </small>
              )}
              {Summary && row && <Summary plan={plan.steps[index]} row={row} />}
              {failure ? (
                <small className="error-text">
                  {failure.title} · 预期 {valueText(failure.expected)}，实际{" "}
                  {valueText(failure.actual)}
                </small>
              ) : (
                !Summary && (
                  <small>
                    {report
                      ? row?.reason || row?.task?.phase.label || "查看进度"
                      : action
                        ? impact(action, s)
                        : "当前业务不可用"}
                  </small>
                )
              )}
              {!!gap.length && (
                <small className="ps-uncovered">
                  未覆盖 · {gap.join("、")}
                </small>
              )}
              {!Summary && row && row.issues.length > 0 && (
                <small className="error-text">当前证据不完整</small>
              )}
            </span>
            <span>
              {row ? (
                <StepStatus row={row} />
              ) : preview.canStart ? (
                <b>
                  {checks} 项检查 · 提交 {preview.plannedSubmissions} 次
                </b>
              ) : (
                <Badge status="blocked" />
              )}
              {row && row.state !== "not-run" && (
                <>
                  <small>
                    {row.handoff
                      ? restoration[row.handoff.restoration] +
                        " · " +
                        (row.handoff.released ? "已释放" : "释放待核对")
                      : "现场待核对"}
                  </small>
                  <small>
                    {row.handoff &&
                      (row.handoff.pending ? "操作未决 · " : "无未决操作 · ")}
                    {Summary && "归档"}
                    {row.verified ? (
                      "证据已核对"
                    ) : row.issues.length ? (
                      <span className="error-text">证据不完整</span>
                    ) : (
                      "证据待核对"
                    )}
                  </small>
                </>
              )}
            </span>
            <StudioIcon name="next" />
          </button>
        );
      })}
    </div>
  );
}

function Checks({
  p,
  row,
  unit,
}: {
  p: SuiteStepPlan;
  row?: Row;
  unit?: string;
}) {
  const { preview, request } = p;
  const results = row?.task?.items ?? [];
  const scope = preview.expectedItems ?? [];
  const uncovered = [
    ...new Set(scope.flatMap((i) => i.verification?.uncovered ?? [])),
  ];
  const members = collectionMembers(request.collection);
  return (
    <>
      {preview.diagnostics?.map((d, i) => (
        <p className="ps-note warn" key={i}>
          {d.reason}
        </p>
      ))}
      {preview.items
        .filter((it) => it.status !== "ready")
        .map((it) => (
          <p key={it.id} className="ps-note warn">
            {it.title} · {label(it.status)} {it.reason}
          </p>
        ))}
      {uncovered.length > 0 && (
        <p className="ps-uncovered">未覆盖　{uncovered.join("、")}</p>
      )}
      {request.collection.groups?.map((group) => {
        const result = row?.task?.groups?.find(
          (g) => g.groupId === group.groupId,
        );
        const plan = preview.groups?.find((g) => g.groupId === group.groupId);
        return (
          <div key={group.groupId} className="ps-note">
            <b>{group.title}</b>　{group.members.length} 个{unit ?? "执行项"}
            {plan &&
              " · 计划提交 " + (plan.plannedSubmissions ?? "待定") + " 次"}{" "}
            {plan?.reason} {result && label(result.status)} {result?.reason}
            <NativeTasks tasks={result?.nativeTasks} />
          </div>
        );
      })}
      {scope.map((item) => {
        const result = results.find((r) => r.id === item.id);
        const member = members.find((m) => m.instanceId === item.instanceId);
        const group = request.collection.groups?.find(
          (g) => g.groupId === item.groupId,
        );
        const verification = item.verification;
        return (
          <div key={item.id} className="ps-checks">
            <div className="ps-row">
              <strong>
                {group && group.title + " / "}
                {item.title || item.id}
                {member &&
                  Object.hasOwn(member.parameters, "value") &&
                  "　= " + valueText(member.parameters.value)}
              </strong>
              {result ? (
                <Badge status={result.status} />
              ) : (
                <small>{verification?.checks.length} 项检查</small>
              )}
            </div>
            {result?.reason && <p>{result.reason}</p>}
            <NativeTasks tasks={result?.nativeTasks} />
            <table>
              <thead>
                <tr>
                  <th>检查项</th>
                  <th>预期</th>
                  {row && (
                    <>
                      <th>实际</th>
                      <th>结论</th>
                    </>
                  )}
                </tr>
              </thead>
              <tbody>
                {verification?.checks.map((c) => {
                  const actual = result?.checks.find((r) => r.id === c.id);
                  return (
                    <tr
                      key={c.id}
                      data-attention={actual?.status === "failed" || undefined}
                    >
                      <td>
                        {c.title}
                        {!c.required && "（补充）"}
                      </td>
                      <td>{valueText(c.expected)}</td>
                      {row && (
                        <>
                          <td>
                            {actual?.actual === undefined
                              ? "—"
                              : valueText(actual.actual)}
                          </td>
                          <td>
                            {actual ? (
                              row?.state === "running" &&
                              actual.status === "skipped" &&
                              result?.status === "pending" ? (
                                "等待回报"
                              ) : (
                                <Badge status={actual.status} />
                              )
                            ) : result ? (
                              "未上报"
                            ) : (
                              states[row.state]
                            )}
                            {actual?.reason && <small>{actual.reason}</small>}
                          </td>
                        </>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {result?.checks
              .filter((c) => !verification?.checks.some((v) => v.id === c.id))
              .map((c) => (
                <p key={c.id}>
                  {c.title} · {label(c.status)} · {valueText(c.actual)}{" "}
                  {c.reason}
                </p>
              ))}
            {result?.evidence.map((v, i) => (
              <small key={i}>
                {v.title}　{v.error ?? v.path}
              </small>
            ))}
          </div>
        );
      })}
      {results
        .filter((r) => !scope.some((i) => i.id === r.id))
        .map((r) => (
          <p key={r.id}>
            {r.title} · {label(r.status)} {r.reason}
          </p>
        ))}
    </>
  );
}
export function PlanReview({
  plan,
  report,
  base,
}: {
  plan: SuitePlan;
  report?: SuiteReport;
  base?: SuitePlan;
}) {
  const { suite, repeatOf } = plan.input;
  const counts = plan.steps.map((s) => s.preview.plannedSubmissions);
  const submissions = counts.some((n) => n == null)
    ? "待核对"
    : counts.reduce<number>((a, n) => a + (n ?? 0), 0) + " 次";
  return (
    <div className="ps-plan">
      <div className="ps-row">
        <h2>{suite.title}</h2>
        {report ? (
          <Badge status={report.outcome} />
        ) : (
          <Badge
            status={plan.canStart ? "passed" : "blocked"}
            text={plan.canStart ? "可执行" : "暂不能执行"}
          />
        )}
      </div>
      <p>
        集合修订 {suite.revision}　·　{suite.steps.length} 个步骤　·　
        {report ? "计划提交" : "预计提交"} {submissions}
      </p>
      {report && (
        <>
          <p>
            运行号　{report.runId}　·　
            {new Date(report.startedAt).toLocaleString()}
          </p>
          {report.stopRequested && (
            <p className="ps-note warn">
              {report.finishedAt
                ? "已停止后续派发"
                : "已请求停止，等待原任务回执和安全收尾。"}
            </p>
          )}
          {!report.finishedAt && report.outcome !== "running" && (
            <p className="ps-note warn">
              本轮没有可核实的整轮终报。只查询原记录，不会重发或自动续跑。
            </p>
          )}
          {report.error && <p role="alert">{report.error}</p>}
        </>
      )}
      {repeatOf && <p>复验来源　{repeatOf}</p>}
      <Overview plan={plan} report={report} />
      {base && <Comparison base={base} plan={plan} />}
      {plan.steps.map((p, i) => {
        const selected = suite.steps[i];
        const env = resolveStepEnvironment(plan.input, selected.stepId);
        const row = report?.steps[i];
        const action = recordedAction(selected);
        const Parameters = action?.Parameters;
        const specialized = !!(
          report?.finishedAt &&
          row &&
          action?.summary?.(p, row)
        );
        const notDispatched =
          !!report?.finishedAt &&
          row?.state === "not-run" &&
          !row.taskRef &&
          !row.task &&
          !row.originalOutcome &&
          !row.handoff &&
          !row.issues.length;
        const originalPlan = specialized || notDispatched || !action;
        const { preview, request } = p;
        return (
          <section key={selected.stepId} className="ps-plan-step" tabIndex={-1}>
            <div className="ps-row">
              <h3>
                <span className="ps-num">{i + 1}</span>
                {selected.collection.title}
              </h3>
              {row ? (
                <StepStatus row={row} />
              ) : (
                <b>提交 {preview.plannedSubmissions ?? "待定"} 次</b>
              )}
            </div>
            <div className="ps-target">
              <strong>{report ? "计划绑定" : "实际绑定"}</strong>
              {"　"}端口 {env.port} ·{" "}
              {env.version ? "预期 PinK " + env.version : "不限版本"}
              {!!selected.materialIds?.length && (
                <p>额外材料要求　{selected.materialIds.join("、")}</p>
              )}
              <p>
                程序　{env.executable}
                <br />
                工程　{env.projectPath}
                {env.materialsPath && (
                  <>
                    <br />
                    构建材料清单　{env.materialsPath}
                  </>
                )}
              </p>
            </div>
            <p>
              {originalPlan && "原计划　"}
              {action
                ? titleOf(action) + " · " + impact(action, selected)
                : selected.collection.pluginId +
                  " / " +
                  selected.collection.chainId +
                  " · 当前工作台缺少匹配的业务适配，无法重新配置。"}
            </p>
            {!!selected.requires?.length && (
              <p>
                须先通过　
                {selected.requires
                  .map(
                    (id) =>
                      suite.steps.find((s) => s.stepId === id)?.collection
                        .title,
                  )
                  .join("、")}
              </p>
            )}
            {selected.source && (
              <p>
                稳定用例来源　{selected.source.familyId} · 修订{" "}
                {selected.source.revision}
              </p>
            )}
            {Parameters && (
              <Parameters
                step={selected}
                definitions={request.definitions ?? []}
              />
            )}
            {!originalPlan && preview.reason && (
              <p className={preview.canStart ? "ps-help" : "error-text"}>
                {preview.reason}
              </p>
            )}
            {row && (
              <>
                <div className="ps-verdict">
                  <span>
                    {notDispatched ? "派发状态" : "任务原判"}{" "}
                    <b>
                      {row.originalOutcome
                        ? label(row.originalOutcome)
                        : states[row.state]}
                    </b>
                  </span>
                  <span>
                    现场{" "}
                    <b>
                      {notDispatched
                        ? "不适用"
                        : row.handoff
                          ? restoration[row.handoff.restoration]
                          : "待核对"}
                    </b>
                  </span>
                  <span>
                    {specialized ? "归档证据" : "证据"}{" "}
                    <b className={row.issues.length ? "error-text" : ""}>
                      {notDispatched
                        ? "不适用"
                        : row.verified
                          ? "已核对"
                          : row.issues.length
                            ? "核对不完整"
                            : "待核对"}
                    </b>
                  </span>
                </div>
                {!row.verified && row.issues.length > 0 && (
                  <p role="alert">当前证据不完整，请核对原始文件。原判保留。</p>
                )}
                {!specialized && row.reason && (
                  <p className="ps-note warn">{row.reason}</p>
                )}
                {!specialized && row.task && <p>{row.task.phase.label}</p>}
                {!specialized &&
                  row.task?.errors.map((x, n) => (
                    <p className="error-text" key={n}>
                      {x}
                    </p>
                  ))}
              </>
            )}
            <Checks p={p} row={row} unit={action?.unit} />
            {row && !notDispatched && (
              <Evidence row={row} showDiagnostics={specialized} />
            )}
            <details className="ps-meta">
              <summary>
                {notDispatched && "原计划预览、"}修订、材料与执行器来源
              </summary>
              {originalPlan && preview.reason && (
                <p>预览说明　{preview.reason}</p>
              )}
              <p>
                步骤 {selected.stepId} · 链路 {selected.collection.chainId} /{" "}
                {selected.collection.revision}
              </p>
              {collectionMembers(selected.collection).map((m) => (
                <p key={m.instanceId}>
                  {m.caseId} · 修订 {m.caseRevision} · 实例 {m.instanceId}
                </p>
              ))}
              {preview.materials?.map((m) => (
                <p key={m.id}>
                  {m.id}　{m.sha256}
                </p>
              ))}
              <p>
                {p.source.bundled ? "随包" : "外置"}　{preview.pluginId} ·{" "}
                {p.pluginVersion}
              </p>
              <p>
                {p.source.entry} · {p.source.codeDigest}
              </p>
              <p>
                请求 {preview.requestId} · 预览 {preview.id}
              </p>
            </details>
          </section>
        );
      })}
    </div>
  );
}
