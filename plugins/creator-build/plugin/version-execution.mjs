import { executeGroups } from './group-execution.mjs';
import { finishBuild } from './results.mjs';
import { collectEvidence } from './diagnostics.mjs';
import { connectionEvidence, executionEvidence } from '../executor/recovery.mjs';
import { registerAutomaticDiscovery, resolveAutomaticTarget } from './automatic-build.mjs';
import { samePath } from '../connectors/launcher/host.mjs';

function placeResult(row, status) {
    if (!status) return;
    for (const key of ['actualVersion', 'projectPath', 'pid', 'processState']) {
        if (status[key] !== undefined) row[key] = status[key];
    }
    if (status.state !== undefined) row.sessionState = status.state;
}

// A version observer does not receive the editor handle or the queue controller.
function observeVersion(row, reader) {
    try { placeResult(row, reader.identity()); }
    finally { reader.release(); }
}

function markPending(rows, reason) {
    for (const row of rows) {
        if (row.status === 'pending') Object.assign(row, { status: 'skipped', reason });
    }
}

export async function executeVersions(state, plan, sessions, artifacts, checkpoint, automatic) {
    const { task, abort } = state;
    const finishedVersions = new Map();
    let unsafe, unresolved;
    for (const item of plan.targets) {
        if (abort.signal.aborted) break;
        if (unsafe) {
            const decision = sessions.afterFailure?.(item.target) ?? 'stop';
            if (decision === 'stop') break;
            if (decision === 'skip') {
                const skipped = task.actualTarget.versionItems.find(row => row.versionItemId === item.targetItemId);
                Object.assign(skipped, { state: 'skipped', outcome: 'skipped', reason: unsafe, ...(automatic && { status: 'skipped' }) });
                markPending([...task.groups, ...task.items].filter(row => row.targetItemId === item.targetItemId), unsafe);
                if (automatic) task.discoveries.find(row => row.targetItemId === item.targetItemId).reason = unsafe;
                continue;
            }
            unresolved ??= unsafe;
            unsafe = undefined;
        }
        const { targetItemId } = item;
        const row = task.actualTarget.versionItems.find(row => row.versionItemId === targetItemId);
        let groups = task.groups.filter(group => group.targetItemId === targetItemId);
        let items = task.items.filter(member => member.targetItemId === targetItemId);
        const before = task.counts.completed;
        let session, offer, buildUse, audit, detachOnly, readOnlyHandoff;
        row.state = 'opening';
        if (automatic) row.status = 'running';
        task.phase = { id: 'connecting', label: '接入 Creator ' + item.target.version };
        checkpoint();
        try {
            let target = item.target, execution = item;
            if (automatic && item.project.source === 'template') {
                task.phase = { id: 'creating-project', label: '创建 Creator ' + target.version + ' 工程' };
                if (sessions.session && sessions.protected?.(sessions.session)) await sessions.detachCurrent();
                else await sessions.closeCurrent({ keepRetained: true });
                if (!abort.signal.aborted) {
                    if (task.targetUses) sessions.beginTaskTarget({ requestId: task.requestId, taskId: task.id, targetItemId });
                    target = await resolveAutomaticTarget(item, row, automatic.projectCreation, checkpoint, abort.signal);
                }
            }
            if (automatic && abort.signal.aborted)
                throw Object.assign(new Error('已停止后续派发'), { outcome: 'stopped' });
            task.phase = { id: 'connecting', label: '接入 Creator ' + target.version };
            const options = { targetItemId, retainWindow: !automatic, signal: abort.signal };
            if (sessions.openTarget) {
                // Only the confirmed build queue asks for the usual safe cleanup of
                // the prior temporary window. The reader cannot request a close.
                offer = await sessions.openTarget(target, task.id, { ...options, settlePrevious: true });
                // Preserve the coordinator's own handle for recovery and disposition.
                // Neither the observer nor an execution group receives it.
                session = sessions.session;
                observeVersion(row, offer.reader);
                buildUse = await offer.takeForBuild();
            } else session = await sessions.acquire(target, task.id, options);
            const status = (buildUse ?? session).status();
            if (status.state !== 'connected' || status.actualVersion !== target.version || !samePath(status.projectPath, target.projectPath)) {
                if (automatic) {
                    row.observedProjectPath = status.projectPath;
                    row.actualVersion = status.actualVersion;
                }
                throw Object.assign(new Error('构建会话与版本项身份不一致'), { outcome: 'unknown' });
            }
            if (!sessions.openTarget) placeResult(row, status);
            const confirmedPath = automatic && (item.project.expectedProjectPath ?? item.project.projectPath);
            if (confirmedPath) Object.assign(row, { projectPath: confirmedPath, canonicalProjectPath: status.projectPath });
            row.verified = true;
            row.state = 'running';
            task.lifecycle = abort.signal.aborted ? 'stopping' : 'running';
            if (automatic) task.phase = { id: 'discovering', label: '发现 Creator ' + target.version + ' 的 Builder 平台' };
            checkpoint();
            if (automatic) {
                const prepared = await automatic.prepareVersion(buildUse ?? session, { targetItemId, expectedTarget: target, signal: abort.signal });
                collectEvidence(state, prepared, { targetItemId });
                if (prepared.consoleEvidence) row.consoleEvidence = prepared.consoleEvidence;
                detachOnly = prepared.detachOnly;
                if (prepared.holdReason) audit = prepared.audit;
                if (prepared.preserveWindow) row.preserveWindow = true;
                const registered = await registerAutomaticDiscovery(state, item, prepared, checkpoint);
                ({ groupResults: groups, itemResults: items } = registered);
                if (detachOnly && !prepared.holdReason) throw Object.assign(new Error(prepared.discovery.reason || '本版读取未完成'), {
                    outcome: 'blocked', preserve: true, stage: 'builder-startup',
                });
                if (prepared.holdReason) throw Object.assign(new Error(prepared.holdReason), { outcome: 'unknown' });
                execution = { ...item, target, groups: registered.groups };
            }
            const scopedTask = { ...task, items, groups, counts: { total: items.length, completed: 0 },
                actualTarget: row, outcome: 'pending' };
            function updateRow(required = false) {
                Object.assign(row, scopedTask.actualTarget);
                if (confirmedPath) row.projectPath = confirmedPath;
                task.counts.completed = before + scopedTask.counts.completed;
                if (!abort.signal.aborted && scopedTask.lifecycle === 'running') task.phase = scopedTask.phase;
                return checkpoint(required);
            }
            unsafe = await executeGroups({ ...state, task: scopedTask, onReadFailure() { detachOnly = true; }, onExecutionHold(report) {
                audit = executionEvidence(report);
            } }, execution, buildUse ?? session, artifacts, updateRow);
            updateRow();
            row.outcome = scopedTask.outcome;
            if (automatic && row.outcome === 'passed') {
                const discovery = task.discoveries.find(row => row.targetItemId === targetItemId);
                if (!groups.length || discovery.status !== 'complete' || discovery.platforms.some(platform =>
                    platform.status && platform.status !== 'not-applicable')) {
                    row.outcome = 'blocked';
                    row.reason = discovery.reason || '本版有平台受阻或没有可运行的构建组合';
                }
            }
            row.state = unsafe ? 'unknown' : 'finished';
            if (unsafe) row.reason = unsafe;
            else if (detachOnly) row.reason = groups.find(group => group.status === 'blocked')?.reason;
        } catch (error) {
            session ||= error.session;
            // A returned offer has already settled startup. Until attach the
            // coordinator can only read identity and recheck that same handle.
            readOnlyHandoff = offer && !buildUse && !error.startupAudit && !error.activeQueue &&
                sessions.queryTaskTarget?.({ taskId: task.id, requestId: task.requestId, targetItemId })?.status === 'dispatching';
            detachOnly = error.preserve === true || readOnlyHandoff;
            if (session && error.startupAudit) audit = error.startupAudit;
            else if (error.beforeObservation && session) audit = connectionEvidence(session);
            if (error.activeQueue) sessions.hold(error.message, { stage: 'idle' }, error.owned);
            const sessionStatus = session?.status();
            const knownClosed = error.outcome === 'blocked' && sessionStatus?.state === 'closed'
                && sessionStatus.processState === 'closed';
            const beforeDispatch = detachOnly || error.stage === 'builder-startup' && ['blocked', 'stopped'].includes(error.outcome);
            const unknown = (!detachOnly && error.outcome === 'unknown') || (session && !knownClosed && !beforeDispatch);
            unsafe = sessions.pendingFor?.([item.target])?.reason || (unknown ? error.message : undefined);
            row.state = unsafe ? 'unknown' : error.outcome === 'stopped' ? 'stopped' : 'blocked';
            row.outcome = row.state;
            row.reason = error.message;
            if (row.outcome !== 'stopped') task.errors.push(targetItemId + '：' + error.message);
            for (const result of [...groups, ...items]) {
                if (result.status === 'running' || result.status === 'pending') {
                    const status = result.status === 'running' && row.outcome !== 'stopped' ? row.outcome
                        : unsafe || row.outcome === 'stopped' ? 'skipped' : 'blocked';
                    Object.assign(result, { status, reason: error.message });
                }
            }
        } finally {
            // Tracking has returned. Revoke the caller before cleanup, even if
            // the task registration must remain attached for reconciliation.
            offer?.cancel();
        }
        if (session) {
            const preserving = Boolean(unsafe);
            try {
                const settlement = !unsafe && !detachOnly && task.targetUses && sessions.settleTaskTarget
                    ? await sessions.settleTaskTarget({ requestId: task.requestId, taskId: task.id, targetItemId })
                    : undefined;
                if (settlement) {
                    row.retention = settlement;
                    if (settlement.sessionRef) row.sessionRef = settlement.sessionRef;
                }
                const canClose = !unsafe && !detachOnly && !row.preserveWindow &&
                    (!task.targetUses || settlement?.status === 'not-requested');
                if (automatic && canClose && !abort.signal.aborted) {
                    row.cleanupState = 'closing';
                    task.phase = { id: 'closing-creator', label: '回收 Creator ' + item.target.version + ' 窗口' };
                    checkpoint();
                }
                const status = detachOnly && !unsafe ? await sessions.detachCurrent(readOnlyHandoff)
                    : settlement?.retained || settlement?.status === 'closed' || settlement?.status === 'not-connected' ? session.status()
                    : unsafe || !automatic ? await sessions.release(unsafe, audit)
                        : canClose ? await sessions.closeCurrent() : await sessions.handoff();
                if (!automatic) placeResult(row, status);
                else if (status) {
                    row.sessionState = status.state;
                    row.processState = status.processState;
                    row.pid ??= status.pid;
                }
                if (canClose && status?.closeReport) row.closeReport = status.closeReport;
                row.cleanupState = settlement?.retained ? 'retained' : status?.state || 'not-needed';
                if (!automatic && canClose && row.verified)
                    finishedVersions.set(targetItemId, session);
            } catch (error) {
                unsafe = error.message;
                if (error.activeQueue) sessions.hold(unsafe, { stage: 'idle' }, error.owned);
                if (error.closeReport) row.closeReport = error.closeReport;
                Object.assign(row, { state: 'unknown', outcome: 'unknown', cleanupState: 'unconfirmed', reason: error.message });
                task.errors.push(targetItemId + '：' + error.message);
                if (automatic && !preserving) {
                    try {
                        const status = await sessions.release(unsafe);
                        if (status) row.sessionState = status.state;
                    } catch (detachError) {
                        task.errors.push(targetItemId + '：Creator 会话断开待确认：' + detachError.message);
                    }
                }
            }
        }
        if (automatic) {
            row.status = row.outcome;
            const discovery = task.discoveries.find(row => row.targetItemId === targetItemId);
            if (discovery.status === 'pending') discovery.reason = row.reason || '未进入 Builder 平台发现';
            // The interrupted round remains unknown even if the read-only
            // recheck in release has already made a future round safe.
            if (unsafe && !sessions.pendingFor?.([item.target]) && !session) sessions.uncertain = unsafe;
        }
        if (task.targetUses && !unsafe && !sessions.pendingFor?.([item.target]))
            sessions.finishTaskTarget({ requestId: task.requestId, taskId: task.id, targetItemId });
        checkpoint();
    }
    if (!automatic && !unsafe && finishedVersions.size) {
        try {
            await sessions.closeRetainedVersions(finishedVersions, (targetItemId, status) => {
                const row = task.actualTarget.versionItems.find(row => row.versionItemId === targetItemId);
                placeResult(row, status);
                if (status?.closeReport) row.closeReport = status.closeReport;
                row.cleanupState = status?.state || 'not-needed';
                checkpoint();
            });
        } catch (error) {
            unsafe = error.message;
            if (error.activeQueue) sessions.hold(unsafe, { stage: 'idle' }, error.owned);
            else sessions.uncertain = unsafe;
            const row = task.actualTarget.versionItems.find(row => row.versionItemId === error.targetItemId);
            if (row && error.closeReport) row.closeReport = error.closeReport;
            if (row) Object.assign(row, { state: 'unknown', outcome: 'unknown', cleanupState: 'unconfirmed', reason: unsafe });
            task.errors.push(unsafe);
        }
    }
    const stopReason = unsafe || '已停止后续派发';
    markPending([...task.groups, ...task.items], stopReason);
    for (const row of task.actualTarget.versionItems) {
        if (row.state === 'pending') Object.assign(row, { state: 'skipped', outcome: 'skipped', reason: stopReason,
            ...(automatic && { status: 'skipped' }) });
    }
    if (automatic) for (const row of task.discoveries) {
        if (row.status === 'pending') row.reason ||= stopReason;
    }
    try {
        const dashboard = await sessions.finishDashboard(true);
        if (dashboard) task.actualTarget.dashboard = dashboard;
    } catch (error) {
        unsafe = error.message;
        sessions.uncertain = unsafe;
        task.errors.push(error.message);
    }
    unsafe ||= unresolved;
    const states = automatic ? task.actualTarget.versionItems.map(row => row.outcome) : task.groups.map(group => group.status);
    task.outcome = unsafe || states.includes('unknown') ? 'unknown' : abort.signal.aborted ? 'stopped'
        : states.includes('failed') ? 'failed' : states.every(state => state === 'passed') ? 'passed' : 'blocked';
    finishBuild(task, unsafe, unsafe ? '现场待确认' : abort.signal.aborted ? '已停止后续派发' : '版本队列执行结束');
}
