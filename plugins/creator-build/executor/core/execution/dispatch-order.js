'use strict';

const { caseTasks, matchTaskParameters } = require('./build-receipts');

const settled = ['passed', 'failed', 'blocked'];
const outcomes = [...settled, 'running', 'not-run', 'unknown'];
const submissions = ['not-submitted', 'submitted', 'unknown'];

// An intent or failed case is not a native submission. Never discard
// conflicting evidence, even if a producer also reported "not submitted".
function noSubmission(report) {
    return report.buildSubmitted === false && !report.recheckBuild && !report.preparedBuilds?.length &&
        !report.execution?.unexpectedTaskIds?.length && !report.tasks?.newNativeIds?.length &&
        !report.execution?.cases?.some(row => row.submission?.status !== 'not-submitted' ||
            row.submission.receipt || row.task || row.linkedTasks?.length);
}

function canDetach(report) {
    const { tasks } = report;
    if (!noSubmission(report) || report.configurationPending || tasks?.idle === false ||
        tasks?.unchanged === false || tasks?.scopeChanged) return false;
    if (!tasks?.before) return !report.execution && !report.intent;
    return (tasks.unchanged === true && !tasks.error) || (tasks.readInterrupted === true && !tasks.after);
}

function preparationHold(report) {
    if (report.detachOnly && canDetach(report)) return;
    if (report.configurationPending) return 'Builder 配置写入结果待核对';
    if (report.holdReason) return report.holdReason;
    if (report.pageClosed) return 'Builder 页面已关闭';
    if (report.tasks?.error) return report.tasks.error;
    if (report.tasks?.idle === false) return 'Builder 队列尚未空闲';
    if (report.tasks?.unchanged === false || report.tasks?.scopeChanged || report.buildSubmitted !== false)
        return 'Builder 准备期间的任务状态待确认';
    if (report.restoration?.status === 'failed') return report.restoration.reason || 'Builder 界面收尾待确认';
}

// Missing verification data is not a live submission. Only allow the exact
// gaps documented by a completed observation, never an interrupted follow.
function settledVerificationGap(row) {
    if (row.outcome !== 'unknown' || !row.task?.id || !row.task.builderPlatform ||
        row.task.builderPlatform !== row.platform?.platformId || row.submission?.status !== 'submitted' ||
        row.submission.receipt?.id !== row.task.id || !caseTasks(row).every(task => task.state === 'success')) return false;
    const required = row.verification?.checks?.filter(check => check.required);
    if (!required?.some(check => check.id === 'native-build')) return false;
    const missing = new Set();
    if (row.reason === 'BUILD_TASK_PARAMETERS_UNVERIFIED') {
        const admission = row.submission.receipt;
        if (admission === row.task || admission.builderPlatform !== row.task.builderPlatform) return false;
        for (const [id, snapshot] of [['native-admission', admission], ['native-parameters', row.task]]) {
            const expected = required.find(check => check.id === id)?.expected;
            if (!expected || !snapshot.parameters) return false;
            const match = matchTaskParameters(expected, snapshot.parameters);
            if (match === false || match !== snapshot.parametersMatch) return false;
            if (match === undefined) missing.add(id);
        }
        if (!missing.size) return false;
    } else if (row.task.parametersMatch !== true) return false;
    for (const check of required) {
        const matches = row.checks?.filter(result => result.id === check.id);
        if (matches?.length !== 1) return false;
        if (check.id === 'artifact.output' && matches[0].status === 'unknown') missing.add(check.id);
        if (matches[0].status !== (missing.has(check.id) ? 'unknown' : 'passed')) return false;
    }
    return missing.size > 0;
}

function executionHold(report) {
    if (report.configurationPending) {
        const pending = report.execution?.cases?.find(row => row.agcMaterial?.status === 'unknown' ||
            row.configurationRestoration?.status === 'failed');
        return pending?.configurationRestoration?.reason || pending?.reason || 'Builder 配置写入结果待核对';
    }
    if (report.detachOnly && canDetach(report)) return;
    if (report.tasks?.error) return report.tasks.error;
    if (report.buildSubmitted === true && !report.execution?.cases?.length)
        return '已发起构建但缺少原生任务记录';
    for (const row of report.execution?.cases || []) {
        if (row.submission?.status === 'submitted' &&
            (!row.task?.id || row.submission.receipt?.id !== row.task.id))
            return '已提交的原生回执与执行任务不一致';
    }
    const unknown = report.execution?.cases?.find(row => {
        if (row.submission?.status === 'unknown') return true;
        if (row.outcome !== 'unknown') return false;
        // Only release the cross-run hold. The stopped plan remains halted.
        const stoppedAfterReceipt = report.execution.status === 'halted' && report.execution.reason === 'RUN_STOP_REQUESTED' &&
            row.reason === 'BUILD_TASK_PARAMETERS_UNVERIFIED' && report.tasks?.before?.api && report.tasks.before.native &&
            report.tasks.after?.api && report.tasks.after.native;
        if (!settledVerificationGap(row) || (report.execution.status !== 'finished' && !stoppedAfterReceipt) || report.tasks?.idle !== true ||
            report.buildSubmitted !== true || report.error) return true;
        const ids = report.tasks.newNativeIds;
        const owned = report.execution.cases.flatMap(caseTasks);
        return !Array.isArray(ids) || ids.length !== owned.length || new Set(ids).size !== ids.length ||
            owned.some((task, i) => !task.id || task.id !== ids[i]);
    });
    if (unknown || report.buildSubmitted === null)
        return unknown?.reason || report.execution?.reason || '本次提交或归属状态不明';
    if (report.tasks?.idle === false) return 'Builder 队列尚未空闲';
    if (report.tasks?.scopeChanged || (noSubmission(report) && report.tasks?.unchanged === false))
        return 'Builder 执行期间的任务状态待确认';
    if (report.execution?.status === 'halted' && report.execution.reason !== 'RUN_STOP_REQUESTED')
        return report.execution.reason || '执行现场待确认';
    if (report.holdReason) return report.holdReason;
    if (report.pageClosed) return 'Builder 页面已关闭';
    if (report.catalogInterrupted) return 'Builder 平台目录读取中断';
}

// Losing the panel blocks the next dispatch. The editor can still finish
// the receipt, terminal and final task-set checks for this one group.
function verifiedGroupWithClosedPanel(report, row) {
    const { tasks, execution } = report;
    if (!report.pageClosed || report.catalogInterrupted || report.error || report.buildSubmitted !== true ||
        report.configurationPending || report.restoration?.status === 'failed' ||
        execution?.status !== 'finished' || !row || !['passed', 'failed'].includes(row.outcome) ||
        row.submission?.status !== 'submitted' || !row.task?.id || row.submission.receipt?.id !== row.task.id ||
        row.task.builderPlatform !== row.platform.platformId || tasks?.idle !== true || tasks.error ||
        !tasks.before?.api || !tasks.before.native || !tasks.after?.api || !tasks.after.native ||
        !Array.isArray(tasks.newNativeIds)) return false;
    const owned = caseTasks(row);
    return owned.length === tasks.newNativeIds.length && new Set(tasks.newNativeIds).size === owned.length &&
        owned.every((task, i) => task.id && task.id === tasks.newNativeIds[i] &&
            (task.state === 'success' || (task.state === 'failed' && row.outcome === 'failed')));
}

function assessDispatch(plan, { caseId, runId, evidence, environmentSafe, stopRequested }) {
    const reject = (status, reason, details) => ({ status, reason, caseId, ...details });
    const declared = new Set(plan.cases.map(testCase => testCase.id));
    if (!declared.has(caseId)) return reject('blocked', 'PLAN_CASE_OUTSIDE_SCOPE');
    if (typeof runId !== 'string' || !runId || evidence?.formatVersion !== 1 || evidence.runId !== runId
        || evidence.planDigest !== plan.digest || !['running', 'halted', 'finished'].includes(evidence.status)
        || !Array.isArray(evidence.cases)) return reject('halted', 'RUN_EVIDENCE_MISMATCH');
    const byCase = new Map(), tasks = new Set();
    for (const row of evidence.cases) {
        if (!row || !declared.has(row.caseId) || byCase.has(row.caseId) || !outcomes.includes(row.outcome)
            || !submissions.includes(row.submission?.status)
            || row.linkedTasks !== undefined && (!Array.isArray(row.linkedTasks) || !row.task)) {
            return reject('halted', 'RUN_EVIDENCE_INVALID', { evidenceCaseId: row?.caseId });
        }
        byCase.set(row.caseId, row);
        for (const task of caseTasks(row)) {
            if (typeof task?.id !== 'string' || !task.id || tasks.has(task.id) || row.submission.status === 'not-submitted') {
                return reject('halted', 'RUN_EVIDENCE_INVALID', { evidenceCaseId: row.caseId });
            }
            tasks.add(task.id);
        }
    }
    if (plan.mode === 'configuration-only' && (evidence.unexpectedTaskIds?.length
        || evidence.cases.some(row => row.submission.status === 'submitted'))) {
        return reject('halted', 'RUN_CONFIGURATION_MODE_SUBMITTED');
    }
    const unknown = evidence.cases.find(row => row.submission.status === 'unknown');
    if (unknown) return reject('halted', 'RUN_SUBMISSION_UNKNOWN', { evidenceCaseId: unknown.caseId });
    const pendingTerminal = evidence.cases.find(row => row.submission.status === 'submitted' && row.outcome !== 'running'
        && (!row.task || caseTasks(row).some(task => !['success', 'failed'].includes(task.state))));
    if (pendingTerminal) return reject('halted', 'RUN_TASK_TERMINAL_UNKNOWN', { evidenceCaseId: pendingTerminal.caseId });
    const unsettled = evidence.cases.find(row => row.outcome === 'unknown' && !settledVerificationGap(row));
    if (unsettled) return reject('halted', 'RUN_CASE_STATE_UNCONFIRMED', { evidenceCaseId: unsettled.caseId });
    const invalidBuild = plan.mode === 'build' && evidence.cases.find(row => row.outcome === 'passed'
        && (row.submission.status !== 'submitted' || row.task?.state !== 'success'));
    if (invalidBuild) return reject('halted', 'RUN_EVIDENCE_INVALID', { evidenceCaseId: invalidBuild.caseId });
    if (evidence.status === 'halted') return reject('halted', 'RUN_HALTED');
    if (evidence.status === 'finished') return reject('blocked', 'RUN_FINISHED');
    if (stopRequested === true) return reject('halted', 'RUN_STOP_REQUESTED');
    if (environmentSafe !== true) return reject('blocked', 'RUN_ENVIRONMENT_UNSAFE');
    const current = byCase.get(caseId);
    if (current && (current.outcome !== 'not-run' || current.submission.status !== 'not-submitted' || current.task)) {
        return reject('blocked', 'RUN_CASE_ALREADY_DISPATCHED');
    }
    const active = evidence.cases.find(row => row.outcome === 'running');
    if (active) return reject('waiting', 'RUN_CASE_ACTIVE', { evidenceCaseId: active.caseId });
    const next = plan.cases.find(testCase => {
        const row = byCase.get(testCase.id);
        return !row || (!settled.includes(row.outcome) && !settledVerificationGap(row));
    });
    if (next.id !== caseId) return reject('waiting', 'RUN_CASE_OUT_OF_ORDER', { nextCaseId: next.id });
    return { status: 'ready', caseId };
}

module.exports = { assessDispatch, noSubmission, canDetach, preparationHold, executionHold, verifiedGroupWithClosedPanel };
