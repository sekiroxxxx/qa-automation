import { CreatorAccess } from '../connectors/creator-access.mjs';
import { pathKey, separate } from './lifecycle.mjs';
import { isAbsolutePath, sameInstallation, samePath } from '../shared/platform-paths.mjs';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const projectKey = path => pathKey(path) ?? path?.normalize().toLowerCase();
const sameTarget = (left, right) => {
    if (!left || !right) return false;
    return left.launchMode === right.launchMode &&
        left.version === right.version &&
        left.creationReceiptId === right.creationReceiptId &&
        left.template === right.template &&
        samePath(left.projectPath, right.projectPath) &&
        sameInstallation(left.creatorPath, right.creatorPath) &&
        (left.dashboardPath === undefined && right.dashboardPath === undefined ||
            sameInstallation(left.dashboardPath, right.dashboardPath));
};
const sameReservation = (left, right) =>
    left.targetItemId === right.targetItemId &&
    left.retainAfterBuild === right.retainAfterBuild &&
    left.defaultRetain === right.defaultRetain &&
    left.creationRequestId === right.creationRequestId &&
    sameTarget(left.target, right.target);

function requireId(value, field) {
    if (typeof value !== 'string' || !value.trim()) throw new Error('缺少有效的 ' + field);
    return value;
}

// Inputs come from the normalized plan. A template's directory need not exist
// yet. Never retain an executable plan, mutable draft or connection in a receipt.
function targetIdentity(target) {
    const { launchMode, version, creatorPath, dashboardPath, projectPath, creationReceiptId } = target;
    if (!['direct', 'dashboard'].includes(launchMode)) throw new Error('启动方式无效');
    function path(value) {
        if (typeof value !== 'string' || !isAbsolutePath(value)) throw new Error('使用登记需要目标绝对路径');
        return resolve(value);
    }
    return { launchMode, version: requireId(version, 'version'), creatorPath: path(creatorPath),
        ...(launchMode === 'dashboard' && { dashboardPath: path(dashboardPath) }), projectPath: path(projectPath),
        ...(creationReceiptId !== undefined && { creationReceiptId: requireId(creationReceiptId, 'creationReceiptId') }) };
}

function reservation(item, single) {
    const targetItemId = requireId(item.targetItemId, 'targetItemId');
    const target = targetIdentity(item.target);
    const template = item.project?.template ?? item.target.template;
    if (template !== undefined) target.template = requireId(template, 'template');
    const retainAfterBuild = item.retainAfterBuild === undefined ? item.target.retainAfterBuild : item.retainAfterBuild;
    if (retainAfterBuild !== undefined && typeof retainAfterBuild !== 'boolean') throw new Error('窗口保留意愿必须为布尔值');
    // Automatic discovery supplies a project plan even for a one-item batch.
    // An interactive plan can omit platformIds after selecting its cases.
    const defaultRetain = single && !item.project && !template && !(item.target.platformIds?.length > 1);
    const creationRequestId = item.creationRequestId === undefined ? undefined : requireId(item.creationRequestId, 'creationRequestId');
    return { targetItemId, target, retainAfterBuild, defaultRetain, creationRequestId };
}

function snapshot(row) {
    if (!row) return null;
    const { requestId, taskId, usageId, status, target } = row;
    return { requestId, taskId, usageId, status, target: { ...target }, ...targetUse(row) };
}

function targetUse({ targetItemId, usageId, status, sessionId }) {
    const use = { targetItemId, referenceId: usageId };
    if (status === 'attached') return { ...use, state: 'connected', sessionId };
    return { ...use, state: status === 'released' ? 'released' : 'registered' };
}

function preparationOwner(input) {
    const { draftId, targetItemId, bindingRev, requestId } = input;
    for (const [name, id] of Object.entries({ draftId, targetItemId, requestId })) requireId(id, name);
    if (!Number.isSafeInteger(bindingRev) || bindingRev < 0) throw new Error('目标关联代次无效');
    return { draftId, targetItemId, bindingRev, requestId };
}

function preparationSnapshot(row) {
    if (!row) return null;
    const { owner, target, sessionId, referenceId, observedAt, status, releaseRequested } = row;
    return { ...owner, target: { ...target }, status, ...(sessionId && {
        [row.managementOnly ? 'instanceRef' : 'sessionRef']: { sessionId, referenceId, observedAt },
    }),
        ...(releaseRequested && status !== 'released' && { pendingRelease: true }) };
}

function releasePreparation(row) {
    row.releaseRequested = true;
    if (!row.confirmations.size) row.status = 'released';
}

// A single executor's live relationships. The caller persists the registration
// snapshots in its admission record. Replaying an archive never restores control.
export class SessionRegistry {
    #tasks = new Map();
    #requests = new Map();
    access = new CreatorAccess();
    #disposing = new Set();
    #preparations = new Map();
    #lastReady = new Map();
    #latest = new Map();
    #bindings = new Map();
    #confirmations = new Map();
    #releases = new Map();
    #retained = new Map();

    registerTaskTargets({ requestId, taskId, targets, previewId }) {
        requireId(requestId, 'requestId');
        requireId(taskId, 'taskId');
        const confirmation = this.#confirmations.get(requestId);
        if (confirmation && (confirmation.status === 'not-accepted' || confirmation.previewId !== previewId))
            throw new Error('登记与原确认请求冲突或该请求已明确拒绝');
        if (!Array.isArray(targets) || !targets.length) throw new Error('任务需要至少一个使用目标');
        const items = targets.map(item => reservation(item, targets.length === 1));
        if (new Set(items.map(item => item.targetItemId)).size !== items.length) throw new Error('任务目标项重复');
        if (confirmation && confirmation.rows.some(row => !sameTarget(row.target,
            items.find(item => item.targetItemId === row.owner.targetItemId)?.target)))
            throw new Error('登记目标与确认引用不一致');
        const prior = this.#requests.get(requestId);
        if (prior || this.#tasks.has(taskId)) {
            if (!prior || prior.taskId !== taskId || prior.previewId !== previewId ||
                items.length !== prior.items.length || items.some((item, i) => !sameReservation(item, prior.items[i])))
                throw new Error('任务或请求号已用于不同的目标登记');
            return [...prior.rows.values()].map(snapshot);
        }
        for (const { target } of items) this.#checkDisposal(target.projectPath);
        // Validate the entire batch before making even its first row visible.
        const rows = new Map(items.map(item => [item.targetItemId, { ...item, requestId, taskId,
            usageId: randomUUID(), status: 'queued' }]));
        const batch = { taskId, requestId, previewId, items, rows };
        this.#tasks.set(taskId, batch);
        this.#requests.set(requestId, batch);
        return [...rows.values()].map(snapshot);
    }

    queryTaskTarget({ requestId, taskId, targetItemId, previewId }) {
        const batch = this.#requests.get(requestId);
        if (!batch || (taskId !== undefined && taskId !== batch.taskId) ||
            (previewId !== undefined && previewId !== batch.previewId)) return null;
        return snapshot(batch.rows.get(targetItemId));
    }

    taskTargetUses({ requestId, taskId }) {
        const batch = this.#tasks.get(taskId);
        if (!batch || batch.requestId !== requestId) throw new Error('任务与原始请求不一致');
        return [...batch.rows.values()].map(targetUse);
    }

    #taskRow({ requestId, taskId, targetItemId, usageId, referenceId }) {
        const row = this.#tasks.get(taskId)?.rows.get(targetItemId);
        if (!row || row.requestId !== requestId || (usageId !== undefined && usageId !== row.usageId) ||
            (referenceId !== undefined && referenceId !== row.usageId))
            throw new Error('任务、请求和版本项与使用登记不一致');
        return row;
    }

    beginTaskTarget(input) {
        const row = this.#taskRow(input);
        if (row.dispatched) throw new Error('该目标已派发');
        if (row.status === 'queued') row.status = 'dispatching';
        else if (row.status !== 'dispatching') throw new Error('该目标已接入或已结束');
        return snapshot(row);
    }

    finishTaskTarget(input) {
        const row = this.#taskRow(input);
        row.status = 'released';
        return snapshot(row);
    }

    taskActions(taskId) {
        const rows = this.#tasks.get(taskId)?.rows;
        if (!rows) return [];
        return [...rows.values()].filter(row => !row.cutoff && row.status !== 'released').map(row => {
            const retain = row.retainAfterBuild ?? row.defaultRetain;
            return { id: retain ? 'cancelRetention' : 'retainSession',
                title: retain ? '构建后安全关闭窗口' : '构建后保留窗口', targetId: row.targetItemId };
        });
    }

    setRetention(taskId, { actionId, targetId }) {
        const row = this.#tasks.get(taskId)?.rows.get(targetId);
        if (!row || !['retainSession', 'cancelRetention'].includes(actionId)) throw new Error('任务或目标项与保留请求不一致');
        if (row.cutoff || row.status === 'released') throw new Error('该版本项已进入收尾，无法更改保留意愿');
        row.retainAfterBuild = actionId === 'retainSession';
        return { taskId, targetItemId: targetId, status: 'accepted', retainAfterBuild: row.retainAfterBuild };
    }

    // Linearization point: no await between seeing the last accepted change,
    // protecting the retained handle and dropping the task's own usage.
    settle(input, session, protect = false) {
        const row = this.#taskRow(input);
        if (row.cutoff || row.status === 'released') throw new Error('该版本项已结算');
        if (row.status === 'attached' && (!session || this.access.current(session) !== row ||
            this.sessionId(session) !== row.sessionId)) throw new Error('不能处置其他任务的现场');
        row.cutoff = true;
        const requested = row.retainAfterBuild ?? row.defaultRetain;
        if (row.status !== 'attached') return { requested, retained: false };
        // A completed task's default handle follows the same verified editor
        // and version item. Explicit holds and other users remain independent.
        for (const previous of this.#retained.values()) {
            if (previous.implicit && previous.sessionId === row.sessionId && previous.targetItemId === row.targetItemId)
                this.#retained.delete(previous.referenceId);
        }
        const other = this.isInUse(session, row.usageId);
        if (!requested && !protect && !other) return { requested, retained: false };
        const result = { requested, retained: true };
        if (!other || row.retainAfterBuild === true) {
            const ref = { sessionId: row.sessionId, referenceId: randomUUID(), observedAt: new Date().toISOString() };
            this.#retained.set(ref.referenceId, { ...ref, taskId: row.taskId, requestId: row.requestId,
                implicit: row.retainAfterBuild === undefined && !protect,
                protectedDefault: row.retainAfterBuild === undefined && requested && protect,
                targetItemId: row.targetItemId, target: row.target, status: 'retained' });
            result.sessionRef = ref;
        }
        row.status = 'released';
        return result;
    }

    // A protected default hold is not an independent user reservation.
    // Keep its protection against automatic disposal, but move its single
    // management reference to the latest verified use after safe detach.
    followProtectedWindow(input, session) {
        const row = this.#taskRow(input);
        if (!row.cutoff || row.status !== 'released' || this.access.current(session) !== row ||
            row.retainAfterBuild !== undefined || !row.defaultRetain ||
            this.verifyProcessIdentity(session, row.target) !== row.sessionId) return;
        for (const hold of this.#retained.values()) {
            if (!hold.protectedDefault || hold.status !== 'retained' || hold.taskId === row.taskId ||
                hold.sessionId !== row.sessionId || hold.targetItemId !== row.targetItemId ||
                !sameTarget(hold.target, row.target)) continue;
            if (this.isInUse(session, row.usageId, hold.referenceId)) return;
            const ref = { sessionId: row.sessionId, referenceId: randomUUID(), observedAt: new Date().toISOString() };
            this.#retained.delete(hold.referenceId);
            Object.assign(hold, ref, { taskId: row.taskId, requestId: row.requestId });
            this.#retained.set(ref.referenceId, hold);
            return ref;
        }
    }

    confirmationReferences({ draftId, targets }) {
        const row = this.#lastReady.get(draftId);
        if (!row || row.status !== 'ready' || row.releaseRequested) return [];
        const { targetItemId, bindingRev, requestId } = row.owner;
        if (!targets.some(item => item.targetItemId === targetItemId && item.bindingRev === bindingRev &&
            sameTarget(targetIdentity(item.target), row.target))) return [];
        return [{ targetItemId, preparationRequestId: requestId, sessionId: row.sessionId, referenceId: row.referenceId }];
    }

    retainPreparation(ref) {
        const row = this.#preparations.get(ref.ownerRequestId);
        if (!this.liveReference(ref) || !row || row.managementOnly || row.referenceId !== ref.referenceId || row.confirmations.size)
            throw new Error('原准备窗口已失效或正在确认');
        row.retain = true;
    }

    verifyInstance(session, target) {
        if (!this.access.instance(session)) throw new Error('原现场没有已核验的身份');
        return this.access.connected(session, target).sessionId;
    }

    // Only a current in-process pair can authorize a live inspection. A
    // caller recovering an old result must go through the operation log.
    liveReference(input) {
        const { sessionId, referenceId, taskId, targetItemId, preparationRequestId } = input;
        if (!sessionId || !referenceId) return;
        const row = this.#retained.get(referenceId) ?? [...this.#preparations.values()].find(ref => ref.referenceId === referenceId);
        if (!row || row.sessionId !== sessionId || !['ready', 'retained', 'instance'].includes(row.status) || row.releaseRequested) return;
        const owner = row.owner ?? row;
        if ((taskId && taskId !== row.taskId) || (targetItemId && targetItemId !== owner.targetItemId) ||
            (preparationRequestId && preparationRequestId !== row.owner?.requestId) ||
            (input.ownerRequestId && input.ownerRequestId !== owner.requestId)) return;
        return { sessionId: row.sessionId, referenceId: row.referenceId, observedAt: row.observedAt,
            targetItemId: owner.targetItemId, ownerRequestId: owner.requestId, taskId: row.taskId,
            target: { ...row.target }, pinned: Boolean(row.confirmations?.size), managementOnly: row.managementOnly === true };
    }

    revokeReference(ref) {
        if (!this.liveReference(ref) || ref.pinned) throw new Error('现场引用已失效或正在确认');
        const row = this.#retained.get(ref.referenceId) ?? this.#preparations.get(ref.ownerRequestId);
        if (row.confirmations?.size) throw new Error('原取例引用正在确认');
        row.status = 'released';
        row.ended = true;
    }

    revokeSession(session, endedReferenceId) {
        const id = this.sessionId(session);
        if (!id) return;
        for (const row of [...this.#retained.values(), ...this.#preparations.values()]) {
            if (row.sessionId !== id) continue;
            row.status = 'released';
            if (row.referenceId === endedReferenceId) row.ended = true;
        }
    }

    releaseQueuedTargets({ requestId, taskId }) {
        const batch = this.#tasks.get(taskId);
        if (!batch || batch.requestId !== requestId) throw new Error('任务与原始请求不一致');
        const released = [];
        for (const row of batch.rows.values()) {
            if (row.status !== 'queued') continue;
            row.status = 'released';
            released.push(snapshot(row));
        }
        return released;
    }

    // Keep legacy (unregistered) callers on the original path. Once a task
    // has registered, no other target or stopped item may borrow its taskId.
    dispatchFor(taskId, targetItemId, target) {
        const batch = this.#tasks.get(taskId);
        if (!batch) return;
        if (targetItemId === undefined && batch.rows.size === 1) targetItemId = batch.items[0].targetItemId;
        const row = this.#taskRow({ taskId, requestId: batch.requestId, targetItemId });
        const expected = { ...row.target };
        delete expected.template;
        const actual = targetIdentity(target);
        if (row.target.template && !expected.creationReceiptId && !target.template) {
            if (!actual.creationReceiptId) throw new Error('模板目标接入缺少建项回执');
            if (row.creationRequestId && row.creationRequestId !== actual.creationReceiptId)
                throw new Error('建项回执并非本次登记的创建请求');
            delete actual.creationReceiptId;
        }
        if (!sameTarget(expected, actual) || (target.template && row.target.template !== target.template))
            throw new Error('实际接入目标与已登记目标不一致');
        const usage = this.beginTaskTarget(row);
        row.dispatched = true;
        return usage;
    }

    // CLI and legacy connection queues have no persistent task reservation.
    attachLocal(session, target) {
        this.#checkDisposal(target.projectPath);
        const row = { local: true, status: 'attached', usageId: randomUUID() };
        this.access.claim(session, target, row);
        return row.usageId;
    }

    releaseLocal(session, usageId) {
        const row = this.access.current(session);
        if (row?.local && row.usageId === usageId) row.status = 'released';
    }

    attachTaskTarget(input, session, configured = false) {
        const row = this.#taskRow(input);
        if (row.status !== 'dispatching') throw new Error('该目标没有待接入的使用登记');
        this.#checkDisposal(row.target.projectPath);
        const sessionId = this.access.claim(session, row.target, row);
        if (configured) row.defaultRetain = true;
        Object.assign(row, { sessionId, status: 'attached' });
        return snapshot(row);
    }

    lastPreparation(draftId) {
        const row = this.#lastReady.get(draftId);
        return row?.status === 'ready' ? preparationSnapshot(row) : null;
    }

    previousTemporaryWindow(draftId) {
        // The host may have released a stale binding before the next prepare.
        // Keep its last observed identity for E1, never to authorize a command.
        const row = this.#lastReady.get(draftId);
        return row && !row.retain ? preparationSnapshot(row) : null;
    }

    // Call only when real preparation starts, never on preview, query or tab change.
    beginPreparation(input) {
        const owner = preparationOwner(input);
        const target = targetIdentity(input.target);
        const existing = this.#preparations.get(owner.requestId);
        if (existing) {
            if (!isDeepStrictEqual(existing.owner, owner) || !sameTarget(existing.target, target) ||
                existing.retain !== (input.retain === true))
                throw new Error('取例请求号与原目标冲突');
            return preparationSnapshot(existing);
        }
        this.#checkDisposal(target.projectPath);
        const key = JSON.stringify([owner.draftId, owner.targetItemId]);
        const binding = this.#bindings.get(key);
        if (binding && (binding.owner.bindingRev > owner.bindingRev ||
            (binding.owner.bindingRev === owner.bindingRev && !sameTarget(binding.target, target))))
            throw new Error('取例请求的目标关联已过期或有冲突');
        if (binding?.status === 'instance') binding.status = 'released';
        const previous = this.#lastReady.get(owner.draftId);
        if (previous && (previous.owner.targetItemId !== owner.targetItemId ||
            previous.owner.bindingRev !== owner.bindingRev || !sameTarget(previous.target, target))) {
            if (!previous.retain) releasePreparation(previous);
            this.#lastReady.delete(owner.draftId);
        }
        const row = { owner, target, status: 'preparing', confirmations: new Set(), retain: input.retain === true };
        this.#bindings.set(key, row);
        this.#latest.set(owner.draftId, row);
        this.#preparations.set(owner.requestId, row);
        return preparationSnapshot(row);
    }

    // An observation on the old request, never a new live reference.
    recordRetirement({ requestId, sessionRef }, message) {
        const row = this.#preparations.get(requestId);
        if (row && row.referenceId === sessionRef.referenceId) row.retirementMessage = message;
    }

    retirementMessage({ requestId, targetItemId }) {
        const row = this.#preparations.get(requestId);
        if (row?.owner.targetItemId === targetItemId) return row.retirementMessage;
    }

    queryPreparation({ requestId, targetItemId }) {
        const entry = this.#preparations.get(requestId);
        const row = preparationSnapshot(entry);
        if (row?.targetItemId === targetItemId && row.sessionRef && !entry.ended)
            return { requestId, targetItemId, status: 'found', sessionRef: row.sessionRef };
        if (row?.targetItemId === targetItemId && row.status === 'instance')
            return { requestId, targetItemId, status: 'instance', instanceRef: row.instanceRef };
        return { requestId, targetItemId, status: 'unknown', reason: '未查到匹配的取例现场引用' };
    }

    // Only an explicit draft invalidation supplies the complete set of
    // bindings. Case selection in a preview is not evidence of removal.
    invalidateManagementReferences({ draftId, origin }) {
        if (!Array.isArray(origin?.targets)) return;
        const revisions = new Map(origin.targets.map(item => [item.targetItemId, item.bindingRev]));
        for (const row of this.#bindings.values()) {
            if (row.owner.draftId !== draftId || !['preparing', 'failed', 'instance'].includes(row.status)) continue;
            const revision = revisions.get(row.owner.targetItemId);
            if (revision !== undefined && revision <= row.owner.bindingRev) continue;
            row.managementInvalid = true;
            if (row.status === 'instance') row.status = 'released';
        }
    }

    preparing(requestId, targetItemId, target) {
        const row = this.#preparations.get(requestId);
        if (!row) return false;
        if (row.status !== 'preparing' || row.owner.targetItemId !== targetItemId ||
            !sameTarget(row.target, targetIdentity(target))) throw new Error('取例请求已处理或目标不一致');
        return true;
    }

    // The caller supplies the verified live handle after a successful observation.
    // A failed repeat leaves the previous reference intact.
    completePreparation(input, session) {
        const owner = preparationOwner(input);
        const row = this.#preparations.get(owner.requestId);
        if (!row || !isDeepStrictEqual(row.owner, owner) ||
            (input.target && !sameTarget(row.target, targetIdentity(input.target)))) throw new Error('取例请求归属不一致');
        if (row.status !== 'preparing') return preparationSnapshot(row);
        if (!session) {
            row.status = 'failed';
            return preparationSnapshot(row);
        }
        const { sessionId } = this.access.connected(session, row.target);
        Object.assign(row, { status: 'ready', sessionId, referenceId: randomUUID(), observedAt: new Date().toISOString() });
        if (this.#latest.get(owner.draftId) !== row) {
            if (!row.retain) releasePreparation(row);
            return preparationSnapshot(row);
        }
        const previous = this.#lastReady.get(owner.draftId);
        this.#lastReady.set(owner.draftId, row);
        if (previous && !previous.retain) releasePreparation(previous);
        return preparationSnapshot(row);
    }

    failRelease(input, ref) {
        const row = this.#reference({ ...ref, preparationRequestId: input.requestId, targetItemId: input.targetItemId });
        if (row.status !== 'ready' || row.confirmations.size) return;
        row.status = 'failed';
        if (this.#lastReady.get(input.draftId) === row) this.#lastReady.delete(input.draftId);
        delete row.referenceId;
        delete row.sessionId;
        delete row.observedAt;
    }

    completeInstance(input, session) {
        const owner = preparationOwner(input);
        const row = this.#preparations.get(owner.requestId);
        const key = JSON.stringify([owner.draftId, owner.targetItemId]);
        if (!session || !row || row.managementInvalid || row !== this.#bindings.get(key) || !isDeepStrictEqual(row.owner, owner) ||
            row.status !== 'failed' || !sameTarget(row.target, targetIdentity(input.target))) return;
        const { sessionId } = this.access.owned(session, row.target);
        Object.assign(row, { status: 'instance', managementOnly: true, sessionId, referenceId: randomUUID(), observedAt: new Date().toISOString() });
        return preparationSnapshot(row);
    }

    #reference(input) {
        const row = this.#preparations.get(input.preparationRequestId);
        if (!row?.referenceId || row.managementOnly || row.referenceId !== input.referenceId || row.sessionId !== input.sessionId ||
            row.owner.targetItemId !== input.targetItemId) throw new Error('取例引用不属于指定现场或目标项');
        return row;
    }

    releaseCompleted(requestId) {
        return this.#releases.get(requestId)?.status === 'released';
    }

    releaseSessionRef(input) {
        const { requestId, preparationRequestId, sessionId, referenceId, targetItemId } = input;
        requireId(requestId, 'requestId');
        if (requestId === preparationRequestId) throw new Error('解除操作必须使用独立请求号');
        const ref = { requestId, preparationRequestId, sessionId, referenceId, targetItemId };
        const row = this.#reference(ref);
        const prior = this.#releases.get(requestId);
        if (prior && prior !== row) throw new Error('解除操作号已用于其他引用');
        this.#releases.set(requestId, row);
        releasePreparation(row);
        return row.status === 'released' ? { ...ref, status: 'released' }
            : { ...ref, status: 'blocked', reason: '正在核对原请求的目标使用登记，暂缓解除' };
    }

    // Pin the exact prepared references before awaiting host persistence.
    // Only an authoritative refusal or independent registration of every
    // matching target can complete a pending transfer.
    beginConfirmation({ requestId, previewId, references }) {
        requireId(requestId, 'requestId');
        requireId(previewId, 'previewId');
        const rows = references.map(input => this.#reference(input));
        const existing = this.#confirmations.get(requestId);
        if (existing) {
            if (existing.previewId !== previewId || existing.rows.length !== rows.length ||
                rows.some((row, i) => existing.rows[i] !== row)) throw new Error('确认请求与原引用冲突');
            return existing.status;
        }
        if (!rows.length || rows.some(row => row.status !== 'ready' || row.releaseRequested) ||
            new Set(rows.map(row => row.owner.targetItemId)).size !== rows.length ||
            new Set(rows.map(row => row.owner.draftId)).size !== 1) throw new Error('待确认的取例引用无效');
        for (const row of rows) this.#checkDisposal(row.target.projectPath);
        for (const row of rows) row.confirmations.add(requestId);
        this.#confirmations.set(requestId, { previewId, rows, status: 'pending' });
        return 'pending';
    }

    resolveConfirmation({ requestId, previewId, taskId, status, sealed, targetUses }) {
        const entry = this.#confirmations.get(requestId);
        if (!entry || entry.previewId !== previewId) throw new Error('确认请求与预览不一致');
        if (entry.status !== 'pending') {
            if (status !== entry.status || taskId !== entry.taskId) throw new Error('确认结果与原回执冲突');
            return entry.status;
        }
        const batch = this.#requests.get(requestId);
        if (status === 'accepted') {
            if (!batch || batch.taskId !== taskId || batch.previewId !== previewId ||
                (targetUses !== undefined && !Array.isArray(targetUses))) return 'pending';
            for (const row of entry.rows) {
                const usage = batch.rows.get(row.owner.targetItemId);
                if (!usage || !sameTarget(usage.target, row.target)) return 'pending';
                // Publication can fail *after* in-memory registration. A rolled
                // back row cannot prove acceptance without the original receipt.
                if (targetUses !== undefined || usage.status === 'released') {
                    const proofs = targetUses?.filter(use => use.targetItemId === row.owner.targetItemId);
                    if (proofs?.length !== 1 || proofs[0].referenceId !== usage.usageId ||
                        !['registered', 'connected'].includes(proofs[0].state)) return 'pending';
                }
            }
        } else if (status !== 'not-accepted' || sealed !== true ||
            (batch && [...batch.rows.values()].some(row => row.dispatched || row.status !== 'released'))) return 'pending';
        for (const row of entry.rows) {
            row.confirmations.delete(requestId);
            if (row.releaseRequested || (status === 'accepted' && !row.retain)) releasePreparation(row);
        }
        Object.assign(entry, { status, taskId });
        return status;
    }

    assertCreationAvailable(project, requestId, targetItemId, internal) {
        for (const { rows } of this.#tasks.values()) {
            for (const row of rows.values()) {
                if (row.status === 'released' || separate(row.target.projectPath, project)) continue;
                if (internal && row.status === 'dispatching' && row.targetItemId === targetItemId &&
                    row.target.template && projectKey(row.target.projectPath) === projectKey(project) &&
                    (row.creationRequestId === requestId || (!row.creationRequestId && row.dispatched))) continue;
                throw new Error('建项目录与已登记的任务目标重叠');
            }
        }
        for (const row of [...this.#retained.values(), ...this.#preparations.values()])
            if (['ready', 'preparing', 'retained', 'instance'].includes(row.status) && !separate(row.target.projectPath, project))
                throw new Error('建项目录与其他使用者的工程重叠');
    }

    // Queued targets protect the original project before a session even exists.
    isInUse(session, exceptUsageId, exceptReferenceId) {
        const instance = this.access.instance(session);
        const project = instance?.projectPath ?? session.project ?? session.status().projectPath;
        const current = this.access.current(session);
        if (this.access.reading(session) || (current?.local && current.status === 'attached' &&
            current.usageId !== exceptUsageId)) return true;
        for (const { rows } of this.#tasks.values()) {
            for (const row of rows.values()) {
                if (row.status !== 'released' && !(row === current && row.usageId === exceptUsageId) &&
                    projectKey(row.target.projectPath) === projectKey(project)) return true;
            }
        }
        return this.hasWindowReference(session, exceptReferenceId);
    }

    hasWindowReference(session, exceptReferenceId) {
        const instance = this.access.instance(session);
        const project = instance?.projectPath ?? session.project ?? session.status().projectPath;
        for (const row of this.#retained.values()) {
            if (row.status === 'retained' && row.sessionId === instance?.sessionId &&
                row.referenceId !== exceptReferenceId) return true;
        }
        for (const row of this.#preparations.values()) {
            if (['ready', 'instance'].includes(row.status) && row.sessionId === instance?.sessionId &&
                (row.confirmations.size || row.referenceId !== exceptReferenceId)) return true;
            if (row.status === 'preparing' && projectKey(row.target.projectPath) === projectKey(project)) return true;
        }
        return false;
    }

    sessionId(session) { return this.access.instance(session)?.sessionId; }

    verifyProcessIdentity(session, target) {
        if (!this.access.instance(session)) throw new Error('原现场没有已核验的身份');
        return this.access.owned(session, target).sessionId;
    }

    usageId(session) {
        const row = this.access.current(session);
        return row?.status === 'attached' ? row.usageId : undefined;
    }

    attachedItem(session) {
        const row = this.access.current(session);
        return row?.status === 'attached' ? row.targetItemId : undefined;
    }

    finishUsingSession(session) {
        const row = this.access.current(session);
        if (row?.local) this.releaseLocal(session, row.usageId);
        else if (row?.status === 'attached') this.finishTaskTarget(row);
    }

    #checkDisposal(project) {
        if (this.#disposing.has(projectKey(project))) throw new Error('原现场已进入回收或交接，请稍后重试');
    }

    // Recheck after the last asynchronous probe. No new reservation may
    // slip between the final ownership check and the irreversible command.
    async dispose(session, usageId, action, reference, { localOnly = false } = {}) {
        const instance = this.access.instance(session);
        const project = instance?.projectPath ?? session.project ?? session.status().projectPath;
        if (!localOnly && instance && session.status().pid !== instance.pid) throw new Error('现场进程已变化，不能处置原窗口');
        this.#checkDisposal(project);
        if (usageId && usageId !== this.usageId(session)) throw new Error('本次使用关系已结束');
        if (reference && (!this.liveReference(reference) || reference.sessionId !== instance?.sessionId))
            throw new Error('现场引用已失效');
        if (this.isInUse(session, usageId, reference?.referenceId)) throw new Error('现场仍被其他使用关系持有');
        const key = projectKey(project);
        this.#disposing.add(key);
        try {
            const result = await action();
            if (['closed', 'handed-off'].includes(result?.state)) {
                this.finishUsingSession(session);
                this.revokeSession(session, reference?.referenceId);
            }
            return result;
        } finally {
            this.#disposing.delete(key);
        }
    }
}
