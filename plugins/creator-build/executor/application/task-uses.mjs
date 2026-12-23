import { samePath } from '../../connectors/launcher/host.mjs';

export function verifyLive(session, target) {
    const { state, actualVersion, projectPath, processState } = session.status();
    if (state !== 'connected' || actualVersion !== target.version || !samePath(projectPath, target.projectPath) ||
        (processState && processState !== 'running')) throw new Error('提交前 Creator 版本、工程或连接已变化');
}

export function supportsTaskUses(sessions) {
    return ['registerTaskTargets', 'taskTargetUses', 'beginTaskTarget', 'finishTaskTarget', 'releaseQueuedTargets']
        .every(method => typeof sessions[method] === 'function');
}

// The stable task reference is independent of any later connection handle.
// Never grant live authority from a persisted task observation.
export function refreshTaskUses(task, sessions) {
    if (!task.targetUses) return;
    const rows = sessions.taskTargetUses({ requestId: task.requestId, taskId: task.id });
    if (rows.length !== task.targetUses.length || rows.some((row, i) =>
        row.targetItemId !== task.targetUses[i].targetItemId || row.referenceId !== task.targetUses[i].referenceId))
        throw new Error('无法核对原任务的版本项使用关系');
    task.targetUses = rows;
}

export function finishTaskUses(task, sessions) {
    if (!task.targetUses) return;
    sessions.releaseQueuedTargets({ requestId: task.requestId, taskId: task.id });
    refreshTaskUses(task, sessions);
}
