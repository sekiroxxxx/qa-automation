import type { PrepareCasesResult } from "@qa/automation-contracts";
import { statusLabels } from "./presentation";

type Issue = PrepareCasesResult["diagnostics"][number];

function reasonFor(issue: Issue) {
  // Earlier drafts gave binding failures a generic game-loading message.
  if (
    issue.code === "FIELD_BINDING_UNVERIFIED" &&
    issue.reason.includes("游戏候选未就绪")
  )
    return "无法确认当前字段对应的控件";
  return issue.reason;
}

function fieldName(id: string) {
  if (/^packages\.[\w-]+\.appid$/.test(id)) return "AppID";
  if (/^packages\.[\w-]+\.versionName$/.test(id)) return "版本名";
  return id;
}

function groupIssues(issues: Issue[], result?: PrepareCasesResult) {
  const loaded = new Map<string, string>();
  // A failed retry can leave the previous definitions in the draft.
  if (result && result.status !== "failed") {
    for (const definition of result.definitions) {
      const platform = definition.source?.context.platform;
      if (
        platform &&
        typeof platform === "object" &&
        "platformId" in platform &&
        typeof platform.platformId === "string"
      )
        loaded.set(platform.platformId, definition.title);
    }
  }
  const groups = new Map<string, Issue[]>();
  for (const issue of issues) {
    const key = JSON.stringify([
      issue.targetItemId,
      issue.platformId,
      issue.groupId,
      issue.instanceId,
      issue.platformId ? undefined : issue.targetId,
    ]);
    const group = groups.get(key) ?? [];
    group.push(issue);
    groups.set(key, group);
  }
  return [...groups.values()].map((group) => {
    const first = group[0];
    const id = first.platformId;
    const title = id && loaded.get(id);
    const status = diagnosticStatus(group, !!title);
    return { group, title, status };
  });
}

export function platformSummary(result: PrepareCasesResult) {
  const platforms = groupIssues(
    result.diagnostics.filter((issue) => issue.platformId),
    result,
  );
  return ["partial", "blocked", "not-applicable", "unknown"]
    .flatMap((status) => {
      const count = platforms.filter((item) => item.status === status).length;
      const label =
        status === "partial" ? "部分字段不可用" : statusLabels[status];
      return count ? [count + " 个平台" + label] : [];
    })
    .join(" · ");
}

export function preparationDiagnostics(
  issues: Issue[],
  result?: PrepareCasesResult,
) {
  return groupIssues(issues, result).map(({ group, title, status }) => {
    const first = group[0];
    const id = first.platformId;
    const target =
      title && title !== id ? title + "（" + id + "）" : (id ?? first.targetId);
    if (group.length === 1 && status !== "partial")
      return [
        target,
        first.fieldId,
        statusLabels[first.status],
        reasonFor(first),
      ]
        .filter(Boolean)
        .join(" · ");

    const reasons = new Map<string, Set<string>>();
    const mixed = group.some((issue) => issue.status !== first.status);
    for (const issue of group) {
      const reason = [mixed && statusLabels[issue.status], reasonFor(issue)]
        .filter(Boolean)
        .join(" · ");
      const fields = reasons.get(reason) ?? new Set<string>();
      if (issue.fieldId) fields.add(fieldName(issue.fieldId));
      reasons.set(reason, fields);
    }
    const detail = [...reasons].map(([reason, fields]) =>
      [[...fields].join("、"), reason].filter(Boolean).join(" · "),
    );
    const label =
      status === "partial"
        ? "已读取，部分字段不可用"
        : !mixed && statusLabels[first.status];
    return [target, label, detail.join("。")].filter(Boolean).join(" · ");
  });
}

export function diagnosticStatus(issues: Issue[], hasDefinition: boolean) {
  if (issues.some((i) => i.status === "unknown")) return "unknown";
  if (
    hasDefinition &&
    issues.length &&
    issues.every((i) => i.fieldId && i.status === "blocked")
  )
    return "partial";
  return issues.some((i) => i.status === "blocked")
    ? "blocked"
    : "not-applicable";
}
