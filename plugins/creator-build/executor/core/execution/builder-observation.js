'use strict';

const { createHash } = require('crypto');
const { contentDigest } = require('../content-digest');
const { captureArtifacts } = require('../evidence/build-output-path');
const { collectBuilderErrors } = require('../evidence/builder-console');
const { builderDiagnostics } = require('../evidence/builder-diagnostics');
const { isDeepStrictEqual } = require('util');
const { canDetach } = require('./dispatch-order');
const { collectObservation, buildPlan, waitFor, visibleForm } = require('./builder-ui');
const { navigationAdapter } = require('../../adapters/creator3/navigation');
const { queueIsIdle, activeQueueError, activeQueueCode } = require('../evidence/history-checks');
const { fieldDefinitions, readFieldValue } = require('../configuration/case-fields');
const { prepareBuildIntent } = require('../planning/prepare-plan');
const { buildPlatformScope } = require('../planning/build-platform-scope');
const { readBuildReceipts, orderBuildRecords, caseTasks, terminalBuild } = require('./build-receipts');
const { compressionTargets, generatedName } = require('../planning/case-steps');
const { lockedRemoteValue, supportsBundleLink } = require('../configuration/main-bundle-configuration');
const { caseTemplate } = require('../configuration/case-templates');
const { supportsAgcMaterial } = require('../configuration/agc-material');

function resolveBuildTargets(identity, testCase, targets, schema) {
    const template = fieldDefinitions(identity, schema);
    const steps = testCase.intent.steps;
    const purposes = new Set(steps.map(step => step.purpose));
    const explicit = steps.filter(step => step.rule === undefined);
    const remoteValue = supportsBundleLink(identity, template) ? lockedRemoteValue(targets?.compression) : undefined;
    if (remoteValue !== undefined && targets.remote === remoteValue) {
        purposes.add('remote');
        template.remote ||= caseTemplate(identity).remote;
    }
    if (!targets || Object.getPrototypeOf(targets) !== Object.prototype
        || explicit.some(({ purpose, target }) => !Object.prototype.hasOwnProperty.call(targets, purpose)
            || !isDeepStrictEqual(targets[purpose], target))
        || Object.entries(targets).some(([purpose, value]) => !purposes.has(purpose) || typeof value !== template[purpose]?.type)) {
        throw new Error('BUILD_TARGETS_OUTSIDE_INTENT');
    }
    const name = generatedName(testCase.platform);
    for (const step of steps.filter(step => step.rule !== undefined && Object.prototype.hasOwnProperty.call(targets, step.purpose))) {
        const allowed = step.rule === 'generated-name' ? [name, name + '_2'] : compressionTargets;
        if (!allowed.includes(targets[step.purpose])) throw new Error('BUILD_RULE_TARGET_INVALID');
    }
    return { ...testCase, operations: Object.entries(targets).map(([purpose, target]) =>
        ({ binding: { ...template[purpose].binding, key: template[purpose].key }, target })) };
}

function summarizeTasks(value, count) {
    const canonical = node => {
        if (Array.isArray(node)) return node.map(canonical);
        if (!node || typeof node !== 'object') return node;
        return Object.fromEntries(Object.keys(node).sort().map(key => [key, canonical(node[key])]));
    };
    return { count, sha256: createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex') };
}

function queueSummary(tasks, native, failedId) {
    const api = tasks.slice().sort((a, b) => String(a.id).localeCompare(String(b.id)));
    let records = native.records;
    if (failedId) {
        // Creator 3 can finish reporting progress after both sources report
        // failure. Never strip fields from options, other tasks or linked tasks.
        const stable = ({ progress, detailMessage, ...rest }) => rest;
        const index = api.findIndex(task => String(task.id) === failedId);
        if (index < 0 || !Object.hasOwn(records, failedId)) return;
        api[index] = stable(api[index]);
        records = { ...records, [failedId]: stable(records[failedId]) };
    }
    return { api: summarizeTasks(api, api.length), native: summarizeTasks(records, native.count) };
}

// Schema constraints and field names are retained. Values that can come from
// the project's saved configuration are never written to an observation.
function publicSchema(node, sensitive = false) {
    if (Array.isArray(node)) return node.map(value => publicSchema(value, sensitive));
    if (!node || typeof node !== 'object') return node;
    return Object.fromEntries(Object.entries(node).filter(([key]) => !/^(default|current|currentValue|value|examples?|const|builderSelectedChoice)$/i.test(key)
        && !(sensitive && /^(enum|enumDescriptions|choices|options|placeholder|builderUnavailableChoices)$/i.test(key)))
        .map(([key, value]) => [key, publicSchema(value, sensitive || /password|secret|token|appid|game.?id|xxtea|certificate|private|keystore/i.test(key))]));
}

function normalizeCatalog(catalog) {
    if (!catalog || !Array.isArray(catalog.categories) || !Array.isArray(catalog.platforms)) throw new Error('OBSERVATION_CATALOG_INVALID');
    const categories = new Map();
    for (const item of catalog.categories) {
        if (!item || typeof item.id !== 'string' || !item.id || categories.has(item.id)) throw new Error('OBSERVATION_CATEGORY_INVALID');
        categories.set(item.id, { id: item.id, label: item.titleZh || item.title || item.id, source: 'catalog' });
    }
    const ids = new Set();
    const platforms = catalog.platforms.map(item => {
        if (!item || typeof item.id !== 'string' || !item.id || ids.has(item.id)
            || typeof item.categoryId !== 'string' || !item.categoryId) throw new Error('OBSERVATION_PLATFORM_CATALOG_INVALID');
        ids.add(item.id);
        if (!categories.has(item.categoryId)) categories.set(item.categoryId, { id: item.categoryId, label: item.categoryId, source: 'catalog-platform' });
        return { id: item.id, categoryId: item.categoryId, title: item.title, titleZh: item.titleZh,
            ...(item.nativeEntry === true && { nativeEntry: true }) };
    });
    return { categories: Array.from(categories.values()), platforms };
}

async function observeBuilder({ host, onStage, guardInteraction, builder, view, platformIds, selections, run, build, readCatalog, signal, reconnectQueue,
    refreshAndroidForm, androidToolsPending = [], formChecks,
    openCategory, openPlatform, readCategory, readNative, readQueue, createNavigationAdapter = navigationAdapter }) {
    const report = { kind: 'creator-builder-observation', formatVersion: 1, status: 'failed', buildSubmitted: false,
        identity: { creatorVersion: host.version, os: host.os, builderUiVersion: host.builderUiVersion,
            builderWebVersion: host.builderWebVersion, projectPath: host.projectPath },
        startedAt: new Date().toISOString(), tasks: {}, restoration: { status: 'not-needed' } };
    const identity = { ...report.identity, adapter: 'creator' + host.version[0] };
    const capture = collectBuilderErrors(view);
    const panelClosed = () => view?.page?.isClosed?.() || view?.root?.isDetached?.();
    let readingCatalog = false, catalogReadFailed = false;
    // Keep the original queue evidence when the plan runner wraps a
    // read error. A subsequent complete audit can establish idleness.
    function failedRead(error) {
        if (error.code === activeQueueCode || error.message === 'OBSERVATION_NATIVE_TASK_STATE_UNSAFE') {
            report.tasks.idle = false;
            // A native busy observation requires both sources to be checked
            // again. A later API error cannot reduce that requirement.
            if (error.message === 'OBSERVATION_NATIVE_TASK_STATE_UNSAFE') report.tasks.busy = 'native';
            else report.tasks.busy ||= 'api';
        } else if (!error.stopObservation || !baseline) report.tasks.readInterrupted = true;
        throw error;
    }
    function sameScope(current) {
        const identical = isDeepStrictEqual(baseline.summary, current.summary);
        if (!failure || prepared) return identical;
        if (!current.idle) return false;
        const { id, summary, input } = failure;
        if (identical && !Object.keys(input.expected).some(key => key.startsWith('packages.'))) return true;
        if (!identical && !isDeepStrictEqual(summary, queueSummary(current.tasks, current.native, id))) return false;
        // taskOptionsMap is outside both queue digests. Even an identical
        // queue cannot replace a selected field previously read from it.
        const api = current.tasks.find(task => String(task.id) === id);
        const fields = new Set();
        const receipt = build.receipt(current.native.taskRecords[id], api, input, false, true, fields);
        return receipt.id === id && receipt.state === 'failed' && receipt.parametersMatch === true &&
            failure.snapshotFields.every(key => fields.has(key));
    }
    function assertUnchanged(current) {
        if (!sameScope(current)) {
            report.tasks.scopeChanged = true;
            throw new Error('OBSERVATION_TASKS_CHANGED');
        }
        // A subsequent submission compares retained history against the
        // latest verified snapshot, not an earlier progress update.
        if (failure) baseline = current;
    }
    // A profile can be observed between truncate and write. Retry only reads
    // of native evidence, never a configuration change, journal call or click.
    async function readEvidence(read, stage) {
        for (let attempt = 0; ; attempt++) {
            try { return await read(attempt === 2); }
            catch (error) {
                if (!(error instanceof SyntaxError)) throw error;
                if (attempt === 2) throw Object.assign(new Error('BUILD_NATIVE_JSON_UNREADABLE'), { stage });
                (report.tasks.readRetries ||= []).push({ stage, reason: 'BUILD_NATIVE_JSON_UNREADABLE' });
                await new Promise(resolve => setTimeout(resolve, 60 * (attempt + 1)));
            }
        }
    }
    // Only recover reads after the submission boundary. Never run the click,
    // configuration or navigation a second time.
    async function queryQueue() {
        try { return await readQueue(); }
        catch (error) {
            if ((!prepared && !completed.length) || !reconnectQueue) throw error;
            const reconnect = reconnectQueue;
            reconnectQueue = undefined;
            readQueue = await reconnect();
            return readQueue();
        }
    }
    const readTasks = async ({ allowActive = false, queue = undefined } = {}) => {
        if (!queue) {
            try { queue = await queryQueue(); }
            catch (error) { failedRead(error); }
        }
        let idle;
        try { idle = queueIsIdle(queue); }
        catch (error) { failedRead(error); }
        if (!allowActive && !idle) failedRead(activeQueueError());
        const { tasks } = queue;
        const native = await readEvidence(() => readNative(tasks.length, { allowActive }), 'history').catch(failedRead);
        if (!allowActive && native.idle === false) failedRead(new Error('OBSERVATION_NATIVE_TASK_STATE_UNSAFE'));
        return { tasks, native, idle: idle && native.idle !== false, taskIds: tasks.map(task => String(task.id)),
            summary: queueSummary(tasks, native) };
    };
    // Guard the actual action, including cleanup, after any asynchronous
    // preflight. A lost permission is final for this observation.
    let denied, restoring = false;
    async function authorize(action) {
        if (denied) throw denied;
        try { await guardInteraction?.(action); }
        catch (error) {
            denied = Object.assign(error, { stopObservation: true, preserveWindow: true });
            report.interactionBlocked = error.message;
            throw denied;
        }
        if (!restoring && (signal?.aborted || run?.signal?.aborted))
            throw Object.assign(new Error('RUN_STOP_REQUESTED'), { code: 'RUN_STOP_REQUESTED', stopObservation: !build });
    }
    const schemas = new Map();
    let baseline, prepared, resolved, observedPrimary, failure, lastResolvedIndex = -1;
    const completed = [];
    const observedIds = new Set();
    const newTasks = records => Object.keys(records).filter(id => !Object.prototype.hasOwnProperty.call(baseline.native.taskRecords, id));
    function assertBuildScope(current) {
        const added = newTasks(current.native.taskRecords);
        const evicted = new Set(build.evictedTaskIds?.(baseline.native, current.native));
        const historyValid = Object.entries(baseline.native.taskRecords).every(([id, task]) => {
            if (evicted.has(id)) return !Object.hasOwn(current.native.taskRecords, id);
            return isDeepStrictEqual(current.native.taskRecords[id], task);
        });
        if (added.length > 2 || current.taskIds.filter(id => !baseline.taskIds.includes(id)).length > 2 || !historyValid) {
            throw new Error('BUILD_TASK_SET_CHANGED');
        }
        const records = added.map(id => current.native.taskRecords[id]);
        for (const id of added) observedIds.add(id);
        if ([...observedIds].some(id => !added.includes(id))) throw new Error('BUILD_TASK_SET_CHANGED');
        return { records, evicted };
    }
    function readReceipts(lastRead) {
        return readBuildReceipts({
            readNative: () => readNative(baseline.taskIds.length, { allowActive: true }),
            readRecentTasks: async () => (await queryQueue()).tasks,
            baselineTaskIds: baseline.taskIds,
            assertScope: current => {
                const records = orderBuildRecords(assertBuildScope(current).records, prepared, build);
                if (records.length) {
                    if (observedPrimary && observedPrimary !== records[0].id) throw new Error('BUILD_TASK_SCOPE_MISMATCH');
                    observedPrimary = records[0].id;
                }
                return records.map(record => record.id);
            },
            isNativeSettled: build.isNativeSettled,
            receipt: (record, task, index) => build.receipt(record, task, prepared, index > 0, lastRead),
        });
    }
    function checkBuild(current, taskId, lastRead = false) {
        const scope = assertBuildScope(current);
        const records = orderBuildRecords(scope.records, prepared, build);
        if (!taskId || records[0]?.id !== taskId) throw new Error('BUILD_TASK_SCOPE_MISMATCH');
        const tasksById = new Map(current.tasks.map(row => [String(row.id), row]));
        if (tasksById.size !== current.tasks.length) throw new Error('BUILD_TASK_QUERY_INVALID');
        const terminal = build.isNativeSettled || terminalBuild;
        const snapshotFields = new Set();
        const receipts = records.map((record, index) => build.receipt(record, tasksById.get(record.id), prepared,
            index > 0, lastRead, index === 0 ? snapshotFields : undefined));
        const allTerminal = receipts.every(task => task.state !== 'running');
        const settled = allTerminal && current.idle;
        // A linked build can legitimately outlive its primary. Compare the two
        // sources for each task separately before starting a confirmation timer.
        const reconciling = !settled && (current.idle || allTerminal || records.some(record => {
            const apiTask = tasksById.get(record.id);
            return !apiTask || terminal(record) !== terminal(apiTask);
        }));
        if (settled) {
            const ids = records.map(record => record.id);
            const expectedIds = [...baseline.taskIds.filter(id => !scope.evicted.has(id)), ...ids];
            if (current.taskIds.length !== expectedIds.length || expectedIds.some(id => !tasksById.has(id)))
                throw new Error('BUILD_TASK_SET_CHANGED');
            if (build.expectsLinked?.(records[0]) && records.length !== 2) throw new Error('BUILD_TASK_LINK_UNVERIFIED');
        }
        const [task, ...linkedTasks] = receipts;
        return { task, linkedTasks, settled, reconciling, snapshotFields };
    }
    async function followBuild(taskId) {
        const current = await readTasks({ allowActive: true });
        const { task, linkedTasks, settled, reconciling, snapshotFields } = await readEvidence(last => checkBuild(current, taskId, last), 'task');
        if (settled) {
            completed.push(task.id, ...linkedTasks.map(row => row.id));
            failure = undefined;
            if (identity.adapter === 'creator3' && task.state === 'failed' &&
                task.id === prepared.confirmedId && task.parametersMatch === true &&
                ['failure', 'failed'].includes(task.nativeState) && ['failure', 'failed'].includes(task.apiState)) {
                const summary = queueSummary(current.tasks, current.native, task.id);
                if (summary) {
                    failure = { id: task.id, input: prepared, summary, snapshotFields: [...snapshotFields] };
                    (report.tasks.failedReceipts ||= []).push({ id: task.id, observed: current.summary, scope: summary });
                }
            }
            baseline = current;
            prepared = undefined;
        }
        const activeTask = [task, ...linkedTasks].find(row => row.state === 'running') || task;
        run.onProgress?.({ platformId: activeTask.builderPlatform, taskId: activeTask.id, stage: activeTask.stage,
            fraction: activeTask.progress, state: settled ? activeTask.state : reconciling ? 'settling' : 'running' });
        return { task, linkedTasks, settled, reconciling };
    }
    try {
        if (signal?.aborted) throw new Error('RUN_STOP_REQUESTED');
        const initial = await readTasks();
        if (build && !isDeepStrictEqual(initial.taskIds.slice().sort(), Object.keys(initial.native.taskRecords).sort())) {
            throw new Error('BUILD_TASK_BASELINE_MISMATCH');
        }
        baseline = initial;
        report.tasks.before = baseline.summary;
        // Only these reads precede every configuration and submission operation.
        // An idle editor queue cannot establish ownership of a lost Builder.
        readingCatalog = true;
        const registered = await builder.getSupportedPlatforms();
        if (panelClosed()) throw new Error('Builder 页面已关闭');
        if (!Array.isArray(registered) || new Set(registered).size !== registered.length
            || registered.some(id => typeof id !== 'string' || !id)) throw new Error('OBSERVATION_REGISTRY_INVALID');
        report.registeredPlatformIds = registered;
        const live = await readCatalog([...registered]);
        if (panelClosed()) throw new Error('Builder 页面已关闭');
        readingCatalog = false;
        report.catalog = normalizeCatalog(live.catalog);
        const categories = new Set(report.catalog.categories.map(row => row.id));
        const plan = selections && prepareBuildIntent(identity, selections, buildPlatformScope(report.catalog, registered, item => item.id, live));
        const approval = plan && { identity, digest: plan.digest };
        if (plan) report.intent = plan;
        if (signal?.aborted) throw new Error('RUN_STOP_REQUESTED');
        const requestedPlatforms = platformIds?.length
            ? [...new Set(platformIds.map(id => live.aliases?.get(id) ?? id))]
            : [...new Set([...report.catalog.platforms.map(platform => platform.id), ...registered])];
        const input = {
            catalog: report.catalog, registered, identity, platformIds: requestedPlatforms, hiddenOnHost: live.hiddenOnHost,
            unresolved: live.unresolved,
            refreshAndroidForm, androidToolsPending, signal, formChecks, authorize, phase: capture.phase,
            configuration: plan && { plan, approval, runId: run.id },
            // Stopping cancels new work, not the caller's bounded cleanup.
            // The normal ownership and queue guards still apply throughout.
            async withRestore(action) {
                const previous = restoring;
                restoring = true;
                try { return await action(); }
                finally { restoring = previous; }
            },
            beginWrite(write) {
                const prior = report.pendingWrite;
                onStage?.('configuration', write);
                report.configurationPending = true;
                report.pendingWrite = write;
                // Only a definite pre-input refusal can cancel this exact
                // checkpoint. Never clear a previous unresolved write.
                return () => {
                    if (report.pendingWrite !== write) return;
                    if (prior) input.beginWrite(prior);
                    else input.finishWrite();
                };
            },
            finishWrite() {
                onStage?.('observation');
                delete report.configurationPending;
                delete report.pendingWrite;
            },
        };
        const callBuilder = async (method, args = []) => {
            if (method === 'category' || method === 'open-platform' || method === 'disable-sud-linkage' || method === 'resolve-build') {
                if (method === 'disable-sud-linkage' && args[0]?.audit)
                    Object.assign(args[0].audit, { stage: 'check', write: 'not-started' });
                await authorize();
            }
            if (!plan && method === 'disable-sud-linkage' && registered.includes('openpaas')) {
                // Creator 2 can mount a different platform during get(). Creator 3
                // only needs a durable checkpoint when it actually issues update().
                const beforeWrite = () => onStage?.('configuration');
                if (identity.adapter === 'creator2') beforeWrite();
                const result = await builder.preferences.disableAutomaticSudLinkage({ ...args[0], authorize, beforeWrite });
                onStage?.('observation');
                return result;
            }
            if (method === 'guard' || plan && method === 'task-state') {
                const current = await readTasks({ allowActive: !!prepared && method === 'task-state' });
                if (prepared && method === 'task-state') assertBuildScope(current);
                else assertUnchanged(current);
                return method === 'guard' ? true
                    : { taskIds: current.taskIds, idle: current.idle, stopRequested: run.signal?.aborted === true };
            }
            if (build && method === 'resolve-build') {
                if (prepared) throw new Error('BUILD_SUBMISSION_ALREADY_PREPARED');
                const [caseId, targets] = args;
                const index = plan.cases.findIndex(testCase => testCase.id === caseId);
                if (index <= lastResolvedIndex) throw new Error('BUILD_CASE_OUT_OF_ORDER');
                const testCase = plan.cases[index];
                const schema = schemas.get(testCase.platform.platformId);
                if (!schema) throw new Error('BUILD_SCHEMA_UNVERIFIED');
                const candidate = resolveBuildTargets(identity, testCase, targets, schema);
                await build.preflight(candidate, registered);
                assertUnchanged(await readTasks());
                if (run.signal?.aborted) throw new Error('RUN_STOP_REQUESTED');
                resolved = candidate;
                lastResolvedIndex = index;
                run.onProgress?.({ platformId: candidate.platform.platformId, state: 'configuring' });
                return true;
            }
            if (build && method === 'agc-config-state' && resolved && resolved.id === args[0] && resolved.intent.agcMaterial
                && supportsAgcMaterial(schemas.get(resolved.platform.platformId))) {
                return builder.readAgcConfig(resolved.platform.platformId);
            }
            if (build && method === 'prepare-build') {
                const [caseId, verifyControls] = args;
                if (prepared || resolved?.id !== caseId) throw new Error('BUILD_CASE_OUT_OF_ORDER');
                const output = await build.prepare(resolved, registered);
                const { platformId, outputPath } = output;
                const intent = { caseId, platformId, outputPath, baselineTaskIds: [...baseline.taskIds],
                    parametersDigest: contentDigest(output.expected) };
                const checkStop = () => {
                    if (run.signal?.aborted || signal?.aborted) throw new Error('RUN_STOP_REQUESTED');
                };
                await callBuilder('guard');
                checkStop();
                if (run.beforeSubmit) {
                    const permission = await run.beforeSubmit(structuredClone(intent));
                    if (permission === false) throw new Error('BUILD_SUBMISSION_REFUSED');
                    // An intent is not proof of sending. Revalidate after waiting
                    // for storage, without reapplying the original configuration.
                    checkStop();
                    await authorize();
                    await verifyControls();
                    await callBuilder('guard');
                    checkStop();
                    const current = await build.prepare(resolved, registered);
                    if (!isDeepStrictEqual(current, output)) throw new Error('BUILD_CONFIGURATION_CHANGED');
                    await callBuilder('guard');
                }
                await verifyControls(true);
                const artifacts = captureArtifacts(identity.projectPath, output, identity.creatorVersion);
                // Read both queues after validation, then check for edits and
                // dialogs that arrived during those reads. No further async preflight.
                await callBuilder('guard');
                await authorize();
                checkStop();
                onStage?.('submission');
                observedPrimary = undefined;
                observedIds.clear();
                prepared = { ...output, caseId };
                resolved = undefined;
                (report.preparedBuilds ||= []).push(intent);
                return { baselineTaskIds: baseline.taskIds, outputPath, artifacts,
                    // Only an explicit pre-click refusal can release this attempt.
                    // An evaluation error leaves prepared intact for reconciliation.
                    cancelUnsent() {
                        if (prepared?.caseId !== caseId || report.preparedBuilds.at(-1) !== intent)
                            throw new Error('BUILD_CASE_OUT_OF_ORDER');
                        report.preparedBuilds.pop();
                        prepared = undefined;
                        onStage?.('observation');
                    } };
            }
            if (prepared && method === 'build-receipts') return readEvidence(readReceipts, 'receipt');
            if (prepared && method === 'record-receipt') {
                const [primary, linked] = args;
                if (primary.id !== observedPrimary) throw new Error('BUILD_TASK_SCOPE_MISMATCH');
                const receipt = { caseId: prepared.caseId, platformId: prepared.platformId, id: primary.id,
                    linkedTaskIds: linked.map(task => task.id), parametersMatch: primary.parametersMatch };
                if (await run.onReceipt?.(receipt) === false) throw new Error('BUILD_RECEIPT_UNCONFIRMED');
                if (primary.parametersMatch === true) prepared.confirmedId = primary.id;
                return;
            }
            if (prepared && method === 'follow-build') return followBuild(args[0]);
            if (resolved && method === 'game-state' && builder.gameState) {
                const id = resolved.platform.platformId;
                if (args[0] !== id || !resolved.operations.some(op => op.binding.key === 'packages.' + id + '.appid'))
                    throw new Error('OBSERVATION_REQUEST_OUTSIDE_SCOPE');
                return builder.gameState(id);
            }
            if (resolved && method === 'saved-fields') {
                const [platform, fields] = args;
                const permitted = resolved.operations.map(operation => operation.binding.key)
                    .concat(resolved.requirements.map(requirement => requirement.key));
                if (platform !== resolved.platform.platformId || !fields.every(key => permitted.includes(key))) {
                    throw new Error('OBSERVATION_REQUEST_OUTSIDE_SCOPE');
                }
                const preferences = await builder.preferences.get(platform);
                if (fields.includes('packages.' + platform + '.appid')) {
                    const pkg = preferences?.packages?.[platform];
                    if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)
                        || Object.hasOwn(pkg, 'appid') && typeof pkg.appid !== 'string')
                        throw new Error('CASE_GAME_PACKAGE_UNVERIFIED');
                }
                const owners = new Map(resolved.operations.map(({ binding }) => [binding.key, binding.pluginId]));
                return Object.fromEntries(fields.map(key => [key, readFieldValue(preferences, key, owners.get(key))])
                    .filter(([, fieldValue]) => fieldValue !== undefined));
            }
            if (method === 'read-category') return readCategory();
            if (method === 'open-platform' && registered.includes(args[0])
                && report.catalog.platforms.some(item => item.id === args[0] && item.nativeEntry)) return openPlatform(args[0]);
            if ((method === 'schema' || method === 'form-observation' && !plan) && registered.includes(args[0])) {
                const forPreparation = method === 'form-observation';
                const form = forPreparation && builder.getPlatformFormObservation
                    ? await builder.getPlatformFormObservation(args[0], capture.formFailure)
                    : { schema: await builder.getPlatformBuildSchema(args[0], capture.formFailure) };
                const { schema, runtimeChoices, hasModel, modelOnly } = form;
                if (!schema?.common?.properties || !schema.platformOptions) throw new Error('OBSERVATION_SCHEMA_INVALID');
                const sanitized = publicSchema(schema);
                if (build) schemas.set(args[0], sanitized);
                if (!forPreparation) return sanitized;
                return { schema: sanitized, hasModel, modelOnly, runtimeChoices,
                    selectedCompression: schema.common.properties.mainBundleCompressionType?.builderSelectedChoice };
            }
            if (method === 'category' && categories.has(args[0])) return openCategory(args[0]);
            throw new Error('OBSERVATION_REQUEST_OUTSIDE_SCOPE');
        };
        const adapter = createNavigationAdapter(view.root, input, callBuilder, { waitFor, visibleForm });
        const result = plan
            ? await buildPlan(view.page, input, callBuilder, adapter)
            : await collectObservation(input, callBuilder, adapter);
        Object.assign(report, result);
        if (!plan && platformIds?.length && live.aliases?.size) {
            for (const row of report.platforms) {
                const alias = platformIds.find(id => live.aliases.get(id) === row.id);
                if (alias && !platformIds.includes(row.id)) row.catalogId = alias;
            }
        }
    } catch (error) {
        report.error = error.message;
        if (readingCatalog && !error.stopObservation && !panelClosed()) catalogReadFailed = true;
        if (error.message === 'RUN_STOP_REQUESTED') report.status = 'stopped';
        if (error.code === 'BUILDER_PAGE_CLOSED' || panelClosed()) report.pageClosed = true;
        if (report.pageClosed || (error.stopObservation && report.status !== 'stopped')) {
            report.holdReason = error.message;
            if (readingCatalog) report.catalogInterrupted = true;
        }
        if (!baseline && error.message !== 'RUN_STOP_REQUESTED') {
            report.tasks.error = error.message;
        }
    }
    finally {
        capture.phase('audit');
        if (report.tasks.before) {
            try {
                const current = await readTasks({ allowActive: !!prepared });
                report.tasks.after = current.summary;
                report.tasks.idle = current.idle;
                report.tasks.unchanged = isDeepStrictEqual(report.tasks.before, report.tasks.after);
                if (build) {
                    report.tasks.newNativeIds = [...completed, ...(prepared ? newTasks(current.native.taskRecords) : [])];
                    if (prepared) assertBuildScope(current);
                    if (!prepared && (!current.idle || !sameScope(current)
                        || !isDeepStrictEqual(completed, report.execution?.cases.filter(row => row.submission?.status === 'submitted')
                            .flatMap(row => caseTasks(row).map(task => task.id)) || []))) throw new Error('BUILD_TASK_FINAL_AUDIT_FAILED');
                } else if (!report.tasks.unchanged) report.status = 'failed';
            } catch (error) {
                report.tasks.error = error.message;
                report.status = 'failed';
            }
        }
    }
    report.consoleEvidence = capture.finish();
    if (panelClosed()) report.pageClosed = true;
    if (report.pageClosed) report.holdReason ||= 'Builder 页面已关闭';
    if (build) report.buildSubmitted = completed.length !== 0 || report.execution?.cases.some(row => row.submission?.status === 'submitted')
        ? true : prepared ? null : false;
    if (build && baseline && (prepared || completed.length)) {
        // Retain the original task scope in memory only. A later idle queue or
        // an unrelated new task cannot stand in for the missing receipt.
        const rows = report.execution?.cases || [];
        const issued = rows.find(row => row.caseId === prepared?.caseId);
        // If CDP failed between reading the native receipt and checking the API,
        // keep only the ID observed during the original click's receipt lookup.
        const receiptId = issued?.submission?.receipt?.id ?? observedPrimary;
        Object.defineProperty(report, 'recheckBuild', { value: async queue => {
            const current = await readTasks({ allowActive: true, queue });
            if (!prepared) {
                const ids = rows.filter(row => row.submission?.status === 'submitted').flatMap(row => caseTasks(row).map(task => task.id));
                return current.idle && isDeepStrictEqual(ids, completed) && sameScope(current)
                    && rows.every(row => row.submission?.status !== 'unknown' &&
                        (row.submission?.status !== 'submitted' || row.submission.receipt?.id === row.task?.id) &&
                        (row.outcome !== 'unknown' || (row.submission?.receipt?.id === row.task?.id &&
                            completed.includes(row.task?.id) && caseTasks(row).every(task => ['success', 'failed'].includes(task.state)))));
            }
            if (!receiptId || !issued || (issued.task && issued.task.id !== receiptId)) return false;
            const result = await readEvidence(() => checkBuild(current, receiptId), 'recovery');
            return result.settled && result.task.parametersMatch === true &&
                (issued.linkedTasks || []).every(task => result.linkedTasks.some(link => link.id === task.id));
        } });
    }
    const refusal = report.execution?.cases?.find(row => row.inputRefused);
    if (denied || refusal) {
        report.status = 'failed';
        report.preserveWindow = true;
        report.error ||= report.interactionBlocked || refusal?.reason;
    }
    const readProblem = catalogReadFailed || report.tasks.readInterrupted || report.tasks.busy;
    // A transient queue read can also interrupt the return to a tab we changed.
    // An idle final audit only resolves the read, not the unfinished tab change.
    const tabRestoreFailed = report.restoration?.scope === 'secondary-tab' && report.restoration.status === 'failed';
    const readOnlyFailure = readProblem && !tabRestoreFailed && !report.holdReason && !report.pageClosed;
    if ((denied || refusal || readOnlyFailure) && canDetach(report)) {
        report.detachOnly = true;
        const rows = report.execution?.cases || [];
        // A failed initial read blocks the current item only. Subsequent
        // cases in a frozen plan retain their original not-run status.
        if (readProblem && rows.length && rows.every(row => row.outcome === 'not-run')) rows[0].outcome = 'blocked';
        for (const row of rows) if (row.outcome === 'unknown') row.outcome = 'blocked';
    }
    report.diagnostics = builderDiagnostics(report);
    report.finishedAt = new Date().toISOString();
    return report;
}

module.exports = { observeBuilder, summarizeTasks };
