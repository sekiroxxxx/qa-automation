import {
  collectionMembers,
  setupActionResultSchema,
  type CaseTargets,
  type PrepareCasesResult,
  type SetupActionResult,
} from "@qa/automation-contracts";
import { promoteChoice } from "./versionChoices.js";
import { draftIdentity, type BuildDraft } from "./buildDraft.js";
import { asCaseGroups, singleSlot } from "./stableCases.js";
import {
  freshMaterialTarget,
  updateAutomaticMaterials,
} from "./automaticBuild.js";
import {
  beginTargetPreparation,
  adoptTargetPreparation,
  receiveTargetPreparation,
  updateCaseTargets,
  caseTargetRows,
  targetFingerprint,
  type TargetCaseDraft,
} from "./targetDrafts.js";

type Target = BuildDraft["target"];
export const sameCreatorTarget = (a: Target, b: Target) =>
  a.launchMode === b.launchMode &&
  (a.launchMode !== "dashboard" || a.dashboardPath === b.dashboardPath) &&
  a.version === b.version &&
  a.creatorPath === b.creatorPath &&
  a.projectPath === b.projectPath;

export function singleBucket(draft: BuildDraft): TargetCaseDraft | undefined {
  return (
    draft.singleItem && {
      ...draft.singleItem,
      definitions: draft.definitions ?? [],
    }
  );
}

// The same version slot can point to another project before a reply arrives.
export function toolApplicationKey(draft: BuildDraft, slot: string) {
  const descriptor = draft.caseTargets;
  const rows = descriptor && draft.target[descriptor.itemsKey];
  const queued = descriptor && Array.isArray(rows);
  const target = queued
    ? rows.find((row) => row[descriptor.itemIdKey] === slot)
    : slot === singleSlot
      ? draft.target
      : undefined;
  if (!target) return;
  const item = queued ? slot : (draft.singleItem?.targetItemId ?? singleSlot);
  return JSON.stringify([
    draftIdentity(draft),
    item,
    draft.bindingRevisions?.[item] ?? 0,
    targetFingerprint(target, draft.collection.pluginId),
  ]);
}

function sdkReading(report?: SetupActionResult) {
  return report?.items?.find((item) => item.values.field === "sdkPath")?.values;
}

// Compare the preparation evidence, never a previous application receipt.
// Several installations can use the same global preference. A project's
// local path only protects its choices when Creator actually used it.
function sdkAffectsChoices(
  bucket: Omit<TargetCaseDraft, "definitions">,
  applied: ReturnType<typeof sdkReading>,
  current: boolean,
) {
  if (!applied) return false;
  const unknown = applied.status === "unknown" || applied.status === "pending";
  const written =
    applied.status === "saved" ||
    (applied.status === "failed" && typeof applied.previousPath === "string");
  if (!unknown && (!written || applied.previousPath === applied.path))
    return false;
  const observed = sdkReading(
    setupActionResultSchema.safeParse(
      bucket.attempt?.actualTarget?.androidTools,
    ).data,
  );
  if (!observed) return current || unknown;
  if (!current) {
    if (observed.usesProjectPath) return false;
    if (
      observed.profileOwner &&
      applied.profileOwner &&
      observed.profileOwner !== applied.profileOwner
    )
      return false;
    if (
      (observed.status === "read" || observed.status === "unset") &&
      typeof applied.previousPath === "string" &&
      observed.path !== applied.previousPath
    )
      return false;
  }
  if (unknown) return true;
  if (current && applied.usesProjectPath)
    return applied.runtimePath !== observed.runtimePath;
  if (
    current &&
    applied.runtimePath &&
    applied.runtimePath !== observed.runtimePath
  )
    return true;
  return !applied.path || applied.path !== observed.runtimePath;
}

// configureAndroidTools reports only submitted directories. Keep the other
// field's last result for this exact target, never a prior result for a retry.
export function recordToolReadback(
  draft: BuildDraft,
  slot: string,
  target: Target,
  submitted: readonly string[],
  report: SetupActionResult,
): BuildDraft {
  const key = targetFingerprint(target, draft.collection.pluginId);
  const sdk = submitted.includes("sdkPath") ? sdkReading(report) : undefined;
  const update = <T extends Omit<TargetCaseDraft, "definitions">>(
    bucket: T,
    current: boolean,
  ) =>
    !bucket.toolsChanged && sdkAffectsChoices(bucket, sdk, current)
      ? { ...bucket, toolsChanged: true }
      : bucket;
  const previous = draft.toolReadbacks?.[slot];
  const retained =
    previous?.target === key
      ? previous.report.items?.filter(
          ({ values: { field } }) =>
            (field === "sdkPath" || field === "ndkPath") &&
            !submitted.includes(field) &&
            !report.items?.some((item) => item.values.field === field),
        )
      : undefined;
  return {
    ...draft,
    singleItem:
      draft.singleItem && update(draft.singleItem, slot === singleSlot),
    targetDrafts: draft.targetDrafts?.map((bucket) =>
      update(bucket, bucket.targetItemId === slot),
    ),
    toolReadbacks: {
      ...draft.toolReadbacks,
      [slot]: {
        target: key,
        report: retained?.length
          ? { ...report, items: [...retained, ...(report.items ?? [])] }
          : report,
      },
    },
  };
}

// Normalize one direct target for the duration of a preparation or promotion.
// The public single-target plan keeps its original shape and definition slot.
export function promoteBuildTarget(
  draft: BuildDraft,
  descriptor: CaseTargets,
): BuildDraft {
  const bucket = singleBucket(draft);
  const id = bucket?.targetItemId ?? crypto.randomUUID();
  const row = { ...draft.target, platformIds: [], [descriptor.itemIdKey]: id };
  let toolReadbacks = draft.toolReadbacks;
  if (toolReadbacks?.[singleSlot]) {
    const { [singleSlot]: single, ...others } = toolReadbacks;
    const pluginId = draft.collection.pluginId;
    toolReadbacks = others;
    if (
      single.target ===
      targetFingerprint({ ...draft.target, platformIds: [] }, pluginId)
    )
      toolReadbacks[id] = {
        ...single,
        target: targetFingerprint(row, pluginId),
      };
  }
  let stable = draft.stable;
  if (stable?.changes[singleSlot]) {
    const { [singleSlot]: override, ...others } = stable.changes;
    stable = { ...stable, changes: { ...others, [id]: override } };
  }
  const groups = asCaseGroups(draft.collection, draft.definitions ?? []).map(
    (group) => ({ ...group, targetItemId: id }),
  );
  return {
    ...draft,
    stable,
    ...(draft.choices && { choices: promoteChoice(draft.choices.single, id) }),
    toolReadbacks,
    singleItem: undefined,
    target: { [descriptor.itemsKey]: [row] },
    collection: { ...draft.collection, cases: [], groups },
    definitions: [],
    caseTargets: descriptor,
    targetDrafts: bucket
      ? [bucket]
      : draft.definitions?.length
        ? [{ targetItemId: id, definitions: draft.definitions }]
        : [],
  };
}

function fromQueue(draft: BuildDraft, queue: BuildDraft): BuildDraft {
  const { definitions, ...singleItem } = queue.targetDrafts![0];
  return { ...draft, singleItem, definitions };
}

export function prepareTarget(
  draft: BuildDraft,
  descriptor: CaseTargets,
  itemId: string | undefined,
  requestId: string,
) {
  if (!itemId && Array.isArray(draft.target[descriptor.itemsKey]))
    throw new Error("请指定待准备的版本项。");
  const queue = itemId ? draft : promoteBuildTarget(draft, descriptor);
  const rows = caseTargetRows(queue.target, descriptor);
  const row = itemId
    ? rows.find((row) => row[descriptor.itemIdKey] === itemId)
    : rows[0];
  if (!row) throw new Error("找不到待准备的目标项");
  const target = { ...row };
  const targetItemId = row[descriptor.itemIdKey] as string;
  delete target[descriptor.itemIdKey];
  delete target.retainAfterBuild;
  const started = beginTargetPreparation(
    queue,
    descriptor,
    targetItemId,
    requestId,
  );
  return {
    started: itemId ? started : fromQueue(draft, started),
    request: {
      chainId: draft.collection.chainId,
      target,
      targetItemId,
      requestId,
    },
  };
}

export function receivePreparation(
  draft: BuildDraft,
  descriptor: CaseTargets,
  result: PrepareCasesResult,
) {
  if (Array.isArray(draft.target[descriptor.itemsKey]))
    return receiveTargetPreparation(draft, descriptor, result);
  if (
    !draft.singleItem ||
    draft.singleItem.targetItemId !== result.targetItemId
  )
    return draft;
  const single = promoteBuildTarget(draft, descriptor);
  const updated = receiveTargetPreparation(single, descriptor, result);
  return updated === single ? draft : fromQueue(draft, updated);
}

export function addBuildVersions(
  draft: BuildDraft,
  descriptor: CaseTargets,
  targets: Target[],
): BuildDraft {
  const existing = draft.target[descriptor.itemsKey];
  const rows: Target[] = Array.isArray(existing) ? [...existing] : [];
  let base = draft;
  if (!rows.length) {
    const matches = (target: Target) =>
      sameCreatorTarget(
        { ...draft.target, projectPath: undefined },
        { ...target, projectPath: undefined },
      );
    const direct =
      draft.collection.pluginId === "creator-build" &&
      draft.target.launchMode === "direct" &&
      draft.target.creatorPath &&
      draft.target.version;
    if (
      direct ||
      targets.some(matches) ||
      collectionMembers(draft.collection).length ||
      draft.definitions?.length
    ) {
      base = promoteBuildTarget(draft, descriptor);
      const promoted = caseTargetRows(base.target, descriptor)[0];
      rows.push(promoted);
      targets = targets.filter((target) => !matches(target));
    }
  }
  for (const target of targets) {
    if (rows.some((row) => sameCreatorTarget(row, target))) continue;
    rows.push({
      ...target,
      platformIds: [],
      [descriptor.itemIdKey]: crypto.randomUUID(),
    });
  }
  const next = updateCaseTargets(
    { ...base, target: { [descriptor.itemsKey]: rows } },
    descriptor,
    rows,
  );
  if (base.choices)
    next.choices = Object.fromEntries(
      rows.map((row, i) => {
        const id = String(row[descriptor.itemIdKey]);
        return [
          id,
          base.choices?.[id] ?? { source: "config", checked: i === 0 },
        ];
      }),
    );
  return updateAutomaticMaterials(base, next);
}

// Target edits never copy the visible group's snapshot back into the draft.
// This matters when the visible fields come from a stable case or a late reply.
export function changeBuildTarget(
  draft: BuildDraft,
  descriptor: CaseTargets | undefined,
  id: string | undefined,
  next: Target,
): BuildDraft {
  const rows = id && descriptor ? caseTargetRows(draft.target, descriptor) : [];
  const original =
    id && descriptor
      ? rows.find((row) => row[descriptor.itemIdKey] === id)
      : draft.target;
  if (!original) return draft;
  const changed =
    !sameCreatorTarget(original, next) ||
    original.creationReceiptId !== next.creationReceiptId;
  const target = changed ? freshMaterialTarget(next) : next;
  if (changed) delete target.retainAfterBuild;
  if (changed && original.creationReceiptId === target.creationReceiptId)
    delete target.creationReceiptId;
  if (id && descriptor) {
    return updateAutomaticMaterials(
      draft,
      updateCaseTargets(
        draft,
        descriptor,
        rows.map((row) =>
          row === original ? { ...target, [descriptor.itemIdKey]: id } : row,
        ),
      ),
    );
  }
  return {
    ...draft,
    target,
    ...(changed &&
      draft.singleItem && {
        singleItem: { targetItemId: draft.singleItem.targetItemId },
      }),
  };
}

export function removeBuildVersion(
  draft: BuildDraft,
  descriptor: CaseTargets,
  id: string,
): BuildDraft {
  const rows = caseTargetRows(draft.target, descriptor);
  const removed = rows.find((row) => row[descriptor.itemIdKey] === id);
  if (!removed) return draft;
  const remaining = rows.filter((row) => row !== removed);
  const next = updateCaseTargets(draft, descriptor, remaining);
  if (!remaining.length)
    next.target = {
      launchMode: "dashboard",
      dashboardPath: removed.dashboardPath,
    };
  if (draft.choices) {
    const { [id]: discarded, ...choices } = draft.choices;
    next.choices = remaining.length ? choices : undefined;
  }
  const removedGroups =
    draft.collection.groups?.filter((g) => g.targetItemId === id) ?? [];
  const groups = new Set(removedGroups.map((g) => g.groupId));
  const members = new Set(
    removedGroups.flatMap((g) => g.members.map((m) => m.instanceId)),
  );
  if (draft.excluded)
    next.excluded = draft.excluded.filter((group) => !groups.has(group));
  if (draft.origins)
    next.origins = Object.fromEntries(
      Object.entries(draft.origins).filter(([member]) => !members.has(member)),
    );
  if (draft.stable?.changes[id]) {
    const { [id]: discarded, ...changes } = draft.stable.changes;
    next.stable = { ...draft.stable, changes };
  }
  return next;
}

export function adoptBuildCatalog(
  draft: BuildDraft,
  descriptor: CaseTargets,
  id?: string,
) {
  if (id) return adoptTargetPreparation(draft, descriptor, id);
  if (!draft.singleItem?.replacement) return draft;
  const single = promoteBuildTarget(draft, descriptor);
  const updated = adoptTargetPreparation(
    single,
    descriptor,
    draft.singleItem.targetItemId,
  );
  if (updated === single) return draft;
  return {
    ...fromQueue(draft, updated),
    collection: {
      ...draft.collection,
      cases: [],
      groups: updated.collection.groups?.map(
        ({ targetItemId, ...group }) => group,
      ),
    },
  };
}
