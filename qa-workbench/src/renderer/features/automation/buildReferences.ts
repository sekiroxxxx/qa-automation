import {
  parsePreparationLookup,
  parseReleaseSessionResult,
  type SessionRef,
  type StartRef,
  type StartResolution,
} from "@qa/automation-contracts";
import {
  buildDraftSchema,
  canRetireDraftUse,
  draftIdentity,
  type BuildDraft,
  type PreparationUse,
} from "../../../domain/automation/buildDraft";
import {
  readStoredDraft,
  writeStoredDraft,
  awaitDraftWrite,
  detachedPreparations,
  preparationDraftKeys,
  acknowledgeDetachedPreparation,
} from "../../draftStore";

// Only the active host can resolve an old observation. Persist operation IDs,
// not session handles or permissions. A failed release keeps its original ID.
type Bridge = Pick<
  typeof window.qa,
  "plugins" | "setupAction" | "resolveStart"
>;
export async function lookupPreparation(
  bridge: Bridge,
  use: PreparationUse,
): Promise<SessionRef> {
  if (use.managementOnly) throw new Error("该实例仅开放自身现场管理。");
  const status = await lookupPreparationBinding(bridge, use);
  if (status.status !== "found") throw new Error("原有取例引用已失效。");
  return status.sessionRef;
}

type PreparationIdentity = Pick<PreparationUse, "requestId" | "targetItemId" | "hostId">;

async function readPreparation(
  bridge: Bridge,
  use: PreparationIdentity,
  actionId: "resolvePreparation" | "queryPreparation",
) {
  const { requestId, targetItemId, hostId } = use;
  if (!hostId || hostId !== (await bridge.plugins()).hostId)
    throw new Error("宿主已更换，原现场待核对。");
  const input = { requestId, targetItemId };
  const reply = await bridge.setupAction(
    "creator-build",
    { chainId: "build", actionId, input },
    { requestId, hostId },
  );
  if (reply.items?.length !== 1) throw new Error("缺少唯一的取例回报。");
  const item = reply.items[0];
  const status = parsePreparationLookup(input, item.values);
  const notice =
    reply.message !== item.title &&
    (status.status !== "unknown" || reply.message !== status.reason)
      ? reply.message
      : undefined;
  return { status, notice };
}

export async function lookupPreparationBinding(bridge: Bridge, use: PreparationUse) {
  const { status } = await readPreparation(bridge, use, "resolvePreparation");
  if (status.status === "unknown") throw new Error(status.reason);
  return status;
}

// A previous version can still have an attempt after the studio dropped its
// active binding. Only the note may reach the inspector, never a capability.
export async function lookupPreparationNotice(bridge: Bridge, use: PreparationIdentity) {
  const { notice } = await readPreparation(bridge, use, "queryPreparation");
  return notice;
}

export async function retirePreparation(
  bridge: Bridge,
  use: PreparationUse,
  recovered?: StartResolution,
) {
  const { hostId, releaseId, requestId, targetItemId, confirmation } = use;
  if (!hostId || !releaseId) return false;
  if (use.managementOnly) return true;
  if (
    confirmation &&
    (confirmation.pluginId !== "creator-build" ||
      confirmation.chainId !== "build")
  )
    return false;
  const binding = await lookupPreparationBinding(bridge, use);
  if (binding.status !== "found") return true;
  const { sessionId, referenceId } = binding.sessionRef;
  if (confirmation) {
    const resolution = recovered ?? (await bridge.resolveStart?.(confirmation));
    if (
      !canRetireDraftUse(
        { ...confirmation, targetItemId, referenceId },
        resolution,
      )
    )
      return false;
  }
  const input = {
    requestId: releaseId,
    preparationRequestId: requestId,
    targetItemId,
    sessionId,
    referenceId,
  };
  const reply = await bridge.setupAction(
    "creator-build",
    { chainId: "build", actionId: "releaseSessionRef", input },
    { requestId, hostId },
  );
  if (reply.items?.length !== 1) return false;
  return (
    parseReleaseSessionResult(input, reply.items[0].values).status ===
    "released"
  );
}

export function confirmPreparations(
  draft: BuildDraft,
  ref: StartRef,
  targets?: ReadonlySet<string>,
): BuildDraft {
  if (!draft.preparationUses?.length) return draft;
  return {
    ...draft,
    preparationUses: draft.preparationUses.map((use) =>
      use.draftId === draftIdentity(draft) &&
      (!targets || targets.has(use.targetItemId)) &&
      !use.releaseId &&
      !use.managementOnly &&
      !use.awaitingResult
        ? { ...use, confirmation: ref, releaseId: crypto.randomUUID() }
        : use,
    ),
  };
}

const checking = new Map<string, Promise<void>>();
function pendingUses(storage: string, recovered?: StartResolution) {
  const current = buildDraftSchema.safeParse(readStoredDraft(storage)).data;
  return new Map(
    [...(current?.preparationUses ?? []), ...detachedPreparations(storage)]
      .filter(
        ({ releaseId, confirmation }) =>
          releaseId &&
          (!recovered ||
            (confirmation?.pluginId === recovered.pluginId &&
              confirmation.chainId === recovered.chainId &&
              confirmation.requestId === recovered.requestId &&
              confirmation.previewId === recovered.previewId)),
      )
      .map((use) => [use.releaseId!, use]),
  );
}

// The original studio may already be gone. A prior manual check can still
// be waiting on an older "unknown" reply. Let it finish, then reread the draft.
export async function reconcilePreparations(result: StartResolution) {
  if (
    result.pluginId !== "creator-build" ||
    result.chainId !== "build" ||
    result.status === "unknown"
  )
    return;
  for (const storage of preparationDraftKeys()) {
    const uses = pendingUses(storage, result);
    if (!uses.size) continue;
    await Promise.allSettled([...uses.keys()].map((id) => checking.get(id)));
    // A release failure stays visible and retryable under the same operation
    // ID. It cannot turn a final startup receipt back into a pending start.
    await checkRetirements(storage, result).catch(() => {});
  }
}

export async function checkRetirements(
  storage: string,
  recovered?: StartResolution,
) {
  await awaitDraftWrite(storage);
  const uses = pendingUses(storage, recovered);
  const failures: string[] = [];
  for (const [id, use] of uses) {
    try {
      let operation = checking.get(id);
      if (!operation) {
        operation = (async () => {
          if (!(await retirePreparation(window.qa, use, recovered)))
            throw new Error("原请求仍待核对，取例引用已保留。");
          await awaitDraftWrite(storage);
          const latest = buildDraftSchema.safeParse(
            readStoredDraft(storage),
          ).data;
          if (latest?.preparationUses?.some((row) => row.releaseId === id)) {
            const problem = writeStoredDraft(storage, {
              ...latest,
              preparationUses: latest.preparationUses.filter(
                (row) => row.releaseId !== id,
              ),
            });
            if (problem) throw new Error(problem);
            await awaitDraftWrite(storage);
          }
          if (detachedPreparations(storage).some((row) => row.releaseId === id))
            await acknowledgeDetachedPreparation(storage, id);
        })().finally(() => checking.delete(id));
        checking.set(id, operation);
      }
      await operation;
    } catch (e) {
      failures.push(e instanceof Error ? e.message : String(e));
    }
  }
  if (failures.length) throw new Error([...new Set(failures)].join("；"));
}

export async function queryAndroidTools(bridge: Bridge, use: PreparationUse) {
  if (use.releaseId || !use.hostId) throw new Error("原有取例引用已失效。");
  const { sessionId, referenceId } = await lookupPreparation(bridge, use);
  return bridge.setupAction(
    "creator-build",
    {
      chainId: "build",
      actionId: "queryAndroidTools",
      input: { sessionId, referenceId },
    },
    { hostId: use.hostId, requestId: use.requestId },
  );
}
