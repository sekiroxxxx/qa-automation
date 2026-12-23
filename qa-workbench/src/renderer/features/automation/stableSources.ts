import { z } from "zod";
import {
  caseSchema,
  collectionSchema,
  targetDefinitionsSchema,
  type AutomationTask,
  type CaseDefinition,
  type Collection,
  type TargetDefinitions,
} from "@qa/automation-contracts";
import { readDraft, replaceStoredDraft } from "../../components/useDraft";
import type { SavedCollection } from "../../../domain/automation/collections";
import {
  isStableCase,
  matchesStableRevision,
  singleSlot,
  type CaseSource,
} from "../../../domain/automation/stableCases";
import type {
  HostTaskDetail,
  ConfirmedStart,
} from "../../../shared/automationHost";
import { recordedSources } from "../../../domain/automation/versionChoices";
import { discoverySource } from "../../../domain/automation/buildReplay";

// Before the final archive is available, a running task can still be saved
// from its frozen request. Never read current editor values for that task.
const planSchema = z.object({
  collection: collectionSchema,
  definitions: z.array(caseSchema).optional(),
  targetDefinitions: z.array(targetDefinitionsSchema).optional(),
});
const key = (t: AutomationTask) => "creator-plan:" + t.id + ":" + t.requestId;
export function cachePlan(
  task: AutomationTask,
  collection: Collection,
  definitions?: CaseDefinition[],
  targetDefinitions?: TargetDefinitions[],
) {
  return replaceStoredDraft(key(task), {
    collection,
    definitions,
    targetDefinitions,
  });
}
export function clearPlan(task: AutomationTask) {
  if (readDraft(key(task))) replaceStoredDraft(key(task), null);
}
export function reportSource(
  detail: HostTaskDetail,
  current: string | undefined,
  saved: SavedCollection[],
  confirmed?: ConfirmedStart,
): CaseSource | undefined {
  const { task, record } = detail;
  if (task.pluginId !== "creator-build" || task.chainId !== "build") return;
  const origin = detail.host?.origin ?? confirmed?.origin;
  if (
    origin &&
    (origin.pluginId !== task.pluginId ||
      origin.chainId !== task.chainId ||
      origin.taskId !== task.id ||
      origin.requestId !== task.requestId)
  )
    return;
  const plan =
    record?.request ??
    (confirmed?.request.requestId === task.requestId &&
    confirmed.resolution.status === "accepted" &&
    confirmed.resolution.taskId === task.id
      ? confirmed.request
      : undefined) ??
    planSchema.safeParse(readDraft(key(task))).data;
  if (
    !plan ||
    plan.collection.pluginId !== task.pluginId ||
    plan.collection.chainId !== task.chainId ||
    plan.collection.id !== task.collectionId
  )
    return;
  const failed = (task.groups ?? [])
    .filter(
      (g) =>
        g.status === "failed" ||
        task.items.some(
          (i) => i.groupId === g.groupId && i.status === "failed",
        ),
    )
    .map((g) => g.groupId);
  const sources = recordedSources(origin, !!plan.targetDefinitions);
  const selected = sources[current ?? singleSlot];
  const stable = selected ?? origin?.stable;
  const reference = stable && {
    ...stable,
    collectionId: selected?.collectionId ?? task.collectionId,
  };
  const source: CaseSource = {
    ...plan,
    target: task.requestedTarget,
    definitions: plan.definitions ?? record?.cases,
    descriptor: task.caseTargets,
    current,
    sources,
    originalGroups: new Map(
      origin?.members?.flatMap((m) =>
        m.groupId && m.sourceGroupId ? [[m.groupId, m.sourceGroupId]] : [],
      ),
    ),
    source: record ? "运行报告 · " + task.title : "已确认计划 · " + task.title,
    taskId: task.id,
    failed,
    base: reference
      ? saved.find(
          (v) => isStableCase(v) && matchesStableRevision(v, reference),
        )
      : undefined,
  };
  if (task.requestedTarget.buildMode !== "automatic") return source;
  return discoverySource(
    task,
    source,
    !!record && detail.host?.archiveVerified === true,
  );
}
