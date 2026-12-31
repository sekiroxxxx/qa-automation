import { observeStage, assertInteractive, confirmPreparation } from './lifecycle.mjs';
import { randomUUID } from 'node:crypto';
import { openBuilder, readCreator3QueueWhenReady } from './adapters/creator3/session.mjs';
import { openBuilder2, readCreator2Queue } from './adapters/creator2/session.mjs';
import buildAdapter from './adapters/creator3/frozen-build.js';
import buildAdapter2 from './adapters/creator2/frozen-build.js';
import observer from './core/execution/builder-observation.js';
import { preparationHold, executionHold } from './core/execution/dispatch-order.js';
import automaticVersion from './core/planning/automatic-version.js';
import caseSteps from './core/planning/case-steps.js';
import agc from './core/configuration/agc-material.js';
import androidApiLevel from './core/configuration/android-api-level.js';
import credibility from './core/configuration/case-credibility.js';
import history from './core/evidence/history-checks.js';
import { readAndroidToolState } from './adapters/creator3/android-tools.mjs';
import { samePath } from '../connectors/launcher/host.mjs';
export { configureAndroidTools } from './adapters/creator3/android-tools.mjs';
export { createCreatorApplication } from './application/creator-application.mjs';

const { createBuildSession } = buildAdapter;
const { observeBuilder } = observer;
const { basicSteps, validateSteps } = caseSteps;
// Only this module can resolve a version-step reference to the original
// launcher handle. Builder locks, lifecycle probes and SDK observations all
// rely on that object's identity. Legacy CLI callers already own their session.
const buildUses = new WeakMap();
export function createBuildUse(session, check) {
    const use = Object.freeze({
        version: session.version, project: session.project,
        status() {
            check();
            const { state, actualVersion, projectPath, processState, pid } = session.status();
            return { state, actualVersion, projectPath, processState, pid };
        },
    });
    buildUses.set(use, () => {
        check();
        return session;
    });
    return use;
}

function builderSession(value) {
    const resolve = buildUses.get(value);
    return resolve ? resolve() : value;
}

const active = new WeakSet();
const sdkObservations = new WeakMap();
const identifier = /^[a-z\d][a-z\d_.-]*$/i;

export async function readSessionQueue(session, platformMap, options) {
    if (session.status().state !== 'connected') throw new Error('BUILDER_SESSION_NOT_CONNECTED');
    if (!session.version?.startsWith('2.')) return readCreator3QueueWhenReady(session.page, options?.signal);
    const queue = await readCreator2Queue(session.browser, session.project, session.page, options);
    if (!platformMap) return queue;
    return { ...queue, tasks: queue.tasks.map(task => ({ ...task, builderPlatform: platformMap[task.platform] || task.platform })) };
}

export async function assertBuilderIdle(session, signal) {
    const queue = await readSessionQueue(builderSession(session), undefined, { signal });
    if (!history.queueIsIdle(queue)) throw history.activeQueueError();
    return queue;
}

async function openReadyBuilder(session, signal, guard) {
    if (signal?.aborted) throw Object.assign(new Error('RUN_STOP_REQUESTED'), { outcome: 'stopped', stage: 'builder-startup' });
    const open = session.version?.startsWith('2.') ? openBuilder2 : openBuilder;
    let startupAudit, stage;
    const { actualVersion, projectPath, pid } = session.status();
    const identity = { creatorVersion: actualVersion, projectPath, pid };
    function onStage(value) {
        observeStage(session, value);
        stage = value;
    }
    async function onPanelOpen() {
        await guard();
        if (signal?.aborted) throw Object.assign(new Error('RUN_STOP_REQUESTED'), { outcome: 'stopped' });
        observeStage(session, 'builder-opening');
        startupAudit = { stage: 'builder-opening', identity,
            buildSubmitted: false };
    }
    try { return await open(session, { signal, onPanelOpen, onStage }); }
    catch (error) {
        // After dispatch neither a live editor nor an idle queue settles the
        // outstanding open. Never downgrade it to a pre-open disconnect.
        if (startupAudit) throw Object.assign(error, { outcome: 'unknown', stage: 'builder-startup',
            beforeObservation: false, startupAudit });
        if (error.preserve) throw Object.assign(error, { stage: 'builder-startup' });
        if (signal?.aborted) throw Object.assign(error, { outcome: 'stopped', stage: 'builder-startup' });
        // Before onPanelOpen every adapter step is a read, including discovery
        // of an already visible panel. Do not create a durable recovery job.
        if (error.code === 'LAUNCH_TIMEOUT' && error.message === 'CREATOR_PROJECT_NOT_READY') {
            error.message = 'Creator 工程尚未就绪。请检查原窗口的导入进度和待处理提示。如提示登录过期，请在原窗口重新登录。待工程加载完成后重新获取用例。（CREATOR_PROJECT_NOT_READY）';
        }
        if (error.code === 'LAUNCH_TIMEOUT' || session.status().state !== 'connected')
            throw Object.assign(error, { outcome: 'blocked', stage: 'builder-startup', preserve: true, probe: stage });
        try { await assertBuilderIdle(session, signal); }
        catch (queueError) {
            if (queueError.code === history.activeQueueCode)
                throw Object.assign(queueError, { outcome: 'unknown', stage: 'builder-startup',
                    startupAudit: { stage: 'idle', identity } });
            if (signal?.aborted) throw Object.assign(error, { outcome: 'stopped', stage: 'builder-startup' });
            throw Object.assign(new Error(error.message + ' · ' + queueError.message, { cause: error }),
                { outcome: 'blocked', stage: 'builder-startup', preserve: true, probe: stage });
        }
        throw Object.assign(error, { outcome: signal?.aborted ? 'stopped' : 'blocked', stage: 'builder-startup' });
    }
}

async function withBuilder(session, platformIds, signal, action, guard = () => assertInteractive(session)) {
    if (active.has(session)) throw new Error('BUILDER_EXECUTOR_BUSY');
    active.add(session);
    try {
        const builder = await openReadyBuilder(session, signal, guard);
        if (signal?.aborted) throw Object.assign(new Error('RUN_STOP_REQUESTED'), { outcome: 'stopped' });
        await guard();
        observeStage(session, 'observation');
        if (session.version?.startsWith('2.') || platformIds.length && !platformIds.some(androidApiLevel.isAndroidBuildPlatform))
            return await action(builder);
        const { profileOwner, sdkRevision, pending } = await readAndroidToolState(session);
        const change = profileOwner && profileOwner + ':' + sdkRevision;
        const refreshAndroidForm = !!change && change !== sdkObservations.get(session);
        const report = await action({ ...builder, refreshAndroidForm, androidToolsPending: pending });
        if (refreshAndroidForm && (report.platforms?.some(row => row.status === 'read' && androidApiLevel.isAndroidBuildPlatform(row.id))
            || report.execution?.cases.some(row => row.task && androidApiLevel.isAndroidBuildPlatform(row.platform.platformId)))) {
            sdkObservations.set(session, change);
        }
        return report;
    }
    finally { active.delete(session); }
}

export async function prepareCases(session, {
    platformId, platformIds = platformId === undefined ? [] : [platformId], signal, formChecks, automatic = false,
} = {}) {
    if (!Array.isArray(platformIds) || new Set(platformIds).size !== platformIds.length
        || platformIds.some(id => typeof id !== 'string' || !identifier.test(id))) throw new Error('BUILDER_PLATFORMS_INVALID');
    const requested = [...platformIds];
    const preparation = {};
    // authorize() handles cancellation independently so bounded cleanup can still inspect ownership.
    const guard = action => assertInteractive(session, undefined, action === 'configuration' ? undefined : preparation);
    return withBuilder(session, requested, signal, async builder => {
        observeStage(session, 'configuration-check');
        const report = await observeBuilder({ ...builder, platformIds: requested, signal, formChecks,
            onStage: (stage, write) => observeStage(session, stage, write), guardInteraction: guard });
        if (builder.platformMap) report.platformMap = builder.platformMap;
        if (session.status?.().state === 'disconnected') report.pageClosed = true;
        if (report.status === 'failed' || report.status === 'stopped') return { ...report, cases: [] };
        if (!report.tasks.unchanged || !['passed', 'not-needed'].includes(report.restoration.status))
            return { ...report, status: 'failed', error: 'BUILD_PREPARATION_AUDIT_FAILED', cases: [] };
        const cases = report.platforms.filter(row => row.status === 'read').map(row => {
            const platform = { categoryId: row.categoryId, platformId: row.id, ...(row.catalogId && { catalogId: row.catalogId }) };
            const fields = row.editableFields.map(field => ({ ...field, status: 'verified' }));
            return {
                platform, title: row.cardLabel, editableFields: row.editableFields,
                steps: basicSteps(fields, platform),
            };
        });
        if (!automatic && cases.length && ['passed', 'partial'].includes(report.status) &&
            !report.preserveWindow && !preparationHold(report) && !signal?.aborted)
            confirmPreparation(session, preparation);
        return { ...report, cases };
    }, guard);
}

export async function prepareVersionBuild(use, { targetItemId, expectedTarget, signal } = {}) {
    const session = builderSession(use);
    if (typeof targetItemId !== 'string' || !targetItemId.trim()
        || typeof expectedTarget?.version !== 'string' || typeof expectedTarget?.projectPath !== 'string') {
        throw new Error('BUILD_VERSION_TARGET_REQUIRED');
    }
    let report = { status: 'failed', buildSubmitted: false, identity: {
        creatorVersion: session.version, projectPath: session.project,
    } };
    let holdReason;
    if (session.status().state !== 'connected' || session.version !== expectedTarget.version || !samePath(session.project, expectedTarget.projectPath)) {
        holdReason = 'BUILD_CASE_TARGET_CHANGED';
    } else if (!signal?.aborted) {
        try {
            report = await prepareCases(session, { signal, automatic: true });
        } catch (error) {
            report.error = error?.message || String(error);
            if (error.preserve) report.detachOnly = true;
            if (error.startupAudit) report.startupAudit = error.startupAudit;
            else if (error.beforeObservation) report.beforeObservation = true;
            if (!report.detachOnly && (error?.outcome === 'unknown' || report.error === 'BUILDER_EXECUTOR_BUSY' || session.status().state !== 'connected')) {
                holdReason = report.error;
            }
        }
        if (!report.detachOnly && session.status().state !== 'connected') holdReason ||= 'Builder 会话已断开';
    }
    return automaticVersion.prepareAutomaticVersion(report, {
        targetItemId, expectedTarget, makeExecution: createCaseExecution, stopped: signal?.aborted, holdReason,
    });
}

export function createCaseExecution(input, { preparedCases, expectedTarget } = {}) {
    if (!Array.isArray(input?.cases) || !input.cases.length) throw new Error('BUILD_CASES_REQUIRED');
    const target = expectedTarget && { version: expectedTarget.version, projectPath: expectedTarget.projectPath };
    const caseSource = Object.fromEntries(['creatorVersion', 'builderUiVersion', 'builderWebVersion', 'projectPath']
        .flatMap(key => typeof input.identity?.[key] === 'string' ? [[key, input.identity[key]]] : []));
    const selected = new Set();
    const platformKey = platform => platform.categoryId + ':' + platform.platformId;
    const available = preparedCases && new Set(preparedCases.map(row => platformKey(row.platform)));
    const materialInput = {
        projectPath: expectedTarget?.projectPath,
        supplied: expectedTarget?.agcServiceConfigPath ?? input.agcServiceConfigPath,
        replaceExisting: expectedTarget?.replaceAgcServiceConfig ?? input.replaceAgcServiceConfig,
    };
    const fallbackMaterial = agc.selectAgcMaterial(materialInput);
    const selections = input.cases.map(row => {
        const { platform, steps, useCurrentConfiguration } = row || {};
        if (typeof platform?.categoryId !== 'string' || !identifier.test(platform.categoryId)
            || typeof platform?.platformId !== 'string' || !identifier.test(platform.platformId)) {
            throw new Error('BUILD_CASE_INVALID');
        }
        const id = platformKey(platform);
        if (available && !available.has(id)) throw new Error('BUILD_PLATFORM_OUTSIDE_PREPARATION: ' + platform.platformId);
        if (selected.has(id)) throw new Error('BUILD_PLATFORM_DUPLICATE: ' + platform.platformId);
        selected.add(id);
        const checkedSteps = validateSteps(structuredClone(steps));
        for (const { purpose, target } of checkedSteps) {
            if (credibility.isAndroidPackage(purpose) && !credibility.validText(target, {}, purpose))
                throw Object.assign(new Error('Android 包名格式无效：' + purpose),
                    { code: 'CREATOR_FIELD_INVALID', fieldId: purpose });
        }
        if (useCurrentConfiguration === true && checkedSteps.length)
            throw new Error('BUILD_CONFIGURATION_CONFLICT: 沿用工程配置不能与显式步骤同时使用');
        const isAgc = platform.platformId === agc.agcPlatform;
        const legacy = isAgc && checkedSteps.find(step => step.purpose === agc.agcConfigField);
        // The optional project material is applied only if the owned form exposes its native entry.
        const agcMaterial = legacy ? agc.selectAgcMaterial({ ...materialInput, legacy }) : fallbackMaterial;
        if (!checkedSteps.length && useCurrentConfiguration !== true && !(isAgc && agcMaterial)) {
            throw new Error('BUILD_STEPS_REQUIRED: ' + platform.platformId);
        }
        return { platform: { ...platform }, steps: legacy ? checkedSteps.filter(step => step !== legacy) : checkedSteps,
            ...(agcMaterial && { agcMaterial }) };
    });

    return async (use, { signal, onProgress, beforeSubmit, onReceipt } = {}) => {
        const session = builderSession(use);
        if (target && (target.version !== session.version || !samePath(target.projectPath, session.project))) {
            throw new Error('BUILD_CASE_TARGET_CHANGED');
        }
        const report = await withBuilder(session, selections.map(row => row.platform.platformId), signal, async builder => {
            const result = await observeBuilder({
                ...builder, selections, signal, onStage: (stage, write) => observeStage(session, stage, write), guardInteraction: () => assertInteractive(session), run: { id: randomUUID(), signal, onProgress,
                    beforeSubmit: beforeSubmit && (async input => {
                        await assertInteractive(session);
                        return beforeSubmit(input);
                    }), onReceipt },
                async reconnectQueue() {
                    await session.connect({ timeoutMs: 8000 });
                    return () => readSessionQueue(session, builder.platformMap, { requirePanel: true });
                },
                build: (builder.host.version.startsWith('2.') ? buildAdapter2.createBuildSession : createBuildSession)(
                    builder.host.projectPath, builder.builder, builder.host.version),
            });
            if (builder.platformMap) Object.defineProperty(result, 'platformMap', { value: builder.platformMap });
            return result;
        });
        if (report.buildSubmitted === true && !executionHold(report)) observeStage(session, 'submission-verified');
        if (Object.keys(caseSource).length) report.caseSource = caseSource;
        return report;
    };
}

export async function executeCases(session, input, options) {
    return createCaseExecution(input, options)(session, options);
}
