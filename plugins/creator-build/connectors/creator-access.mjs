import { randomUUID } from 'node:crypto';
import { canonicalAppPath, normalizePathKey as normalizePath, samePath } from '../shared/platform-paths.mjs';

export const appKey = path => normalizePath(canonicalAppPath(path));
export const installationKey = item => JSON.stringify([
    item.launchMode,
    appKey(item.creatorPath),
    item.version,
    normalizePath(item.projectPath),
    item.dashboardPath ? appKey(item.dashboardPath) : undefined,
    item.creationReceiptId,
]);

// One live owner per launcher handle. A stored identity is evidence, never a command.
export class CreatorAccess {
    #instances = new WeakMap();
    #using = new WeakMap();

    instance(session) { return this.#instances.get(session); }
    current(session) { return this.#using.get(session); }
    reading(session) {
        const status = this.current(session)?.status;
        return status === 'reading' || status === 'returned' || status === 'checking';
    }

    connected(session, target) {
        const status = session.status();
        if (status.state !== 'connected' || status.actualVersion !== target.version ||
            !samePath(status.projectPath, target.projectPath) || (status.processState && status.processState !== 'running'))
            throw new Error('现场尚未核实版本和工程');
        return this.#recordInstance(session, target, status);
    }

    // Used for a process whose launch was confirmed, independently of its CDP
    // readiness. This never verifies access to the editor or its Builder.
    owned(session, target) {
        const status = session.status();
        if (!Number.isSafeInteger(status.pid) || status.pid <= 0 || !samePath(status.projectPath, target.projectPath) ||
            ['closed', 'handed-off', 'unbound'].includes(status.state) || status.processState === 'closed' ||
            (status.actualVersion !== undefined && status.actualVersion !== target.version))
            throw new Error('原进程身份已失效或与目标不一致');
        return this.#recordInstance(session, target, status);
    }

    #recordInstance(session, target, status) {
        let instance = this.#instances.get(session);
        if (!instance) {
            instance = { sessionId: randomUUID(), projectPath: target.projectPath, version: target.version, pid: status.pid,
                installation: appKey(target.creatorPath), startedAt: session.startedAt, directory: session.directoryIdentity };
            this.#instances.set(session, instance);
        }
        if (!samePath(instance.projectPath, target.projectPath) || instance.version !== target.version || instance.pid !== status.pid ||
            instance.installation !== appKey(target.creatorPath) || instance.startedAt !== session.startedAt ||
            instance.directory !== session.directoryIdentity)
            throw new Error('现场身份发生变化');
        return instance;
    }

    claim(session, target, use) {
        const current = this.current(session);
        if (current && current.status !== 'released') throw new Error('原任务仍持有该现场');
        const { sessionId } = this.connected(session, target);
        this.#using.set(session, use);
        return sessionId;
    }

    // Only pass reader to the observing business. The coordinator owns take.
    // Neither a serialized observation nor a previously returned reader is a grant.
    openReader(session, target) {
        const use = { status: 'reading' };
        const key = installationKey(target);
        const page = session.page;
        const generation = session.status().connectionGeneration;
        const sessionId = this.claim(session, target, use);
        const verify = () => {
            const status = session.status();
            if (installationKey(target) !== key || this.current(session) !== use || session.page !== page || page?.isClosed?.() ||
                status.connectionGeneration !== generation || this.connected(session, target).sessionId !== sessionId)
                throw new Error('原 Creator 窗口已变化');
            return status;
        };
        const reader = Object.freeze({
            identity() {
                if (use.status !== 'reading') throw new Error('只读使用关系已结束');
                try {
                    const { actualVersion, projectPath, pid, processState, state } = verify();
                    return Object.freeze({ actualVersion, projectPath, pid, processState, state });
                } catch {
                    use.status = 'released';
                    throw new Error('读取时原 Creator 身份已失效');
                }
            },
            release() {
                if (use.status !== 'reading') return false;
                use.status = 'returned';
                return true;
            },
        });
        return {
            reader,
            async take(recheck, attach) {
                if (use.status !== 'returned') throw Object.assign(new Error('尚未归还或已完成交接'), { expiredUse: true });
                use.status = 'checking';
                try {
                    verify();
                    if (recheck) await recheck();
                    verify();
                    // No await between comparison and the next owner's claim.
                    use.status = 'released';
                    return attach();
                } finally {
                    use.status = 'released';
                }
            },
            cancel() {
                if (use.status === 'reading' || use.status === 'returned') use.status = 'released';
            },
        };
    }
}
