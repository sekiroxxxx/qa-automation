'use strict';

const { readCaseFields, selectableFields, fieldDiagnostics } = require('../configuration/live-case-observation');
const { fieldDefinitions, targetPurposes } = require('../configuration/case-fields');
const { modelFields } = require('../configuration/case-preparation');
const { readFormPresentation, readPlatformCards, matchPlatformCards } = require('../configuration/form-observation');
const { verificationFor, evaluateChecks, requiredFailure, fieldReading } = require('../evidence/artifact-verification');
const { checkBuildArtifact } = require('../evidence/build-output-path');
const { agcPlatform, agcMaterialEntry, supportsAgcMaterial } = require('../configuration/agc-material');
const { isAndroidBuildPlatform } = require('../configuration/android-api-level');
const { isDeepStrictEqual } = require('util');
const direct = action => action();
const historyInUse = 'Builder 正在编辑历史构建，请先退出重新构建页面';

function frameTree(root) {
    return [root, ...root.childFrames().flatMap(frameTree)];
}

async function visibleForm(root) {
    const frames = [];
    for (const frame of frameTree(root)) {
        const form = frame.locator('.builder-form-page,.configuration-build-buttons').filter({ visible: true });
        if (await form.count()) frames.push(frame);
    }
    if (frames.length > 1) throw new Error('OBSERVATION_FORM_AMBIGUOUS');
    return frames[0];
}

async function waitFor(read, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    do {
        const result = await read();
        if (result) return result;
        await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    throw new Error('OBSERVATION_VIEW_NOT_READY');
}

async function readBoundForm(adapter, platform, schema, controlIds) {
    const frame = await visibleForm(adapter.root);
    if (!frame) return;
    let fields;
    try { fields = await readFormPresentation(frame, controlIds); }
    catch (error) {
        if (['FORM_PRESENTATION_NOT_READY', 'FORM_PRESENTATION_UNAVAILABLE'].includes(error.code)) return;
        throw error;
    }
    return adapter.bindForm(adapter.root, platform, schema, fields);
}

async function captureCaseForm(adapter, card, schema, identity, targets, ownsForm, controlIds) {
    const template = fieldDefinitions(identity, schema);
    const pendingKeys = new Set(targetPurposes(targets, template).map(purpose => template[purpose]?.key).filter(Boolean));
    let observed;
    try {
        return await waitFor(async () => {
            if (!await ownsForm()) throw Object.assign(new Error('OBSERVATION_FORM_CHANGED'), { stopObservation: true });
            observed = await readBoundForm(adapter, card, schema, controlIds);
            const candidates = observed?.fields.filter(field => pendingKeys.has(field.key) && field.visible && !field.readonly);
            if (observed && (targets === null
                ? !candidates.length || candidates.some(field => field.editable === true)
                : !candidates.some(field => field.editable === false))) {
                return observed;
            }
        });
    } catch (error) {
        if (!observed || error.message !== 'OBSERVATION_VIEW_NOT_READY') throw error;
        // Stable disabled fields go through credibility and get a field-specific diagnostic.
        return observed;
    }
}

async function readOwnedSchema(platformId, ownsForm, api, method = 'schema') {
    let busy;
    try {
        return await waitFor(async () => {
            if (!await ownsForm()) throw Object.assign(new Error('OBSERVATION_FORM_CHANGED'), { stopObservation: true });
            await api('guard');
            try { return await api(method, [platformId]); }
            catch (error) {
                if (error.code !== 'BUILDER_BUSY' && error.message !== 'BUILDER_BUSY') throw error;
                busy = error;
            }
        });
    } catch (error) {
        throw error.message === 'OBSERVATION_VIEW_NOT_READY' && busy ? busy : error;
    }
}

async function preparePlatformForm(adapter, card, preparation, input, platform, ownsForm, assertCurrent) {
    const { identity, formChecks = [], androidToolsPending } = input;
    const { schema, hasModel } = preparation;
    const template = fieldDefinitions(identity, schema);
    const checks = formChecks.filter(check => check.appliesTo({ identity, platform }));
    const model = hasModel ? modelFields(template, identity, platform, preparation) : new Map();
    if (preparation.modelOnly) {
        for (const purpose of Object.keys(template)) {
            if (!model.has(purpose)) model.set(purpose, { reason: 'FIELD_PRESENTATION_UNVERIFIED' });
        }
    }
    const fallback = new Set(Object.keys(template).filter(purpose => !model.has(purpose)));
    const keys = new Set([...fallback].map(purpose => template[purpose].key).concat(checks.flatMap(check => check.controlKeys || [])));
    let form = { status: 'read', source: 'builder-form-model', fields: [] };
    if (!hasModel || keys.size) {
        const ids = hasModel ? [...new Set(adapter.bindForm(adapter.root, card, schema, []).fields
            .filter(field => keys.has(field.key) && field.id).map(field => field.id))] : undefined;
        form = await captureCaseForm(adapter, card, schema, identity, null, ownsForm, ids);
    }
    const live = fallback.size ? await readCaseFields(await waitFor(() => visibleForm(adapter.root)),
        form, schema, identity, platform, null, assertCurrent, { sdkPending: androidToolsPending?.includes('sdkPath'),
            only: hasModel ? fallback : undefined, authorize: input.authorize })
        : { identity, platform, template, schemaFields: [], controls: [] };
    await assertCurrent();
    const checkResults = [];
    for (const check of checks) {
        const reason = await check.verify({ identity, platform, schema, form });
        checkResults.push({ id: check.id, required: check.required === true, status: reason ? 'failed' : 'passed', ...(reason && { reason }) });
    }
    const failure = checkResults.find(check => check.required && check.status === 'failed');
    const editableFields = failure ? [] : selectableFields(live, model);
    return {
        form, editableFields,
        fieldDiagnostics: failure ? [] : fieldDiagnostics(live, schema, form, editableFields, model),
        ...(checks.length && { formChecks: checkResults }),
        ...(failure && { reason: failure.reason }),
    };
}

function currentFormCard(catalog, adapter, state) {
    if (state.route !== 'form') return;
    const matches = [];
    for (const entry of catalog.platforms.filter(row => row.categoryId === state.category)) {
        const id = adapter.platformId(entry);
        const category = entry.categoryId;
        const label = [entry.titleZh, entry.title].find(title => title && adapter.isForm(state, { id, label: title, category }));
        if (id && label) matches.push({ id, label, category, ...(entry.nativeEntry && { nativeEntry: true }) });
    }
    return matches.length === 1 ? matches[0] : undefined;
}

function registeredForm(catalog, id) {
    const entry = catalog.platforms.find(platform => platform.id === id && platform.nativeEntry);
    return entry && { id, category: entry.categoryId, label: entry.title, nativeEntry: true };
}

async function readNavigation(adapter) {
    return waitFor(async () => {
        const state = await adapter.navigation();
        return ['home', 'history', 'form'].includes(state.route) && state;
    });
}

async function restoreNavigation(adapter, initial, originalCard) {
    if (isDeepStrictEqual(await adapter.navigation(), initial)) return initial;
    if (initial.route === 'form') {
        if (!originalCard || initial.rebuild) throw new Error('OBSERVATION_ORIGINAL_FORM_UNVERIFIED');
        await adapter.openCategory(originalCard.category);
        await adapter.openForm(originalCard);
    } else await adapter.restore(initial);
    return waitFor(async () => {
        const observed = await adapter.navigation();
        return isDeepStrictEqual(observed, initial) && observed;
    });
}

async function collectObservation(input, api, adapter) {
    const { unavailablePlatforms } = require('../planning/build-platform-scope');
    const result = { status: 'failed', categories: [], platforms: [], restoration: { status: 'not-needed' } };
    const { catalog, registered, platformIds, signal, identity } = input;
    const unavailable = unavailablePlatforms(input);
    const mapped = [];
    let initial, originalCard, owned, finishObservation, touched = false;
    // A read can temporarily open a menu or switch a secondary tab. Only the
    // finalizer may ignore cancellation, never the live queue or ownership.
    const authorizeRead = action => {
        if (action !== 'restore') return input.authorize?.();
        return (input.withRestore ?? direct)(async () => {
            await api('guard');
            if (!owned || !isDeepStrictEqual(owned, await adapter.navigation()))
                throw new Error('OBSERVATION_NAVIGATION_OWNERSHIP_UNCONFIRMED');
            await input.authorize?.();
        });
    };
    const navigate = async (action, expected) => {
        const current = await adapter.navigation();
        if (!isDeepStrictEqual(current, owned)) throw Object.assign(new Error('OBSERVATION_NAVIGATION_CHANGED'), { stopObservation: true, navigationChanged: true });
        await api('guard');
        touched = true;
        try { await action(); }
        finally {
            const after = await adapter.navigation();
            if (!isDeepStrictEqual(after, current) && !expected(after)) {
                owned = undefined;
                throw Object.assign(new Error('OBSERVATION_NAVIGATION_OWNERSHIP_UNCONFIRMED'), { stopObservation: true });
            }
            owned = after;
        }
        if (!expected(owned)) throw new Error('OBSERVATION_NAVIGATION_NOT_REACHED');
    };
    try {
        finishObservation = await adapter.beginObservation?.();
        initial = await readNavigation(adapter);
        result.initialNavigation = initial;
        owned = initial;
        if (initial.rebuild) {
            result.preserveWindow = true;
            result.status = 'partial';
            result.platforms = platformIds.map(id => ({ id, status: 'failed', reason: historyInUse }));
            return result;
        }
        originalCard = currentFormCard(catalog, adapter, initial);
        if (initial.route === 'form' && !originalCard) throw new Error('OBSERVATION_ORIGINAL_FORM_UNVERIFIED');
        if (registered.includes('openpaas')) {
            input.phase?.('preference', 'openpaas');
            if (signal?.aborted) throw new Error('RUN_STOP_REQUESTED');
            await api('guard');
            const audit = {};
            result.configurationPending = true;
            try {
                await api('disable-sud-linkage', [{ initial, signal, audit, guard: () => api('guard') }]);
                delete result.configurationPending;
            } finally {
                if (audit.stage) {
                    result.sudLinkage = audit;
                    if (audit.write !== 'pending') delete result.configurationPending;
                    // Only a verified mount advances ownership. Keep initial for restoration.
                    owned = audit.after || initial;
                    touched = !isDeepStrictEqual(initial, owned);
                }
            }
        }
        const useCurrent = !touched && originalCard && platformIds?.length === 1
            && platformIds[0] === originalCard.id && registered.includes(originalCard.id) && !unavailable.has(originalCard.id)
            && !(input.refreshAndroidForm && isAndroidBuildPlatform(originalCard.id));
        if (useCurrent) mapped.push(originalCard);
        const selectedCategories = new Set(catalog.platforms
            .filter(platform => platformIds.includes(platform.id) && registered.includes(platform.id)
                && !unavailable.has(platform.id) && !(identity.adapter === 'creator3' && platform.nativeEntry))
            .map(platform => platform.categoryId));
        for (const category of useCurrent ? [] : catalog.categories.filter(item => selectedCategories.has(item.id))) {
            input.phase?.('discovery');
            if (signal?.aborted) throw new Error('RUN_STOP_REQUESTED');
            const row = { ...category, status: 'failed', cards: [] };
            result.categories.push(row);
            try {
                await navigate(() => adapter.openCategory(category.id), state => state.route === 'home' && state.category === category.id);
                const raw = await readPlatformCards(adapter.root, authorizeRead);
                for (const entry of matchPlatformCards(catalog.platforms, category.id, raw)) {
                    const id = adapter.platformId(entry);
                    const card = { ...entry, catalogId: entry.id, id, registered: registered.includes(id) };
                    row.cards.push(card);
                    if (card.registered) mapped.push(card);
                }
                row.status = row.cards.length ? 'read' : 'empty';
                if (!row.cards.length) row.emptyReason = await adapter.emptyReason();
                // The existing card reader restores its initial secondary tab.
                if (!isDeepStrictEqual(owned, await adapter.navigation())) throw Object.assign(new Error('OBSERVATION_NAVIGATION_CHANGED'), { stopObservation: true, navigationChanged: true });
            } catch (error) {
                row.status = 'failed'; row.reason = error.message;
                if (error.stopObservation || error.message === 'RUN_STOP_REQUESTED' || error.details?.navigationCleanup || /PLATFORM_TABS_(CHANGED|RESTORE_FAILED)/.test(error.message)) throw error;
            }
        }
        const complete = result.categories.every(row => row.status !== 'failed');
        const requested = platformIds;
        for (const id of requested) {
            input.phase?.('form', id);
            if (signal?.aborted) throw new Error('RUN_STOP_REQUESTED');
            // Creator can remove OS-hidden IDs before exposing its registry.
            const unresolved = unavailable.get(id) || (!registered.includes(id) && { reason: 'platform-not-registered' });
            if (unresolved) {
                result.platforms.push({ id, status: 'unavailable', ...(unresolved.title && { cardLabel: unresolved.title }),
                    reason: unresolved.reason });
                continue;
            }
            const native = identity.adapter === 'creator3' && registeredForm(catalog, id);
            const matches = native ? [native] : mapped.filter(card => card.id === id);
            const row = { id, status: 'failed' };
            result.platforms.push(row);
            if (!matches.length) {
                // A failed category read says nothing about the presence of a card.
                const categoryId = catalog.platforms.find(entry => entry.id === id)?.categoryId;
                const failure = result.categories.find(item => item.id === categoryId && item.status === 'failed');
                if (failure) {
                    row.categoryId = categoryId;
                    row.reason = failure.reason || 'PLATFORM_CARDS_UNAVAILABLE';
                    continue;
                }
                const fallback = registeredForm(catalog, id);
                if (fallback) matches.push(fallback);
            }
            if (matches.length !== 1 || matches[0].reason) {
                row.status = 'unavailable';
                row.reason = matches.length ? 'ambiguous-card' : 'no-registered-navigable-card';
                continue;
            }
            const card = matches[0];
            row.categoryId = card.category; row.cardLabel = card.label;
            let stage = 'BUILDER_PLATFORM_OPEN_FAILED';
            try {
                if (!useCurrent) {
                    await navigate(() => adapter.openCategory(card.category), state => state.route === 'home' && state.category === card.category);
                    await navigate(() => adapter.openForm(card, authorizeRead), state => adapter.isForm(state, card));
                }
                const ownsForm = async () => isDeepStrictEqual(await adapter.navigation(), owned);
                stage = 'BUILDER_PLATFORM_SCHEMA_FAILED';
                const preparation = await readOwnedSchema(id, ownsForm, api, 'form-observation');
                row.schema = preparation.schema;
                const platform = { categoryId: card.category, platformId: id };
                const assertCurrent = async () => {
                    if (signal?.aborted) throw Object.assign(new Error('RUN_STOP_REQUESTED'), { stopObservation: true });
                    if (!await ownsForm()) throw Object.assign(new Error('OBSERVATION_FORM_CHANGED'), { stopObservation: true });
                    await api('guard');
                    return true;
                };
                stage = 'BUILDER_PLATFORM_FIELDS_FAILED';
                Object.assign(row, await preparePlatformForm(adapter, card, preparation,
                    { ...input, authorize: authorizeRead }, platform, ownsForm, assertCurrent));
                if (!isDeepStrictEqual(await adapter.navigation(), owned)) {
                    throw Object.assign(new Error('OBSERVATION_FORM_CHANGED'), { stopObservation: true });
                }
                // Even the already-open form may change without a navigation or a further click.
                await input.authorize?.();
                if (!row.reason) row.status = 'read';
            } catch (error) {
                row.reason = error.message;
                row.failureStage = stage;
                if (error.fieldIssue) row.fieldIssue = { field: error.fieldIssue.field, reason: error.fieldIssue.reason };
                if (error.choiceCleanupError) row.menuCleanup = error.choiceCleanupError.code;
                if (error.stopObservation || error.details?.navigationCleanup || error.message === 'RUN_STOP_REQUESTED') throw error;
            }
        }
        result.status = complete && result.platforms.every(row => row.status === 'read') ? 'passed' : 'partial';
        if (useCurrent && result.status === 'passed') result.restoration = { status: 'passed', observed: initial };
    } catch (error) {
        result.error = error.message;
        if (error.navigationChanged) result.navigationChanged = true;
        if (error.preserveWindow) result.preserveWindow = true;
        if (signal?.aborted && error.message === 'RUN_STOP_REQUESTED' && !error.preserveWindow &&
            !error.navigationChanged && !error.choiceCleanupError && !error.details?.navigationCleanup && !result.configurationPending)
            result.status = 'stopped';
        else if (error.stopObservation || error.details?.navigationCleanup || error.choiceCleanupError)
            result.holdReason = error.choiceCleanupError?.code || error.details?.navigationCleanup?.message || error.message;
    }
    finally {
        const interruptedPreference = result.sudLinkage && result.sudLinkage.stage !== 'complete';
        if (result.holdReason && (touched || interruptedPreference)) {
            result.restoration = { status: 'failed', reason: result.holdReason };
        } else if (touched) {
            try {
                input.phase?.('restore');
                await (input.withRestore ?? direct)(async () => {
                    await adapter.beginRestore?.();
                    await api('guard');
                    if (!owned || !isDeepStrictEqual(owned, await adapter.navigation())) throw new Error('OBSERVATION_NAVIGATION_OWNERSHIP_UNCONFIRMED');
                    result.restoration = { status: 'passed', observed: await restoreNavigation(adapter, initial, originalCard) };
                });
            } catch (error) { result.restoration = { status: 'failed', reason: error.message }; result.status = 'failed'; }
        }
        if (finishObservation) {
            try { await finishObservation(); }
            catch (error) {
                result.navigationChanged = true;
                result.holdReason ||= error.message;
                result.status = 'failed';
                result.preserveWindow = true;
            }
        }
    }
    return result;
}

function stepTargets(testCase) {
    return Object.fromEntries(testCase.intent.steps.map(({ purpose, target }) => [purpose, target]));
}

async function applyProjectMaterial(entry, { material, projectPath, platformId, api, caseId, adapter, card, schema, ownsForm, input }) {
    return entry.prepare({
        projectPath, platformId,
        material,
        beginWrite: input.beginWrite, finishWrite: input.finishWrite,
        waitFor,
        async state() {
            await waitFor(async () => {
                if (!await ownsForm()) throw new Error('CASE_FORM_CHANGED');
                const bound = await readBoundForm(adapter, card, schema);
                return bound?.fields.some(field => field.key === entry.field && field.visible);
            });
            return api(entry.readState, [caseId]);
        },
        async importConfig(path, started) {
            const frame = await waitFor(() => visibleForm(adapter.root));
            const control = frame.locator('[id=' + JSON.stringify(entry.control) + ']').filter({ visible: true });
            if (await control.count() !== 1 || !await control.isEditable()) {
                throw new Error('Builder 的 ' + entry.title + '控件不可编辑');
            }
            if (!await ownsForm()) throw new Error('CASE_FORM_CHANGED');
            if ((await api('task-state')).stopRequested) {
                throw Object.assign(new Error('RUN_STOP_REQUESTED'), { code: 'RUN_STOP_REQUESTED' });
            }
            const { fillObservedControl } = await import('../../../connectors/launcher/observed-controls.mjs');
            await fillObservedControl(control, path, async () => {
                await input.authorize?.();
                started();
            });
        },
    });
}

async function buildObservedCase(page, input, api, adapter, identity, testCase) {
    const { applyObservedCase } = require('../configuration/apply-observed-case');
    const { bindCaseSteps } = require('../planning/case-generation');
    const { readBuildReadiness } = require('./ui-diagnostics');
    const { waitForSubmittedTask, followSubmittedTask } = require('./task-submission');
    const { categoryId, platformId } = testCase.platform;
    let initial, originalCard, configuration, diagnostics, restoreConfiguration, receipt, submissionReceipt, attempted = false, owned;
    let agcMaterial, recheck;
    let linkedTasks = [];
    const authorizeRead = action => {
        if (action !== 'restore') return input.authorize?.();
        return (input.withRestore ?? direct)(async () => {
            await api('guard');
            if (!owned || !isDeepStrictEqual(owned, await adapter.navigation()))
                throw new Error('OBSERVATION_NAVIGATION_OWNERSHIP_UNCONFIRMED');
            await input.authorize?.();
        });
    };
    try {
        input.phase?.('binding', platformId);
        if (isAndroidBuildPlatform(platformId) && input.androidToolsPending?.length) {
            throw new Error('Android SDK / NDK 设置写入待确认，本项暂缓');
        }
        initial = await readNavigation(adapter);
        if (initial.rebuild) return { outcome: 'blocked', submission: { status: 'not-submitted' },
            reason: historyInUse, preserveWindow: true };
        originalCard = currentFormCard(input.catalog, adapter, initial);
        if (!input.registered.includes(platformId)) throw new Error('CASE_PLATFORM_UNAVAILABLE');
        await api('guard');
        let card = originalCard;
        if (!initial.rebuild && card?.id === platformId && card.category === categoryId
            && !(input.refreshAndroidForm && isAndroidBuildPlatform(platformId))) owned = initial;
        else {
            await adapter.openCategory(categoryId);
            owned = await adapter.navigation();
            if (owned.route !== 'home' || owned.category !== categoryId) throw new Error('CASE_FORM_CHANGED');
            const native = identity.adapter === 'creator3' && registeredForm(input.catalog, platformId);
            const matches = native?.category === categoryId ? [native]
                : matchPlatformCards(input.catalog.platforms, categoryId, await readPlatformCards(adapter.root, authorizeRead))
                    .filter(entry => adapter.platformId(entry) === platformId);
            if (!matches.length) {
                const fallback = registeredForm(input.catalog, platformId);
                if (fallback?.category === categoryId) matches.push(fallback);
            }
            if (matches.length !== 1 || matches[0].reason) throw new Error(matches.length ? 'ambiguous-card' : 'CASE_PLATFORM_UNAVAILABLE');
            card = { ...matches[0], id: platformId };
            await api('guard');
            await adapter.openForm(card, authorizeRead);
            owned = await adapter.navigation();
        }
        const ownsForm = async () => {
            const current = await adapter.navigation();
            return !current.rebuild && adapter.isForm(current, card);
        };
        if (!await ownsForm()) throw new Error('CASE_FORM_CHANGED');
        const schema = await readOwnedSchema(platformId, ownsForm, api);
        const targets = stepTargets(testCase);
        const form = await captureCaseForm(adapter, card, schema, identity, targets, ownsForm);
        let frame = await waitFor(() => visibleForm(adapter.root));
        await api('guard');
        const observed = await readCaseFields(frame, form, schema, identity, testCase.platform, targets, undefined, { authorize: authorizeRead });
        const generated = bindCaseSteps(testCase, observed);
        diagnostics = generated.diagnostics;
        const runnable = generated.caseDefinition;
        if (!runnable) throw new Error(diagnostics.find(row => row.status !== 'retain')?.reason || diagnostics[0].reason);
        const expected = Object.fromEntries(runnable.operations.map(({ purpose, target }) => [purpose, target]));
        // Builder applies this value when the compression menu changes. Include it in the
        // existing saved-field and native receipt checks without writing the locked switch.
        for (const requirement of runnable.requirements) expected.remote = requirement.value;
        await api('resolve-build', [testCase.id, expected]);
        const material = testCase.intent.agcMaterial;
        const nativeAgc = supportsAgcMaterial(schema);
        if (material && nativeAgc) {
            agcMaterial = await applyProjectMaterial(agcMaterialEntry, {
                material, projectPath: identity.projectPath, platformId, api, caseId: testCase.id, adapter, card, schema, ownsForm, input,
            });
            const packageName = 'packages.android.packageName';
            const packageStep = testCase.intent.steps.find(step => step.purpose === packageName);
            if (agcMaterial.status === 'imported' && packageStep) {
                // Builder can synchronize packageName from the newly imported material.
                const targeted = { [packageName]: packageStep.target };
                const changedForm = await captureCaseForm(adapter, card, schema, identity, targeted, ownsForm);
                frame = await waitFor(() => visibleForm(adapter.root));
                const updated = await readCaseFields(frame, changedForm, schema, identity, testCase.platform, targeted, undefined, { authorize: authorizeRead });
                const rebound = bindCaseSteps({ ...testCase, intent: { ...testCase.intent, steps: [packageStep] } }, updated);
                diagnostics.push(...rebound.diagnostics);
                const operation = rebound.caseDefinition?.operations[0];
                if (!operation) throw new Error(rebound.diagnostics[0]?.reason || 'AGC_PACKAGE_NAME_UNVERIFIED');
                runnable.operations = runnable.operations.map(field => field.purpose === packageName ? operation : field);
                observed.template[packageName] = updated.template[packageName];
            }
        } else if (nativeAgc || platformId === agcPlatform || material?.required) {
            const reason = material ? '当前 Builder 未注册原生 AGC 配置文件入口' : 'AGC 配置交由 Builder 原生检查';
            agcMaterial = { status: material?.required ? 'blocked' : 'skipped', reason };
            if (material?.required) throw new Error(reason);
        }
        input.phase?.('configuration', platformId);
        configuration = await applyObservedCase({ testCase: runnable, identity, page, frame, template: observed.template, api, waitFor, ownsForm,
            gameState: () => api('game-state', [platformId]),
            beginWrite: input.beginWrite, finishWrite: input.finishWrite,
            authorize: authorizeRead, withRestore: input.withRestore,
            onRecovery: restore => { restoreConfiguration = restore; }, onRecheck: verify => { recheck = verify; } });
        configuration.retained = runnable.retained;
        const button = adapter.buildControl(frame).filter({ visible: true });
        const readiness = await readBuildReadiness(page, button, []);
        if (!readiness.ready) {
            const invalid = readiness.ui.frames.flatMap(frame => frame.invalid);
            for (const operation of runnable.operations) {
                const { key, controlId } = operation.binding;
                const issue = invalid.find(field => field.controlId === controlId);
                if (!issue) continue;
                let actual = configuration.saved[key];
                if (key === 'packages.android.packageName' || key === 'packages.google-play.packageName') {
                    // Import and validation can rerender this field after saving.
                    // Keep the earlier preference as separate evidence.
                    actual = undefined;
                    const control = frame.locator('[id=' + JSON.stringify(controlId) + ']').filter({ visible: true });
                    if (await ownsForm() && await visibleForm(adapter.root) === frame && await control.count() === 1) {
                        const value = await control.inputValue({ timeout: 1000 }).catch(() => undefined);
                        if (await ownsForm() && await visibleForm(adapter.root) === frame) actual = value;
                    }
                }
                (configuration.fieldIssues ||= []).push({ field: key, stage: 'validation',
                    expected: operation.target, ...(actual !== undefined && { actual }),
                    reason: [...issue.messages, issue.validationMessage].filter(Boolean).join(' / ') || 'Builder 标记此字段无效' });
            }
            // In automatic mode no field is explicitly set. Attribute a native
            // validation error only when the live control has a unique binding.
            for (const issue of invalid) {
                if (!issue.controlId) continue;
                const matches = form.fields.filter(field => field.visible && field.id === issue.controlId && field.key);
                if (matches.length !== 1 || runnable.operations.some(op => op.binding.controlId === issue.controlId)) continue;
                (configuration.fieldIssues ||= []).push({ field: matches[0].key, stage: 'validation',
                    reason: '沿用的 Builder 配置未通过表单校验' });
            }
            throw new Error('BUILD_FORM_BLOCKED: ' + readiness.reason);
        }
        if (!await ownsForm()) throw new Error('CASE_FORM_CHANGED');
        input.phase?.('before-submit', platformId);
        // A locked remote switch may have no operation of its own. Preserve
        // the explicit request, including a remote-only selection.
        const steps = testCase.intent.steps.flatMap(step => step.rule
            ? runnable.operations.filter(op => op.purpose === step.purpose) : [step]);
        const verification = verificationFor(identity.creatorVersion, { platform: testCase.platform, steps });
        const verifyControls = async finalCheck => {
            if (!await ownsForm()) throw Object.assign(new Error('CASE_FORM_CHANGED'), { stopObservation: true });
            await recheck?.();
            if (!finalCheck) return;
            const final = await readBuildReadiness(page, button, []);
            if (!final.ready) {
                // A newly reported validation error on our own form is a local
                // rejection. A lost form, a busy panel or an unexplained lock is not.
                const invalid = final.ui.frames.flatMap(f => f.invalid);
                const fields = invalid.map(issue => form.fields.filter(field =>
                    field.visible && field.key && issue.controlId && field.id === issue.controlId));
                if (!fields.length || fields.some(matches => matches.length !== 1)
                    || !await ownsForm() || await visibleForm(adapter.root) !== frame)
                    throw Object.assign(new Error('BUILD_FORM_BLOCKED'), { stopObservation: true });
                await api('guard');
                for (const [field] of fields) (configuration.fieldIssues ||= []).push({
                    field: field.key, stage: 'validation', reason: '提交前 Builder 表单校验未通过',
                });
                throw new Error('BUILD_FORM_BLOCKED');
            }
        };
        const { clickObservedBuild } = await import('../../../connectors/launcher/observed-controls.mjs');
        let prepared;
        const issued = await clickObservedBuild(button, async () => {
            prepared = await api('prepare-build', [testCase.id, verifyControls]);
            attempted = true;
            input.phase?.('submission', platformId);
        }, input.signal);
        if (!issued) {
            attempted = false;
            prepared?.cancelUnsent();
            if (input.signal?.aborted) throw new Error('RUN_STOP_REQUESTED');
            throw Object.assign(new Error('构建按钮或操作现场已变化，本次未点击'), {
                inputRefused: true, stopObservation: true,
            });
        }
        input.phase?.('receipt', platformId);
        submissionReceipt = await waitForSubmittedTask({ read: async () => {
            const tasks = await api('build-receipts');
            linkedTasks = tasks.slice(1);
            return tasks.slice(0, 1);
        },
            before: prepared.baselineTaskIds.map(id => ({ id })), idOf: task => task.id,
            timeoutMessage: 'BUILD_SUBMISSION_TASK_MISSING', page, privateLabels: [] });
        await api('record-receipt', [submissionReceipt, linkedTasks]);
        input.phase?.('task', platformId);
        receipt = await followSubmittedTask({ id: submissionReceipt.id,
            read: id => api('follow-build', [id]), onReceipt(task, linked) { receipt = task; linkedTasks = linked; } });
        if (submissionReceipt.outputPath && receipt.outputPath && receipt.outputPath !== submissionReceipt.outputPath)
            throw new Error('BUILD_TASK_SCOPE_MISMATCH');
        input.phase?.('artifact', platformId);
        const submission = { status: 'submitted', receipt: submissionReceipt };
        const evidence = { task: receipt, submission, configuration };
        const nativeTargets = verification.checks.find(check => check.id === 'native-parameters')?.expected;
        for (const [key, target] of Object.entries(nativeTargets || {})) {
            for (const [stage, snapshot] of [['native-admission', submissionReceipt], ['native-parameter', receipt]]) {
                const { actual, status } = fieldReading(evidence, key, stage, target);
                if (status !== 'passed') (configuration.fieldIssues ||= []).push({
                    field: key, stage, expected: target, ...(actual !== undefined && { actual }),
                    reason: actual !== undefined ? '原生任务参数与预期不同' :
                        snapshot.unreadableFields?.includes(key) ? '本任务的平台参数快照无法解析' : '未取得本任务的字段值',
                });
            }
        }
        const artifactCheck = checkBuildArtifact(identity.projectPath, receipt, prepared.artifacts, verification, submissionReceipt);
        const checks = evaluateChecks(verification, receipt, artifactCheck, evidence);
        const failure = requiredFailure(verification, checks);
        let reason;
        if (receipt.state !== 'success') reason = 'BUILD_TASK_FAILED';
        else if (linkedTasks.some(task => task.state !== 'success')) reason = 'BUILD_LINKED_TASK_FAILED';
        else if (submissionReceipt.parametersMatch === false || receipt.parametersMatch === false) reason = 'BUILD_TASK_PARAMETERS_CHANGED';
        const failed = reason || failure?.status === 'failed';
        if (!failed && (submissionReceipt.parametersMatch !== true || receipt.parametersMatch !== true))
            reason = 'BUILD_TASK_PARAMETERS_UNVERIFIED';
        if (!reason && failure) reason = failure.reason || failure.title + '与预期不符';
        const outcome = failed ? 'failed' : reason ? 'unknown' : 'passed';
        return { outcome, configuration, diagnostics, task: receipt, verification, checks,
            ...(agcMaterial && { agcMaterial }),
            ...(artifactCheck && { artifactCheck }),
            ...(linkedTasks.length && { linkedTasks }),
            submission, ...(reason && { reason }) };
    } catch (error) {
        configuration ||= error.configuration;
        agcMaterial ||= error.agcMaterial;
        if (error.fieldIssue) {
            if (configuration && error.fieldIssue.stage !== 'binding') (configuration.fieldIssues ||= []).push(error.fieldIssue);
            else (diagnostics ||= []).push(error.fieldIssue);
        }
        // The category can still match while its secondary tab failed to restore.
        const cleanup = error.details?.navigationCleanup;
        let restoration = cleanup && { status: 'failed', scope: 'secondary-tab', reason: cleanup.message };
        const canRestore = !attempted && !error.stopObservation && !cleanup;
        const configurationRestoration = error.configurationRestoration || (canRestore && restoreConfiguration
            ? await restoreConfiguration() : undefined);
        if (canRestore && owned && configurationRestoration?.status !== 'failed') {
            try {
                await (input.withRestore ?? direct)(async () => {
                    await api('guard');
                    if (!isDeepStrictEqual(await adapter.navigation(), owned)) throw new Error('OBSERVATION_NAVIGATION_OWNERSHIP_UNCONFIRMED');
                    await restoreNavigation(adapter, initial, originalCard);
                    restoration = { status: 'passed' };
                });
            } catch (restoreError) {
                restoration = { status: 'failed', reason: restoreError.message };
            }
        }
        return { outcome: attempted || error.stopObservation || configurationRestoration?.status === 'failed'
            || restoration?.status === 'failed' ? 'unknown' : 'blocked',
            submission: submissionReceipt ? { status: 'submitted', receipt: submissionReceipt }
                : { status: attempted ? 'unknown' : 'not-submitted', evidence: error.details?.submission },
            ...((error.inputRefused || configurationRestoration?.inputRefused) && { inputRefused: true, preserveWindow: true }),
            configuration, diagnostics, configurationRestoration, task: receipt || submissionReceipt,
            ...(agcMaterial && { agcMaterial }),
            ...(linkedTasks.length && { linkedTasks }),
            reason: error.message, restoration };
    }
}

async function buildPlan(page, input, api, adapter) {
    const { runFrozenPlan } = require('./run-frozen-plan');
    const { plan, approval, runId } = input.configuration;
    let currentStop = false;
    const execution = await runFrozenPlan(plan, { approval, runId, shouldStop: () => currentStop, host: {
        async readTaskState() {
            const state = await api('task-state');
            currentStop = state.stopRequested;
            return state;
        },
        async beforeBuild() {
            let lastBusy;
            try {
                await waitFor(async () => {
                    try { return await adapter.navigation(); }
                    catch (error) {
                        if (error.code !== 'OBSERVATION_NAVIGATION_BUSY') throw error;
                        lastBusy = error;
                    }
                });
            } catch (error) {
                if (lastBusy && error.message === 'OBSERVATION_VIEW_NOT_READY') throw lastBusy;
                throw error;
            }
        },
        build: ({ identity, testCase }) => buildObservedCase(page, input, api, adapter, identity, testCase),
    } });
    // Recovery reads the report-level navigation result. An idle queue does
    // not prove a stopped case restored its original tab.
    const failedRestore = execution.cases.find(row => row.restoration?.status === 'failed')?.restoration;
    const status = execution.reason === 'RUN_STOP_REQUESTED' ? 'partial'
        : execution.status === 'halted' ? 'failed'
        : execution.cases.some(row => row.outcome !== 'passed' || row.configuration?.retained?.length
            || row.linkedTasks?.some(task => task.state === 'failed'))
            ? 'partial' : 'passed';
    return { status, execution, ...(failedRestore && { restoration: failedRestore }) };
}

module.exports = { collectObservation, buildPlan, waitFor, visibleForm, preparePlatformForm };
