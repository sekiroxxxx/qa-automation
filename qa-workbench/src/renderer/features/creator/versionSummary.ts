import type { CaseTargets } from "@qa/automation-contracts";
import type { BuildDraft } from "../../../domain/automation/buildDraft";
import { versionScope } from "../../../domain/automation/versionChoices";
import { targetFingerprint } from "../../../domain/automation/targetDrafts";
import { singleSlot } from "../../../domain/automation/stableCases";
import { isPreparationStopped } from "../automation/presentation";

export function versionSummary(
  roundDraft: BuildDraft,
  caseTargets: CaseTargets,
  row: { id: string; target: Record<string, unknown> },
  acquiring: Record<string, unknown>,
) {
  const { choice, bucket, selected, definitions } = versionScope(
    roundDraft,
    caseTargets,
    row.id,
  );
  const stable = choice?.source === "stable";
  const staleCatalog =
    bucket?.definitions.length &&
    !bucket.replacement &&
    bucket.preparedFingerprint !==
      targetFingerprint(
        row.id === singleSlot
          ? {
              ...row.target,
              platformIds: [],
              [caseTargets.itemIdKey]: bucket.targetItemId,
            }
          : row.target,
        "creator-build",
      );
  const issue = !row.target.projectPath
    ? "待选工程"
    : stable && !choice.binding
      ? "待选用例"
      : !stable && isPreparationStopped(bucket?.attempt)
        ? "取例已停止"
        : !stable && bucket?.attempt?.status === "failed"
          ? "取例失败"
          : !stable && bucket?.attempt && !bucket.attempt.status
            ? "取例中断"
            : !definitions.length
              ? "待取例"
              : !stable && staleCatalog
                ? "需重取"
                : !selected.length
                  ? "未选组"
                  : "";
  return {
    ...row,
    choice,
    selected,
    bucket,
    status:
      bucket && acquiring[bucket.targetItemId]
        ? "取例中"
        : issue || selected.length + " 组",
  };
}
