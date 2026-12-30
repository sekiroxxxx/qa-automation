import { useRef, useState, type ReactNode } from "react";
import type { AutomationTask, TaskRequest } from "@qa/automation-contracts";
import type {
  HostTaskDetail,
  TaskOrigin,
} from "../../../shared/automationHost";
import {
  recordedSources,
  sourceLabel,
} from "../../../domain/automation/versionChoices";
import {
  buildTaskVersions,
  retentionReason,
  versionTitle,
  versionValue,
  versionWindowStatus,
} from "./BuildVersionTargets";
import { memberValues } from "./CollectionSnapshot";
import { statusLabels } from "./presentation";
import { reportFacts } from "./taskStatus";
import { StudioIcon } from "./StudioIcon";
import { displayValue } from "../structured/contract";

type Status = AutomationTask["outcome"];
const labels: Record<string, string> = {
  ...statusLabels,
  pending: "排队中",
  skipped: "未派发",
  unknown: "状态未知",
};
function elapsed(task: AutomationTask) {
  if (!task.finishedAt) return "未完成或未回报";
  const ms = Date.parse(task.finishedAt) - Date.parse(task.startedAt);
  if (!Number.isFinite(ms) || ms < 0) return "耗时未知";
  if (ms < 1000) return ms + " 毫秒";
  return (
    (ms >= 60000 ? Math.floor(ms / 60000) + " 分 " : "") +
    Math.floor((ms / 1000) % 60) +
    " 秒"
  );
}
type Group = NonNullable<AutomationTask["groups"]>[number];
function facts(r: Group | AutomationTask["items"][number]) {
  return [
    ...(r.checks ?? []).map((c) =>
      [
        c.title,
        c.status === "skipped" ? "未核对" : labels[c.status],
        c.reason,
        c.expected !== undefined && "预期 " + displayValue(c.expected),
        c.actual !== undefined && "实际 " + displayValue(c.actual),
      ]
        .filter(Boolean)
        .join(" · "),
    ),

    ...(r.evidence ?? []).flatMap((e) =>
      e.error
        ? ["归档异常 · " + e.title + " · " + e.error]
        : e.path
          ? ["证据 · " + e.title + " · " + e.path]
          : [],
    ),
  ];
}

// Match by target AND group identity. Neither titles nor the current library
// can establish correspondence to the frozen plan.
export function reportData(
  detail: HostTaskDetail,
  input?: TaskRequest,
  origin?: TaskOrigin,
) {
  const { task } = detail;
  const versions = buildTaskVersions(task);
  const planned = input?.collection.groups ?? [];
  const actual = task.groups ?? [];
  // V4 direct groups have no targetItemId. The executor still tags their
  // diagnostics with the single binding from the admitted task.
  const bindings = detail.host?.origin?.targets;
  const singleId =
    bindings?.length === 1 ? bindings[0].targetItemId : undefined;
  const diagnosticTarget =
    singleId &&
    reportFacts(detail).verified &&
    !task.caseTargets &&
    !task.targetQueue &&
    task.requestedTarget.launchMode === "direct" &&
    task.requestedTarget.versionItems === undefined &&
    task.actualTarget?.versionItems === undefined &&
    task.targetUses?.length === 1 &&
    task.targetUses[0].targetItemId === singleId &&
    [
      task.requestedTarget.versionItemId,
      task.actualTarget?.versionItemId,
      task.actualTarget?.targetItemId,
    ].every((v) => v === undefined || v === singleId) &&
    !planned.some((g) => g.targetItemId) &&
    !actual.some((g) => g.targetItemId)
      ? singleId
      : undefined;
  const sources = recordedSources(origin, !!task.caseTargets);
  const auto = task.requestedTarget.buildMode === "automatic";
  const keys = new Map<string, { targetItemId?: string; groupId: string }>();
  const add = (g: { targetItemId?: string; groupId: string }) =>
    keys.set(JSON.stringify([g.targetItemId, g.groupId]), g);
  planned.forEach(add);
  for (const t of task.discoveries ?? [])
    for (const p of t.platforms)
      for (const g of p.groups) add({ ...g, targetItemId: t.targetItemId });
  actual.forEach(add);
  for (const item of task.items)
    if (item.groupId)
      add({ groupId: item.groupId, targetItemId: item.targetItemId });
  const rows = Array.from(keys.values(), ({ targetItemId: id, groupId }) => {
    const matches = (g: { groupId?: string; targetItemId?: string }) =>
      g.groupId === groupId && g.targetItemId === id;
    const request = planned.find(matches);
    const group = actual.find(matches);
    const items = task.items.filter(matches);
    const discovered = task.discoveries
      ?.find((t) => t.targetItemId === id)
      ?.platforms.find((p) =>
        p.groups.some((matchesGroup) => matchesGroup.groupId === groupId),
      );
    const verification =
      discovered?.groups.find((g) => g.groupId === groupId)?.verification ??
      detail.record?.preview.groups?.find(matches)?.verification;
    const missing =
      verification?.checks.filter(
        (check) =>
          check.required && !group?.checks?.some((c) => c.id === check.id),
      ) ?? [];
    const version = versions.find((v) => v.id === id);
    const settled = version?.actual ?? (!id ? task.actualTarget : undefined);
    const cleanup = [versionWindowStatus(settled), retentionReason(settled)]
      .filter(Boolean)
      .join(" · ");
    const target = version?.target ?? (id ? {} : task.requestedTarget);
    const defs = id
      ? input?.targetDefinitions?.find((d) => d.targetItemId === id)
          ?.definitions
      : (input?.definitions ?? detail.record?.cases);
    const members =
      request?.members.map((m) => ({
        m,
        d: defs?.find(
          (d) => d.id === m.caseId && d.revision === m.caseRevision,
        ),
      })) ?? [];
    const project = versionValue(
      version?.actual?.projectPath ?? target.projectPath,
    );
    const diagnostics =
      task.diagnostics?.filter(
        (d) =>
          d.groupId === groupId &&
          (!d.targetItemId || d.targetItemId === (id ?? diagnosticTarget)),
      ) ?? [];
    // Prefer the executor's explanation for a failed check's exact code.
    // The check in the expanded details still carries the original code.
    const explained = group?.checks?.find(
      (c) =>
        c.status === "failed" &&
        c.reason &&
        group.reason === c.reason &&
        diagnostics.some((d) => d.code === c.reason && d.reason),
    );
    const failure = items.find((i) => i.status === "failed");
    const status: Status =
      group?.status === "pending" &&
      task.lifecycle !== "running" &&
      task.lifecycle !== "preparing"
        ? "unknown"
        : (group?.status ?? "unknown");
    const reason =
      [
        ...new Set(
          [
            explained?.title ?? group?.reason,
            failure?.reason !== group?.reason && failure?.reason,
            ...diagnostics.map((d) => d.reason),
          ].filter(Boolean),
        ),
      ].join(" · ") ||
      (!group
        ? "缺少组合回报"
        : status === "failed"
          ? "未提供失败原因"
          : group.status === "pending" && status === "unknown"
            ? "未收到终态"
            : "");
    const stable = sources[id ?? "single"];
    const mode = auto
      ? "全部平台"
      : stable
        ? "稳定用例"
        : origin?.targets?.some((t) => !id || t.targetItemId === id)
          ? "配置用例"
          : "来源未记录";
    return {
      version: versionTitle(target),
      project,
      groupId,
      id,
      mode,
      source: !auto && stable ? sourceLabel(stable) : mode,
      title:
        request?.title ??
        group?.title ??
        discovered?.groups.find((g) => g.groupId === groupId)?.title ??
        "组合名称未记录",
      platform:
        members[0]?.d?.title ??
        discovered?.title ??
        request?.scopeId ??
        group?.platformId ??
        items[0]?.platformId ??
        "平台未记录",
      config:
        members
          .map(({ m, d }) =>
            m.parameters.useCurrentConfiguration === true
              ? "沿用工程配置"
              : memberValues(d, m.parameters),
          )
          .join(" / ") || (discovered ? "沿用工程配置" : "未记录选值"),
      status,
      reason,
      conflict: !!failure && status !== "failed",
      explanations: (group?.checks ?? [])
        .filter(
          (c) => c.status === "passed" && c.reason && c.actual !== undefined,
        )
        .map(
          (c) =>
            c.title + " · 实际 " + displayValue(c.actual) + " · " + c.reason,
        ),
      // Some checks can only be classified after submission. Keep the
      // executor's original verdict and surface skips beside a passed group.
      uncovered: [
        ...(verification?.uncovered ?? []),
        ...(group?.status === "passed"
          ? (group.checks ?? [])
              .filter((c) => c.status === "skipped")
              .map((c) => [c.title, c.reason].filter(Boolean).join(" · "))
          : []),
      ],
      details: [
        ...missing.map(
          (c) =>
            "必需检查未回报 · " +
            c.title +
            (c.expected === undefined
              ? ""
              : " · 预期 " + displayValue(c.expected)),
        ),
        ...(group ? facts(group) : []),
        ...(cleanup ? ["窗口收尾 · " + cleanup] : []),
        ...items.flatMap((i) => [
          [i.title, labels[i.status], i.reason].filter(Boolean).join(" · "),
          ...facts(i),
        ]),
      ],
      technical: [
        ...[...(group ? [group] : []), ...items].flatMap((r) =>
          (r.nativeTasks ?? []).map(
            (t) => "Creator 任务 " + t.id + " · " + t.state,
          ),
        ),
        ...members.map(
          ({ m }) =>
            m.caseId +
            " · " +
            (m.caseRevision ?? "修订未记录") +
            " · " +
            JSON.stringify(m.parameters),
        ),
      ],
    };
  });
  const counts = new Map<Status, number>();
  for (const row of rows)
    counts.set(row.status, (counts.get(row.status) ?? 0) + 1);
  const hold = task.actualTarget?.dispatchHold;
  const holdReason =
    hold && typeof hold === "object" && "reason" in hold
      ? versionValue(hold.reason)
      : "";
  const notes = [
    ...(holdReason ? [holdReason] : []),
    ...(detail.host?.issues ?? []),
    ...task.errors,
    ...(task.diagnostics ?? []).filter((d) => !d.groupId).map((d) => d.reason),
    ...task.items
      .filter((i) => !i.groupId)
      .map((i) =>
        [i.title, labels[i.status], i.reason, ...facts(i)]
          .filter(Boolean)
          .join(" · "),
      ),
    ...versions.flatMap((v) => {
      const state = versionValue(v.actual?.status ?? v.actual?.state);
      const reason = versionValue(v.actual?.reason);
      if (
        !reason &&
        rows.some((row) => row.id === v.id && row.status === state)
      )
        return [];
      return reason ||
        [
          "skipped",
          "blocked",
          "unknown",
          "pending",
          "stopped",
          "failed",
        ].includes(state)
        ? [
            [
              versionTitle(v.target),
              state === "pending" && task.lifecycle === "finished"
                ? "未收到终态"
                : (labels[state] ?? state),
              reason,
            ]
              .filter(Boolean)
              .join(" · "),
          ]
        : [];
    }),
    ...(task.discoveries ?? []).flatMap((t) => [
      ...(t.status !== "complete" ? [t.reason || "平台发现未完成"] : []),
      ...t.platforms
        .filter((p) => p.status)
        .map((p) =>
          [p.title, labels[p.status!], p.reason].filter(Boolean).join(" · "),
        ),
    ]),
  ];
  return {
    rows,
    counts,
    elapsed: elapsed(task),
    versions: versions.length || 1,
    notes: [...new Set(notes)],
  };
}

function ReportRow({
  row,
}: {
  row: ReturnType<typeof reportData>["rows"][number];
}) {
  const [open, toggle] = useState(false);
  return (
    <tbody data-status={row.status}>
      <tr>
        <td>
          <strong title={row.source}>{row.version}</strong>
          <small title={row.project}>
            {row.project.split(/[\\/]/).filter(Boolean).pop() || "工程未记录"}
          </small>
        </td>
        <td>
          <strong>{row.platform}</strong>
          <small>{row.title}</small>
        </td>
        <td>{row.config}</td>
        <td>
          <strong className="v4-verdict">{labels[row.status]}</strong>
          {row.reason && <p>{row.reason}</p>}
          {row.explanations.map((text, i) => (
            <small key={i}>{text}</small>
          ))}
          {!!row.uncovered.length && (
            <small>未覆盖 · {row.uncovered.join("、")}</small>
          )}
          {row.conflict && <p>成员失败，与组合结果不一致</p>}
        </td>
        <td>
          <button
            aria-expanded={open}
            className="text-button"
            onClick={() => toggle(!open)}
          >
            {open ? "收起" : "详情"}{" "}
            <StudioIcon name={open ? "down" : "arrow"} />
          </button>
        </td>
      </tr>
      <tr hidden={!open}>
        <td colSpan={5}>
          <strong>组合明细</strong> · {row.title}
          <p>{row.project}</p>
          <p>用例来源 · {row.source}</p>
          {row.details.map((line, i) => (
            <p key={i}>{line}</p>
          ))}
          <details>
            <summary>技术详情</summary>
            <p>组合编号 {row.groupId}</p>
            {row.technical.map((line, i) => (
              <code key={i}>{line}</code>
            ))}
          </details>
        </td>
      </tr>
    </tbody>
  );
}

// The exported tree contains only React text and static markup. Expand even
// unopened details and remove workbench controls, without embedding scripts.
function exportReport(el: HTMLElement, task: AutomationTask) {
  const copy = el.cloneNode(true) as HTMLElement;
  copy.querySelectorAll("button,.toolbar").forEach((n) => n.remove());
  copy.querySelectorAll("[hidden]").forEach((n) => n.removeAttribute("hidden"));
  const html =
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Creator 自动测试报告</title><style>h1 small{display:inline;font-size:16px} .v4-bars{display:flex;gap:1px;height:5px}.v4-bars i{flex:1;background:#ac9157}.v4-bars i[data-status=passed]{background:#299563}.v4-bars i[data-status=failed]{background:#dd5141}.v4-metrics span:last-child{margin-left:auto} .v4-id{margin-top:20px}body{font:14px/1.6 system-ui;color:#292a26;margin:4% auto;padding:0 3%;max-width:1100px;overflow-wrap:anywhere}table{width:100%;border-collapse:collapse}th,td{padding:10px;text-align:left;border-bottom:1px solid #ddd}small{display:block;color:#656663}p{margin:4px 0}th,tr+tr,.v4-metrics{background:#f5f6f2}.v4-metrics{display:flex;gap:30px;padding:16px;flex-wrap:wrap}.v4-metrics strong{display:block;font-size:20px}[data-status=failed] .v4-verdict,.v4-metrics [data-status=failed] strong{color:#b1372b}[data-status=passed] .v4-verdict{color:#177149}meter{width:100%}tbody{break-inside:avoid}</style><body>' +
    copy.outerHTML +
    "</body></html>";
  const url = URL.createObjectURL(
    new Blob([html], { type: "text/html;charset=utf-8" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = "Creator-test-" + task.id + ".html";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

export function CreatorReport({
  detail,
  request,
  origin,
  children,
  error,
}: {
  detail: HostTaskDetail;
  request?: TaskRequest;
  origin?: TaskOrigin;
  children: ReactNode;
  error: string;
}) {
  const ref = useRef<HTMLElement>(null);
  const { task } = detail;
  const data = reportData(detail, request, origin);
  const { rows, counts } = data;
  const state = reportFacts(detail);
  const source = detail.host?.origin?.pluginSource;
  const modes = new Set(rows.map((row) => row.mode));
  const mode =
    modes.size < 2
      ? rows[0]?.mode
      : modes.has("来源未记录")
        ? "部分来源未记录"
        : "混合用例";
  const statuses: Status[] = [
    "passed",
    "failed",
    ...[...counts.keys()].filter((k) => k !== "passed" && k !== "failed"),
  ];
  return (
    <article ref={ref} className="v4-report">
      <header>
        <div>
          <h1>
            自动测试报告 <small>· {labels[task.outcome]}</small>
          </h1>
          <p>
            {new Date(task.startedAt).toLocaleString()}　·　
            {mode && mode + "　·　"}
            {data.versions} 个版本 · {new Set(rows.map((r) => r.platform)).size}{" "}
            个平台 · {rows.length} 个已知组合
          </p>
        </div>
        <div className="toolbar">
          {children}
          <button
            className="primary"
            onClick={() => ref.current && exportReport(ref.current, task)}
          >
            <StudioIcon name="download" />
            导出报告
          </button>
        </div>
      </header>
      {(!state.verified ||
        error ||
        task.lifecycle !== "finished" ||
        task.outcome === "unknown") && (
        <p className="operation-problem">
          {error ? "读取异常，展示上次回报。" : ""}
          {state.final ? "终报已形成。" : "终报未确认。"}
          {state.verified ? "归档已核对。" : "归档未核对。"}
          {detail.archive &&
            "reason" in detail.archive &&
            detail.archive.reason}{" "}
          {task.phase.label}
        </p>
      )}
      <section className="v4-metrics">
        <span>
          测试组合<strong>{rows.length || "—"}</strong>
        </span>
        {statuses.map((k) => (
          <span key={k} data-status={k}>
            {labels[k]}
            <strong>{counts.get(k) ?? 0}</strong>
          </span>
        ))}
        <span>
          总用时<strong>{data.elapsed}</strong>
        </span>
      </section>
      {rows.length > 0 && (
        <div className="v4-bars">
          {statuses.map((status) =>
            counts.get(status) ? (
              <i
                key={status}
                data-status={status}
                style={{ flexGrow: counts.get(status) }}
              />
            ) : null,
          )}
        </div>
      )}
      {task.outcome === "failed" &&
        !data.notes.length &&
        !rows.some((r) => r.status === "failed") && (
          <p className="operation-problem">
            任务失败，未提供对应的组合失败原因。
          </p>
        )}
      {data.notes.map((line, i) => (
        <p className="operation-problem" key={i}>
          {line}
        </p>
      ))}
      <h3>组合明细</h3>
      {rows.length ? (
        <div className="v4-scroll">
          <table>
            <thead>
              <tr>
                <th>版本 / 工程</th>
                <th>平台 / 组合</th>
                <th>执行配置</th>
                <th>测试结果</th>
                <th />
              </tr>
            </thead>
            {rows.map((row) => (
              <ReportRow
                key={JSON.stringify([row.id, row.groupId])}
                row={row}
              />
            ))}
          </table>
        </div>
      ) : (
        <p>
          未收到组合记录。已完成 {task.counts.completed} /{" "}
          {task.counts.total ?? "未知"} 项。
        </p>
      )}
      <details className="v4-id">
        <summary>任务技术详情</summary>
        {state.verified
          ? "终报已核对 · "
          : detail.host?.source === "import"
            ? "导入记录 · "
            : ""}
        任务 {task.id} · 请求 {task.requestId} · {task.phase.label}
        <p>
          执行器 {task.pluginVersion} ·{" "}
          {source
            ? `${source.bundled ? "随包" : "外置"} · 代码摘要 ${source.codeDigest.slice(0, 12)}`
            : "没有可核实的本机加载来源"}
        </p>
        {source?.workbenchBuild && <p>工作台构建 {source.workbenchBuild}</p>}
      </details>
    </article>
  );
}
