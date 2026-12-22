// Draft binding is host metadata, never reconstructed from a collection,
// project name, or a historical task. A pinned permit can outlive the draft.
export function confirmations(permits, sessions, store) {
    const pinned = new Map();
    // Reserve at confirmation, including cancellations that cannot be written.
    const attempted = new Set();
    // A consumed permit must never become startable again. Keep only the
    // identity needed to reconcile a live reference if the first read fails.
    const pendingRefusals = new Map();

    function referencesFor(items, scope) {
        if (!scope?.draftId || !items[0]?.targetItemId || !sessions.confirmationReferences) return [];
        const bindings = scope.origin?.targets ?? [];
        const targets = items.map(({ targetItemId, target }) => ({
            targetItemId, target, bindingRev: bindings.find(row => row.targetItemId === targetItemId)?.bindingRev,
        }));
        return sessions.confirmationReferences({ draftId: scope.draftId, targets });
    }

    function begin({ previewId, requestId }) {
        const existing = pinned.get(previewId);
        if (existing) {
            if (existing.plan.preview.requestId !== requestId) throw new Error('确认请求与原预览不匹配');
            return;
        }
        const permit = permits.consume(previewId, requestId);
        const id = permit.plan.preview.requestId;
        if (attempted.has(id)) throw new Error('该请求已确认，请按原请求和预览核对');
        const refs = permit.references;
        if (refs.length) sessions.beginConfirmation({ requestId: id, previewId, references: refs });
        attempted.add(id);
        pinned.set(previewId, permit);
    }

    function take(previewId) {
        if (!pinned.has(previewId)) begin({ previewId });
        const permit = pinned.get(previewId);
        pinned.delete(previewId);
        return permit;
    }

    function settle(result) {
        const status = sessions.resolveConfirmation(result);
        if (status !== result.status) throw new Error('原草稿的任务使用关系仍待核对');
    }

    async function resolveStart(requestId, previewId) {
        const result = await store.resolveStart(requestId, previewId);
        if (result.status !== 'unknown' && pendingRefusals.get(previewId) === requestId) {
            settle(result);
            pendingRefusals.delete(previewId);
        }
        return result;
    }

    async function sealRefusal(permit, reason) {
        const { preview } = permit.plan;
        if (permit.references.length) pendingRefusals.set(preview.id, preview.requestId);
        await store.sealRejected(preview, reason).catch(() => {});
    }

    async function cancel({ requestId, previewId }) {
        const permit = pinned.get(previewId);
        if (permit && permit.plan.preview.requestId === requestId) {
            pinned.delete(previewId);
            await sealRefusal(permit, '确认未完成，未派发任务');
        }
        return resolveStart(requestId, previewId);
    }

    async function close() {
        for (const [previewId, { plan }] of pinned)
            await cancel({ requestId: plan.preview.requestId, previewId });
    }
    return { referencesFor, begin, take, settle, sealRefusal, resolveStart, cancel, close };
}
