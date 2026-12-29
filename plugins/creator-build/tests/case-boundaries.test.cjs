'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { bindCaseSteps } = require('../executor/core/planning/case-generation');
const { applyObservedCase } = require('../executor/core/configuration/apply-observed-case');
const { readFieldValue } = require('../executor/core/configuration/case-fields');
const { createBuildSession } = require('../executor/adapters/creator3/frozen-build');
const { createBuildSession: createCreator2BuildSession } = require('../executor/adapters/creator2/frozen-build');
const { checkBuildArtifact, checkWebEntryPoint } = require('../executor/core/evidence/build-output-path');
const { buildPlan } = require('../executor/core/execution/builder-ui');
const { executionHold } = require('../executor/core/execution/dispatch-order');
const { observeBuilder, summarizeTasks } = require('../executor/core/execution/builder-observation');
const frozenRunner = require('../executor/core/execution/run-frozen-plan');

test('an unavailable rule blocks the draft while an explicit ordinary build can remain empty', () => {
    const platform = { categoryId: 'native', platformId: 'web-desktop' };
    const observed = { platform, template: {} };
    const base = { platform, operations: [], retained: [], requirements: [] };
    const unavailable = bindCaseSteps({
        ...base, intent: { steps: [{ purpose: 'compression', rule: 'different-compression' }] },
    }, observed);
    assert.equal(unavailable.caseDefinition, undefined);
    assert.deepEqual(unavailable.diagnostics, [{
        platform, stage: 'binding', status: 'blocked', purpose: 'compression',
        key: undefined, reason: 'FIELD_SCHEMA_UNAVAILABLE',
    }]);
    const ordinary = bindCaseSteps({ ...base, intent: { steps: [] } }, observed);
    assert.deepEqual(ordinary.caseDefinition.operations, []);
    assert.deepEqual(ordinary.diagnostics, []);
});

test('a build with an unverified selected field is not a full pass', async t => {
    const row = { outcome: 'passed', configuration: { retained: [{ purpose: 'compression', reason: 'FIELD_SCHEMA_UNAVAILABLE' }] } };
    t.mock.method(frozenRunner, 'runFrozenPlan', async () => ({ status: 'finished', cases: [row] }));
    const result = await buildPlan(null, { configuration: {} }, null, null);
    assert.equal(result.status, 'partial');
    assert.equal(result.execution.cases[0].configuration.retained[0].purpose, 'compression');
});

test('a selected MD5 value is verified without a temporary toggle', async () => {
    const platform = { categoryId: 'native', platformId: 'web-desktop' };
    const identity = { adapter: 'creator3', os: 'darwin', projectPath: '/fixture/project',
        builderUiVersion: '1.1.56', builderWebVersion: '0.1.76' };
    const binding = { key: 'md5Cache', schemaOwner: 'common' };
    const template = { md5: { type: 'boolean', control: 'toggle', binding } };
    const clicks = [];
    let current = true;
    const control = { count: async () => 1, isVisible: async () => true, isEnabled: async () => true,
        isChecked: async () => current, async setChecked(value) { clicks.push(value); current = value; } };

    for (const target of [true, false]) {
        const observed = { identity, platform, template, form: { platform, status: 'read' },
            safety: { draft: 'safe', tasks: 'idle' }, schemaFields: [{ binding, type: 'boolean' }],
            controls: [{ binding, id: 'md5-cache', type: 'checkbox', visible: true, editable: true, value: current }] };
        const { caseDefinition, diagnostics } = bindCaseSteps({ platform, intent: { steps: [{ purpose: 'md5', target }] } }, observed);
        assert.deepEqual(diagnostics, []);
        const result = await applyObservedCase({ testCase: caseDefinition, identity, template,
            frame: { locator: () => ({ filter: () => control }) }, ownsForm: async () => true,
            waitFor: async read => assert.equal(await read(), true),
            api: async method => method === 'saved-fields' ? { md5Cache: current } : true });
        const writes = target ? [] : [false];
        assert.deepEqual(clicks, writes);
        assert.deepEqual(result.operations, [{ key: 'md5Cache', before: true, target, steps: writes }]);
        assert.deepEqual(result.saved, { md5Cache: target });
    }
});

test('a saved-value failure preserves the confirmed control value and can restore the field', async () => {
    const platform = { categoryId: 'native', platformId: 'web-desktop' };
    let checked = true;
    const locator = { count: async () => 1, isVisible: async () => true, isEnabled: async () => true,
        isChecked: async () => checked, async setChecked(next) { checked = next; } };
    const testCase = { platform, requirements: [], operations: [{
        purpose: 'md5', binding: { key: 'md5Cache', controlId: 'md5' }, before: true, target: false,
    }] };
    let failure;
    await assert.rejects(applyObservedCase({
        testCase, identity: { adapter: 'creator3' }, template: { md5: { type: 'boolean', control: 'toggle' } },
        frame: { locator: () => ({ filter: () => locator }) }, ownsForm: async () => true,
        api: async method => method === 'saved-fields' ? { md5Cache: true } : true,
        waitFor: async condition => { if (!await condition()) throw new Error('SAVE_NOT_SETTLED'); },
        onRecovery() {},
    }), error => { failure = error; return error.message === 'SAVE_NOT_SETTLED'; });
    assert.equal(failure.configuration.controls.md5Cache, false);
    assert.deepEqual(failure.configuration.fieldIssues, [
        { field: 'md5Cache', stage: 'saved', expected: false, actual: true, reason: 'SAVE_NOT_SETTLED' },
    ]);
    assert.equal(failure.configurationRestoration.status, 'passed');
    assert.equal(checked, true);
});

test('a blocked OpenPaaS build restores a timeout that started in the legacy string format', async () => {
    const key = 'packages.openpaas.networkTimeout.Websocket';
    const timeoutFields = ['XMLHttpRequest', 'Websocket', 'uploadFile', 'downloadFile'];
    const legacy = '6000';
    const defaults = Object.fromEntries(timeoutFields.map(field => [field, legacy]));
    const options = { networkTimeout: legacy };
    const preferences = { packages: { openpaas: options, another: { networkTimeout: legacy } } };
    for (const field of timeoutFields) assert.equal(readFieldValue(preferences, 'packages.openpaas.networkTimeout.' + field), legacy);
    assert.equal(readFieldValue(preferences, 'packages.openpaas.networkTimeout.unsupported'), undefined);
    assert.equal(readFieldValue(preferences, 'packages.another.networkTimeout.Websocket'), undefined);
    let displayed = legacy;
    const locator = { filter() { return this; }, count: async () => 1, isVisible: async () => true,
        isEnabled: async () => true, inputValue: async () => displayed,
        async fill(value) { displayed = value; },
        async press() {
            // Builder saves an object when a child of a legacy timeout is edited.
            const saved = typeof options.networkTimeout === 'string' ? defaults : options.networkTimeout;
            options.networkTimeout = { ...saved, Websocket: displayed };
        },
    };
    let restore;
    const result = await applyObservedCase({
        identity: { adapter: 'creator3' }, template: { [key]: { control: 'text', type: 'string', property: {} } },
        testCase: { platform: { categoryId: 'game', platformId: 'openpaas' }, requirements: [],
            operations: [{ purpose: key, binding: { key, controlId: 'timeout' }, before: legacy, target: '7000' }] },
        frame: { locator: () => locator }, ownsForm: async () => true,
        api: async method => method === 'saved-fields' ? { [key]: readFieldValue(preferences, key) } : true,
        waitFor: async condition => assert.equal(await condition(), true),
        onRecovery: recover => { restore = recover; },
    });
    assert.deepEqual(result.saved, { [key]: '7000' });
    assert.deepEqual(await restore(), { status: 'passed' });
    assert.equal(displayed, legacy);
    assert.deepEqual(options.networkTimeout, defaults);
});

test('a legacy OpenPaaS timeout reads consistently before submission and from the native package snapshot', async t => {
    const project = realpathSync(mkdtempSync(join(tmpdir(), 'creator-sud-timeout-')));
    t.after(() => rmSync(project, { recursive: true, force: true }));
    const key = 'packages.openpaas.networkTimeout.Websocket';
    const id = 'test-task';
    const settings = { buildMode: 'normal', buildPath: 'project://build', outputName: 'sud',
        packages: { openpaas: { networkTimeout: '6000' } } };
    const build = createBuildSession(project, { preferences: { get: async () => settings } });
    const prepared = await build.prepare({ platform: { platformId: 'openpaas' },
        operations: [{ binding: { key }, target: '6000' }] }, ['openpaas']);
    const profile = join(project, 'profiles/v2/packages');
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, 'openpaas.json'), JSON.stringify({ builder: {
        taskOptionsMap: { [id]: { networkTimeout: '6000' } },
    } }));
    const native = { id, type: 'build', stage: 'build', state: 'success',
        options: { buildPath: settings.buildPath, outputName: settings.outputName, platform: 'openpaas' } };
    const receipt = build.receipt(native, { state: 'success' }, prepared);
    assert.deepEqual(receipt.parameters, { [key]: '6000' });
    assert.equal(receipt.parametersMatch, true);
});

async function checkGameConfirmation(platformId) {
    const key = 'packages.' + platformId + '.appid';
    const platform = { categoryId: platformId.startsWith('gi-') ? 'gi' : 'game', platformId };
    const target = '1234567890123456789';
    const label = target + ' (Test Game)';
    for (const mode of ['missing','empty','stale','valid','no-event','wrong-context','unavailable']) {
        const page = new EventEmitter();
        const prior = '9876543210987654321', oldLabel = prior + ' (Original)';
        const initial = mode === 'missing' ? undefined : mode === 'empty' ? '' : prior;
        const valid = mode === 'valid';
        let saved = initial, selected = valid ? oldLabel : '请选择游戏', open = false, clicks = 0, restore;
        const control = {
            count: async () => 1, isVisible: async () => true, isEnabled: async () => true,
            getAttribute: async name => ({ id: 'game', 'aria-expanded': String(open), 'aria-controls': 'game-options' })[name],
            innerText: async () => selected,
            click: async () => { open = !open; },
            filter() { return this; },
        };
        const list = {
            count: async () => 1,
            getAttribute: async name => name === 'role' ? 'listbox' : undefined,
            waitFor: async () => assert(open),
            getByRole(_role, options) {
                if (options.includeHidden) return { evaluateAll: async () => [{ label: '新建游戏', enabled: true }, { label, enabled: true },
                    ...(valid ? [{ label: oldLabel, enabled: true }] : [])] };
                assert.equal(options.name, clicks ? oldLabel : label);
                return { count: async () => 1, isEnabled: async () => true, async click() {
                    clicks++;
                    open = false;
                    selected = options.name;
                    saved = selected === label ? target : prior;
                    if (mode !== 'no-event') page.emit('console', { text: () => '[builder-ui][portal][env][service-apply]' });
                } };
            },
        };
        const operation = applyObservedCase({ testCase: { platform, requirements: [], operations: [
            { purpose: key, binding: { key, controlId: 'game' }, before: valid ? prior : '', target },
        ] }, template: { [key]: { type: 'string', control: 'game' } }, identity: { adapter: 'creator3' },
        frame: { locator: selector => selector === '[id="game-options"]' ? list : control, page: () => page },
        ownsForm: async () => true, api: async method => method === 'saved-fields' ? saved === undefined ? {} : { [key]: saved } : true,
        gameState: async () => ({ state: 'ready', contextId: 'current', games: mode === 'unavailable' ? [] :
            valid ? [prior,target] : [target], applied: mode === 'wrong-context' ? prior : saved }),
        waitFor: async predicate => { if (!await predicate()) throw new Error('NATIVE_APPLY_NOT_CONFIRMED'); },
        onRecovery(action) { restore = action; },
        });
        if (mode === 'unavailable') {
            await assert.rejects(operation, { code: 'OPENPAAS_GAME_UNAVAILABLE' });
            assert.equal(clicks, 0);
            continue;
        }
        if (!['no-event','wrong-context'].includes(mode)) {
            const result = await operation;
            assert.equal(result.saved[key], target);
            assert.deepEqual(result.operations[0].steps, [target]);
            assert.deepEqual(await restore(), valid ? { status: 'passed' } : { status: 'retained', retainedFields: [key] });
            assert.equal(saved, valid ? prior : target);
        } else {
            await assert.rejects(operation, error => error.message === 'NATIVE_APPLY_NOT_CONFIRMED'
                && error.stopObservation === true && error.configuration.operations[0].steps.length === 0);
        }
        assert.equal(clicks, valid ? 2 : 1);
        assert.equal(page.listenerCount('console'), 0);
    }
}
for (const platformId of ['openpaas', 'zhongxing', 'gi-bytedance']) {
    test(platformId + ' selection with a stale saved ID must receive the native application confirmation',
        () => checkGameConfirmation(platformId));
}

test('successful Web tasks check their recorded output for a nonempty entry file', t => {
    const project = realpathSync(mkdtempSync(join(tmpdir(), 'creator-build-artifact-')));
    t.after(() => rmSync(project, { recursive: true, force: true }));
    for (const builderPlatform of ['web-desktop', 'web-mobile']) {
        const outputPath = join(project, 'build', builderPlatform + '-2');
        const task = { id: builderPlatform + '-task', builderPlatform, state: 'success', outputPath };
        const file = join(outputPath, 'index.html');
        mkdirSync(outputPath, { recursive: true });
        assert.deepEqual(checkWebEntryPoint(project, task), { status: 'failed', path: file, reason: 'BUILD_ARTIFACT_MISSING' });
        writeFileSync(file, '');
        assert.equal(checkWebEntryPoint(project, task).reason, 'BUILD_ARTIFACT_EMPTY');
        writeFileSync(file, '<html></html>');
        assert.deepEqual(checkWebEntryPoint(project, task), { status: 'passed', path: file, size: 13 });
        assert.equal(checkWebEntryPoint(project, { ...task, state: 'failed' }), undefined);
        assert.equal(checkWebEntryPoint(project, { ...task, builderPlatform: 'ios' }), undefined);
    }
});

test('AGC receipts require the matching Creator layout even if the other layout exists', t => {
    const project = realpathSync(mkdtempSync(join(tmpdir(), 'creator-agc-artifact-')));
    t.after(() => rmSync(project, { recursive: true, force: true }));
    const platformId = 'huawei-agc';
    const outputPath = join(project, 'build', 'agc');
    const expected = { platformId, outputPath, expected: {} };
    const native = { id: 'agc-task', platform: platformId, state: 'success', stage: 'build' };
    const api = { state: 'success' };
    const v2 = createCreator2BuildSession(project, {}).receipt({ ...native, distPath: outputPath }, api, expected);
    const v3 = createBuildSession(project, {}).receipt({ ...native, type: 'build',
        options: { platform: platformId, buildPath: 'project://build', outputName: 'agc' } }, api, expected);
    const legacy = 'frameworks/runtime-src/proj.android-studio';
    mkdirSync(join(outputPath, legacy), { recursive: true });
    mkdirSync(join(outputPath, 'proj'));
    writeFileSync(join(outputPath, 'proj/settings.gradle'), 'Creator 3 artifact');
    assert.equal(checkBuildArtifact(project, v2).status, 'failed');
    assert.equal(checkBuildArtifact(project, v3).file, 'proj/settings.gradle');
    assert.equal(checkBuildArtifact(project, v3).status, 'passed');
    writeFileSync(join(outputPath, legacy, 'settings.gradle'), 'Creator 2 artifact');
    rmSync(join(outputPath, 'proj/settings.gradle'));
    assert.equal(checkBuildArtifact(project, v2).file, legacy + '/settings.gradle');
    assert.equal(checkBuildArtifact(project, v2).status, 'passed');
    assert.equal(checkBuildArtifact(project, v3).status, 'failed');
});

test('a missing supplemental Creator 2 artifact is visible without failing the native receipt', t => {
    const project = realpathSync(mkdtempSync(join(tmpdir(), 'creator-native-artifact-')));
    t.after(() => rmSync(project, { recursive: true, force: true }));
    const outputPath = join(project, 'build', 'jsb-link');
    const platformId = 'android';
    const build = createCreator2BuildSession(project, {});
    const task = build.receipt({ id: 'android-task', platform: platformId, distPath: outputPath,
        state: 'success', stage: 'build' }, { state: 'success' }, { platformId, expected: {}, outputPath });
    const evidence = checkBuildArtifact(project, task);
    assert.equal(task.state, 'success');
    assert.equal(evidence.status, 'unknown');
    assert.equal(evidence.file, 'main.js');
});

test('only generating cases updates the SUD preference, once for the whole preparation', async () => {
    const requested = [
        { categoryId: 'native', platformId: 'web-desktop' },
        { categoryId: 'native', platformId: 'web-mobile' },
    ];
    const reads = [], writes = [];
    const home = { filter: () => ({ count: async () => 1 }) };
    const hidden = { filter: () => ({ count: async () => 0 }) };
    const root = { childFrames: () => [], locator: selector => selector.includes('.home-scroll') ? home : hidden };
    const input = {
        host: { version: '3.8.7', os: 'darwin', projectPath: '/fixture/project',
            builderUiVersion: '1.1.56', builderWebVersion: '0.1.76' },
        builder: {
            getSupportedPlatforms: async () => ['openpaas'],
            preferences: {
                async disableAutomaticSudLinkage() { writes.push('openpaas'); },
                async get(platform) { reads.push(platform); },
            },
        },
        view: { root },
        readCategory: async () => 'native',
        readCatalog: async () => ({ catalog: { categories: [], platforms: [{ id: 'openpaas', categoryId: 'game' }] } }),
        readNative: async () => ({ records: [], count: 0, taskRecords: {} }),
        readQueue: async () => ({ tasks: [], free: true }),
    };
    const preparation = await observeBuilder({ ...input, platformIds: requested.map(row => row.platformId) });
    assert.equal(preparation.status, 'partial');
    assert.equal(preparation.tasks.unchanged, true);
    assert.equal(preparation.buildSubmitted, false);
    assert.deepEqual(writes, ['openpaas']);

    const execution = await observeBuilder({ ...input, build: {}, run: { id: 'fixture-execute' },
        selections: requested.map(platform => ({ platform, steps: [] })) });
    assert.equal(execution.status, 'partial');
    assert.equal(execution.buildSubmitted, false);
    assert.deepEqual(writes, ['openpaas']);
    assert.deepEqual(reads, []);
});

test('an occupied case output path is reported before launching either application', t => {
    const project = mkdtempSync(join(tmpdir(), 'creator-case-boundary-'));
    t.after(() => rmSync(project, { recursive: true, force: true }));
    const file = join(project, 'cases.json');
    writeFileSync(file, 'preserve these cases');
    const result = spawnSync(process.execPath, [
        resolve(__dirname, '../cli/index.mjs'), 'run', '--creator', '/fixture/no-creator', '--project', project,
        '--dashboard', '/fixture/no-dashboard', '--version', '3.8.7', '--platform', 'web-desktop', '--cases', file,
    ], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /CASE_FILE_EXISTS/);
    assert.equal(readFileSync(file, 'utf8'), 'preserve these cases');
});

for (const adapter of ['creator2', 'creator3']) for (const diverged of [false, true]) {
    test('R12: ' + adapter + ' later input refused, earlier saved field diverged=' + diverged, async () => {
        const values = { first: 'old', second: 'old' };
        let pending, firstRead = true, refused = false, readsAfterRefusal = 0;
        const controls = Object.fromEntries(Object.keys(values).map(key => [key, {
            filter() { return this; }, count: () => 1, isVisible: () => true, isEnabled: () => true,
            inputValue: () => values[key],
            async fill(value) {
                if (key === 'second') {
                    refused = true;
                    throw Object.assign(new Error('blocked'), { inputRefused: true, stopObservation: true });
                }
                values[key] = value;
            },
            async press() {},
        }]));
        const keys = Object.keys(values);
        await assert.rejects(applyObservedCase({
            identity: { adapter }, ownsForm: () => true, page: { evaluate: async () => {} },
            testCase: { platform: { platformId: 'web' }, requirements: [],
                operations: keys.map(key => ({ binding: { key, controlId: key }, purpose: key, before: 'old', target: 'new' })) },
            template: Object.fromEntries(keys.map(key => [key, { type: 'string', control: 'text' }])),
            frame: { locator: selector => controls[selector.includes('first') ? 'first' : 'second'] },
            waitFor: async check => assert.equal(await check(), true),
            api(method) {
                if (method === 'guard') return true;
                if (refused) readsAfterRefusal++;
                const result = { ...values };
                if (values.first === 'new') {
                    if (!firstRead && diverged) result.first = 'changed';
                    firstRead = false;
                }
                return result;
            },
            beginWrite(write) { pending = write; },
            finishWrite() { pending = undefined; },
        }), { inputRefused: true });
        assert.deepEqual(values, { first: 'new', second: 'old' });
        assert.equal(!!pending, diverged);
        if (adapter === 'creator2') assert.equal(readsAfterRefusal, 0);
    });
}

for (const mode of ['passed', 'first-refused', 'second-refused', 'second-refused-diverged',
    'second-disabled', 'second-disabled-diverged',
    'diverged-at-refusal', 'read-failed-at-refusal', 'takeover-at-refusal', 'creator2-refused', 'creator2-refused-control-diverged',
    'creator2-refused-takeover',
    'second-restore-read-failed', 'lost-input', 'lost-saved', 'takeover', 'unconfirmed-application',
    'derived-retained', 'derived-auto-restored', 'derived-control-refused']) {
    test('R16: multi-field restoration with ' + mode, async () => {
        const values = { first: 'old', second: 'old' };
        const persisted = { ...values };
        const writes = [], attempts = [];
        const derived = mode.startsWith('derived-');
        if (derived) persisted.remote = false;
        let pending, restore, restoring, refused = false, readAfterSecond = 0, readsAfterRefusal = 0;
        const controls = Object.fromEntries(Object.keys(values).map(key => [key, {
            filter() { return this; }, count: () => 1, isVisible: () => true,
            isEnabled() {
                if (key !== 'first' || !restoring || !mode.startsWith('second-disabled')) return true;
                assert.equal(persisted.second, 'old');
                if (mode === 'second-disabled-diverged') persisted.second = 'changed';
                return false;
            },
            inputValue: () => values[key],
            async fill(value) {
                attempts.push(key + '=' + value);
                if (restoring && (key === 'second' && mode === 'first-refused' || key === 'first' &&
                    ['second-refused', 'second-refused-diverged', 'unconfirmed-application', 'derived-retained', 'derived-auto-restored',
                        'diverged-at-refusal', 'read-failed-at-refusal', 'takeover-at-refusal', 'creator2-refused',
                        'creator2-refused-control-diverged', 'creator2-refused-takeover'].includes(mode))) {
                    refused = true;
                    if (mode === 'diverged-at-refusal') persisted.second = 'changed';
                    if (mode === 'creator2-refused-control-diverged') values.second = 'changed';
                    throw Object.assign(new Error('control refused'), { inputRefused: true, stopObservation: true });
                }
                values[key] = value;
                writes.push(key + '=' + value);
                if (restoring && key === 'first' && mode === 'lost-input')
                    throw Object.assign(new Error('lost receipt'), { inputPerformed: true });
            },
            async press() {
                if (restoring && key === 'first' && mode === 'lost-saved' ||
                    !restoring && key === 'second' && mode === 'unconfirmed-application') return;
                persisted[key] = values[key];
                if (derived && key === 'second' && (!restoring || mode === 'derived-auto-restored'))
                    persisted.remote = !restoring;
            },
        }]));
        if (derived) controls.remote = {
            filter() { return this; }, count: () => 1, isVisible: () => true, isEnabled: () => true,
            isChecked: () => persisted.remote,
            async setChecked() { throw Object.assign(new Error('locked'), { inputRefused: true, stopObservation: true }); },
        };
        const keys = Object.keys(values);
        const options = {
            identity: { adapter: mode.startsWith('creator2-') ? 'creator2' : 'creator3' }, ownsForm: () => true,
            page: { evaluate: async () => {} },
            testCase: { platform: { platformId: 'web' }, requirements: derived ? [{ after: 'second', key: 'remote', value: true, controlId: 'remote' }] : [],
                operations: keys.map(key => ({ binding: { key, controlId: key }, purpose: key, before: 'old', target: 'new' })) },
            template: Object.fromEntries(keys.map(key => [key, { type: 'string', control: 'text' }])),
            frame: { locator: selector => controls[selector.match(/\[id="([^"]+)"\]/)[1]] },
            waitFor: async check => { if (!await check()) throw new Error('saved not confirmed'); },
            authorize() {
                if (mode === 'takeover' && restoring && persisted.second === 'old') throw new Error('taken');
                if (['takeover-at-refusal', 'creator2-refused-takeover'].includes(mode) && refused) throw new Error('taken');
            },
            api(method) {
                if (method === 'guard') return true;
                if (refused) {
                    readsAfterRefusal++;
                    if (mode === 'read-failed-at-refusal') throw new Error('read failed');
                }
                const result = { ...persisted };
                if (restoring && writes.includes('second=old') && ++readAfterSecond > 1) {
                    if (mode === 'second-refused-diverged') result.second = 'changed';
                    if (mode === 'second-restore-read-failed') throw new Error('read failed');
                }
                return result;
            },
            beginWrite(write) {
                const prior = pending;
                pending = write;
                return () => { if (pending === write) pending = prior; };
            },
            finishWrite() { pending = undefined; },
            onRecovery(recover) { restore = recover; },
            withRestore(action) { restoring = true; return action(); },
        };
        let restoration;
        if (mode === 'unconfirmed-application') {
            await assert.rejects(applyObservedCase(options), error => {
                restoration = error.configurationRestoration;
                return error.message === 'saved not confirmed';
            });
        } else {
            await applyObservedCase(options);
            assert.equal(pending, undefined);
            restoration = await restore();
        }
        assert.equal(restoration.status, mode === 'passed' ? 'passed' : 'failed');
        const expectedWrites = ['first=new', 'second=new'];
        if (mode !== 'first-refused') expectedWrites.push('second=old');
        if (['passed', 'lost-input', 'lost-saved', 'derived-control-refused'].includes(mode)) expectedWrites.push('first=old');
        assert.deepEqual(writes, expectedWrites);
        if (['passed', 'first-refused', 'second-refused', 'second-disabled', 'creator2-refused'].includes(mode) || derived) assert.equal(pending, undefined);
        else assert.equal(pending.kind, 'restore');
        if (mode === 'first-refused') assert.deepEqual(restoration.unrestoredFields, ['first', 'second']);
        else if (['second-refused', 'second-disabled', 'derived-auto-restored', 'creator2-refused'].includes(mode)) assert.deepEqual(restoration.unrestoredFields, ['first']);
        else if (mode === 'derived-retained') assert.deepEqual(restoration.unrestoredFields, ['first', 'remote']);
        else if (mode === 'derived-control-refused') assert.deepEqual(restoration.unrestoredFields, ['remote']);
        else assert.equal(restoration.unrestoredFields, undefined);
        if (['second-refused-diverged', 'second-restore-read-failed', 'takeover'].includes(mode)) assert.ok(!attempts.includes('first=old'));
        if (mode.startsWith('second-disabled')) {
            assert.equal(restoration.inputRefused, true);
            assert.ok(!attempts.includes('first=old'));
        }
        if (mode === 'takeover') assert.equal(readAfterSecond, 1);
        if (mode === 'takeover-at-refusal' || mode.startsWith('creator2-')) assert.equal(readsAfterRefusal, 0);
        if (['diverged-at-refusal', 'read-failed-at-refusal'].includes(mode)) assert.equal(readsAfterRefusal, 1);
    });
}

test('buildObservedCase lets read cleanup finish on stop without skipping ownership checks', async t => {
    const { checkRecovery, executionEvidence } = await import('../executor/recovery.mjs');
    const project = mkdtempSync(join(tmpdir(), 'tab-recovery-'));
    t.after(() => rmSync(project, { recursive: true, force: true }));
    const session = { project, version: '3.8.7', status: () => ({ state: 'connected' }),
        page: { evaluate: async () => ({ free: true, queue: {} }) } };
    const before = { api: summarizeTasks([], 0), native: summarizeTasks({}, 0) };
    let currentHost;
    t.mock.method(frozenRunner, 'runFrozenPlan', async (plan, options) => {
        currentHost = options.host;
        const row = await currentHost.build({
            identity: { adapter: 'creator3', os: 'win32', projectPath: '/fixture' },
            testCase: plan.cases[0],
        });
        return { status: 'finished', cases: [row] };
    });
    for (const mode of ['clean', 'drift', 'read-and-restore-fail']) {
        const clicks = [];
        const localStop = new AbortController();
        let tab = 0;
        const tabLabels = ['Main', 'Extra'];
        let nav = { route: 'home', category: 'native' };
        const tabs = {
            filter() { return this; },
            async allTextContents() { return tabLabels; },
            nth(i) {
                return {
                    async getAttribute(name) { return name === 'aria-selected' ? String(i === tab) : null; },
                    async click() {
                        clicks.push(i);
                        if (mode === 'read-and-restore-fail' && i === 0) throw new Error('TAB_RESTORE_FAILED');
                        tab = i;
                        if (i === 1) {
                            if (mode === 'drift') nav = { route: 'home', category: 'other' };
                            localStop.abort();
                        }
                    },
                };
            },
        };
        const root = {
            childFrames: () => [],
            evaluate: async () => undefined,
            locator(selector) {
                if (selector.includes('.home-tabs')) return tabs;
                return {
                    filter() { return this; },
                    first() { return this; },
                    waitFor: async () => undefined,
                    count: async () => 0,
                    evaluateAll: async () => {
                        if (mode === 'read-and-restore-fail' && tab === 1) throw new Error('CARD_READ_FAILED');
                        return [];
                    },
                };
            },
        };
        const adapter = {
            root,
            platformId: e => e.id,
            navigation: async () => nav,
            isForm: () => false,
            openCategory: async category => { nav = { route: 'home', category }; },
            openForm: async () => {},
            restore: async initial => { nav = initial; },
        };
        let restoring = false;
        const result = await buildPlan(null, {
            catalog: { categories: [{ id: 'native', title: 'Native' }], platforms: [{ id: 'web-desktop', categoryId: 'native', title: 'Web Desktop' }] },
            registered: ['web-desktop'],
            signal: localStop.signal,
            authorize() { if (localStop.signal.aborted && !restoring) throw new Error('RUN_STOP_REQUESTED'); },
            withRestore(action) {
                restoring = true;
                return Promise.resolve().then(action).finally(() => { restoring = false; });
            },
            configuration: {
                plan: { cases: [{ id: 'c1', platform: { categoryId: 'native', platformId: 'web-desktop' }, intent: { steps: [] } }] },
                approval: {}, runId: 'r1',
            },
        }, async method => method === 'task-state' ? { stopRequested: localStop.signal.aborted } : true, adapter);
        const row = result.execution.cases[0];
        assert.deepEqual(clicks, mode === 'drift' ? [1] : [1, 0]);
        assert.equal(row.submission.status, 'not-submitted');
        const report = { identity: { projectPath: project, creatorVersion: session.version },
            restoration: { status: 'not-needed' }, ...result, buildSubmitted: false,
            tasks: { before, after: before, idle: true, unchanged: true } };
        const hold = executionHold(report);
        assert.equal(await checkRecovery(session, executionEvidence(report), false), mode === 'clean' ? 'safe' : 'unknown');
        if (mode === 'clean') {
            assert.equal(tab, 0);
            assert.equal(hold, undefined);
            assert.equal(row.outcome, 'blocked');
            assert.equal(row.reason, 'CASE_PLATFORM_UNAVAILABLE');
        } else if (mode === 'read-and-restore-fail') {
            assert.equal(tab, 1);
            assert.equal(row.reason, 'CARD_READ_FAILED');
            assert.deepEqual(row.restoration, { status: 'failed', scope: 'secondary-tab', reason: 'TAB_RESTORE_FAILED' });
            assert.equal(row.outcome, 'unknown');
            assert.ok(hold);
        } else {
            assert.equal(tab, 1);
            assert.equal(row.outcome, 'unknown');
            assert.match(row.reason, /OBSERVATION_NAVIGATION_OWNERSHIP_UNCONFIRMED|RUN_STOP_REQUESTED/);
        }
    }
});
