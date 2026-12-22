'use strict';

const { isDeepStrictEqual } = require('util');
const { createFormDriver } = require('./configuration-session');
const { contentDigest } = require('../content-digest');

async function applyObservedCase({ testCase, identity, page, frame, template, ownsForm, api, waitFor, beginWrite, finishWrite, authorize,
    withRestore = action => action(), onRecovery, onRecheck, gameState }) {
    const { platform, operations } = testCase;
    const assertForm = async () => {
        if (!await ownsForm()) throw new Error('CASE_FORM_CHANGED');
    };
    const assertOwned = async () => {
        await assertForm();
        await api('guard');
    };
    if (!operations.length && !testCase.requirements.length) return { operations: [], saved: {} };
    const fields = operations.map(({ purpose, binding, before, target }) => {
        const { type, control, property } = template[purpose];
        return { key: binding.key, id: binding.controlId, type,
            ...(control === 'toggle' && binding.controlType === 'checkbox' && { control: 'checkbox' }),
            ...(control === 'menu' ? { control: 'enum', enum: property.enum, enumDescriptions: property.enumDescriptions } : {}),
            ...(control === 'game' && { control }),
            before, target, steps: [] };
    });
    const changes = fields.filter(field => !isDeepStrictEqual(field.before, field.target))
        .sort((a, b) => Number(a.control === 'game') - Number(b.control === 'game'));
    const keys = fields.map(field => field.key).concat(testCase.requirements.map(requirement => requirement.key));
    const controls = {}, fieldIssues = [];
    let saved = {};
    const snapshot = () => ({
        operations: fields.map(({ key, before, target, steps }) => ({ key, before, target, steps: [...steps] })),
        controls: { ...controls }, saved: { ...saved }, fieldIssues: [...fieldIssues],
        ...(testCase.requirements.length && { requirements: testCase.requirements }),
    });
    const markIssue = (field, stage, error, actual) => fieldIssues.push({
        field: field.key, stage, expected: field.target, reason: error.code || error.message.split('\n')[0],
        ...(actual !== undefined && { actual }),
    });
    const readSaved = async () => {
        await assertForm();
        return api('saved-fields', [platform.platformId, keys]);
    };
    const driver = createFormDriver({
        authorize, gameState,
        control: field => frame.locator('[id=' + JSON.stringify(field.id) + ']').filter({ visible: true }),
        frame: () => frame, metadata: field => field,
        readSavedGame: async key => (await readSaved())[key],
        wait: (read, verify) => waitFor(async () => verify(await read())),
        async flush(field, target) {
            if (identity.adapter === 'creator2') {
                await authorize?.();
                await page.evaluate(async () => {
                    const view = Editor.Panel.find('builder')._vm;
                    if (typeof view._sharedUi?.flush !== 'function') throw new Error('BUILDER_FORM_FLUSH_UNAVAILABLE');
                    await view._sharedUi.flush();
                });
            }
            delete saved[field.key];
            await waitFor(async () => {
                saved = await readSaved();
                return isDeepStrictEqual(saved[field.key], target);
            });
        },
    });
    const initialSaved = changes.length ? await readSaved() : undefined;
    for (const field of changes) {
        if (field.control === 'game' && field.before === '' && !Object.hasOwn(initialSaved, field.key))
            field.unbound = true;
        if (field.control === 'game' && field.before === '' && typeof initialSaved[field.key] === 'string') {
            field.before = initialSaved[field.key];
        }
    }
    const verifyGame = async field => {
        if (!gameState || field.control !== 'game') return;
        const state = await gameState();
        if (state?.state !== 'ready' || !state.contextId || field.contextId && state.contextId !== field.contextId ||
            state.applied !== field.target || !state.games.includes(field.target))
            throw Object.assign(new Error('OPENPAAS_GAME_APPLICATION_UNCONFIRMED'), { stopObservation: true });
        field.contextId = state.contextId;
    };
    const touched = new Set();
    const writeEvidence = (kind, expected) => ({
        kind, platformId: platform.platformId, keys, sha256: contentDigest(expected),
    });
    const expectedSaved = Object.fromEntries(fields.map(field => [field.key, field.target]));
    for (const requirement of testCase.requirements) expectedSaved[requirement.key] = requirement.value;
    const appliedValues = () => {
        const values = Object.fromEntries([...touched].map(field => [field.key, field.target]));
        for (const { key, value, after } of testCase.requirements) {
            if ([...touched].some(field => field.key === after)) values[key] = value;
        }
        return values;
    };
    const assertSaved = values => {
        for (const [key, value] of Object.entries(values)) {
            if (!isDeepStrictEqual(saved[key], value)) throw new Error('CASE_CONFIGURATION_OWNERSHIP_UNCONFIRMED: ' + key);
        }
    };
    // A refusal guarantees no further input, but earlier values may have
    // changed while the control declined it. Recheck without making edits.
    const confirmedRefusal = async (error, values) => {
        if (!error.inputRefused || error.inputPerformed === true) return false;
        try {
            assertSaved(values);
            await authorize?.();
            // Creator 2 preferences.get may mount a platform. Check the last
            // confirmed saved values against the existing controls instead.
            if (identity.adapter === 'creator3') {
                saved = await readSaved();
                assertSaved(values);
            } else if (identity.adapter !== 'creator2') return false;
            await assertForm();
            for (const [key, value] of Object.entries(values)) {
                const requirement = testCase.requirements.find(req => req.key === key);
                const field = fields.find(row => row.key === key) || requirement?.controlId &&
                    { key, id: requirement.controlId, type: 'boolean' };
                if (!field && identity.adapter === 'creator3' && requirement) continue;
                if (!field || !isDeepStrictEqual(await driver.read(field, { rendered: true }), value))
                    throw new Error('CASE_CONFIGURATION_OWNERSHIP_UNCONFIRMED: ' + key);
            }
            await assertForm();
            await authorize?.();
            return true;
        } catch (readError) {
            error.confirmationReason = readError.message;
            return false;
        }
    };
    let applicationConfirmed = false;
    const restore = () => withRestore(async () => {
        if (!touched.size) return { status: 'not-needed' };
        const expected = appliedValues();
        const retained = [...touched].filter(field => field.retain);
        const restoreTarget = { ...initialSaved, ...Object.fromEntries(retained.map(field => [field.key, field.target])) };
        let restored = false;
        try {
            await authorize?.();
            saved = await readSaved();
            for (const field of fields) {
                const owned = field.steps.at(-1) ?? field.before;
                if (await driver.read(field) !== owned || (touched.has(field)
                    ? !field.unbound && initialSaved[field.key] !== field.before
                        || saved[field.key] !== owned && saved[field.key] !== initialSaved[field.key]
                    : !isDeepStrictEqual(saved[field.key], initialSaved[field.key]))) {
                    throw new Error('CASE_CONFIGURATION_OWNERSHIP_UNCONFIRMED: ' + field.key);
                }
            }
            for (const field of retained) {
                if (saved[field.key] !== field.target) throw new Error('CASE_CONFIGURATION_OWNERSHIP_UNCONFIRMED: ' + field.key);
                await verifyGame(field);
            }
            if (applicationConfirmed) assertSaved(expected);
            else for (const key of Object.keys(expected)) expected[key] = saved[key];
            let restoring = false;
            const startRestore = () => {
                if (restoring) return;
                restoring = true;
                return beginWrite?.(writeEvidence('restore', restoreTarget));
            };
            for (const field of [...touched].reverse()) {
                if (field.retain) continue;
                await assertOwned();
                await authorize?.();
                if (restored) {
                    saved = await readSaved();
                    assertSaved(expected);
                }
                await driver.set(field, field.before, field.steps.at(-1) ?? field.before, startRestore);
                restored = true;
                expected[field.key] = field.before;
                for (const requirement of testCase.requirements.filter(req => req.after === field.key)) {
                    // Changing compression can also restore the remote toggle.
                    // Otherwise it remains at its previously confirmed value
                    // until the separate restore of that control below.
                    if (isDeepStrictEqual(saved[requirement.key], initialSaved[requirement.key]))
                        expected[requirement.key] = initialSaved[requirement.key];
                }
            }
            for (const requirement of testCase.requirements) {
                const before = initialSaved[requirement.key];
                if ([...touched].some(field => field.key === requirement.after)
                    && requirement.controlId && typeof before === 'boolean' && before !== requirement.value) {
                    await assertOwned();
                    await authorize?.();
                    saved = await readSaved();
                    assertSaved(expected);
                    if (saved[requirement.key] === requirement.value) {
                        await driver.set({ key: requirement.key, id: requirement.controlId, type: 'boolean' }, before, requirement.value, startRestore);
                        expected[requirement.key] = before;
                    }
                }
            }
            if (!isDeepStrictEqual(await readSaved(), restoreTarget)) throw new Error('CASE_RESTORATION_READBACK_MISMATCH');
            finishWrite?.();
            if (retained.length) return { status: 'retained', retainedFields: retained.map(field => field.key) };
            return { status: 'passed' };
        } catch (error) {
            // A disabled restore control refused input before the write. During
            // forward application the same condition still permits normal rollback.
            if (error.code === 'UI_CONTROL_NOT_EDITABLE' && error.inputPerformed === false) error.inputRefused = true;
            const known = applicationConfirmed && await confirmedRefusal(error, expected);
            if (known && restored) finishWrite?.();
            return { status: 'failed', reason: error.message, ...(error.inputRefused && { inputRefused: true }),
                ...(error.confirmationReason && { confirmationReason: error.confirmationReason }),
                ...(known && { unrestoredFields: Object.keys(expected).filter(key => !isDeepStrictEqual(expected[key], initialSaved[key])) }) };
        }
    });
    try {
        // A verified game package may have no binding yet. An absent key
        // must remain absent until the actual selection.
        for (const field of changes) {
            if (field.unbound) continue;
            const original = initialSaved[field.key];
            if (!Object.hasOwn(initialSaved, field.key) || original === undefined || !isDeepStrictEqual(original, field.before)) {
                const code = original === undefined ? 'CASE_CONFIGURATION_BASELINE_UNVERIFIED' : 'CASE_FIELD_CHANGED';
                const error = new Error(code + ': ' + field.key);
                error.code = code;
                markIssue(field, 'saved', error, initialSaved[field.key]);
                throw error;
            }
        }
        for (const field of changes) {
            let stage = 'saved';
            try {
                saved = await readSaved();
                if (field.unbound ? Object.hasOwn(saved, field.key) :
                    !Object.hasOwn(saved, field.key) || !isDeepStrictEqual(saved[field.key], field.before))
                    throw new Error('CASE_FIELD_CHANGED: ' + field.key);
                stage = 'control';
                controls[field.key] = await driver.read(field);
                if (!isDeepStrictEqual(controls[field.key], field.before)) throw new Error('CASE_FIELD_CHANGED: ' + field.key);
                await assertOwned();
                const changed = await driver.set(field, field.target, field.before, () => {
                    const cancel = !touched.size ? beginWrite?.(writeEvidence('fields', expectedSaved)) : undefined;
                    touched.add(field);
                    return () => {
                        touched.delete(field);
                        cancel?.();
                    };
                });
                if (!changed) throw new Error('CASE_UI_CHANGE_NOT_OBSERVED: ' + field.key);
                if (field.control === 'game') {
                    field.retain = changed.retain;
                    field.contextId = changed.contextId;
                }
                controls[field.key] = field.target;
                field.steps.push(field.target);
            } catch (error) {
                if (error.controlActual !== undefined) controls[field.key] = error.controlActual;
                else if (error.fieldStage === 'control') delete controls[field.key];
                if (error.fieldStage === 'saved') field.steps.push(field.target);
                stage = error.fieldStage || stage;
                markIssue(field, stage, error, stage === 'saved' ? saved[field.key] : controls[field.key]);
                throw error;
            }
        }
        saved = await readSaved();
        for (const field of fields) {
            let stage = 'control';
            try {
                controls[field.key] = await driver.read(field, { rendered: true });
                if (!isDeepStrictEqual(controls[field.key], field.target)) throw new Error('CASE_UI_READBACK_MISMATCH: ' + field.key);
                stage = 'saved';
                if (!isDeepStrictEqual(saved[field.key], field.target)) throw new Error('CASE_CONFIGURATION_READBACK_MISMATCH: ' + field.key);
                await verifyGame(field);
            } catch (error) {
                markIssue(field, stage, error, stage === 'saved' ? saved[field.key] : controls[field.key]);
                throw error;
            }
        }
        for (const requirement of testCase.requirements) {
            if (!isDeepStrictEqual(saved[requirement.key], requirement.value)) {
                const error = new Error('CASE_DERIVED_FIELD_MISMATCH: ' + requirement.key);
                markIssue({ key: requirement.key, target: requirement.value }, 'saved', error, saved[requirement.key]);
                throw error;
            }
        }
        if (touched.size) finishWrite?.();
        applicationConfirmed = true;
        if (onRecovery) onRecovery(restore);
        // An asynchronous submission permit can outlive the values read above.
        // Re-read controls without reapplying the request or moving any menu.
        onRecheck?.(async () => {
            await assertForm();
            for (const field of fields) {
                await verifyGame(field);
                const actual = await driver.read(field, { rendered: true });
                if (!isDeepStrictEqual(actual, field.target)) {
                    throw Object.assign(new Error('CASE_FIELD_CHANGED: ' + field.key), {
                        stopObservation: true, fieldIssue: { field: field.key, stage: 'before-submit',
                            expected: field.target, actual, reason: '提交前 Builder 控件值已变化' },
                    });
                }
            }
        });
        return snapshot();
    } catch (error) {
        error.configuration = snapshot();
        // An unavailable later control cannot turn the verified prefix
        // into a pending write for the whole (unapplied) target set.
        if (touched.size && [...touched].every(field => field.steps.length) && await confirmedRefusal(error, appliedValues())) {
            finishWrite?.();
            applicationConfirmed = true;
        }
        if (touched.size) {
            if (onRecovery && !error.stopObservation) error.configurationRestoration = await restore();
            error.stopObservation ||= !['passed','retained'].includes(error.configurationRestoration?.status);
        }
        throw error;
    }
}

module.exports = { applyObservedCase };
