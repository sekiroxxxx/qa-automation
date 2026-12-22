import type { PrepareCasesResult } from "@qa/automation-contracts";
import {
  preparationDiagnostics,
  platformSummary,
} from "../automation/preparationDiagnostics";

export function PreparationNotice({
  result,
  platform,
}: {
  result: PrepareCasesResult;
  platform?: string;
}) {
  const current = result.diagnostics.filter(
    (d) => platform && (d.platformId ?? d.targetId) === platform,
  );
  const others = preparationDiagnostics(
    result.diagnostics.filter((d) => !current.includes(d)),
    result,
  );
  const local = preparationDiagnostics(current, result);
  const summary =
    result.status === "failed"
      ? "获取用例失败"
      : platformSummary(result) ||
        (result.status === "partial" ? "部分用例已就绪" : "用例已就绪");
  return (
    <>
      {others.length ? (
        <details>
          <summary>{summary} · 查看详情</summary>
          {others.map((s, i) => (
            <p key={i}>{s}</p>
          ))}
        </details>
      ) : (
        <strong>{summary}</strong>
      )}
      {local.length > 0 && <p>{local[0]}</p>}
      {local.length > 1 && (
        <details>
          <summary>当前平台还有 {local.length - 1} 项提示</summary>
          {local.slice(1).map((s, i) => (
            <p key={i}>{s}</p>
          ))}
        </details>
      )}
    </>
  );
}
