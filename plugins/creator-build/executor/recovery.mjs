import { basename, isAbsolute, join } from 'node:path';
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import fields from './core/configuration/case-fields.js';
import { inspectControllerProcess, processes } from '../connectors/launcher/host.mjs';
import { projectIdentity } from '../connectors/launcher/project.mjs';
import { samePath } from '../shared/platform-paths.mjs';
import digest from './core/content-digest.js';
import { isDeepStrictEqual } from 'node:util';
import history from './core/evidence/history-checks.js';
import observer from './core/execution/builder-observation.js';
import { noSubmission } from './core/execution/dispatch-order.js';
import { observationEvidence } from './core/planning/automatic-version.js';
import creator2 from './adapters/creator2/frozen-build.js';
import creator3 from './adapters/creator3/task-evidence.js';
import { createBuildSession } from './adapters/creator3/frozen-build.js';
import { orderBuildRecords, terminalBuild } from './core/execution/build-receipts.js';
import * as legacy from './adapters/creator2/session.mjs';
import { readAndroidToolState } from './adapters/creator3/android-tools.mjs';
import * as modern from './adapters/creator3/session.mjs';
import { readSessionQueue } from './index.mjs';
import { unchangedInput } from './lifecycle.mjs';

export function connectionEvidence(session) {
    return { stage: 'connection', identity: { creatorVersion: session.version, projectPath: session.project } };
}

export function executionEvidence(report) {
    const { identity, tasks, buildSubmitted, recheckBuild, platformMap } = report;
    if (noSubmission(report)) {
        if (report.configurationPending)
            return { stage: 'configuration', identity, buildSubmitted, configurationPending: true, pendingWrite: report.pendingWrite,
                projectOnly: ['agc', 'fields', 'restore'].includes(report.pendingWrite?.kind) &&
                    tasks?.idle === true && tasks.unchanged === true && !tasks.error && !tasks.scopeChanged };
        // Incomplete or contradictory legacy reports cannot establish
        // ownership of the page, even though no build was sent.
        if (report.catalogInterrupted && (!tasks?.before || report.beforeObservation || report.startupAudit ||
            report.intent || report.execution) || report.pageClosed && !report.catalogInterrupted && !report.execution)
            return { stage: 'observation', identity, buildSubmitted };
        return observationEvidence(report);
    }
    return { stage: 'submission', identity, recheckBuild, platformMap, buildSubmitted, configurationPending: report.configurationPending };
}

function savedTasks(session, count) {
    if (session.version.startsWith('2.')) return creator2.readNative(session.project, count);
    const records = creator3.persistedTasks(session.project, { allowUninitialized: !count }) || {};
    const tasks = Object.values(records);
    return { records, count: tasks.length, idle: tasks.every(task => history.isTerminalState(task.state)) };
}

async function agcMatches(project, write) {
    const destination = join(project, 'settings', 'agconnect-services.json');
    if (!samePath(await realpath(destination), destination) || !(await lstat(destination)).isFile()) return false;
    return createHash('sha256').update(await readFile(destination)).digest('hex') === write.sha256;
}

// Never mount a new panel or query a 2.x preference that might switch
// platforms. Recheck only the exact requested values on the original target.
async function checkConfiguration(session, audit, closed) {
    const write = audit.pendingWrite;
    if (!audit.projectOnly || !write?.sha256 || typeof write.platformId !== 'string' || !write.platformId ||
        audit.buildSubmitted !== false ||
        !session.version.startsWith('3.')) return 'unknown';
    if (closed) return write.kind === 'agc' && write.pathVerified && await agcMatches(session.project, write) ? 'safe' : 'unknown';
    const { builder } = await modern.openBuilder(session, { existingOnly: true, until: Date.now() + 3000 });
    if (write.kind === 'agc') {
        const state = await builder.readAgcConfig(write.platformId);
        return state?.valid === true && samePath(state.path, join(session.project, 'settings', 'agconnect-services.json')) &&
            await agcMatches(session.project, write) ? 'safe' : 'unknown';
    }
    if (!['fields','restore'].includes(write.kind) || !write.keys?.length) return 'unknown';
    const saved = await builder.preferences.get(write.platformId);
    const selected = Object.fromEntries(write.keys.map(key => [key, fields.readFieldValue(saved, key)]));
    return digest.contentDigest(selected) === write.sha256 ? 'safe' : 'unknown';
}

// No panel opens, preference writes or build requests are allowed in a recheck.
// A missing audit is not equivalent to an empty task list.
export async function checkRecovery(session, audit, closed) {
    const { identity, stage } = audit;
    if (identity?.creatorVersion !== session.version || !samePath(identity?.projectPath, session.project)) return 'unknown';
    if ((stage === 'idle' && audit.native) || (closed && stage === 'observation' && audit.nativeOnExit)) {
        if (!closed && !history.queueIsIdle(await readSessionQueue(session))) return 'unknown';
        return savedTasks(session, 1).idle ? 'safe' : 'unknown';
    }
    if (stage === 'configuration' && audit.configurationPending) {
        if (!closed && !history.queueIsIdle(await readSessionQueue(session))) return 'unknown';
        if (!session.directoryIdentity || session.directoryIdentity !== await projectIdentity(session.project)) return 'unknown';
        return checkConfiguration(session, audit, closed);
    }
    if (stage === 'android-tools') {
        if (closed) return 'safe';
        return (await readAndroidToolState(session)).pending.length ? 'unknown' : 'safe';
    }
    if (stage === 'builder-opening') {
        if (!identity.creatorVersion || !identity.projectPath || audit.buildSubmitted !== false ||
            (identity.pid !== undefined && identity.pid !== session.status().pid)) return 'unknown';
        if (closed) return 'safe';
        // Only inspect a panel that actually arrived, never resend Panel.open.
        if (!identity.pid || !session.inspectWindow || !session.version.startsWith('3.')) return 'unknown';
        const panel = await modern.openBuilder(session, { existingOnly: true, until: Date.now() + 3000 });
        if (!panel || !history.queueIsIdle(await readSessionQueue(session))) return 'unknown';
        const evidence = await session.inspectWindow();
        return unchangedInput(session, evidence) || (evidence?.automationOwned === true && evidence.humanEditing === false &&
            evidence.loginPending === false && evidence.reasons?.length === 0) ? 'safe' : 'unknown';
    }
    if (stage === 'submission') {
        if (audit.configurationPending || closed || !audit.recheckBuild) return 'unknown';
        const queue = await readSessionQueue(session, audit.platformMap, { requirePanel: true });
        return await audit.recheckBuild(queue) ? 'safe' : 'unknown';
    }
    if (stage !== 'observation' || audit.buildSubmitted !== false || audit.configurationPending || audit.preserveWindow)
        return 'unknown';
    const { tasks, restoration } = audit;
    const before = tasks?.before;
    if (!before?.native || !before.api || tasks.scopeChanged || (audit.catalogInterrupted && tasks.idle === false) || tasks.unchanged === false ||
        (tasks.after && !isDeepStrictEqual(before, tasks.after))) return 'unknown';

    const native = savedTasks(session, before.native.count);
    if (!native.idle || !isDeepStrictEqual(before.native, observer.summarizeTasks(native.records, native.count))) return 'unknown';
    if (!closed) {
        const queue = await readSessionQueue(session, audit.platformMap, { requirePanel: true });
        if (!history.queueIsIdle(queue)) return 'unknown';
        const api = queue.tasks.slice().sort((a, b) => String(a.id).localeCompare(String(b.id)));
        if (!isDeepStrictEqual(before.api, observer.summarizeTasks(api, api.length))) return 'unknown';
    }
    // Even before the first automated click, navigation may have been taken
    // over by QA. 'not-needed' alone does not establish control of that page.
    if (audit.navigationChanged || audit.pageClosed || audit.catalogInterrupted) {
        if (closed) return 'safe';
        // Reaching the old route does not exclude a user edit in the same
        // document. Only an editor-local issue can allow isolated creation.
        if (session.inspectWindow) {
            const evidence = await session.inspectWindow();
            if (evidence?.automationOwned !== true ||
                (evidence.loginPending !== undefined && evidence.loginPending !== false)) return 'unknown';
            const { reasons = [] } = evidence;
            if (!Array.isArray(reasons)) return 'unknown';
            if (!unchangedInput(session, evidence)) {
                if (reasons.length) return evidence.safeToClose === false &&
                    reasons.every(reason => ['input-observed', 'modified'].includes(reason)) ? 'editor' : 'unknown';
                if (evidence.humanEditing === true && evidence.loginPending === false) return 'editor';
                if (evidence.humanEditing !== false || evidence.loginPending !== false) return 'unknown';
            }
        } else if (audit.catalogInterrupted || audit.pageClosed) return 'unknown';
        const initial = audit.initialNavigation;
        if (!initial?.category || !['home', 'history'].includes(initial.route)) return 'editor';
        const adapter = session.version.startsWith('2.') ? legacy : modern;
        const current = await adapter.inspectBuilderNavigation(session, audit.platformMap);
        return isDeepStrictEqual(initial, current) ? 'safe' : 'editor';
    }
    if (['passed', 'not-needed'].includes(restoration?.status)) return 'safe';
    return 'unknown';
}

// A historical check never attaches to the old editor. Only a verified exit
// and matching native evidence can settle an interrupted external action.
export async function checkHistorical(row, current, outputDirectory, list = processes, endedHere = false) {
    const { source, operation, audit } = row;
    if (!current || current.operationId !== operation.operationId || current.started !== operation.started ||
        current.controller !== operation.controller) return 'unknown';
    if (current.status === 'settled') return 'safe';
    const live = await list();
    if (!Number.isSafeInteger(operation.controller)) return 'unknown';
    if (endedHere) {
        if (operation.controller !== process.pid || row.historical || !audit?.missingReport ||
            current.status !== 'unknown' || !current.pending?.some(fact => fact.operationId === row.id &&
                fact.submissionPath === row.submissionPath && fact.requestId === source.requestId)) return 'unknown';
    } else if (list === processes) {
        const controller = await inspectControllerProcess(operation.controller);
        if (controller.state !== 'exited') return 'unknown';
    } else if (live.some(p => p.pid === operation.controller)) {
        return 'unknown';
    }
    if (current.stage !== operation.stage || (!endedHere && current.status !== operation.status)) return 'unknown';
    const { pid, startedAt, stage, projectPath, version, directoryIdentity } = source;
    if (current.status === 'running' && stage === 'preparing') return 'safe';
    if (!projectPath || !version || !Number.isSafeInteger(pid) || !startedAt || !directoryIdentity ||
        await projectIdentity(projectPath) !== directoryIdentity) return 'unknown';
    const present = live.find(p => p.pid === pid);
    if (present && present.startedAt !== startedAt) return 'unknown';
    if (present) return 'unknown';
    if (stage === 'starting' && source.launchMode === 'direct' && !source.launchId) return 'safe';
    if (audit?.configurationPending) {
        if (stage !== 'configuration' || source.dispatch !== 'not-submitted' ||
            !samePath(audit.identity?.projectPath, projectPath) || audit.identity?.creatorVersion !== version) return 'unknown';
        return checkConfiguration({ project: projectPath, version }, audit, true);
    }
    if (['builder-opening','handoff','close','android-tools'].includes(stage) ||
        source.dispatch === 'open-issued') return 'safe';
    const session = { version, project: projectPath };
    if (operation.kind === 'cli' && operation.outputDirectory !== undefined) {
        if (!isAbsolute(operation.outputDirectory) || basename(operation.outputDirectory) !== '.creator-runs' ||
            operation.outputDirectory !== current.outputDirectory) return 'unknown';
        outputDirectory = operation.outputDirectory;
    }
    if (stage !== 'submission' || !outputDirectory || !/^[a-f\d-]{36}$/.test(source.taskId) ||
        !/^submissions\/[a-f\d]{64}$/.test(row.submissionPath)) return 'unknown';
    const directory = join(outputDirectory, source.taskId, row.submissionPath);
    const admission = JSON.parse(await readFile(join(outputDirectory, source.taskId, 'admission.json'), 'utf8'));
    if (admission.taskId !== source.taskId || admission.requestId !== source.requestId ||
        !((admission.targets ?? [{ target: admission.target }]).some(({ targetItemId, target }) =>
            targetItemId === source.targetItemId && samePath(target?.projectPath, projectPath) && target.version === version)))
        return 'unknown';
    const read = async name => JSON.parse(await readFile(join(directory, name + '.json'), 'utf8'));
    const [intent, receipt] = await Promise.all([read('intent'), read('receipt')]);
    if (intent.previewId !== admission.previewId || receipt.intentDigest !== digest.contentDigest(intent) || intent.taskId !== source.taskId ||
        intent.requestId !== source.requestId || intent.targetItemId !== source.targetItemId ||
        !['requestId','taskId','previewId','targetItemId','groupId','caseId','platformId']
            .every(field => receipt[field] === intent[field])) return 'unknown';
    const native = savedTasks(session, 1);
    const records = native.taskRecords ?? native.records;
    const ids = [receipt.id, ...receipt.linkedTaskIds];
    if (!native.idle || new Set(ids).size !== ids.length ||
        !ids.every(id => typeof id === 'string' && !intent.baselineTaskIds.includes(id) &&
            Object.hasOwn(records, id) && history.isTerminalState(records[id].state))) return 'unknown';
    if (version.startsWith('2.')) return 'safe';

    // The admission receipt can precede the linked build. Only the same
    // native batch can supply that late ID. Never infer it from queue order.
    const build = createBuildSession(projectPath);
    const primary = records[receipt.id];
    if (build.expectsLinked(primary)) {
        const linked = Object.values(records).filter(row => !intent.baselineTaskIds.includes(row.id) &&
            row.id !== primary.id && build.isLinked(primary, row));
        if (linked.length !== 1 || build.isLinkedCandidate(primary) ||
            [primary, ...linked].some(row => row.type !== 'build' || row.stage !== 'build') ||
            (ids.length > 1 && (ids.length !== 2 || ids[1] !== linked[0].id))) return 'unknown';
        const prepared = { platformId: intent.platformId, runtimePlatformId: primary.options.platform };
        try { orderBuildRecords([primary, ...linked], prepared, build); }
        catch { return 'unknown'; }
        if (ids.length === 1) ids.push(linked[0].id);
    }
    return ids.every(id => terminalBuild(records[id])) ? 'safe' : 'unknown';
}
