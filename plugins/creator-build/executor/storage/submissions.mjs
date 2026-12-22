import { join } from 'node:path';
import digest from '../core/content-digest.js';

// Files are indexed by the confirmed execution unit. Builder case IDs can
// repeat across groups and native task IDs can repeat across Creator versions.
export function submissionJournal({ directory, taskId, requestId, previewId, writeJson, signal, onEvidence, onFailure }) {
    const native = new Set();
    return ({ targetItemId, groupId, items, checkpoint, verify }) => {
        const pending = new Map();
        const hooks = {
            async beforeSubmit(input) {
                const { caseId, platformId, baselineTaskIds, outputPath, parametersDigest } = input;
                const selected = items.filter(item => item.target === platformId);
                if (!caseId || !platformId || !selected.length || !parametersDigest || !outputPath ||
                    !Array.isArray(baselineTaskIds) || pending.has(caseId)) throw new Error('提交意图与确认范围不匹配');
                if (signal?.aborted) throw new Error('RUN_STOP_REQUESTED');
                verify?.();
                const scope = { taskId, requestId, previewId, targetItemId, groupId, platformId,
                    members: selected.map(({ id, instanceId, caseId }) => ({ id, instanceId, caseId })) };
                const path = 'submissions/' + digest.contentDigest(scope);
                const intent = { ...scope, caseId, baselineTaskIds: [...baselineTaskIds], outputPath, parametersDigest };
                await writeJson(join(directory, path), 'intent.json', intent, { immutable: true });
                pending.set(caseId, { scope, path, intent });
                onEvidence?.('intent', path, intent);
                await checkpoint?.(true);
                verify?.();
                if (signal?.aborted) throw new Error('RUN_STOP_REQUESTED');
            },
            async onReceipt({ caseId, platformId, id, linkedTaskIds = [], parametersMatch }) {
                const prior = pending.get(caseId);
                if (!prior || prior.scope.platformId !== platformId || !Array.isArray(linkedTaskIds))
                    throw new Error('原生回执没有匹配的提交意图');
                const ids = [id, ...linkedTaskIds];
                if (new Set(ids).size !== ids.length || ids.some(value => typeof value !== 'string' || !value ||
                    prior.intent.baselineTaskIds.includes(value) || native.has(JSON.stringify([targetItemId, value]))))
                    throw new Error('原生回执重复或无法归属本次提交');
                for (const value of ids) native.add(JSON.stringify([targetItemId, value]));
                const receipt = { ...prior.scope, caseId, id, linkedTaskIds, parametersMatch,
                    intentDigest: digest.contentDigest(prior.intent) };
                await writeJson(join(directory, prior.path), 'receipt.json', receipt, { immutable: true });
                pending.delete(caseId);
                onEvidence?.('receipt', prior.path, receipt);
                await checkpoint?.(true);
            },
        };
        const guarded = method => async input => {
            try { return await hooks[method](input); }
            catch (error) {
                if (error.message !== 'RUN_STOP_REQUESTED') onFailure?.(method, error);
                throw error;
            }
        };
        return { beforeSubmit: guarded('beforeSubmit'), onReceipt: guarded('onReceipt') };
    };
}
