'use strict';

const { noSubmission, preparationHold } = require('../execution/dispatch-order');
const { notApplicable } = require('./platform-availability');
const { activeQueueCode } = require('../evidence/history-checks');
const { gameKey, gameDiagnostic } = require('../configuration/openpaas-game');

// Only the live executor consumes this audit. A reason string alone cannot prove
// that the observation left the editor, its preferences and the task queue safe.
function observationEvidence(report) {
    const { identity, buildSubmitted, tasks, restoration, navigationChanged, configurationPending, preserveWindow } = report;
    if (['builder-opening', 'idle'].includes(report.startupAudit?.stage) && buildSubmitted === false && !tasks) return report.startupAudit;
    const busyQueue = noSubmission(report) && !configurationPending && !preserveWindow && !navigationChanged && !report.pageClosed &&
        !report.catalogInterrupted && tasks?.idle === false && !tasks.scopeChanged && tasks.unchanged !== false &&
        (tasks.busy || tasks.error === activeQueueCode);
    const tabRestoreFailed = restoration?.scope === 'secondary-tab' && restoration.status === 'failed';
    if (busyQueue && !tabRestoreFailed)
        return { stage: 'idle', identity, ...(tasks.busy === 'native' && { native: true }) };
    if (report.beforeObservation && buildSubmitted === false) return { stage: 'connection', identity };
    return { stage: 'observation', identity, buildSubmitted, tasks, restoration, navigationChanged, configurationPending, preserveWindow,
        // A live tab still needs recovery. Keep the original native check for a verified exit only.
        ...(busyQueue && tabRestoreFailed && tasks.busy === 'native' && { nativeOnExit: true }),
        platformMap: report.platformMap, pageClosed: report.pageClosed, initialNavigation: report.initialNavigation,
        catalogInterrupted: report.catalogInterrupted };
}

function prepareAutomaticVersion(report, { targetItemId, expectedTarget, makeExecution, stopped = false, holdReason }) {
    const hold = holdReason || preparationHold(report);
    const rows = new Map((report.platforms || []).map(row => [row.id, row]));
    const catalog = new Map((report.catalog?.platforms || []).map(row => [row.id, row]));
    const cases = new Map((report.cases || []).map(row => [row.platform.platformId, row]));
    const registered = report.registeredPlatformIds || [];
    const auditPassed = report.tasks?.unchanged === true
        && ['passed', 'not-needed'].includes(report.restoration?.status);
    const categoryFailure = report.categories?.find(row => row.status === 'failed');
    const complete = !hold && !stopped && auditPassed && report.status !== 'failed' && !report.error
        && registered.length > 0 && registered.every(id => rows.has(id));
    const reason = hold || (stopped ? 'RUN_STOP_REQUESTED' : report.error || categoryFailure?.reason
        || (report.preserveWindow && report.platforms?.[0]?.reason)
        || (complete ? undefined : '未完整取得本版 Builder 平台清单'));
    const discovery = { status: complete ? 'complete' : 'interrupted', ...(reason && { reason }), platforms: [] };
    const groups = [];

    for (const platformId of registered) {
        const row = rows.get(platformId);
        const entry = catalog.get(platformId);
        const prepared = cases.get(platformId);
        const title = row?.cardLabel || prepared?.title || entry?.titleZh || entry?.title || platformId;
        const categoryId = row?.categoryId || prepared?.platform.categoryId || entry?.categoryId;
        const platform = { platformId, title, ...(categoryId && { categoryId }) };
        if (!row) {
            Object.assign(platform, { readiness: 'skipped', reason: reason || '发现中断，本平台未检查' });
        } else if (row.status === 'unavailable' && notApplicable(row.reason)) {
            Object.assign(platform, { readiness: 'not-applicable', reason: row.reason });
        } else if (row.status !== 'read') {
            Object.assign(platform, { readiness: 'blocked', reason: row.reason || '未取得平台表单' });
        } else if (!prepared || hold || stopped || !auditPassed || report.status === 'failed') {
            Object.assign(platform, { readiness: 'skipped', reason: reason || '本版准备未完成，尚未执行' });
        } else {
            const selection = { platform: { ...prepared.platform }, steps: [], useCurrentConfiguration: true };
            try {
                const execute = makeExecution({ identity: report.identity, cases: [selection] }, {
                    preparedCases: [prepared], expectedTarget,
                });
                platform.readiness = 'ready';
                const gameIssue = row.fieldDiagnostics?.find(field => field.game || field.key === gameKey);
                if (gameIssue) platform.reason = '准备时 ' + gameDiagnostic(gameIssue.reason);
                groups.push({ platformId, title, selection, execute });
            } catch (error) {
                Object.assign(platform, { readiness: 'blocked', reason: error?.message || String(error) });
            }
        }
        discovery.platforms.push(platform);
    }
    return { targetItemId, identity: report.identity, discovery, groups, ...(hold && { holdReason: hold, audit: observationEvidence(report) }),
        ...(report.diagnostics && { diagnostics: report.diagnostics }),
        ...(report.consoleEvidence && { consoleEvidence: report.consoleEvidence }),
        ...(report.detachOnly && { detachOnly: true }),
        ...(report.preserveWindow && { preserveWindow: true }) };
}

module.exports = { prepareAutomaticVersion, observationEvidence };
