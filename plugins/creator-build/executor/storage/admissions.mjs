import { lstat, mkdir, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { commitDirectory, readJsonFile, safeRemove } from '../../shared/json.mjs';
import digest from '../core/content-digest.js';

const { contentDigest } = digest;
const read = path => readJsonFile(path);

// An exclusive request index fences duplicates, including ones from another
// plugin instance. Publication of the task directory is the commit point.
// An index left behind by a crash before publication is NOT permission to retry.
export function createAdmissionStore({ dataDirectory, outputDirectory }, pluginId, writeJson) {
    const directory = () => join(dataDirectory ?? outputDirectory, '.creator-starts');
    const filename = requestId => contentDigest({ pluginId, requestId }) + '.json';
    const identity = ({ chainId, requestId, id }) => ({ pluginId, chainId, requestId, previewId: id });

    async function assertUnused(requestId) {
        try { await lstat(join(directory(), filename(requestId))); }
        catch (error) {
            if (error.code === 'ENOENT') return;
            throw new Error('无法核对启动凭据，暂不派发', { cause: error });
        }
        throw new Error('请求编号已登记，不能再次启动，请按原请求和预览核对');
    }

    async function claim(entry) {
        try {
            await writeJson(directory(), filename(entry.requestId), entry, { immutable: true });
        } catch (error) {
            if (error.code === 'EEXIST') throw new Error('请求编号已登记，不能再次启动，请按原请求和预览核对');
            throw new Error('启动凭据写入失败，请核对原请求', { cause: error });
        }
    }

    async function publish({ request, preview }, task, targets, check) {
        const ref = identity(preview);
        const receipt = { ...ref, taskId: task.id, request, preview, targets, targetUses: task.targetUses };
        await mkdir(outputDirectory, { recursive: true });
        const staging = await mkdtemp(join(outputDirectory, '.admitting-'));
        try {
            await writeJson(staging, 'task.json', task);
            await writeJson(staging, 'admission.json', receipt);
            check();
            await claim({ ...ref, taskId: task.id, digest: contentDigest(receipt) });
            check();
            await commitDirectory(staging, join(outputDirectory, task.id));
        } catch (error) {
            await safeRemove(staging, { recursive: true }).catch(() => {});
            throw error;
        }
    }

    async function sealRejected(preview, reason) {
        // Only an exclusive, durable refusal proves this request cannot start.
        // Another writer's index (even an incomplete one) always wins.
        await claim({ ...identity(preview), status: 'not-accepted', sealed: true, reason });
    }

    async function resolveStart(requestId, previewId) {
        const chainId = /^(build|connect)-/.exec(previewId)?.[1];
        const ref = { pluginId, chainId: chainId ?? 'unknown', requestId, previewId };
        const unknown = () => ({ ...ref, status: 'unknown', reason: '无法唯一核实启动凭据，请保留原请求继续核对' });
        try {
            const entry = await read(join(directory(), filename(requestId)));
            if (entry.pluginId !== pluginId || entry.requestId !== requestId ||
                !['build', 'connect'].includes(entry.chainId) || (chainId && chainId !== entry.chainId)) return unknown();
            ref.chainId = entry.chainId;
            if (entry.previewId !== previewId) return unknown();
            if (entry.status === 'not-accepted' && entry.sealed === true && !entry.taskId &&
                typeof entry.reason === 'string' && entry.reason.trim())
                return { ...ref, status: 'not-accepted', sealed: true, reason: entry.reason };
            if (!/^[a-f\d-]{36}$/.test(entry.taskId)) return unknown();
            const receipt = await read(join(outputDirectory, entry.taskId, 'admission.json'));
            if (contentDigest(receipt) !== entry.digest || receipt.taskId !== entry.taskId ||
                Object.keys(ref).some(key => receipt[key] !== ref[key])) return unknown();
            return { ...ref, status: 'accepted', taskId: entry.taskId,
                ...(receipt.targetUses && { targetUses: receipt.targetUses }) };
        } catch { return unknown(); }
    }

    return { assertUnused, publish, sealRejected, resolveStart };
}
