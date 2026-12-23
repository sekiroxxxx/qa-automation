import type {
  CaseDefinition,
  Collection,
  ExecutionGroup,
  TaskPreview,
  Verification,
} from "@qa/automation-contracts";
import {
  buildVersionRows,
  versionLabel,
  versionTitle,
  versionValue,
  type VersionPreview,
} from "./BuildVersionTargets";
import { memberValues } from "./CollectionSnapshot";
import {
  asGroups,
  type BuildTarget,
  type BuildOrigins,
} from "./buildStudioModel";
import { StudioIcon } from "./StudioIcon";
import { statusLabels } from "./presentation";
import { displayValue } from "../structured/contract";

export function VerificationPlan({ plan }: { plan: Verification }) {
  return (
    <details className="plan-checks">
      <summary>
        核验 {plan.checks.length} 项
        {!!plan.uncovered?.length && " · 有未覆盖项"}
      </summary>
      {plan.checks.map((check) => (
        <p key={check.id}>
          {check.required ? "必需" : "补充"} · {check.title}
          {check.expected !== undefined && " · 预期 " + displayValue(check.expected)}
        </p>
      ))}
      {plan.uncovered?.map((line) => <p key={line}>未覆盖 · {line}</p>)}
    </details>
  );
}

export type PlanPosition = {
  expanded: string[];
  select: (id: string, expanded: string[]) => void;
};
export function PlanHeading({
  title,
  back,
  summary,
}: {
  title: string;
  back: () => void;
  summary: string;
}) {
  return (
    <>
      <div className="plan-heading">
        <button className="text-button" onClick={back}>
          <StudioIcon name="back" />
          返回编辑
        </button>
        <h2>测试计划</h2>
        <p>{summary}　·　按下列顺序依次执行</p>
        <small>{title}</small>
      </div>
    </>
  );
}

function GroupTable({
  groups,
  defs,
  plan,
  adjust,
  origins,
  updated,
}: {
  groups: ExecutionGroup[];
  defs: CaseDefinition[];
  plan: TaskPreview;
  adjust: (
    group: ExecutionGroup,
    fieldId?: string,
    instanceId?: string,
  ) => void;
  origins?: BuildOrigins;
  updated?: string;
}) {
  return (
    <table className="creator-table plan-table">
      <thead>
        <tr>
          <th>平台 / 组合</th>
          <th>执行配置</th>
          <th>配置状态</th>
          <th>操作</th>
        </tr>
      </thead>
      <tbody>
        {groups.map((g) => {
          const verdict = plan.groups?.find(
            (row) =>
              row.groupId === g.groupId && row.targetItemId === g.targetItemId,
          );
          const items = plan.items.filter(
            (i) => i.groupId === g.groupId && i.targetItemId === g.targetItemId,
          );
          const issues =
            plan.diagnostics?.filter(
              (d) =>
                d.status === "blocked" &&
                (!d.targetItemId || g.targetItemId === d.targetItemId) &&
                (d.groupId === g.groupId ||
                  (!d.groupId &&
                    g.members.some((m) => m.instanceId === d.instanceId))),
            ) ?? [];
          const blocked =
            issues.length > 0 ||
            verdict?.status === "blocked" ||
            items.some((i) => i.status === "blocked");
          const members = g.members.map((m) => ({
            m,
            d: defs.find(
              (d) =>
                d.id === m.caseId &&
                (!m.caseRevision || d.revision === m.caseRevision),
            ),
          }));
          return (
            <tr
              key={g.groupId}
              data-review-group={g.groupId}
              data-updated={updated === g.groupId}
              tabIndex={-1}
              aria-label={g.title + " · 组合预览"}
            >
              <td>
                <strong>{members[0]?.d?.title ?? g.scopeId}</strong>
                <small>{g.title}</small>
                {updated === g.groupId && (
                  <small role="status">已更新预览</small>
                )}
              </td>
              <td>
                {members.map(({ m, d }, index) => (
                  <div key={m.instanceId}>
                    {members.length > 1 && <strong>成员 {index + 1} · </strong>}
                    {m.parameters.useCurrentConfiguration === true ? (
                      "沿用目标工程配置"
                    ) : (
                      <>指定字段 · {memberValues(d, m.parameters)}</>
                    )}
                    {origins?.[m.instanceId] && (
                      <small>来源 · {origins[m.instanceId].label}</small>
                    )}
                  </div>
                ))}
              </td>
              <td>
                {issues.map((issue, i) => (
                  <p className="error-text" key={i}>
                    {issue.reason}
                  </p>
                ))}
                {!blocked && (!verdict || verdict.status === "ready") && (
                  <span
                    className={
                      verdict?.status === "ready" || plan.canStart
                        ? "review-state"
                        : "hint"
                    }
                  >
                    {verdict?.status === "ready" || plan.canStart
                      ? "可执行"
                      : "待执行器核验"}
                  </span>
                )}
                {verdict && verdict.status !== "ready" && (
                  <strong className="error-text">
                    {statusLabels[verdict.status] ?? verdict.status}
                  </strong>
                )}
                {verdict?.reason && (
                  <p className={blocked ? "error-text" : "hint"}>
                    {verdict.reason}
                  </p>
                )}
                {verdict?.verification && (
                  <VerificationPlan plan={verdict.verification} />
                )}
                {!!items.length &&
                  (items.length > 1 ||
                    items.some((i) => i.reason || i.status !== "ready")) && (
                    <details open={blocked} className="plan-checks">
                      <summary>
                        逐项配置状态（{items.length}）
                        {verdict &&
                          " · 计划提交 " +
                            (verdict.plannedSubmissions ?? "待确认") +
                            " 次"}
                      </summary>
                      {items.map((item) => (
                        <p
                          key={item.id}
                          className={
                            item.status === "blocked" ? "error-text" : "hint"
                          }
                        >
                          {item.title} ·{" "}
                          {item.status === "ready"
                            ? "就绪"
                            : statusLabels[item.status]}{" "}
                          {item.reason}
                        </p>
                      ))}
                    </details>
                  )}
              </td>
              <td>
                <button
                  className="text-button"
                  onClick={() =>
                    adjust(g, issues[0]?.fieldId, issues[0]?.instanceId)
                  }
                >
                  <StudioIcon name="pencil" />
                  {blocked ? "修改配置" : "修改"}
                </button>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

export function CreatorPlan({
  omitted,
  localValidation,
  plan,
  collection,
  versioned,
  definitions,
  target,
  selected,
  position,
  adjust,
  back,
  origins,
  source,
  editVersion,
  updated,
}: {
  plan: TaskPreview;
  localValidation?: boolean;
  omitted?: string[];
  collection: Collection;
  versioned?: VersionPreview;
  definitions: CaseDefinition[];
  target: BuildTarget;
  selected?: string;
  position: PlanPosition;
  adjust: (
    group: ExecutionGroup,
    fieldId?: string,
    instanceId?: string,
  ) => void;
  back: () => void;
  origins?: BuildOrigins;
  source?: (id?: string) => string;
  editVersion?: (id: string) => void;
  updated?: { id?: string; groupId?: string };
}) {
  const rows = versioned
    ? buildVersionRows(versioned.request.target, versioned.descriptor)
    : [{ id: "", target }];
  const groups = asGroups(collection, definitions);
  const { expanded, select } = position;
  const all = rows.every((v) => expanded.includes(v.id));
  const unmatched = plan.items.filter(
    (i) =>
      !rows.some((v) => v.id === (i.targetItemId ?? "")) ||
      (i.groupId &&
        !groups.some(
          (g) => g.groupId === i.groupId && g.targetItemId === i.targetItemId,
        )),
  );
  return (
    <section
      aria-label={localValidation ? "输入核对" : "执行器确认的计划"}
      className="creator-plan"
    >
      <PlanHeading
        title={collection.title}
        summary={
          rows.length +
          " 个版本 · " +
          new Set(groups.map((g) => g.scopeId ?? g.members[0]?.caseId)).size +
          " 个平台 · " +
          groups.length +
          " 个组合 · " +
          (plan.plannedSubmissions == null
            ? "构建次数待确认"
            : "预计构建 " + plan.plannedSubmissions + " 次")
        }
        back={back}
      />
      {!!omitted?.length && (
        <p role="status" className="hint">
          原草稿已保留，本次不执行以下 {omitted.length} 项。
          {omitted.join("、")}
        </p>
      )}
      {localValidation && editVersion && (
        <p className="v4-recheck">
          {plan.diagnostics?.length} 项配置需要修改。其他组合须经执行器核验。
        </p>
      )}
      {plan.reason && !(localValidation && editVersion) && (
        <p className={plan.canStart ? "hint" : "operation-problem"}>
          {plan.reason}
        </p>
      )}
      {plan.diagnostics?.map((d, index) => {
        const matches = groups.filter(
          (g) =>
            (!d.targetItemId || d.targetItemId === g.targetItemId) &&
            (!d.groupId || d.groupId === g.groupId) &&
            (!d.platformId || !g.scopeId || d.platformId === g.scopeId) &&
            (!d.instanceId ||
              g.members.some((m) => m.instanceId === d.instanceId)),
        );
        const group =
          (d.groupId || d.instanceId) && matches.length === 1
            ? matches[0]
            : undefined;
        const row = rows.find(
          (v) => v.id === (d.targetItemId ?? group?.targetItemId ?? ""),
        );
        if (
          localValidation &&
          editVersion &&
          row &&
          (!group || d.groupId) &&
          !d.fieldId
        )
          return null;
        return (
          <p
            className={d.status === "blocked" ? "operation-problem" : "hint"}
            key={index}
          >
            {[
              row && versionTitle(row.target),
              d.platformId,
              group?.title,
              d.fieldId,
              statusLabels[d.status],
              d.reason,
            ]
              .filter(Boolean)
              .join(" · ")}
            {group && (
              <button
                className="text-button v4-locate"
                onClick={() => adjust(group, d.fieldId, d.instanceId)}
              >
                定位调整
              </button>
            )}
          </p>
        );
      })}
      {unmatched.map((i) => (
        <p className="operation-problem" key={i.id}>
          {i.title} · {i.reason ?? statusLabels[i.status]}
        </p>
      ))}
      <div className="section-heading plan-list-heading">
        <h3>版本与工程</h3>
        {rows.length > 1 && (
          <button
            className="text-button"
            onClick={() =>
              select(selected ?? rows[0].id, all ? [] : rows.map((v) => v.id))
            }
          >
            {all ? "全部收起" : "全部展开"}
          </button>
        )}
      </div>
      {rows.map((row, i) => {
        const id = row.id,
          open = expanded.includes(id);
        const subset = groups.filter((g) => (g.targetItemId ?? "") === id);
        const defs = versioned
          ? (versioned.request.targetDefinitions?.find(
              (d) => d.targetItemId === id,
            )?.definitions ?? [])
          : definitions;
        const problems = plan.items.filter(
          (item) => (item.targetItemId ?? "") === id && !item.groupId,
        );
        const failed = plan.groups?.filter(
          (g) => (g.targetItemId ?? "") === id && g.status === "blocked",
        ).length;
        const project = versionValue(row.target.projectPath);
        const changed = updated && (updated.id ?? "") === id;
        return (
          <section
            key={id}
            data-preview-target={id}
            tabIndex={-1}
            className="plan-version"
            aria-label={versionLabel(row, i)}
          >
            <h4>
              <button
                className="plan-toggle"
                aria-expanded={open}
                onClick={() =>
                  select(
                    id,
                    open ? expanded.filter((x) => x !== id) : [...expanded, id],
                  )
                }
              >
                <StudioIcon name={open ? "down" : "next"} />
                <span>
                  <b className="ordinal">{i + 1}</b>
                  <strong>{versionTitle(row.target)}</strong>
                  <span title={project}>
                    {project.split(/[\\/]/).filter(Boolean).at(-1)}
                  </span>
                  <small>
                    {row.target.launchMode === "dashboard"
                      ? "Dashboard"
                      : "直接启动"}{" "}
                    · {source?.(id)}
                  </small>
                  {row.target.retainAfterBuild === true && (
                    <small>已请求构建后保留窗口</small>
                  )}
                </span>
                {!!failed && (
                  <span className="error-text">{failed} 组受阻</span>
                )}
                <span className="plan-number">{subset.length} 组</span>
              </button>
            </h4>
            {problems.map((item) => (
              <p
                key={item.id}
                className={
                  item.status === "blocked" ? "operation-problem" : "hint"
                }
              >
                {item.title} · {item.reason ?? statusLabels[item.status]}
              </p>
            ))}
            {changed &&
              updated.groupId &&
              !subset.some((g) => g.groupId === updated.groupId) && (
                <p role="status" className="notice">
                  原组已移出，预览已更新。
                </p>
              )}
            {open && (
              <>
                {subset.length ? (
                  <GroupTable
                    groups={subset}
                    defs={defs}
                    plan={plan}
                    origins={origins}
                    adjust={adjust}
                    updated={changed ? updated.groupId : undefined}
                  />
                ) : (
                  <p className="operation-problem">
                    版本配置 ·{" "}
                    {plan.diagnostics?.find(
                      (d) => (d.targetItemId ?? "") === id,
                    )?.reason ?? "本版本未选入执行组"}{" "}
                    <button onClick={() => editVersion?.(id)}>修改配置</button>
                  </p>
                )}
              </>
            )}
          </section>
        );
      })}
    </section>
  );
}
