import { appKey, installationKey } from '../connectors/creator-access.mjs';
import { randomUUID } from 'node:crypto';
import { Lifecycle, separate, assertInteractive, localConfiguration, windowEffect } from './lifecycle.mjs';
import { confirmedExitText, windowReasons, windowReasonText } from '../connectors/launcher/window-observation.mjs';
import { dashboardReceipt } from '../connectors/launcher/dashboard-ownership.mjs';
import { startCreator, startDashboard } from '../connectors/launcher/index.mjs';
import { processes, readApp, sameInstallation, samePath } from '../connectors/launcher/host.mjs';
import { assertBuilderIdle, createBuildUse } from './index.mjs';
import { checkRecovery, checkHistorical } from './recovery.mjs';
import { SessionRegistry } from './session-registry.mjs';
import { SessionActions } from './session-actions.mjs';
import history from './core/evidence/history-checks.js';

export const activeQueueReason = 'Builder 队列有在途任务，请在任务结束后重试';

export class CreatorSessions {
    constructor({ direct = startCreator, dashboard = startDashboard, assertIdle = assertBuilderIdle, projectReceipt,
        inspectPreparationWindow, dataDirectory, outputDirectory, processList } = {}) {
        this.startCreator = direct;
        this.startDashboard = dashboard;
        this.assertIdle = assertIdle;
        this.projectReceipt = projectReceipt;
        this.inspectPreparationWindow = inspectPreparationWindow;
        this.retainedVersions = new Map();
        this.registry = new SessionRegistry();
        this.operations = new SessionActions(this);
        this.shutdownRetries = new Set();
        this.retiring = new Set();
        this.detachedDashboards = new Map();
        this.recoveredAudits = new WeakMap();
        this.dataDirectory = dataDirectory;
        this.outputDirectory = outputDirectory;
        this.processList = processList ?? processes;
        this.lifecycle = new Lifecycle(dataDirectory);
        this.changes = 0;
    }

    // Compatibility for v1 embedders. Production permits use resource epochs.
    get revision() { return this.changes; }
    set revision(value) { this.changes = value; this.lifecycle.touch(); }
    changed(session, dashboard) {
        this.changes++;
        this.lifecycle.touch(session?.project, dashboard);
    }
    stamp(targets) { return this.lifecycle.stamp(targets); }
    protected(session) { return this.lifecycle.blocker([this.lifecycle.sources.get(session) ?? { projectPath: session?.project }]); }
    get pending() { return this.lifecycle.holds.values().next().value; }
    pendingFor(targets) { return this.lifecycle.blocker(targets); }
    afterFailure(target) {
        // A classified conflict can be isolated. Absence of evidence never
        // authorizes continuation after an unclassified dispatch failure.
        if (!this.lifecycle.holds.size) return 'stop';
        const blocker = this.pendingFor([target]);
        if (!blocker) return 'continue';
        return windowEffect(blocker) || localConfiguration(blocker.audit) ? 'skip' : 'stop';
    }
    async recheck(id) {
        const row = this.lifecycle.holds.get(id);
        if (!row) throw new Error('原现场已更新，请刷新状态');
        await this.reconcile(row);
        return this.lifecycle.snapshot();
    }

    registerTaskTargets(input) { return this.registry.registerTaskTargets(input); }
    taskTargetUses(input) { return this.registry.taskTargetUses(input); }
    queryTaskTarget(input) { return this.registry.queryTaskTarget(input); }
    beginTaskTarget(input) { return this.registry.beginTaskTarget(input); }
    finishTaskTarget(input) { return this.registry.finishTaskTarget(input); }
    releaseQueuedTargets(input) { return this.registry.releaseQueuedTargets(input); }
    queryPreparation(input) { return this.registry.queryPreparation(input); }
    releaseSessionRef(input) { return this.operations.release(input); }
    confirmationReferences(input) { return this.registry.confirmationReferences(input); }
    beginConfirmation(input) { return this.registry.beginConfirmation(input); }
    resolveConfirmation(input) { return this.registry.resolveConfirmation(input); }
    taskActions(taskId) { return this.registry.taskActions(taskId); }
    taskAction(taskId, request) { return this.operations.taskAction(taskId, request); }
    sessionAction(actionId, input) { return this.operations.run(actionId, input); }
    bindProjectCreation(service) {
        this.projectCreation = service;
        this.projectReceipt ??= (id, target) => service.receipt(id, target);
    }

    handleFor(sessionId) {
        if (this.session && this.registry.sessionId(this.session) === sessionId) return this.session;
        for (const { session } of this.retainedVersions.values())
            if (this.registry.sessionId(session) === sessionId) return session;
    }

    // This is a management handle, not a successful preparation or a task use.
    // Only the exact request that reached this instance may expose it.
    boundInstance({ target, requestId, targetItemId }) {
        const key = installationKey(target);
        for (const entry of this.retainedVersions.values()) {
            if (entry.requestId !== requestId || entry.targetItemId !== targetItemId || entry.installationKey !== key) continue;
            const status = entry.session.status();
            if (status.processState === 'closed' || ['closed', 'handed-off', 'unbound'].includes(status.state) ||
                !Number.isSafeInteger(status.pid) || status.pid <= 0 || !samePath(status.projectPath, target.projectPath) ||
                (status.actualVersion && status.actualVersion !== target.version)) return;
            return entry.session;
        }
    }

    forgetHandle(session, handedOff = false) {
        if (session.status().state === 'closed') {
            for (const row of this.lifecycle.holds.values()) {
                if (row.session === session && row.audit?.stage === 'close') this.lifecycle.resolve(row);
            }
        }
        const forgetDashboard = dashboard => {
            if (!handedOff || !dashboard) return;
            if (dashboard === this.dashboard) this.keepDashboard = true;
            for (const entry of this.detachedDashboards.values())
                if (entry.dashboard === dashboard) entry.keepDashboard = true;
        };
        for (const [key, entry] of this.retainedVersions) {
            if (entry.session !== session) continue;
            forgetDashboard(entry.dashboard);
            this.retainedVersions.delete(key);
        }
        if (this.session === session) {
            forgetDashboard(this.buildDashboard);
            this.clearCurrent();
        }
        this.registry.revokeSession(session);
        this.changed(session);
    }

    async inspectSession(session, target) {
        if (this.protected(session) || this.shutdownRetries.has(session)) throw new Error('原现场存在待核对操作');
        await session.connect({ timeoutMs: 8000 });
        this.registry.verifyInstance(session, target);
        await this.assertIdle(session);
        await this.verifyRecoveredAudit(session);
        const evidence = this.inspectPreparationWindow
            ? await this.inspectPreparationWindow(session) : await session.inspectWindow?.();
        this.registry.verifyInstance(session, target);
        if (this.protected(session) || session.status().processState !== 'running' ||
            (evidence && evidence.automationOwned !== true)) throw new Error('无法确认当前 Creator 控制权');
        const safeToClose = evidence?.automationOwned === true && evidence.safeToClose === true &&
            evidence.humanEditing === false && evidence.loginPending === false;
        const reasons = (evidence?.reasons ?? []).filter(code => windowReasons.has(code));
        if (evidence?.humanEditing) reasons.push('editing');
        if (evidence?.loginPending) reasons.push('login');
        if (!safeToClose && !reasons.length) reasons.push('unverified');
        return { safeToClose: safeToClose && !reasons.length, reasons, frameCount: evidence?.frameCount };
    }

    async settleTaskTarget(input) {
        const row = this.queryTaskTarget(input);
        if (!row || row.taskId !== input.taskId) throw new Error('无法确认本版的任务使用关系');
        if (row.status !== 'attached') {
            const result = this.registry.settle(input);
            return { ...result, status: 'not-connected', reason: '本版尚未核实 Creator 窗口' };
        }
        const session = this.handleFor(row.sessionId);
        if (!session || session !== this.session) throw new Error('收尾目标与当前 Creator 不一致');
        // Legacy connectors keep their own explicit disposition. The production
        // launcher supplies inspectWindow, including a fail-closed result when
        // it cannot verify the absence of user intervention.
        const inspect = this.inspectPreparationWindow || session.inspectWindow;
        let protect = false, reason, windowCheck;
        if (inspect) {
            try {
                windowCheck = await this.inspectSession(session, row.target);
                protect = !windowCheck.safeToClose;
                if (protect) reason = windowReasonText(windowCheck.reasons) + '，保留窗口，未发出关闭请求';
            } catch (error) {
                if (session.status().state === 'closed') {
                    this.finishTaskTarget(input);
                    this.forgetHandle(session);
                    return { status: 'closed', retained: false, reason: '原窗口已退出，无法保留' };
                }
                if (error.code === history.activeQueueCode)
                    throw Object.assign(new Error(activeQueueReason, { cause: error }), { activeQueue: true, owned: session });
                throw error;
            }
        }
        const result = this.registry.settle(input, session, protect);
        if (!result.retained) {
            return { ...result, status: 'not-requested' };
        }
        const key = this.retainedKey ?? JSON.stringify([row.targetItemId, this.key]);
        this.retainedVersions.set(key, { targetItemId: row.targetItemId, session, installationKey: this.key,
            dashboard: this.buildDashboard, configured: result.requested || this.retainedVersions.get(key)?.configured });
        this.retainedKey = key;
        try {
            if (!inspect && result.requested) await this.inspectSession(session, row.target);
            const status = await session.disconnect();
            if (status.state === 'closed') {
                this.forgetHandle(session);
                return { status: 'closed', retained: false, reason: '保留期间窗口已退出' };
            }
            if (status.state !== 'disconnected' || status.processState !== 'running')
                throw new Error('断开后原窗口是否可用尚未核实');
            if (windowCheck && result.requested && !result.sessionRef && !this.protected(session)) {
                const ref = this.registry.followProtectedWindow(input, session);
                if (ref) result.sessionRef = ref;
            }
            if (!result.sessionRef) {
                const why = this.protected(session) ? '原窗口有待核对操作' : '原窗口另有使用或保留关系';
                reason = [reason, why + '，本次未取得管理引用'].filter(Boolean).join('。');
            }
            return { ...result, status: result.requested ? 'retained' : 'protected', ...(windowCheck && { windowCheck }),
                ...(reason && { reason }) };
        } catch (error) {
            this.uncertain = error.message;
            throw Object.assign(error, { outcome: 'unknown' });
        }
    }

    // Opt in only with an actual draft/target association. The v1 path has
    // no draft identity, so it cannot infer "previous" from the visible tab.
    async beginPreparation(input, signal) {
        await this.checkAdmission('prepare', [input.target]);
        if (signal?.aborted) throw Object.assign(new Error('已停止取例'), { outcome: 'stopped' });
        const previous = this.registry.previousTemporaryWindow(input.draftId);
        const row = this.registry.beginPreparation(input);
        if (previous && row.status === 'preparing' &&
            (previous.targetItemId !== input.targetItemId || previous.bindingRev !== input.bindingRev) &&
            separate(previous.target.projectPath, input.target.projectPath)) {
            // Release the draft reference now. Inspect the previous instance only
            // once this preparation finishes, outside the next target's critical path.
            this.retireAfter = { requestId: input.requestId, previous, signal };
        }
        return row;
    }

    completePreparation(input, session) {
        if (session && (session !== this.session || this.preparationRequestId !== input.requestId ||
            installationKey(input.target) !== this.key))
            throw new Error('取例回报不属于当前已核验的现场');
        const result = this.registry.completePreparation(input, session);
        if (this.retireAfter?.requestId === input.requestId) {
            const { previous, signal } = this.retireAfter;
            this.retireAfter = undefined;
            const previousSession = this.handleFor(previous.sessionRef.sessionId);
            const entry = [...this.retainedVersions.values()].find(item => item.session === previousSession);
            // A new preparation can retire only a temporary window. The
            // previous version may have been configured interactively.
            if (previousSession && !entry?.configured && !signal?.aborted && !this.protected(previousSession) &&
                !this.registry.isInUse(previousSession) && (this.inspectPreparationWindow || previousSession.inspectWindow)) {
                const cleanup = this.retireTemporary(previousSession, previous, signal);
                this.retiring.add(cleanup);
                if (entry) entry.retirement = cleanup;
                cleanup.finally(() => {
                    if (entry) delete entry.retirement;
                    this.retiring.delete(cleanup);
                });
            }
        }
        return result;
    }

    async retireTemporary(session, previous, signal) {
        let note, inspected = false;
        try {
            const evidence = await this.inspectSession(session, previous.target);
            inspected = true;
            // A task can reserve this editor during inspection. Only the actual
            // quit needs an exclusive lock, and it has an independent receipt.
            if (!signal?.aborted && evidence.safeToClose && !this.protected(session) && !this.registry.isInUse(session)) {
                const result = await this.registry.dispose(session, undefined, () => this.lifecycle.retire(session));
                note = confirmedExitText(result.closeReport?.request);
            } else {
                note = (evidence.safeToClose ? '已停止或窗口仍在使用' : windowReasonText(evidence.reasons)) +
                    '，未发出关闭请求，保留原窗口';
            }
        } catch (error) {
            // Report only to the old preparation. Never block the new one.
            note = error.closeReport ? error.message : !inspected || error.closeIssued === false
                ? '未能核实窗口或队列，未发出关闭请求，请核对原窗口'
                : '关闭请求是否发出及退出结果均未确认，请核对原窗口';
        } finally {
            this.registry.recordRetirement(previous, note);
            if (session.status().state === 'closed') this.forgetHandle(session);
            else if (!['disconnected', 'handed-off', 'unbound'].includes(session.status().state)) {
                try { await session.disconnect(); }
                catch { this.changed(session); }
            }
        }
    }

    get uncertain() { return this.pending?.reason; }

    set uncertain(reason) {
        // Failures without an audit (including a failed disconnect) must not
        // inherit permission to recover from an earlier observation.
        this.hold(reason);
    }

    hold(reason, audit, session = this.session) {
        // Closing or reconnecting may discover another API error before
        // reaching the native recheck. Keep that earlier native obligation.
        const previous = this.recoveredAudits.get(session)?.audit;
        if (previous?.stage === 'idle' && previous.native && ['idle', 'connection'].includes(audit?.stage)) audit = previous;
        if (audit?.stage === 'idle') {
            const same = [...this.lifecycle.holds.values()].find(row => row.session === session && row.audit?.stage === 'idle');
            if (same) {
                if (audit.native && !same.audit.native) {
                    same.audit = audit;
                    this.changed(session);
                }
                return same;
            }
        }
        this.changes++;
        return this.lifecycle.hold(reason, audit, session);
    }

    async reconcile(pending = this.pending) {
        if (pending?.audit?.stage === 'dashboard' || pending?.audit?.stage === 'register' ||
            (pending?.historical && pending.source.stage === 'starting' && pending.source.launchId)) {
            const { source, audit } = pending;
            pending.scope = undefined;
            try {
                const proof = pending.proof ?? await this.dashboardProof(source.dashboardPath, audit?.id ?? source.launchId);
                if (!proof || proof.stage !== (audit?.stage ?? 'dashboard')) return;
                if (proof.stage === 'dashboard') {
                    if (proof.target.taskId !== source.taskId || !samePath(proof.target.project, source.projectPath) ||
                        proof.target.version !== source.version) return;
                    if (proof.receipt.accepted === true) {
                        // Proving that Dashboard opened an editor grants no new
                        // Creator handle. Protect that project until its owner exits.
                        const owner = proof.receipt.process;
                        if (!owner?.startedAt || !owner.pid) return;
                        pending.proof = proof;
                        const current = (await this.processList()).find(row => row.pid === owner.pid);
                        if (current) {
                            pending.scope = current.startedAt === owner.startedAt ? 'editor' : undefined;
                            pending.detail = '原 Creator 已启动，请保存并退出原窗口后再核验';
                            return;
                        }
                    } else if (proof.receipt.accepted !== false && !proof.receipt.stopped) return;
                }
                this.lifecycle.resolve(pending);
            } catch (error) { pending.detail = error.message; }
            return;
        }
        if (pending?.audit?.stage === 'project-create') {
            try {
                const record = await this.projectCreation.reconcile(pending.audit.requestId);
                if (['created','blocked','stopped'].includes(record?.status)) this.lifecycle.resolve(pending);
            } catch (error) { pending.detail = error.message; }
            return;
        }
        const endedHere = !pending?.historical && pending?.audit?.missingReport &&
            pending.operation !== this.lifecycle.current;
        if (pending?.historical || endedHere) {
            try {
                const current = this.lifecycle.read(pending.operation.operationId);
                const result = await checkHistorical(pending, current, this.outputDirectory, this.processList, endedHere);
                if (result === 'safe') this.lifecycle.resolve(pending);
                else pending.scope = result;
            } catch (error) { pending.scope = undefined; pending.detail = error.message; }
            return;
        }
        if (!pending?.audit || !pending.session) return;
        pending.detail = undefined;
        const { session, audit } = pending;
        if (audit.stage === 'submission' && !audit.recheckBuild && session.status().state === 'disconnected') return;
        pending.scope = undefined;
        if (session.status().state === 'handed-off') return;
        if (session.status().state === 'unbound' || audit.stage === 'close') {
            // Never reconnect an instance after giving up control.
            try {
                const exited = session.status().state === 'closed' || await session.checkProcess?.() === 'closed';
                if (exited && (audit.stage === 'close' || await checkRecovery(session, audit, true) === 'safe')) {
                    this.lifecycle.resolve(pending);
                    this.forgetHandle(session);
                }
            } catch (error) { pending.detail = error.message; }
            return;
        }
        let result;
        try {
            if (session.status().state !== 'closed') {
                try { await session.connect({ timeoutMs: 8000 }); }
                catch (error) { if (session.status().state !== 'closed') throw error; }
            }
            const { state, processState, actualVersion, projectPath } = session.status();
            const closed = state === 'closed' && processState === 'closed';
            if (!closed && (state !== 'connected' || actualVersion !== session.version || !samePath(projectPath, session.project))) return;
            if ((audit.stage === 'idle' && !audit.native) || audit.stage === 'connection') {
                if (closed && audit.stage !== 'connection') return;
                if (!closed) {
                    if (audit.identity && (audit.identity.creatorVersion !== actualVersion || !samePath(audit.identity.projectPath, projectPath))) return;
                    await this.assertIdle(session);
                }
                result = 'safe';
            } else {
                result = await checkRecovery(session, audit, closed);
            }
        } catch (error) {
            pending.detail = error.message;
        } finally {
            if (!['closed', 'handed-off'].includes(session.status().state)) {
                try { await session.disconnect(); }
                catch (error) { pending.detail = error.message; result = 'unknown'; }
            }
        }
        if (!this.lifecycle.holds.has(pending.id)) return;
        if (result !== 'safe') {
            pending.scope = result;
            return;
        }
        if (![...this.lifecycle.holds.values()].some(other => other !== pending && other.session === session))
            this.registry.finishUsingSession(session);
        if (session.status().state === 'closed' && this.session === session) this.clearCurrent(true);
        else if (audit.navigationChanged || audit.pageClosed || (audit.stage === 'idle' && audit.native))
            this.recoveredAudits.set(session, pending);
        this.lifecycle.resolve(pending);
        this.changes++;
    }

    async verifyRecoveredAudit(session) {
        const prior = this.recoveredAudits.get(session);
        if (!prior) return;
        try {
            if (await checkRecovery(session, prior.audit, false) !== 'safe')
                throw new Error(prior.audit.native ? 'Builder 队列状态再次变化，请重新核对' : 'Builder 页面再次变化，请重新核对');
        } catch (error) {
            this.hold(prior.reason, prior.audit, session);
            throw error;
        }
    }

    // disconnect() detaches CDP before refreshing processState. Only that
    // last probe changes running to unknown. Never infer that the PID exited.
    #detachedAfterRead(session, before, error) {
        if (before?.processState !== 'running' || !Number.isSafeInteger(before.pid) || before.pid <= 0 ||
            error.session !== session || this.registry.usageId(session) || this.protected(session)) return;
        const after = session.status();
        if (after.pid === before.pid && after.state === 'disconnected' && after.processState === 'unknown')
            return after;
    }

    async checkOwnedTargets(targets, { identityOnly = false } = {}) {
        const keys = new Set(targets.map(installationKey));
        const owned = new Map([...this.retainedVersions.values()]
            .filter(entry => keys.has(entry.installationKey)).map(entry => [entry.session, entry.readOnlyHandoff]));
        if (this.session && !this.protected(this.session) && (!targets.length || keys.has(this.key))) owned.set(this.session, false);
        for (const [session, readOnlyHandoff] of owned) {
            const { state: initial, processState } = session.status();
            if (['closed', 'handed-off'].includes(initial)) {
                this.forgetHandle(session, initial === 'handed-off');
                continue;
            }
            if (this.shutdownRetries.has(session)) throw new Error('上次退出未完成，请先核对原窗口');
            // A parked handle may have lost only the final process reading.
            // Until it is known, there is no connection to open or clean up.
            if (initial === 'disconnected' && processState === 'unknown' && session.checkProcess && !this.protected(session)) {
                this.changed(session);
                const current = await session.checkProcess();
                if (current === 'closed' && session.status().state === 'closed') {
                    this.forgetHandle(session);
                    continue;
                }
                if (current !== 'running') throw new Error('请确认原 Creator 窗口及构建状态后重新预览');
            }
            let verified;
            try {
                await session.connect({ timeoutMs: 8000 });
                if (!identityOnly) await this.assertIdle(session);
                await this.verifyRecoveredAudit(session);
                if (readOnlyHandoff && initial === 'disconnected') verified = session.status();
            } catch (error) {
                if (session.status().state !== 'closed') {
                    this.changed(session);
                    throw new Error(error.code === history.activeQueueCode ? activeQueueReason : '请确认原 Creator 窗口及构建状态后重新预览', { cause: error });
                }
            } finally {
                // A process can disappear between the queue read and detach.
                // Invalidate the old preview even when detach itself succeeded.
                if (!['closed', 'handed-off'].includes(session.status().state)) {
                    try { await session.disconnect(); }
                    catch (error) {
                        // Refuse this preview, but keep the parked handle for
                        // another identity check if only the PID read failed.
                        if (this.#detachedAfterRead(session, verified, error)) this.changed(session);
                        else this.uncertain = error.message;
                        throw error;
                    }
                }
                const final = session.status().state;
                if (['closed', 'handed-off'].includes(final)) this.forgetHandle(session, final === 'handed-off');
            }
        }
    }

    async checkAdmission(operation = 'execute', destination) {
        const targets = Array.isArray(destination) ? destination : destination ? [{ projectPath: destination }] : [];
        if (operation === 'create') {
            const handles = new Set([...this.retainedVersions.values()].map(entry => entry.session));
            if (this.session) handles.add(this.session);
            for (const owned of handles)
                if (!['closed','handed-off'].includes(owned.status().state) && !separate(owned.project, destination))
                    throw new Error('建项目录与当前 Creator 工程重叠');
        }
        if (operation === 'query' && (sameInstallation(destination, this.dashboardPath) || this.detachedDashboards.has(appKey(destination)))) return;
        for (const pending of [...this.lifecycle.holds.values()]) {
            if (!this.lifecycle.conflicts(pending, targets, operation)) continue;
            await this.reconcile(pending);
        }
        const pending = this.lifecycle.blocker(targets, operation);
        if (operation === 'query' && [...this.lifecycle.holds.values()].every(row => windowEffect(row) || localConfiguration(row.audit))) return;
        if (!pending) return;
        const { session, audit, reason } = pending;
        const target = session?.version ? ' Creator ' + session.version + ' ' + session.project : '';
        const help = audit?.stage === 'configuration' ? '请核对原工程配置，切勿重复写入'
            : audit?.stage === 'submission'
            ? '请核对原生构建及联动任务，确认结束后重新预览，切勿重复提交'
            : audit?.stage === 'builder-opening' ? '请核对原 Builder 是否已打开，再重新预览'
            : audit?.stage === 'close' ? '尚未确认原进程退出，可解除本次绑定'
            : pending.scope === 'editor' ? '请检查原窗口，回到原页面或保存并关闭该窗口后重新预览'
            : audit?.stage === 'observation' ? '请核对原窗口与任务状态，再重新预览或检查模板'
                : '请先核对原请求和窗口状态';
        const summary = audit?.navigationChanged ? 'Builder 页面发生变化'
            : audit?.stage === 'builder-opening' ? 'Builder 开窗结果未确认'
            : audit?.pageClosed || audit?.stage === 'connection' ? '编辑器或 Builder 连接已断开'
            : audit?.stage === 'submission' ? '原生构建或联动任务尚未核实'
            : audit?.stage === 'idle' ? activeQueueReason : reason;
        throw new Error('上一轮现场待确认' + target + '：' + summary + '。' + help);
    }

    clearCurrent(forget = false) {
        if (forget) this.retainedVersions.delete(this.retainedKey);
        this.session = undefined;
        this.key = undefined;
        this.retainedKey = undefined;
        this.buildDashboard = undefined;
        this.preparationRequestId = undefined;
    }

    useRetained(key, entry) {
        entry.readOnlyHandoff = false;
        this.session = entry.session;
        this.key = entry.installationKey;
        this.retainedKey = key;
        this.buildDashboard = entry.dashboard;
    }

    retainedKeyFor(installation) {
        const matches = [...this.retainedVersions].filter(([, entry]) =>
            entry.installationKey === installation && ['connected', 'disconnected'].includes(entry.session.status().state));
        return matches.length === 1 ? matches[0][0] : undefined;
    }

    // A read failed without dispatching anything. Drop only this use. Keep
    // the verified handle for a fresh attempt, without a close or handoff.
    async detachCurrent(readOnlyHandoff = false) {
        const owned = this.session;
        if (!owned) return;
        const status = await this.release(undefined, undefined, readOnlyHandoff);
        if (status?.state === 'closed') this.forgetHandle(owned);
        else {
            const key = this.retainedKey ?? this.key;
            this.retainedVersions.set(key, { ...this.retainedVersions.get(key),
                installationKey: this.key, session: owned, dashboard: this.buildDashboard, readOnlyHandoff });
            this.clearCurrent();
        }
        return status;
    }

    async parkCurrent() {
        if (!this.retainedKey) return false;
        const state = this.session.status().state;
        if (state === 'closed' || state === 'handed-off') this.clearCurrent(true);
        else {
            if (state !== 'disconnected') await this.release();
            this.clearCurrent();
        }
        return true;
    }

    async handoff() {
        if (!this.session || this.session.status().state === 'closed') return;
        if (this.protected(this.session)) throw new Error('原现场仍待核对');
        if (this.shutdownRetries.has(this.session)) throw new Error('上次交接待核实，不能重复交接');
        try {
            const session = this.session;
            const status = await this.registry.dispose(session, this.registry.usageId(session), () => this.lifecycle.disposition(session, 'handoff', () => session.handoff()));
            if (this.buildDashboard && this.buildDashboard === this.dashboard) this.keepDashboard = true;
            this.clearCurrent(true);
            return status;
        }
        catch (error) {
            // The operator may have closed the editor since the last disconnect.
            if (this.session.status().state !== 'closed') throw error;
        }
    }

    async refreshDashboard(path, query = false) {
        const active = sameInstallation(this.dashboardPath, path);
        const parked = this.detachedDashboards.get(appKey(path));
        const dashboard = active ? this.dashboard : parked?.dashboard;
        if (!dashboard?.ensureConnected) return;
        let state;
        try { state = await dashboard.ensureConnected(); }
        catch (error) {
            this.changed(undefined, path);
            throw error;
        }
        if (state !== 'connected') this.changed(undefined, path);
        if (!query && state !== 'closed' && dashboard.pendingOperation)
            throw new Error('Dashboard 原请求待核对');
        if (state === 'closed') {
            await dashboard.retire?.();
            if (active) this.dashboard = this.dashboardPath = undefined;
            this.detachedDashboards.delete(appKey(path));
            if (!query && dashboard.pendingOperation) throw new Error('Dashboard 已退出，请核对上一条建项或启动请求');
        } else if (!active) {
            if (this.dashboard) await this.finishDashboard(true);
            this.detachedDashboards.delete(appKey(path));
            this.dashboard = dashboard;
            this.dashboardPath = path;
            this.keepDashboard = parked.keepDashboard;
        }
    }

    async dashboardProof(path, requestId) {
        const existing = sameInstallation(this.dashboardPath, path) ? this.dashboard : this.detachedDashboards.get(appKey(path))?.dashboard;
        if (existing) {
            if (await existing.ensureConnected?.() === 'closed') {
                await existing.retire?.();
                if (this.dashboard === existing) this.dashboard = this.dashboardPath = undefined;
                this.detachedDashboards.delete(appKey(path));
                this.changed(undefined, path);
                return;
            }
            return existing.reconcileOperation?.(requestId);
        }
        if (this.startDashboard === startDashboard) {
            const proof = await dashboardReceipt(await readApp(path, 'dashboard'), requestId);
            if (proof) return proof;
        }
        // Reattachment can inspect the original renderer, never start another instance.
        const dashboard = await this.startDashboard({ dashboardPath: path, timeoutMs: 15000,
            dataDirectory: this.dataDirectory, inspectOnly: true });
        this.detachedDashboards.set(appKey(path), { dashboard, keepDashboard: true });
        return dashboard.reconcileOperation?.(requestId);
    }

    async dashboardFor(path, operation = 'execute', destination, signal) {
        await this.checkAdmission(operation, operation === 'query' ? path : destination);
        if (this.dashboard && !sameInstallation(this.dashboardPath, path)) await this.finishDashboard(true);
        await this.refreshDashboard(path, operation === 'query');
        if (!this.dashboard) {
            try { this.dashboard = await this.startDashboard({ dashboardPath: path, timeoutMs: 120000, dataDirectory: this.dataDirectory, signal }); }
            catch (error) {
                if (error.outcome === 'unknown') this.uncertain = error.message;
                throw error;
            }
            this.dashboardPath = path;
            this.keepDashboard = false;
        }
        if (operation !== 'execute' || ['prepare', 'configuration'].includes(this.lifecycle.current?.kind))
            this.keepDashboard = true;
        if (operation !== 'query' && this.dashboard.pendingOperation) throw new Error('Dashboard 上一条请求仍待核实');
        return this.dashboard;
    }

    async finishDashboard(preserve) {
        if (!this.dashboard) return;
        const dashboard = this.dashboard;
        if (!preserve && !this.pending && [...this.retainedVersions.values()].some(entry =>
            entry.dashboard === dashboard && entry.session.status().state !== 'closed')) return;
        const detach = preserve || this.keepDashboard || this.pending || dashboard.pendingOperation || dashboard.borrowed;
        const result = detach ? await dashboard.disconnect() : await dashboard.close();
        if (detach && dashboard.ensureConnected)
            this.detachedDashboards.set(appKey(this.dashboardPath), { dashboard, keepDashboard: this.keepDashboard });
        this.dashboard = undefined;
        this.dashboardPath = undefined;
        return { pid: dashboard.pid, state: detach ? 'disconnected' : result?.state ?? 'closed' };
    }

    async openVersionItem(item, taskId, onStatus, signal) {
        const versionItemId = item.versionItemId;
        const creation = {};
        const owned = await this.acquire(item, taskId, { targetItemId: versionItemId, connectionOnly: true, signal,
            onStatus(status) {
                if (status.creationRequestId) creation.creationRequestId = status.creationRequestId;
                if (status.creationReceiptId) creation.creationReceiptId = status.creationReceiptId;
                onStatus?.({ ...creation, ...status });
            } });
        await this.lifecycle.leaveProject();
        // Transfer the verified handle to this queue, retaining the original process identity for close.
        const scoped = status => ({ ...creation, ...status, taskId, versionItemId });
        const { key, buildDashboard } = this;
        const usageId = this.registry.usageId(owned);
        this.clearCurrent(true);
        const assertCurrent = () => {
            if (!usageId || usageId !== this.registry.usageId(owned) || ['closed', 'unbound', 'handed-off'].includes(owned.status().state))
                throw new Error('原接入使用关系已结束');
        };
        return {
            status: () => scoped(owned.status()),
            connect: async () => {
                assertCurrent();
                await owned.connect();
                return scoped(owned.status());
            },
            disconnect: async () => {
                assertCurrent();
                return scoped(await owned.disconnect());
            },
            handoff: async () => {
                assertCurrent();
                return scoped(await this.registry.dispose(owned, usageId, () => this.lifecycle.disposition(owned, 'handoff', () => owned.handoff())));
            },
            close: async () => {
                assertCurrent();
                try { return scoped(await this.closeOwned(owned, usageId)); }
                catch (error) {
                    // The queue is about to drop its handle. A busy window is
                    // still ours, and can be checked again once its task ends.
                    if (error.activeQueue) Object.assign(this, { session: owned, key, buildDashboard });
                    throw error;
                }
            },
        };
    }

    acquire(target, taskId, options) {
        return this.#open(target, taskId, options, false);
    }

    // Trusted coordinator only. Pass just the reader to non-building code.
    openTarget(target, taskId, options) {
        return this.#open(target, taskId, options, true);
    }

    async #open(target, taskId, {
        targetItemId, requestId, retainWindow = Boolean(targetItemId && requestId), connectionOnly = false,
        settlePrevious = false, onStatus, signal,
    } = {}, split) {
        if (this.registry.access.reading(this.session))
            throw new Error('原现场正在读取身份');
        const preparing = this.registry.preparing(requestId, targetItemId, target);
        await this.checkAdmission('execute', [target]);
        const usage = this.registry.dispatchFor(taskId, targetItemId, target);
        const source = { launchMode: target.launchMode, version: target.version, projectPath: target.projectPath, creatorPath: target.creatorPath,
            dashboardPath: target.dashboardPath, targetItemId, taskId, ...(requestId && { requestId }) };
        await this.lifecycle.leaveProject();
        this.lifecycle.stage('connection', source);
        if (this.session && this.protected(this.session)) {
            // Never hand off or close an unrelated protected handle on a target switch.
            if (!this.retainedKey) this.retainedVersions.set(this.key, { session: this.session,
                installationKey: this.key, dashboard: this.buildDashboard });
            this.clearCurrent();
        }
        if (connectionOnly && target.template && this.projectCreation) {
            if (target.launchMode !== 'dashboard' || target.creationReceiptId) throw new Error('新建工程必须指定 Dashboard 且不能同时使用旧回执');
            target = await this.projectCreation.createForConnection(target, taskId, onStatus, signal);
        }
        const { platformIds, agcServiceConfigPath, replaceAgcServiceConfig, ...installation } = target;
        let receipt;
        if (target.creationReceiptId !== undefined) {
            if (target.launchMode !== 'dashboard' || !this.projectReceipt)
                throw new Error('工程创建回执需要通过 Dashboard 核对');
            receipt = await this.projectReceipt(target.creationReceiptId, target);
        }
        const key = installationKey(installation);
        const connectionAudit = { stage: 'connection', identity: { creatorVersion: target.version, projectPath: target.projectPath } };
        const canDetachConnection = error => !connectionOnly && ['blocked', 'stopped'].includes(error.outcome) &&
            error.session === this.session && this.session.status().processState === 'running';
        // Retention controls what happens after use. An automatic run may still
        // reuse the verified window prepared for this exact version item.
        const reusable = (connectionOnly || !targetItemId || !retainWindow || preparing || usage) && this.retainedKeyFor(key);
        const configuring = ['prepare', 'configuration'].includes(this.lifecycle.current?.kind);
        const retainedKey = connectionOnly || (!targetItemId && !configuring) ? reusable : reusable || JSON.stringify([targetItemId, key]);
        if (connectionOnly) {
            const previous = reusable ? this.retainedVersions.get(reusable)?.session : this.key === key && this.session;
            if (previous && this.registry.hasWindowReference(previous))
                throw Object.assign(new Error('该窗口仍有准备或保留引用，不能交给接入队列'), { outcome: 'blocked' });
        }
        // Preserve the verified process independently of whether CDP or
        // discovery succeeds. A later request never borrows an earlier receipt.
        const remember = session => {
            if (!(retainWindow || configuring) || !retainedKey || !session) return;
            this.retainedKey = retainedKey;
            this.retainedVersions.set(retainedKey, {
                targetItemId, requestId, installationKey: key, session, dashboard: this.buildDashboard,
                configured: configuring || this.retainedVersions.get(retainedKey)?.configured,
            });
        };
        const input = { ...installation, signal, taskId, ...(retainWindow && { onOwned: remember }), versionItemId: targetItemId || taskId + '.version', timeoutMs: 120000, onStatus };
        const assertNotStopped = () => {
            if (signal?.aborted) throw Object.assign(new Error('已停止后续接入，未启动 Creator'), { outcome: 'stopped' });
        };
        assertNotStopped();
        const sameTarget = !target.template && this.key === key
            && (!this.retainedKey || this.retainedKey === retainedKey);
        if (!sameTarget) {
            if (split && this.session && this.registry.usageId(this.session))
                throw new Error('前一使用者仍持有 Creator 窗口');
            if (!await this.parkCurrent()) {
                // An identity read of B must not probe Builder or close A.
                if (split && !settlePrevious) await this.detachCurrent();
                else if (targetItemId && !connectionOnly) await this.closeCurrent();
                else {
                    await this.handoff();
                    this.clearCurrent(true);
                }
            }
            const retained = !target.template && retainedKey && this.retainedVersions.get(retainedKey);
            if (retained?.retirement) await retained.retirement;
            if (retained && this.retainedVersions.get(retainedKey) === retained) this.useRetained(retainedKey, retained);
        }
        if (['handed-off', 'unbound', 'closed'].includes(this.session?.status().state)) this.forgetHandle(this.session, true);
        if (this.session) {
            if (this.shutdownRetries.has(this.session)) throw new Error('上次退出未完成，请先核对原窗口');
            await this.lifecycle.enterProject(target.projectPath);
            remember(this.session);
            onStatus?.({ taskId, versionItemId: targetItemId, requestedVersion: target.version,
                projectPath: target.projectPath, state: 'connecting' });
            try {
                await this.session.connect({ timeoutMs: 120000, signal });
                // Connection and observation alone don't authorize navigation,
                // preference changes or a build. Close is checked separately.
                if (!connectionOnly && !split && this.session.inspectWindow) {
                    try { await assertInteractive(this.session, signal, this.lifecycle.current?.kind === 'prepare' ? {} : undefined); }
                    catch (error) {
                        throw Object.assign(error, { outcome: error.outcome === 'stopped' ? 'stopped' : 'blocked', preserve: true });
                    }
                }
                await this.verifyRecoveredAudit(this.session);
                if (!connectionOnly || this.recoveredAudits.get(this.session)?.audit.native !== true)
                    this.recoveredAudits.delete(this.session);
                onStatus?.({ ...this.session.status(), taskId, versionItemId: targetItemId });
            } catch (error) {
                if (this.session.status().state !== 'closed') {
                    // Reconnecting skips the launcher's beforeObservation marker.
                    // Neither read dispatches work. Never bypass a pending recheck.
                    const readOnly = ['cdp-endpoint', 'editor-ready', 'playwright'].includes(error.stage);
                    if ((error.beforeObservation || readOnly || error.outcome === 'stopped') && canDetachConnection(error) &&
                        !this.recoveredAudits.has(this.session)) error.preserve = true;
                    if (!error.preserve && !this.protected(this.session)) this.hold(error.message, connectionAudit);
                    if (error.preserve) await this.detachCurrent();
                    else if (this.session.status().state === 'connected') await this.release();
                    throw error;
                }
                this.clearCurrent(true);
            }
        }
        if (!this.session) {
            assertNotStopped();
            this.key = key;
            try {
                if (target.launchMode === 'dashboard') {
                    this.buildDashboard = await this.dashboardFor(target.dashboardPath, 'execute', [target], signal);
                    if (usage && !connectionOnly) this.keepDashboard = true;
                    assertNotStopped();
                    await this.lifecycle.enterProject(target.projectPath);
                    assertNotStopped();
                    input.launchId = randomUUID();
                    this.lifecycle.stage('starting', { ...source, launchId: input.launchId });
                    if (receipt) this.session = await this.buildDashboard.openCreatedProject(input, receipt);
                    else if (target.template) this.session = await this.buildDashboard.openCreatorFromTemplate(input);
                    else this.session = await this.buildDashboard.openCreator(input);
                } else {
                    this.buildDashboard = undefined;
                    assertNotStopped();
                    await this.lifecycle.enterProject(target.projectPath);
                    assertNotStopped();
                    input.onDirectLaunch = pid => {
                        if (pid !== undefined) source.pid = pid;
                        this.lifecycle.stage('starting', source);
                    };
                    input.onOwned = owned => {
                        if (retainWindow) remember(owned);
                        // Product identity is known before the potentially long
                        // editor connection. Record it for exit-only recovery.
                        try {
                            Object.assign(source, { pid: owned.status().pid, startedAt: owned.startedAt,
                                directoryIdentity: owned.directoryIdentity });
                            this.lifecycle.stage('starting', source);
                        } catch (error) {
                            throw Object.assign(error, { outcome: 'unknown', session: owned });
                        }
                    };
                    this.session = await this.startCreator(input);
                }
                if (connectionOnly) {
                    const status = this.session.status();
                    if (status.taskId !== taskId || status.versionItemId !== targetItemId)
                        throw Object.assign(new Error('接入会话的任务或版本项编号不匹配'), { session: this.session, outcome: 'unknown' });
                }
            } catch (error) {
                if (error.beforeObservation && error.session && error.session.status().state !== 'closed') {
                    this.session = error.session;
                    remember(this.session);
                    if (canDetachConnection(error)) {
                        // Launch has a definite owner. Only connection failed.
                        // Preserve the handle instead of reissuing the launch.
                        await this.detachCurrent();
                        error.preserve = true;
                    } else this.hold(error.message, connectionAudit);
                } else {
                    this.session = connectionOnly ? undefined : error.session;
                    if (preparing && error.session?.status().state === 'closed') this.forgetHandle(error.session);
                    if (error.dashboardOperation)
                        this.lifecycle.hold(error.message, error.dashboardOperation, undefined, source);
                    else if (error.outcome === 'unknown') this.lifecycle.hold(error.message, undefined, error.session,
                        target.launchMode === 'direct' ? { ...source, stage: 'starting' } : source);
                }
                throw error;
            }
        }
        remember(this.session);
        try { this.lifecycle.track(this.session, { ...source, projectPath: target.projectPath }); }
        catch (error) {
            this.hold(error.message, connectionAudit);
            throw Object.assign(error, { session: this.session, outcome: 'unknown' });
        }
        if (receipt && this.projectCreation) {
            try { await this.projectCreation.confirmFirstOpen(target.creationReceiptId, target, this.session.status()); }
            catch (error) {
                this.uncertain = error.message;
                throw Object.assign(error, { session: this.session, outcome: 'unknown' });
            }
        }
        const owned = this.session;
        const attach = () => {
            try {
                if (usage) this.registry.attachTaskTarget(usage, owned, this.retainedVersions.get(this.retainedKey)?.configured);
                else if (split || connectionOnly || this.lifecycle.current?.kind === 'cli') this.registry.attachLocal(owned, target);
                else this.registry.access.connected(owned, target);
            } catch (error) {
                // A refused local claim has not transferred Builder authority.
                if (split && usage && this.registry.queryTaskTarget(usage)?.status === 'dispatching') throw error;
                this.uncertain = error.message;
                throw Object.assign(error, { session: owned, outcome: 'unknown' });
            }
            this.preparationRequestId = preparing ? requestId : undefined;
            return owned;
        };
        if (!split) return attach();

        // The reader has no Builder preconditions. Only the trusted next step
        // can consume this offer, and it cannot substitute a new launch.
        let ended = false;
        const isCurrent = () => !ended && this.session === owned;
        const confirmOwner = () => {
            if (!isCurrent() || this.protected(owned) || this.shutdownRetries.has(owned))
                throw new Error('原现场已变化或待核对');
            if (signal?.aborted) throw new Error('已停止后续执行');
        };
        const recheck = async () => {
            confirmOwner();
            // inspectWindow checks process, directory and unique editor page.
            if (owned.inspectWindow) await assertInteractive(owned, signal);
            else await owned.connect({ timeoutMs: 8000, signal });
        };
        const registry = this.registry;
        let offer;
        try { offer = registry.access.openReader(owned, target); }
        catch (error) { throw Object.assign(error, { session: owned, outcome: 'blocked', preserve: true }); }
        return {
            reader: offer.reader,
            cancel() {
                ended = true;
                offer.cancel();
            },
            async takeForBuild() {
                try {
                    return await offer.take(recheck, () => {
                        confirmOwner();
                        attach();
                        const usageId = registry.usageId(owned);
                        return createBuildUse(owned, () => {
                            if (!usageId || registry.usageId(owned) !== usageId || !isCurrent())
                                throw Object.assign(new Error('构建使用关系已结束'), { expiredUse: true });
                        });
                    });
                }
                catch (error) {
                    if (error.expiredUse) throw error;
                    const outcome = error.outcome === 'unknown' ? 'unknown' : signal?.aborted ? 'stopped' : 'blocked';
                    throw Object.assign(new Error(error.message), { outcome, preserve: outcome !== 'unknown' });
                }
            },
        };
    }

    async verifyCurrentIdle(owned) {
        try {
            await owned.connect({ timeoutMs: 120000 });
            await this.assertIdle(owned);
            await this.verifyRecoveredAudit(owned);
        } catch (error) {
            if (owned.status().state === 'closed') return;
            const active = error.code === history.activeQueueCode;
            const reason = (active ? activeQueueReason : '关闭前无法核实原窗口或 Builder 队列空闲') + '，未发出关闭请求';
            if (!this.protected(owned)) this.hold(reason, { stage: 'idle', identity: {
                creatorVersion: owned.version, projectPath: owned.project } }, owned);
            try { await owned.disconnect(); }
            catch {
                const message = reason + '。现场连接未确认释放，请核对原窗口';
                this.uncertain = message;
                throw Object.assign(new Error(message), { outcome: 'unknown' });
            }
            throw Object.assign(new Error(reason, { cause: error }), { outcome: 'unknown', activeQueue: active, owned });
        }
    }

    async closeCurrent({ keepRetained = false } = {}) {
        if (keepRetained && await this.parkCurrent()) return;
        if (!this.session) return;
        const usageId = this.registry.usageId(this.session);
        if (this.registry.isInUse(this.session, usageId)) {
            const status = await this.release();
            if (usageId && !this.protected(this.session)) this.registry.finishUsingSession(this.session);
            if (!this.retainedKey) {
                this.retainedKey = JSON.stringify([this.registry.sessionId(this.session), this.key]);
                this.retainedVersions.set(this.retainedKey, { session: this.session, installationKey: this.key,
                    dashboard: this.buildDashboard });
            }
            this.clearCurrent();
            return status;
        }
        const status = await this.closeOwned(this.session, usageId);
        this.clearCurrent(true);
        return status;
    }

    async closeOwned(owned, usageId) {
        const pending = this.protected(owned);
        const retryIdle = pending?.session === owned && pending.audit?.stage === 'idle' && !pending.audit.native &&
            ![...this.lifecycle.holds.values()].some(row => row !== pending &&
                this.lifecycle.conflicts(row, [this.lifecycle.sources.get(owned) ?? { projectPath: owned.project }]));
        if ((pending && !retryIdle) || this.shutdownRetries.has(owned)) throw new Error('现场待核对，不能关闭 Creator');
        if (this.registry.isInUse(owned, usageId)) throw new Error('现场仍被其他使用关系持有');
        if (owned.status().state !== 'closed') await this.verifyCurrentIdle(owned);
        if (retryIdle) this.lifecycle.resolve(pending);
        if (this.protected(owned)) throw new Error('现场待核对，不能关闭 Creator');
        try {
            const current = owned.status();
            if (current.state !== 'connected' && current.state !== 'closed') throw new Error('关闭前失去 Creator 会话');
            const status = current.state === 'closed' ? current :
                await this.registry.dispose(owned, usageId, () => this.lifecycle.disposition(owned, 'close', () => owned.close({ requireSafe: true })));
            if (status.state !== 'closed') throw new Error('未确认本轮拥有的 Creator 已关闭');
            return status;
        } catch (error) {
            if (error.closeIssued === false) throw Object.assign(error, { outcome: 'blocked', preserve: true });
            this.hold(error.message, { stage: 'close', buildSubmitted: false }, owned);
            throw Object.assign(error, { outcome: 'unknown' });
        }
    }

    async closeRetainedVersions(finishedVersions, onClosed) {
        for (const [targetItemId, session] of finishedVersions) {
            try {
                const retained = [...this.retainedVersions].find(([, entry]) =>
                    entry.session === session && (this.registry.attachedItem(session) ?? entry.targetItemId) === targetItemId);
                const status = session.status();
                if (status.state === 'handed-off') {
                    if (retained) this.retainedVersions.delete(retained[0]);
                    continue;
                }
                if (!retained) {
                    if (status.state !== 'closed') throw new Error('无法确认本轮 Creator 会话仍归执行器持有');
                    onClosed(targetItemId, status);
                    continue;
                }
                const [key, entry] = retained;
                if (this.retainedKey !== key) {
                    await this.parkCurrent();
                    this.useRetained(key, entry);
                }
                onClosed(targetItemId, await this.closeCurrent());
            } catch (error) {
                throw Object.assign(error, { targetItemId });
            }
        }
    }

    async release(uncertainReason, audit, readOnlyHandoff = false) {
        const original = this.session;
        const usageId = this.registry.usageId(original);
        const before = readOnlyHandoff && !usageId && original?.status();
        let pending = uncertainReason && this.protected(this.session);
        const previous = pending?.session === this.session ? pending?.audit : undefined;
        const changedScope = audit?.tasks?.scopeChanged || audit?.tasks?.unchanged === false;
        const priorScope = previous?.tasks?.scopeChanged || previous?.tasks?.unchanged === false;
        const stronger = (audit?.native && !previous?.native) || (changedScope && !priorScope);
        if (uncertainReason && (!pending || stronger))
            pending = this.hold(uncertainReason, audit);
        try {
            if (pending?.audit && !['configuration', 'builder-opening', 'close'].includes(pending.audit.stage) &&
                this.session && pending.session === this.session) {
                const owned = this.session;
                await this.reconcile(pending);
                return owned.status();
            }
            return await this.session?.disconnect();
        }
        catch (error) {
            const detached = this.session === original && this.#detachedAfterRead(original, before, error);
            if (detached) return detached;
            this.uncertain = error.message;
            throw error;
        }
        finally { this.registry.releaseLocal(original, usageId); }
    }

    async shutdown() {
        // A retained window can also be the current one. Settle every handle
        // independently; a failed handoff is never sent a second time on retry.
        await Promise.all(this.retiring);
        const windows = new Set([...this.retainedVersions.values()].map(entry => entry.session));
        if (this.session) windows.add(this.session);
        // A handoff failure during shutdown must not revoke handoff
        // for the other independent handles already selected for disposal.
        const protectedWindows = new Set([...windows].filter(session => this.protected(session)));
        const failures = [];
        for (const session of windows) {
            try {
                const state = session.status().state;
                if (!['closed', 'handed-off'].includes(state)) {
                    if (session.unbind && !this.shutdownRetries.has(session)) {
                        // Shutdown releases control only. Never reconnect a detached
                        // editor merely to let go of it.
                        await session.unbind();
                    } else if (protectedWindows.has(session) || this.registry.isInUse(session) || this.shutdownRetries.has(session)) {
                        const status = await session.disconnect({ endObservation: true });
                        if (!['closed', 'handed-off', 'disconnected'].includes(status.state))
                            throw new Error('未确认窗口已断开');
                    } else {
                        const status = await this.registry.dispose(session, undefined, () => this.lifecycle.disposition(session, 'handoff', () => session.handoff()));
                        if (status?.state !== 'handed-off') throw new Error('未确认窗口已交接');
                    }
                }
                this.shutdownRetries.delete(session);
                this.forgetHandle(session, session.status().state !== 'closed');
            } catch (error) {
                this.shutdownRetries.add(session);
                failures.push(error);
            }
        }
        const dashboards = new Set([...this.detachedDashboards.values()].map(entry => entry.dashboard));
        if (this.dashboard) dashboards.add(this.dashboard);
        try { await this.finishDashboard(Boolean(failures.length || this.pending)); }
        catch (error) { failures.push(error); }
        // Always release this host's own connections and exclusion, including
        // parked handles and failures during final inspection.
        for (const dashboard of dashboards) {
            try { await dashboard.retire?.(); }
            catch (error) { failures.push(error); }
        }
        this.detachedDashboards.clear();
        if (this.dashboard?.retire) this.dashboard = this.dashboardPath = undefined;
        if (failures.length)
            throw new AggregateError(failures, '部分现场退出待核对：' + failures.map(error => error.message).join('；'));
    }
}
