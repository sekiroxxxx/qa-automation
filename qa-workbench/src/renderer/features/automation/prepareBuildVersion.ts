import type { CaseTargets, PrepareCasesResult } from "@qa/automation-contracts";
import type { TargetCaseDraft } from "../../../domain/automation/targetDrafts";
import {
  prepareTarget,
  receivePreparation,
  singleBucket,
} from "../../../domain/automation/buildTargets";
import {
  buildDraftSchema,
  draftIdentity,
  type BuildDraft,
} from "../../../domain/automation/buildDraft";
import {
  awaitDraftWrite,
  readStoredDraft,
  writeStoredDraft,
} from "../../draftStore";
import { advanceDraft } from "../../../domain/automation/buildPlan";
import { checkRetirements } from "./buildReferences";
import { message } from "./presentation";

// A preparation can finish while its draft is open in a different workspace or offscreen.
const activePreparations = new Set<string>();

export function pendingVersionPreparations(drafts: TargetCaseDraft[]) {
  return Object.fromEntries(
    drafts.flatMap(({ targetItemId, attempt }) =>
      attempt && !attempt.status && activePreparations.has(attempt.requestId)
        ? [[targetItemId, attempt.requestId]]
        : [],
    ),
  );
}

export async function prepareBuildVersion(
  storage: string,
  visibleDraft: BuildDraft,
  descriptor: CaseTargets,
  itemId?: string,
  context?: { hostId: string; automatic: boolean },
) {
  const draft = buildDraftSchema.parse(
    readStoredDraft(storage) ?? visibleDraft,
  );
  if (draftIdentity(draft) !== draftIdentity(visibleDraft)) return;
  const single = singleBucket(draft);
  const bucket = itemId
    ? draft.targetDrafts?.find((row) => row.targetItemId === itemId)
    : single;
  if (bucket?.attempt && activePreparations.has(bucket.attempt.requestId))
    return;
  const { pluginId } = draft.collection;
  const { started: prepared, request } = prepareTarget(
    draft,
    descriptor,
    itemId,
    crypto.randomUUID(),
  );
  const { targetItemId, requestId } = request;
  const bindingRev = draft.bindingRevisions?.[targetItemId] ?? 0;
  const started = advanceDraft(
    draft,
    prepared,
    descriptor,
    context?.automatic ?? false,
  );
  if (context)
    started.preparationUses = [
      ...(draft.preparationUses ?? []),
      {
        draftId: draftIdentity(draft),
        targetItemId,
        requestId,
        hostId: context.hostId,
        bindingRev,
        awaitingResult: true,
      },
    ];
  activePreparations.add(requestId);
  let result: PrepareCasesResult;
  let dispatched = false;
  let confirmed = false;
  try {
    const error = writeStoredDraft(storage, started);
    if (error) throw new Error(error);
    await awaitDraftWrite(storage);
    const current = buildDraftSchema.safeParse(readStoredDraft(storage)).data;
    if (!current || draftIdentity(current) !== draftIdentity(started)) return;
    const pending =
      current.singleItem ??
      current.targetDrafts?.find(
        (entry) => entry.targetItemId === targetItemId,
      );
    if (pending?.attempt?.requestId !== requestId) return;
    dispatched = true;
    const reply = await window.qa.prepareCases(
      pluginId,
      request,
      context
        ? {
            draftId: draftIdentity(started),
            bindingRev,
            inputRev: started.inputRev ?? 0,
          }
        : undefined,
    );
    if (context && reply.hostId !== context.hostId)
      throw new Error("取例期间工作台宿主已变化，请核对原请求。");
    result = reply;
    if (result.targetItemId !== targetItemId || result.requestId !== requestId)
      throw new Error("用例回报与本次版本请求不一致");
    confirmed = true;
  } catch (error) {
    if (!dispatched) throw error;
    result = {
      targetItemId,
      requestId,
      status: "failed",
      definitions: [],
      diagnostics: [{ status: "unknown", reason: message(error) }],
    };
  } finally {
    activePreparations.delete(requestId);
  }

  const latest = buildDraftSchema.safeParse(readStoredDraft(storage)).data;
  if (!latest) {
    if (context) await checkRetirements(storage);
    return;
  }
  const received =
    draftIdentity(latest) === draftIdentity(started)
      ? receivePreparation(latest, descriptor, result)
      : latest;
  const updated = advanceDraft(
    latest,
    received,
    descriptor,
    context?.automatic ?? false,
  );
  let next = updated;
  if (context) {
    const uses = (latest.preparationUses ?? []).flatMap((use) => {
      if (use.releaseId) return [use];
      if (use.requestId === requestId) {
        const { awaitingResult, ...settled } = use;
        if (confirmed && result.instanceRef)
          return received === latest
            ? []
            : [{ ...settled, managementOnly: true as const }];
        if (confirmed && !result.sessionRef) return [];
        return received === latest || !confirmed
          ? [{ ...settled, releaseId: crypto.randomUUID() }]
          : [settled];
      }
      if (
        use.draftId === draftIdentity(started) &&
        use.hostId === context.hostId &&
        !activePreparations.has(use.requestId) &&
        (use.managementOnly
          ? use.targetItemId === targetItemId
          : !!result.sessionRef) &&
        received !== latest
      )
        // The executor manages previous temporary references when the next
        // preparation succeeds. A user-retained instance must not be released.
        return [];
      return [use];
    });
    next = { ...updated, preparationUses: uses };
  }
  if (next !== latest) {
    const problem = writeStoredDraft(storage, next);
    if (problem) throw new Error(problem);
    if (context) await checkRetirements(storage);
  }
}
