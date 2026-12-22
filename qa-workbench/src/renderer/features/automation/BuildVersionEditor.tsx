import type { CaseTargets, PrepareCasesResult } from "@qa/automation-contracts";
import {
  targetFingerprint,
  updateCaseTargets,
  type TargetCaseDraft,
} from "../../../domain/automation/targetDrafts";
import {
  asGroups,
  freshMaterialTarget,
  type BuildDraft,
  type BuildTarget,
} from "./buildStudioModel";
import { buildVersionRows } from "./BuildVersionTargets";
import { isPreparationStopped } from "./presentation";

export function versionEditorDraft(
  draft: BuildDraft,
  row: { id: string; target: BuildTarget },
): BuildDraft {
  const groups =
    draft.collection.groups?.filter((group) => group.targetItemId === row.id) ??
    [];
  const groupIds = new Set(groups.map((group) => group.groupId));
  const members = new Set(
    groups.flatMap((group) => group.members.map((member) => member.instanceId)),
  );
  return {
    target: row.target,
    definitions:
      draft.targetDrafts?.find((bucket) => bucket.targetItemId === row.id)
        ?.definitions ?? [],
    collection: { ...draft.collection, cases: [], groups },
    excluded: draft.excluded?.filter((id) => groupIds.has(id)),
    origins: Object.fromEntries(
      Object.entries(draft.origins ?? {}).filter(([id]) => members.has(id)),
    ),
  };
}

export function applyVersionEdits(
  draft: BuildDraft,
  descriptor: CaseTargets,
  id: string,
  edited: BuildDraft,
): BuildDraft {
  const rows = buildVersionRows(draft.target, descriptor);
  const original = rows.find((row) => row.id === id);
  if (!original) return draft;
  const previousGroups = draft.collection.groups ?? [];
  const previousItemGroups = previousGroups.filter(
    (group) => group.targetItemId === id,
  );
  const slotGroups = asGroups(edited.collection, edited.definitions ?? []).map(
    (group) => ({
      ...group,
      targetItemId: id,
    }),
  );
  const previousIds = new Set(previousItemGroups.map((group) => group.groupId));
  const previousMembers = new Set(
    previousItemGroups.flatMap((group) =>
      group.members.map((member) => member.instanceId),
    ),
  );
  const next = {
    ...draft,
    collection: {
      ...draft.collection,
      revision: edited.collection.revision,
      cases: [],
      groups: rows.flatMap((row) =>
        row.id === id
          ? slotGroups
          : previousGroups.filter((group) => group.targetItemId === row.id),
      ),
    },
    excluded: [
      ...(draft.excluded ?? []).filter((groupId) => !previousIds.has(groupId)),
      ...(edited.excluded ?? []),
    ],
    origins: {
      ...Object.fromEntries(
        Object.entries(draft.origins ?? {}).filter(
          ([memberId]) => !previousMembers.has(memberId),
        ),
      ),
      ...edited.origins,
    },
  };
  const nextTarget = { ...edited.target, [descriptor.itemIdKey]: id };
  return targetFingerprint(original.target) === targetFingerprint(nextTarget)
    ? next
    : updateCaseTargets(
        next,
        descriptor,
        rows.map((row) => (row.id === id ? nextTarget : row.target)),
      );
}

export function versionPreparation(
  bucket: TargetCaseDraft | undefined,
): PrepareCasesResult | undefined {
  const attempt = bucket?.attempt;
  if (!bucket || !attempt?.status) return undefined;
  return {
    requestId: attempt.requestId,
    targetItemId: bucket.targetItemId,
    status: attempt.status,
    definitions: bucket.replacement ?? bucket.definitions,
    actualTarget: attempt.actualTarget,
    diagnostics: attempt.diagnostics ?? [],
    dispatchHold: attempt.dispatchHold,
  };
}

export function versionPreparationLabel(
  row: { id: string; target: BuildTarget },
  bucket: TargetCaseDraft | undefined,
  acquiring: boolean,
  pluginId: string,
) {
  if (acquiring) return "正在获取用例";
  if (bucket?.attempt && !bucket.attempt.status) return "读取中断，需重新获取";
  if (bucket?.replacement) return "待确认新目录";
  if (bucket?.attempt?.dispatchHold?.lifecycle) return "上次取例受阻";
  if (bucket?.attempt?.dispatchHold) return "Creator 窗口状态待确认";
  if (isPreparationStopped(bucket?.attempt)) return "已停止获取用例";
  if (bucket?.attempt?.status === "failed") return "获取受阻";
  if (bucket?.preparedFingerprint === targetFingerprint(row.target, pluginId)) {
    return bucket?.attempt?.status === "partial"
      ? "部分用例可用"
      : "用例已就绪";
  }
  if (bucket?.definitions.length) return "有旧目录，需重新获取";
  return "待获取用例";
}

export function freshVersionTarget(
  target: BuildTarget,
  inheritProject: boolean,
) {
  const result = freshMaterialTarget(target);
  if (!inheritProject) {
    delete result.projectPath;
    delete result.creationReceiptId;
    delete result.agcServiceConfigPath;
  }
  return result;
}
