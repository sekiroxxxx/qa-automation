import { writeJson } from '../shared/json.mjs';
import { randomUUID } from 'node:crypto';
import { readFile, readdir, realpath } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { assertInteractive } from '../executor/lifecycle.mjs';
import { createAdmissionStore } from '../executor/storage/admissions.mjs';
import { submissionJournal } from '../executor/storage/submissions.mjs';
import { newPreviewId } from '../executor/application/preview-permits.mjs';
import { finishTaskUses, refreshTaskUses, supportsTaskUses, verifyLive } from '../executor/application/task-uses.mjs';
import { createCreatorApplication, prepareCases as observeCases, configureAndroidTools, prepareVersionBuild } from '../executor/index.mjs';
import evidence from '../executor/core/evidence/builder-diagnostics.js';
import androidApiLevel from '../executor/core/configuration/android-api-level.js';
import history from '../executor/core/evidence/history-checks.js';
import dispatch from '../executor/core/execution/dispatch-order.js';
import { observationEvidence } from '../executor/core/planning/automatic-version.js';
import { inspectAndroidToolPaths, androidToolsResult, queryAndroidTools } from '../executor/adapters/creator3/android-tools.mjs';
import { androidToolsAction, chainId, pluginId, definitionFor, describe, normalizeTarget, preparePreview } from './cases.mjs';
import { activeQueueReason, CreatorSessions } from '../executor/session.mjs';
import { connectionEvidence, executionEvidence } from '../executor/recovery.mjs';
import { applyProgress, applyReport, archivedDetail, archivedTask, newTask, publishReport, taskLogs } from './results.mjs';
import { connectChain, connectionPreview } from './connect-definition.mjs';
import { ConnectionRun, newConnectTask } from './connect-run.mjs';
import { executeGroups } from './group-execution.mjs';
import { previewVersions } from './version-preview.mjs';
import { executeVersions } from './version-execution.mjs';
import { projectCreationActions } from './project-creation.mjs';
import { sessionActions } from './session-actions.mjs';
import { collectEvidence } from './diagnostics.mjs';
import { previewAutomaticBuild } from './automatic-build.mjs';

const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

function actualTarget(sessionStatus) {
    const { actualVersion, projectPath, state, processState, pid } = sessionStatus;
    return { actualVersion, projectPath, state, processState, pid };
}

export function createPlugin(context, { sessions, prepare = observeCases, prepareVersion = prepareVersionBuild, makeExecution } = {}) {
    const runs = new Map();
    sessions ??= new CreatorSessions({ dataDirectory: context.dataDirectory, outputDirectory: context.outputDirectory, projectReceipt: (id, target) => projectCreation.receipt(id, target) });
    const application = createCreatorApplication({
        sessions, store: createAdmissionStore(context, pluginId, writeJson),
        planFor, prepare: prepareDefinitions, createRun,
        verifyReceipt: (id, target) => projectCreation.receipt(id, target),
    });
    const projectCreation = projectCreationActions({
        dataDirectory: context.dataDirectory, sessions, exclusive: application.exclusive,
    });
    const operations = sessionActions(sessions, application);

    async function prepareDefinitions({ chainId: chain, target: input, targetItemId, requestId }, owner, signal) {
        if (chain !== chainId) throw new Error('未知的 Creator 链路');
        if ((targetItemId === undefined) !== (requestId === undefined)
            || targetItemId !== undefined && (![targetItemId, requestId].every(id => typeof id === 'string' && /^[a-z\d][\w.-]{0,199}$/i.test(id)) || input?.versionItems))
            throw new Error('多版本准备用例需提供唯一版本项和请求编号');
        let session, result, unsafe, activeQueue, audit, preparation, stopped;
        try {
            const target = await normalizeTarget(input);
            if (owner) {
                if (!targetItemId || !sessions.beginPreparation || !sessions.completePreparation)
                    throw new Error('当前取例缺少可核验的版本项或现场引用能力');
                const binding = { ...owner, target, targetItemId, requestId };
                const row = await sessions.beginPreparation(binding, signal);
                if (row.status !== 'preparing') throw new Error('取例请求已处理，请按原请求号查询引用');
                preparation = binding;
            }
            session = await sessions.acquire(target, randomUUID(), { targetItemId, requestId, signal });
            const report = await prepare(session, { platformIds: target.platformIds, signal });
            stopped = report.status === 'stopped' && !report.preserveWindow;
            const definitions = report.cases.map(row => definitionFor(row, report.identity));
            const platforms = report.platforms || [];
            activeQueue = report.tasks?.error === history.activeQueueCode && !report.tasks.before;
            const reported = !activeQueue && !report.preserveWindow && report.diagnostics?.length;
            const diagnostics = report.preserveWindow
                ? [{ status: 'blocked', reason: platforms[0]?.reason || '请先完成当前 Builder 操作' }]
                : (reported ? report.diagnostics : evidence.builderDiagnostics({ identity: report.identity ?? {}, platforms }))
                    .map(issue => ({ ...issue, targetId: issue.fieldId || issue.platformId }));
            const observationIssue = activeQueue ? activeQueueReason : report.error || report.tasks?.error;
            if (!reported && observationIssue) diagnostics.push({ status: activeQueue ? 'blocked' : 'unknown', reason: observationIssue });
            unsafe = activeQueue ? activeQueueReason : dispatch.preparationHold(report);
            if (unsafe && !activeQueue) audit = observationEvidence(report);
            if ((!definitions.length || report.status !== 'passed') && !diagnostics.length)
                diagnostics.push({ status: 'blocked', reason: '未完整取得所选平台的用例定义' });
            result = { status: definitions.length ? (report.status === 'passed' && !diagnostics.length ? 'ready' : 'partial') : 'failed',
                actualTarget: { ...report.identity, ...actualTarget(session.status()) }, definitions, diagnostics };
            if (report.consoleEvidence) result.actualTarget.consoleEvidence = report.consoleEvidence;
            if (!unsafe && !stopped && /^3\./.test(session.version) && platforms.some(row =>
                androidApiLevel.isAndroidBuildPlatform(row.id) && row.status === 'read')) {
                try { result.actualTarget.androidTools = await queryAndroidTools(session); }
                catch (error) { result.actualTarget.androidTools = { message: error.message, items: [] }; }
            }
        } catch (error) {
            stopped = error.outcome === 'stopped';
            session ||= error.session;
            if (session && error.startupAudit) audit = error.startupAudit;
            else if (error.beforeObservation && session) audit = connectionEvidence(session);
            if (!error.preserve && error.outcome === 'unknown') unsafe = error.message;
            result = { status: 'failed', definitions: [], diagnostics: [{ status: error.outcome === 'unknown' ? 'unknown' : 'blocked', reason: error.message }] };
            // The original window may already have been parked by acquire().
            if (error.preserve && error.session) result.actualTarget = actualTarget(error.session.status());
        }
        if (stopped || signal?.aborted) {
            result.status = 'failed';
            result.definitions = [];
        }
        if (preparation) {
            try {
                const row = sessions.completePreparation(preparation,
                    !unsafe && !stopped && !signal?.aborted && result.status !== 'failed' ? session : undefined);
                if (row.status === 'ready') result.sessionRef = row.sessionRef;
            } catch (error) {
                sessions.completePreparation(preparation);
                unsafe = error.message;
                result.status = 'failed';
                result.diagnostics.push({ status: 'unknown', reason: error.message });
            }
        }
        if (session) {
            try {
                const status = await sessions.release(activeQueue ? undefined : unsafe, audit);
                if (status) result.actualTarget = { ...result.actualTarget, ...actualTarget(status) };
            } catch (error) {
                stopped = false;
                if (result.sessionRef) {
                    // The release failed before the prepared result was delivered.
                    // Never expose this draft reference as a business capability.
                    sessions.registry.failRelease(preparation, result.sessionRef);
                    delete result.sessionRef;
                    result.definitions = [];
                }
                result.status = 'failed';
                result.diagnostics.push({ status: 'unknown', reason: error.message });
            }
        }
        if (preparation && !result.sessionRef) {
            const bound = sessions.boundInstance?.(preparation);
            if (bound) {
                try {
                    const row = sessions.registry.completeInstance(preparation, bound);
                    if (row?.instanceRef) {
                        result.instanceRef = row.instanceRef;
                        if (result.status === 'ready') result.status = 'partial';
                        result.actualTarget = { ...result.actualTarget, ...actualTarget(bound.status()) };
                    }
                } catch (error) {
                    result.diagnostics.push({ status: 'unknown', reason: error.message });
                }
            }
        }
        const pending = sessions.pendingFor?.([input]);
        const holdReason = pending?.reason || (!sessions.pendingFor && sessions.uncertain) || (!audit && unsafe);
        const lifecycle = pending && sessions.lifecycle.snapshot().find(row => row.operationId === pending.id);
        if (lifecycle) lifecycle.actions = [];
        // A cancelled preparation supplies no new definitions. Keep the existing
        // result contract, but distinguish a clean stop from an unresolved action.
        if (stopped && signal?.aborted && !unsafe && !holdReason && result.status === 'failed')
            result.diagnostics = [{ code: 'CREATOR_PREPARATION_STOPPED', status: 'blocked', reason: '已停止获取用例' }];
        result.diagnostics = result.diagnostics.map(row => ({ code: 'CREATOR_PREPARATION_FAILED', ...row,
            ...(targetItemId && { targetItemId }) }));
        return { ...result, ...(targetItemId && { targetItemId, requestId,
            ...(holdReason && { dispatchHold: { reason: holdReason, ...(lifecycle && { lifecycle }) } }) }) };
    }

    async function executeRun(state, plan) {
        const { task, directory, abort } = state;
        let report, unsafe, session, audit, detachOnly;
        const artifacts = [];
        state.submissions = submissionJournal({ directory, taskId: task.id, requestId: task.requestId,
            previewId: plan.preview.id, writeJson, signal: abort.signal,
            onFailure(method, error) {
                const stage = method === 'beforeSubmit' ? '提交前核验失败，本次未点击' : '原生回执登记失败，请核对本轮任务';
                task.errors.push(stage + '：' + error.message);
                abort.abort();
            },
            onEvidence(kind, path, row) {
                sessions.lifecycle?.stage(kind === 'intent' ? 'submission-intent' : 'submission',
                    { submissionPath: path, dispatch: kind === 'receipt' ? 'submitted' : 'unknown' });
                const label = kind === 'intent' ? '提交意图' : '原生回执';
                state.events.push([row.targetItemId, row.groupId, row.platformId, label, row.id].filter(Boolean).join(' · '));
                const evidence = { title: row.platformId + ' · ' + label, path: path + '/' + kind + '.json' };
                artifacts.push({ id: kind + '-' + path.split('/')[1], kind: 'evidence', ...evidence });
                const result = row.groupId ? task.groups.find(group => group.groupId === row.groupId)
                    : task.items.find(item => item.id === row.members[0].id);
                if (!result) throw new Error('找不到提交对应的执行项');
                result.evidence.push(evidence);
                if (kind === 'receipt') result.nativeTasks = [row.id, ...row.linkedTaskIds].map(id => ({ id, state: 'submitted' }));
            } });
        let writes = Promise.resolve();
        function checkpoint(required = false) {
            refreshTaskUses(task, sessions);
            const snapshot = structuredClone(task);
            const write = writes.then(() => writeJson(directory, 'task.json', snapshot));
            writes = write.catch(error => {
                const message = '任务进度写入失败：' + error.message;
                if (!task.errors.includes(message)) task.errors.push(message);
            });
            if (required) return write;
        }
        try {
            if (abort.signal.aborted && !plan.preview.automaticPlan)
                throw Object.assign(new Error('已停止本轮执行'), { outcome: 'stopped' });
            if (plan.targets) {
                await executeVersions(state, plan, sessions, artifacts, checkpoint,
                    plan.preview.automaticPlan && { projectCreation, prepareVersion });
            } else {
                session = await sessions.acquire(plan.target, task.id, plan.singleTargetItemId
                    ? { targetItemId: plan.singleTargetItemId, signal: abort.signal } : { signal: abort.signal });
                if (plan.singleTargetItemId) verifyLive(session, plan.target);
                task.actualTarget = { ...task.actualTarget, ...actualTarget(session.status()) };
                if (abort.signal.aborted) throw Object.assign(new Error('已停止本轮执行'), { outcome: 'stopped' });
                checkpoint();
                if (plan.groups) {
                    unsafe = await executeGroups({ ...state, onReadFailure() { detachOnly = true; }, onExecutionHold(report) {
                        audit = executionEvidence(report);
                    } }, plan, session, artifacts, checkpoint);
                } else {
                    report = await plan.execute(session, { signal: abort.signal,
                        ...state.submissions({ targetItemId: plan.singleTargetItemId, items: task.items, checkpoint,
                            verify: () => verifyLive(session, plan.target) }),
                        onProgress(progress) {
                        applyProgress(task, progress);
                        checkpoint();
                    } });
                    task.actualTarget = { ...task.actualTarget, ...report.identity };
                    collectEvidence(state, report, { targetItemId: plan.singleTargetItemId, members: plan.members });
                    unsafe = applyReport(task, plan, report);
                    detachOnly = !unsafe && report.detachOnly;
                    if (unsafe) audit = executionEvidence(report);
                }
            }
        } catch (error) {
            if (session && error.startupAudit) audit = error.startupAudit;
            else if (error.beforeObservation && session) audit = connectionEvidence(session);
            detachOnly = error.preserve === true;
            unsafe = !detachOnly && (error.outcome === 'unknown' || session && !['blocked', 'stopped'].includes(error.outcome)) ? error.message : undefined;
            task.lifecycle = unsafe ? 'unknown' : 'finished';
            task.outcome = unsafe ? 'unknown' : error.outcome === 'stopped' ? 'stopped' : 'blocked';
            task.phase = { id: task.outcome, label: { unknown: '现场待确认', stopped: '已停止', blocked: '接入受阻' }[task.outcome] };
            task.errors.push(error.message);
            for (const item of [...(task.groups || []), ...task.items].filter(item => ['pending', 'running'].includes(item.status))) {
                item.status = plan.groups && item.status === 'pending' ? 'skipped' : task.outcome;
                item.reason = error.message;
            }
        }
        try {
            if (!plan.targets) {
                const ref = { requestId: task.requestId, taskId: task.id, targetItemId: plan.singleTargetItemId };
                const settlement = session && !unsafe && !detachOnly && plan.singleTargetItemId && await sessions.settleTaskTarget?.(ref);
                // A missing or unconfirmed attachment never authorizes closing the current window.
                const canClose = settlement?.status === 'not-requested' && !task.actualTarget?.preserveWindow &&
                    !report?.execution?.cases?.some(row => row.preserveWindow);
                const status = detachOnly && session ? await sessions.detachCurrent()
                    : settlement?.retained || settlement?.status === 'closed' ? session.status()
                    : canClose ? await sessions.closeCurrent() : await sessions.release(unsafe, audit);
                if (session && status) task.actualTarget = { ...task.actualTarget, ...actualTarget(status) };
                if (canClose && status?.closeReport) task.actualTarget.closeReport = status.closeReport;
                if (settlement) Object.assign(task.actualTarget, { retention: settlement,
                    cleanupState: settlement.retained ? 'retained' : status?.state,
                    ...(settlement.sessionRef && { sessionRef: settlement.sessionRef }) });
                if (plan.singleTargetItemId && !unsafe && !sessions.pendingFor?.([plan.target])) sessions.finishTaskTarget(ref);
            }
        } catch (error) {
            task.lifecycle = 'unknown';
            task.outcome = 'unknown';
            task.phase = { id: 'cleanup-unknown', label: '会话收尾待确认' };
            if (error.closeReport) (task.actualTarget ??= {}).closeReport = error.closeReport;
            task.errors.push(error.message);
        }
        const issues = sessions.lifecycle?.snapshot().filter(row => row.reason && row.taskId === task.id);
        if (issues?.length) {
            task.actualTarget ??= {};
            task.actualTarget.dispatchHold ??= { reason: issues[0].reason };
            task.actualTarget.lifecycleIssues = issues.map(row => ({ ...row, actions: [] }));
        }
        await writes;
        if (report) {
            try {
                await writeJson(directory, 'builder-result.json', report);
                artifacts.push({ id: 'builder-result', title: '原始 Builder 执行记录', kind: 'result', path: 'builder-result.json' });
            } catch (error) {
                artifacts.push({ id: 'builder-result', title: '原始 Builder 执行记录', kind: 'result', error: error.message });
                task.errors.push('原始执行记录写入失败：' + error.message);
                if (task.outcome === 'passed') {
                    task.outcome = 'failed';
                    task.phase = { id: 'failed', label: '原始执行记录写入失败' };
                }
                for (const item of task.items) {
                    item.evidence = item.evidence.filter(entry => entry.path !== 'builder-result.json');
                    item.evidence.push({ title: 'Builder 执行记录', error: error.message });
                    if (item.status === 'passed') {
                        item.status = 'failed';
                        item.reason = '原始执行记录写入失败';
                    }
                }
            }
        }
        task.finishedAt = new Date().toISOString();
        finishTaskUses(task, sessions);
        const cases = plan.queue || plan.targets ? [] : [...new Map(plan.members.map(row => [row.definition.id, row.definition])).values()];
        await publishReport(state, plan, version, cases, artifacts);
        if (state.archive.status === 'saved') runs.delete(task.id);
    }

    async function runQueue(state, plan, runner) {
        try { await runner.run(); }
        catch (error) { runner.interrupt(error); }
        await state.writes;
        const { task } = state;
        finishTaskUses(task, sessions);
        await publishReport(state, plan, version, [], []);
        if (state.archive.status === 'saved') runs.delete(task.id);
    }

    async function planFor(request) {
        if (request.chainId === 'connect') return connectionPreview(request, projectCreation);
        if (request.target.buildMode === 'automatic') return previewAutomaticBuild(request, projectCreation);
        if (request.target.versionItems !== undefined) return previewVersions(request, makeExecution);
        let target;
        try { target = await normalizeTarget(request.target); }
        catch (error) {
            return { preview: { id: newPreviewId(chainId), requestId: request.requestId, pluginId, chainId, title: request.title, canStart: false,
                reason: error.message, selectedCount: request.collection.groups?.reduce((n, g) => n + g.members.length, 0) ?? request.collection.cases.length,
                resolvedCount: 0, plannedSubmissions: 0, items: [], ...(request.collection.groups && { groups: request.collection.groups.map(g => ({
                    groupId: g.groupId, title: g.title, status: 'blocked', reason: error.message, plannedSubmissions: 0,
                })) }) } };
        }
        return preparePreview(request, target, makeExecution);
    }

    function createRun(plan) {
        const task = plan.queue ? newConnectTask(plan, version) : newTask(plan, version);
        const state = { task, events: [], reportState: 'pending', archive: { status: 'unknown' }, directory: join(context.outputDirectory, task.id), abort: new AbortController() };
        if (plan.queue) {
            state.queue = new ConnectionRun(task, plan.queue, sessions, () => {
                task.actualTarget.queueCheckpoint = {
                    at: new Date().toISOString(), phase: task.phase,
                    versionItemId: state.queue.row?.versionItemId,
                };
                refreshTaskUses(task, sessions);
                const snapshot = structuredClone(task);
                state.writes = state.writes.then(() => writeJson(state.directory, 'task.json', snapshot)).catch(error => {
                    if (!task.errors.includes(error.message)) task.errors.push(error.message);
                });
            });
            state.writes = Promise.resolve();
        }
        return {
            task,
            publishing: () => state.reportState === 'final',
            stop: () => state.queue ? state.queue.stop() : state.abort.abort(),
            async execute() {
                runs.set(task.id, state);
                try {
                    if (state.queue) await runQueue(state, plan, state.queue);
                    else await executeRun(state, plan);
                } catch (error) {
                    task.errors.push(error.message);
                    if (!task.finishedAt) {
                        state.reportState = 'unknown';
                        task.lifecycle = 'unknown'; task.outcome = 'unknown';
                        task.phase = { id: 'unknown', label: '执行状态待确认' };
                        if (task.targetUses) sessions.releaseQueuedTargets({ taskId: task.id, requestId: task.requestId });
                    }
                }
            },
        };
    }

    return {
        async describe() {
            const descriptor = describe(version);
            descriptor.chains.push(structuredClone(connectChain));
            for (const chain of descriptor.chains) {
                chain.supportsResolveStart = true;
                chain.supportsDraftScope = true;
                chain.supportsReportState = true;
                if (chain.id === chainId) {
                    chain.supportsDiagnostics = true;
                    chain.supportsDiscoveryReuse = true;
                    chain.supportsGroupVerification = true;
                    if (operations.supports('resolvePreparation')) chain.supportsSessionRefs = true;
                    chain.setupActions.push(...structuredClone(operations.descriptors));
                    if (sessions.lifecycle) for (const [id, title] of Object.entries({
                        queryLifecycle: '查询当前现场', recheckLifecycle: '只读重新核验', stopPreparation: '停止取例',
                    })) chain.setupActions.push({ id, title, inputSchema: { type: 'object', properties: {
                        operationId: { type: 'string', title: '操作编号' },
                    }, required: id === 'queryLifecycle' ? [] : ['operationId'] } });
                }
                if (supportsTaskUses(sessions)) chain.supportsTargetUses = true;
            }
            return descriptor;
        },
        prepareCases: application.prepareCases,
        async setupAction({ chainId: chain, actionId, input }) {
            if (chain === chainId) {
                if (sessions.lifecycle && ['queryLifecycle', 'recheckLifecycle', 'stopPreparation'].includes(actionId)) {
                    if (actionId === 'stopPreparation') application.stopPreparation(input.operationId);
                    const rows = actionId === 'recheckLifecycle'
                        ? await application.exclusive(() => sessions.recheck(input.operationId)) : sessions.lifecycle.snapshot();
                    return { message: rows.length ? 'Creator 当前现场' : '没有待核验现场', lifecycle: rows };
                }
                if (operations.supports(actionId)) return operations.perform(actionId, input);
                if (actionId === 'queryAndroidTools') return application.exclusive(async () => {
                    const ref = sessions.registry?.liveReference(input);
                    const session = ref && !ref.managementOnly && sessions.handleFor(ref.sessionId);
                    if (!session || sessions.registry.isInUse(session, undefined, ref.referenceId))
                        throw new Error('需要有效且空闲的 Creator 现场引用');
                    try {
                        await sessions.inspectSession(session, ref.target);
                        if (!sessions.registry.liveReference(ref)) throw new Error('原引用已解除，请重新查询现场');
                        return await queryAndroidTools(session);
                    } finally {
                        if (session.status().state === 'connected') await session.disconnect();
                    }
                });
                if (actionId === 'listProjectTemplates') return projectCreation.listTemplates(input);
                if (actionId === 'createProject') return projectCreation.create(input);
                if (actionId === 'getProjectCreationStatus') return projectCreation.status(input);
            }
            if (chain === chainId && actionId === androidToolsAction) {
                const inspected = await inspectAndroidToolPaths(input);
                if (!inspected.requested.length) return androidToolsResult(inspected.rejected);
                const apply = async () => {
                    const target = await normalizeTarget(input);
                    let result;
                    try {
                        const session = await sessions.acquire(target, randomUUID());
                        await assertInteractive(session);
                        sessions.lifecycle?.stage('configuration');
                        result = await configureAndroidTools(session, target, inspected);
                        if (result.items.some(row => row.values.status === 'unknown')) {
                            sessions.hold?.('Android 工具配置写入待核对', { stage: 'android-tools', identity: {
                                creatorVersion: session.version, projectPath: session.project } }, session);
                        }
                    } finally {
                        try { await sessions.release(); }
                        catch (error) {
                            const warning = 'Creator 现场收尾失败，请先核对原窗口';
                            if (!sessions.pendingFor?.([target])) sessions.uncertain = warning;
                            // Without a result the original acquisition/configuration error propagates.
                            if (result) result.message += '。' + warning;
                        }
                    }
                    return result;
                };
                const requestId = input.requestId || randomUUID();
                return application.exclusive(() => sessions.lifecycle
                    ? sessions.lifecycle.run('tools-' + requestId, apply, { kind: 'configuration', requestId }) : apply());
            }
            if (chain !== 'connect' || !['listCreators','addCreator'].includes(actionId)) throw new Error('未知的接入准备操作');
            const absolute = value => typeof value === 'string' && isAbsolute(value);
            if (!absolute(input?.dashboardPath) || actionId === 'addCreator' && !absolute(input?.creatorPath))
                throw new Error('请填写完整安装路径');
            return application.exclusive(async () => {
                const path = await realpath(input.dashboardPath);
                const dashboard = await sessions.dashboardFor(path, actionId === 'listCreators' ? 'query' : 'register');
                let rows;
                try { rows = actionId === 'listCreators' ? await dashboard.listCreators() : [await dashboard.addCreator(input.creatorPath)]; }
                catch (error) {
                    if (error.dashboardOperation) sessions.lifecycle?.hold(error.message, error.dashboardOperation, undefined,
                        { dashboardPath: path, creatorPath: input.creatorPath, requestId: error.dashboardOperation.id });
                    throw error;
                }
                return { message: actionId === 'listCreators' ? 'Dashboard 已返回安装列表' : '已核对安装登记',
                    items: rows.map(row => ({ title: row.version + ' · ' + row.appPath + (row.ready ? '' : '（未就绪）'),
                        values: { creatorPath: row.appPath, version: row.version, dashboardPath: path, launchMode: 'dashboard' } })) };
            });
        },
        preview: application.preview,
        invalidateDraft(scope) {
            application.invalidateDraft(scope);
            if (scope.chainId === chainId) sessions.registry?.invalidateManagementReferences?.(scope);
        },
        beginConfirmation: application.beginConfirmation,
        cancelConfirmation: application.cancelConfirmation,
        start: application.start,
        resolveStart: application.resolveStart,
        async detail(id) {
            const state = runs.get(id);
            if (!state) return archivedDetail(context.outputDirectory, id);
            const actions = state.queue ? state.queue.actions()
                : state.task.targetUses && sessions.taskActions?.(id);
            return structuredClone({ task: state.task, ...(state.record && { record: state.record }),
                ...(actions && state.reportState === 'pending' && { actions }),
                logs: state.record?.logs ?? taskLogs(state.task, state.events),
                reportState: state.reportState, archive: state.archive });
        },
        async taskAction(id, request) {
            const state = runs.get(id);
            if (!state || state.reportState !== 'pending') throw new Error('任务已结束或当前执行器没有该任务的控制权');
            if (state.queue) return state.queue.action(request);
            if (!state.task.targetUses || !sessions.taskAction || !['retainSession', 'cancelRetention'].includes(request.actionId))
                throw new Error('当前任务不支持该现场操作');
            const result = sessions.taskAction(id, structuredClone(request));
            if (['blocked', 'unknown', 'rejected'].includes(result?.status)) throw new Error(result.reason || '现场操作尚未确认');
            const row = state.task.actualTarget?.versionItems?.find(item => item.versionItemId === request.targetId)
                ?? (!state.task.caseTargets && state.task.targetUses.some(use => use.targetItemId === request.targetId)
                    ? (state.task.actualTarget ??= {}) : undefined);
            if (row && result?.status === 'accepted' && !state.operations?.has(request.requestId)) {
                (state.operations ??= new Set()).add(request.requestId);
                row.retainAfterBuild = result.retainAfterBuild;
                state.events.push(request.targetId + ' · ' + request.actionId + ' · ' + request.requestId);
            }
        },
        async list() {
            const tasks = [...runs.values()].map(state => structuredClone(state.task));
            const entries = await readdir(context.outputDirectory, { withFileTypes: true }).catch(error => {
                if (error.code !== 'ENOENT') throw error;
                return [];
            });
            for (const entry of entries) {
                if (!entry.isDirectory() || runs.has(entry.name) || !/^[a-f\d-]{36}$/.test(entry.name)) continue;
                try { tasks.push(await archivedTask(context.outputDirectory, entry.name)); }
                catch (error) { if (error.code !== 'ENOENT') throw error; }
            }
            return tasks;
        },
        async stop(id) {
            const state = runs.get(id);
            if (!state) {
                if ((await archivedTask(context.outputDirectory, id)).lifecycle === 'finished') return;
                throw new Error('此任务已脱离当前执行器');
            }
            if (!['preparing', 'running', 'stopping'].includes(state.task.lifecycle)) return;
            if (state.queue) { state.queue.stop(); return; }
            state.abort.abort();
            state.task.lifecycle = 'stopping';
            state.task.phase = { id: 'stopping', label: '等待当前版本安全收尾' };
        },
        shutdown: application.shutdown,
    };
}
