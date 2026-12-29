import { randomUUID } from 'node:crypto';
import { previewPermits } from './preview-permits.mjs';
import { supportsTaskUses } from './task-uses.mjs';
import { confirmations } from './confirmation.mjs';

function targetsOf(plan) {
    if (plan.queue) return plan.queue.map(target => ({ targetItemId: target.versionItemId, target }));
    // Preserve omission: only the registry knows whether a prepared window is shared.
    if (plan.targets) return plan.targets.map(({ targetItemId, target, project, creationRequestId }) => {
        const { retainAfterBuild } = plan.request.target.versionItems.find(row => row.versionItemId === targetItemId);
        if (retainAfterBuild !== undefined && typeof retainAfterBuild !== 'boolean') throw new Error('构建后保留意愿无效');
        return { targetItemId, target, project, creationRequestId, retainAfterBuild };
    });
    return [{ target: plan.target, targetItemId: plan.singleTargetItemId,
        retainAfterBuild: plan.request.target.retainAfterBuild }];
}

// A single target still uses v1 definitions and unscoped groups. The private
// identity comes only from the checked host binding, never from a case ID.
function bindSingleTarget(plan, scope) {
    if (plan.targets || plan.queue || !plan.target) return;
    const bindings = scope?.origin?.targets;
    if (bindings === undefined || (Array.isArray(bindings) && !bindings.length)) return;
    const row = bindings?.[0];
    const explicit = plan.request.target.versionItemId;
    if (!Array.isArray(bindings) || bindings.length !== 1 || !scope.draftId ||
        typeof row?.targetItemId !== 'string' || !/^[a-z\d][\w.-]{0,199}$/i.test(row.targetItemId) ||
        !Number.isSafeInteger(row.bindingRev) || row.bindingRev < 0 ||
        (explicit !== undefined && explicit !== row.targetItemId)) throw new Error('单目标来源与本轮版本项不一致');
    plan.singleTargetItemId = row.targetItemId;
}

function registeredUses(rows, targets, task) {
    if (rows?.length !== targets.length || new Set(rows.map(row => row.usageId)).size !== targets.length)
        throw new Error('任务使用关系登记不完整');
    return targets.map(({ targetItemId }) => {
        const row = rows.find(item => item.targetItemId === targetItemId);
        if (!row || row.status !== 'queued' || row.taskId !== task.id || row.requestId !== task.requestId ||
            row.state !== 'registered' || row.sessionId || row.referenceId !== row.usageId ||
            typeof row.referenceId !== 'string' || !row.referenceId) throw new Error('任务使用关系与原请求不一致');
        return { targetItemId, referenceId: row.referenceId, state: row.state };
    });
}

// One serial owner spans admission, native work and cleanup. Preview permits
// and durable start receipts have different lifetimes from this owner.
export function createCreatorApplication({ sessions, store, planFor, verifyReceipt, prepare, createRun }) {
    const permits = previewPermits();
    const confirmed = confirmations(permits, sessions, store);
    let busy, closing, shuttingDown = false;

    function exclusive(action) {
        // An immutable terminal report may already be visible while the last
        // progress checkpoint is being flushed. Wait for that writer instead
        // of spuriously rejecting the next round or overlapping two owners.
        if (!shuttingDown && busy?.publishing?.()) return busy.done.then(() => exclusive(action));
        if (shuttingDown || busy) throw new Error('Creator 执行器正在准备、执行或收尾');
        const owner = {};
        busy = owner;
        owner.done = Promise.resolve().then(() => action(owner)).finally(() => { busy = undefined; });
        return owner.done;
    }

    const stamp = dependencies => sessions.stamp ? sessions.stamp(dependencies) : sessions.revision;
    const changed = ({ dependencies, revision }) => shuttingDown ||
        sessions.pendingFor?.(dependencies) || stamp(dependencies) !== revision;
    function controlled(id, source, action) {
        return sessions.lifecycle ? sessions.lifecycle.run(id, action, source) : action();
    }
    async function checkPlan(targets, plan, starting = false) {
        await sessions.checkAdmission?.('execute', targets);
        if (!sessions.checkAdmission && sessions.uncertain) throw new Error('上一轮现场待确认：' + sessions.uncertain);
        if (starting) {
            for (const target of targets) {
                if (target.creationReceiptId) await verifyReceipt(target.creationReceiptId, target);
            }
        }
        // A waiting connection only observes identity. A later close still
        // performs its own live Builder check in closeOwned.
        const identityOnly = !!plan.queue && targets.every(target => target.cleanup === 'wait');
        await sessions.checkOwnedTargets?.(targets, { identityOnly });
        const paths = new Set(targets.filter(t => t.launchMode === 'dashboard').map(t => t.dashboardPath));
        for (const path of paths) await sessions.refreshDashboard?.(path);
        if (shuttingDown) throw new Error('执行器正在退出');
    }

    function checkTargetSupport(plan, targets) {
        const retain = plan.request.target.retainAfterBuild;
        if (retain !== undefined && retain !== false && (retain !== true || !plan.singleTargetItemId))
            throw new Error('请在对应的 Creator 版本项上指定构建后保留');
        if (plan.singleTargetItemId && !supportsTaskUses(sessions)) throw new Error('无法独立登记单目标使用关系');
        if (targets.some(row => row.retainAfterBuild) &&
            (!supportsTaskUses(sessions) || !sessions.settleTaskTarget || !sessions.sessionAction))
            throw new Error('当前版本不支持构建后保留，请更新执行器');
    }

    async function preview(input, scope) {
        const request = structuredClone(input);
        scope = structuredClone(scope);
        if (scope?.chainId && scope.chainId !== request.chainId) throw new Error('草稿链路与预览请求不一致');
        const ticket = permits.begin(request, scope ?? request);
        try {
            const plan = await planFor(request);
            const result = structuredClone(plan.preview);
            if (result.canStart) {
                try {
                    await exclusive(async () => {
                        bindSingleTarget(plan, scope);
                        const targets = targetsOf(plan);
                        checkTargetSupport(plan, targets);
                        const dependencies = targets.map(item => item.target);
                        await checkPlan(dependencies, plan);
                        permits.issue(ticket, { plan, targets, dependencies, revision: stamp(dependencies),
                            references: plan.queue ? [] : confirmed.referencesFor(targets, scope) });
                    });
                    return result;
                } catch (error) {
                    result.canStart = false;
                    result.reason = error.message;
                }
            }
            permits.discard(ticket);
            if (!result.diagnostics?.length && result.reason) result.diagnostics = [{
                code: 'CREATOR_PREVIEW_BLOCKED', reason: result.reason, status: 'blocked',
            }];
            return result;
        } catch (error) {
            permits.discard(ticket);
            throw error;
        }
    }

    async function admit(permit) {
        const { plan, targets, dependencies } = permit;
        checkTargetSupport(plan, targets);
        const check = () => {
            if (changed(permit)) throw new Error('执行现场已变化，请重新预览');
        };
        await checkPlan(dependencies, plan, true);
        check();
        await store.assertUnused(plan.preview.requestId);
        check();
        const run = createRun(plan);
        const { task } = run;
        const ref = { requestId: task.requestId, taskId: task.id };
        let registered = false;
        try {
            // Only versioned requests carry stable, caller-defined target IDs.
            // Legacy adapters without the registry must never assert ownership.
            if (targets[0].targetItemId && sessions.registerTaskTargets) {
                if (!supportsTaskUses(sessions)) throw new Error('版本项使用登记能力不完整，暂不派发');
                const rows = await sessions.registerTaskTargets({ ...ref, previewId: plan.preview.id, targets });
                registered = true;
                task.targetUses = registeredUses(rows, targets, task);
            }
            const initial = structuredClone(task);
            await store.publish(plan, initial, targets, check);
            return { run, initial };
        } catch (error) {
            if (registered) await sessions.releaseQueuedTargets(ref);
            throw error;
        }
    }

    async function start(id) {
        if (shuttingDown) throw new Error('执行器正在退出');
        const permit = confirmed.take(id);
        const { preview } = permit.plan;
        async function refuse(error) {
            await confirmed.sealRefusal(permit, error.message);
            if (permit.references.length) await confirmed.resolveStart(preview.requestId, id);
            throw error;
        }
        if (busy?.publishing?.()) await busy.done;
        if (busy || shuttingDown) return refuse(new Error('Creator 执行器正在准备、执行或收尾'));
        const accepted = Promise.withResolvers();
        let entered = false;
        const done = exclusive(owner => controlled('task-' + preview.requestId,
            { kind: 'task', requestId: preview.requestId }, async () => {
            entered = true;
            let admission;
            try { admission = await admit(permit); }
            catch (error) { return refuse(error); }
            const { run, initial } = admission;
            owner.stop = run.stop;
            owner.publishing = run.publishing;
            try {
                if (permit.references.length) confirmed.settle({ requestId: preview.requestId, previewId: id, status: 'accepted',
                    taskId: initial.id, targetUses: initial.targetUses });
            } catch (error) {
                run.task.errors.push(error.message);
                run.stop();
            }
            if (changed(permit)) run.stop();
            accepted.resolve(initial);
            await run.execute();
        }));
        done.catch(async error => {
            if (!entered) {
                // The lifecycle journal failed before admission. Seal refusal
                // through the same exclusive index used by all other failures.
                await refuse(error).catch(accepted.reject);
            } else accepted.reject(error);
        });
        return accepted.promise;
    }

    return {
        preview, start, exclusive, invalidateDraft: permits.invalidateDraft, resolveStart: confirmed.resolveStart,
        beginConfirmation: confirmed.begin, cancelConfirmation: confirmed.cancel,
        async prepareCases(input, scope) {
            const request = structuredClone(input);
            if (scope?.chainId && scope.chainId !== request.chainId) throw new Error('草稿链路与取例请求不一致');
            const { draftId, inputRev, bindingRev } = scope ?? request;
            const owner = bindingRev === undefined ? undefined : { draftId, bindingRev };
            return exclusive(async slot => {
                permits.invalidateDraft({ draftId, inputRev, chainId: request.chainId });
                const controller = new AbortController();
                slot.operationId = randomUUID();
                slot.stop = () => controller.abort();
                if (shuttingDown) slot.stop();
                return controlled('prepare-' + (request.requestId || slot.operationId), { kind: 'prepare', controlId: slot.operationId, requestId: request.requestId,
                    targetItemId: request.targetItemId, version: request.target?.version, projectPath: request.target?.projectPath }, () => prepare(request, owner, controller.signal));
            });
        },
        stopPreparation(operationId) {
            if (shuttingDown || !operationId || busy?.operationId !== operationId) throw new Error('原取例已结束或已切换');
            busy.stop();
        },
        shutdown() {
            if (closing) return closing;
            shuttingDown = true;
            permits.close();
            closing = Promise.resolve().then(async () => {
                busy?.stop?.();
                await busy?.done.catch(() => {});
                await confirmed.close();
                await sessions.shutdown();
            }).catch(error => {
                // The host can roll back a settings change. Reopen the entry
                // point, never the consumed permits or uncertain windows.
                shuttingDown = false;
                closing = undefined;
                throw error;
            });
            return closing;
        },
    };
}
