'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { runInNewContext } = require('node:vm');
const { builderDiagnostics } = require('../executor/core/evidence/builder-diagnostics');
const { collectBuilderErrors } = require('../executor/core/evidence/builder-console');
const { observeBuilder } = require('../executor/core/execution/builder-observation');
const { readCaseFields, fieldDiagnostics, selectableFields } = require('../executor/core/configuration/live-case-observation');
const { fieldDefinitions } = require('../executor/core/configuration/case-fields');
const { modelFields } = require('../executor/core/configuration/case-preparation');
const { verifyCaseInputs, validText } = require('../executor/core/configuration/case-credibility');
const { projectBuilderForm } = require('../executor/adapters/creator3/form-model');
const { createFormDriver } = require('../executor/core/configuration/configuration-session');

const identity = { adapter: 'creator3', creatorVersion: '3.8.7', os: 'darwin', projectPath: '/fixture',
    builderUiVersion: 'fixture', builderWebVersion: 'fixture' };
const platform = { categoryId: 'native', platformId: 'android' };
const packageKey = 'packages.android.packageName', levelKey = 'packages.android.apiLevel';
const android = properties => ({ common: { properties: {} }, platformOptions: { plugins: [
    { pluginId: 'android', optionsKey: 'packages.android', properties, builtin: true, views: [{}] },
] } });
const control = (id, key, controlType) => ({ id, key, controlType, editable: true, visible: true, label: key });

async function observeApi(selected, options, sdkPending = false) {
    let open = false;
    const button = {
        filter() { return this; }, count: async () => 1, isVisible: async () => true, isEnabled: async () => true,
        getAttribute: async name => ({ id: 'api', 'aria-expanded': String(open), 'aria-controls': 'levels' })[name],
        click: async () => { open = !open; }, innerText: async () => selected,
    };
    const list = { getAttribute: async () => 'listbox', count: async () => 1,
        isVisible: async () => open, async waitFor({ state }) { assert.equal(open, state === 'visible'); },
        getByRole: () => ({ evaluateAll: async () => options }) };
    const frame = { locator: id => id.includes('levels') ? list : button };
    const schema = android({ apiLevel: { type: 'integer', builderRequired: true } });
    const form = { fields: [control('api', levelKey, 'combobox')] };
    const result = await readCaseFields(frame, form, schema, identity, platform, null, undefined, { sdkPending });
    assert.equal(open, false);
    const fields = selectableFields(result);
    return { fields, diagnostics: fieldDiagnostics(result, schema, form, fields) };
}

test('API Level menu distinguishes no candidates, an unknown selection, pending writes and verified options', async () => {
    const options = [{ label: 'android-28', enabled: true }, { label: 'android-29', enabled: false },
        { label: 'Refresh', enabled: true }];
    const absent = await observeApi('Unknown', []);
    assert.equal(absent.diagnostics[0].reason, 'ANDROID_API_LEVELS_UNAVAILABLE');
    const missing = await observeApi('未知选项', options);
    assert.equal(missing.diagnostics[0].reason, 'CURRENT_CHOICE_UNVERIFIED');
    assert.deepEqual(missing.diagnostics[0].availableChoices, [{ label: 'android-28', value: 28 }]);
    assert.deepEqual(missing.fields, []);
    const pending = await observeApi('android-28', options, true);
    assert.equal(pending.diagnostics[0].reason, 'ANDROID_SDK_WRITE_PENDING');
    const ready = await observeApi('android-28', options);
    assert.deepEqual(ready.fields[0].choices, [{ value: 28, label: 'android-28' }]);
    assert.equal(ready.fields[0].constraints.builderRequired, true);
    assert.deepEqual(ready.diagnostics, []);
    const issues = builderDiagnostics({ identity, platforms: [{ id: 'android', status: 'read', fieldDiagnostics: missing.diagnostics }] });
    assert.equal(issues[0].fieldId, levelKey);
    assert.match(issues[0].reason, /已读到.*候选/);
});

test('required fields keep product meaning without forcing QA overrides or inventing package defaults', async () => {
    const schema = android({ packageName: { type: 'string' } });
    schema.platformOptions.plugins[0].required = ['packageName'];
    const pattern = '^[a-z]+(?:[.][a-z]+)+$';
    projectBuilderForm(schema, [{ id: 'name', binding: { pluginId: 'android', key: 'packageName' },
        kind: 'text', minLength: 3, maxLength: 40, pattern, label: '包名' }]);
    const model = modelFields(fieldDefinitions(identity, schema), identity, platform);
    const { field } = model.get(packageKey);
    assert.deepEqual(field.constraints, { builderRequired: true, minLength: 3, maxLength: 40, pattern });
    assert.equal(validText('com.cocos.test-cases', field.constraints), false);
    assert.equal(validText('com.cocos.test', field.constraints), true);
    const { definitionFor } = await import('../plugin/cases.mjs');
    const def = definitionFor({ platform, title: 'Android', editableFields: [field], steps: [] }, identity);
    assert.equal(def.parameters.properties[packageKey].builderRequired, true);
    assert.equal(def.parameters.required, undefined);
    assert.deepEqual(def.defaults, {});
});

test('rendered constraints are rechecked even with an older field definition', async () => {
    const schema = android({ packageName: { type: 'string' } });
    const field = { ...control('name', packageKey, 'text'), required: true, pattern: '[a-z.]+', minLength: 4, maxLength: 32 };
    const frame = { locator: () => ({ filter() { return this; }, count: async () => 1, inputValue: async () => '' }) };
    const data = await readCaseFields(frame, { status: 'read', fields: [field] }, schema, identity, platform, null);
    const actual = selectableFields(data)[0];
    assert.equal(actual.constraints.builderRequired, true);
    assert.equal(actual.constraints.allowEmpty, undefined);
    for (const input of ['', 'abc', 'com.cocos.test-cases', 'a'.repeat(33), 'com.example.test']) {
        const verified = verifyCaseInputs(data, { identity, platform, targets: { [packageKey]: input } }, { template: data.template });
        assert.equal(verified.status, input === 'com.example.test' ? 'verified' : 'blocked');
    }
});

test('empty numeric controls are not evidence of an explicit zero', async () => {
    let text = '';
    const driver = createFormDriver({ control: () => ({ count: async () => 1, isVisible: async () => true, inputValue: async () => text }) });
    assert.equal(await driver.read({ type: 'number' }), undefined);
    text = '0';
    assert.equal(await driver.read({ type: 'number' }), 0);
});

test('platform diagnostics distinguish the registry, card binding and form readiness without guessing a cause', () => {
    const issues = builderDiagnostics({ identity, platforms: [
        { id: 'windows', status: 'unavailable', reason: 'platform-not-registered' },
        { id: 'playable', status: 'unavailable', reason: 'no-registered-navigable-card' },
        { id: 'openpaas', status: 'failed', reason: 'OBSERVATION_VIEW_NOT_READY' },
        { id: 'android', status: 'read', fieldDiagnostics: [
            { key: 'sensitive', required: true, reason: 'FIELD_PROTECTED' },
            { key: packageKey, required: true, reason: 'FIELD_BINDING_AMBIGUOUS' },
        ] },
    ] });
    assert.deepEqual(issues.map(i => [i.code, i.status, i.platformId]), [
        ['PLATFORM_NOT_REGISTERED', 'not-applicable', 'windows'],
        ['NO_REGISTERED_NAVIGABLE_CARD', 'blocked', 'playable'],
        ['OBSERVATION_VIEW_NOT_READY', 'blocked', 'openpaas'],
        ['FIELD_BINDING_AMBIGUOUS', 'blocked', 'android'],
    ]);
    assert.equal(issues[3].fieldId, packageKey);
    assert.doesNotMatch(JSON.stringify(issues), /sensitive/);
});

function toolPackages(owner = 'android') {
    const keys = { androidSDK: {}, androidNDK: {} };
    return [
        { name: 'program', info: { contributions: { program: owner === 'program' ? keys : { properties: {} } } } },
        { name: 'android', info: { contributions: owner === 'android' ? { program: { properties: keys } } : {} } },
    ];
}

function androidSession(overrides = {}) {
    const calls = [];
    const Editor = {
        Package: { getPackages: () => toolPackages() },
        Profile: { async getConfig(pkg, key, scope) {
            calls.push([pkg, key, scope]);
            if (scope === 'local') return null;
            if (overrides.fail && key === 'androidNDK') throw new Error('inaccessible');
            return key === 'androidSDK' ? { path: '/sdk', token: 'fixture-secret' } : null;
        } },
        Message: { async request(pkg, action, key) {
            calls.push([pkg, action, key]);
            return { path: key === 'androidSDK' ? '/sdk-other' : '' };
        } },
    };
    const page = { async evaluate(fn, arg) {
        return structuredClone(await runInNewContext('(' + fn + ')(arg)', { Editor, arg }));
    } };
    return { calls, version: '3.8.7', page, status: () => ({ state: 'connected' }) };
}

test('SDK and NDK inspection is read-only and distinguishes preferences from active paths', async () => {
    const { queryAndroidTools } = await import('../executor/adapters/creator3/android-tools.mjs');
    const session = androidSession();
    const result = await queryAndroidTools(session);
    const [sdk, ndk] = result.items.map(item => item.values);
    assert.deepEqual(sdk, { field: 'sdkPath', path: '/sdk', status: 'read', runtimeStatus: 'different', runtimePath: '/sdk-other' });
    assert.equal(ndk.status, 'unset');
    assert.equal(ndk.runtimeStatus, 'unset');
    assert.equal(session.calls.length, 6);
    assert.equal(session.calls.filter(([pkg, key]) => pkg === 'program' && key === 'query-program-info').length, 2);
    assert.equal(session.calls.filter(([pkg, , scope]) => pkg === 'android' && scope === 'global').length, 2);
    assert.doesNotMatch(JSON.stringify(result), /fixture-secret/);
    assert.equal((await queryAndroidTools(androidSession({ fail: true }))).items[1].values.status, 'unknown');
    await assert.rejects(queryAndroidTools({ ...session, version: '2.4.12' }), /3\.7/);
    await assert.rejects(queryAndroidTools({ ...session, status: () => ({ state: 'closed' }) }), /会话/);
    assert.equal(session.calls.length, 6);
});

test('errors are bounded, scoped, deduplicated, redacted and detached at the end of observation', async () => {
    const page = new EventEmitter();
    const consoleError = value => page.emit('console', { type: () => 'error', text: () => value });
    const report = await observeBuilder({ host: { version: '3.8.7' }, view: { page, editorPage: page },
        async readQueue() {
            consoleError('Authorization: Bearer fixture-secret');
            consoleError('Authorization: Bearer fixture-secret');
            page.emit('pageerror', new Error('bad /Users/fixture/private.txt\nstack'));
            return { tasks: [], free: true };
        },
        readNative: async () => ({ records: {}, taskRecords: {}, idle: true, count: 0 }),
        builder: { async getSupportedPlatforms() { throw new Error('fixture'); } },
    });
    const evidence = report.consoleEvidence;
    assert.equal(evidence.status, 'collected');
    assert.equal(evidence.total, 6);
    assert.equal(evidence.entries.length, 4);
    assert.equal(evidence.entries[0].count, 2);
    assert.equal(evidence.entries[0].source, 'editor-builder');
    assert.equal(page.listenerCount('console'), 0);
    assert.equal(page.listenerCount('pageerror'), 0);
    assert.doesNotMatch(JSON.stringify(evidence), /fixture-secret|private.txt|stack/);
    const collector = collectBuilderErrors({ page });
    collector.phase('form', 'web-desktop');
    for (let i = 0; i < 120; i++) consoleError('error ' + i);
    const capped = collector.finish();
    assert.equal(capped.entries.length, 100);
    assert.equal(capped.entries[0].platformId, 'web-desktop');
    assert.equal(capped.dropped, 20);
    assert.equal(capped.status, 'partial');
});

test('an unobserved console, failed listener and observed quiet console are distinct', () => {
    assert.equal(collectBuilderErrors({}).finish().status, 'not-collected');
    assert.equal(collectBuilderErrors({ page: { on() { throw new Error('offline'); }, off() {} } }).finish().status, 'failed');
    const result = collectBuilderErrors({ page: new EventEmitter() }).finish();
    assert.equal(result.status, 'collected');
    assert.equal(result.total, 0);
});

test('credential headers and serialized tokens are removed from native error text', () => {
    const { taskFailureDetail } = require('../executor/core/execution/build-receipts');
    const detail = taskFailureDetail('/fixture', {
        message: 'HTTP 401\nAuthorization: Bearer short-value\n{"access_token":"short-value"}\nCookie: session=short-value\nprivateKey=short-value',
    });
    assert.match(detail.failureMessage, /HTTP 401/);
    assert.doesNotMatch(detail.failureMessage, /short-value/);
});

test('new 3.x projects require a confirmed live normal mode when preferences omit it', async t => {
    const fs = require('node:fs');
    const project = fs.realpathSync(fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'creator-mode-')));
    t.after(() => fs.rmSync(project, { recursive: true, force: true }));
    const { createBuildSession } = require('../executor/adapters/creator3/frozen-build');
    const platformId = 'web-desktop';
    const settings = { platform: platformId, buildPath: 'project://build', outputName: platformId };
    const check = mode => createBuildSession(project, {
        preferences: { get: async () => settings },
        activeBuildMode: async id => id === platformId ? mode : undefined,
    }).preflight({ platform: { platformId } }, [platformId]);
    assert.equal((await check('normal')).platformId, platformId);
    await assert.rejects(check(undefined), /BUILD_MODE_UNCONFIRMED/);
    await assert.rejects(check('bundle'), /BUILD_MODE_UNSUPPORTED/);
    settings.buildMode = 'bundle';
    await assert.rejects(check('normal'), /BUILD_MODE_UNSUPPORTED/);
    delete settings.buildMode;
    settings.platform = 'other';
    await assert.rejects(check('normal'), /BUILD_MODE_UNCONFIRMED/);
});

test('3.x package checks bind to the exact task and reject a conflicting API platform', async t => {
    const { mkdtempSync, realpathSync, rmSync, mkdirSync, writeFileSync } = require('node:fs');
    const { join } = require('node:path');
    const { tmpdir } = require('node:os');
    const { createBuildSession } = require('../executor/adapters/creator3/frozen-build');
    const project = realpathSync(mkdtempSync(join(tmpdir(), 'creator-android-params-')));
    t.after(() => rmSync(project, { recursive: true, force: true }));
    const value = 'com.cocos.sample', options = {
        platform: 'android', builderPlatform: 'android', buildMode: 'normal', buildPath: 'project://build',
        outputName: 'android', packages: { android: { packageName: value } },
    };
    const session = createBuildSession(project, { preferences: { get: async () => options } });
    const prepared = await session.prepare({ platform,
        operations: [{ binding: { key: packageKey }, target: value }] }, ['android']);
    const folder = join(project, 'profiles/v2/packages');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'android.json'), JSON.stringify({ builder: { taskOptionsMap: {
        current: { packageName: 'com.cocos.other' }, wrong: { packageName: value },
    } } }));
    const native = { id: 'current', type: 'build', stage: 'build', state: 'success', options };
    const receipt = session.receipt(native, { id: 'current', state: 'success', builderPlatform: 'android' }, prepared);
    assert.equal(receipt.parameters[packageKey], 'com.cocos.other');
    assert.equal(receipt.parametersMatch, false);
    assert.throws(() => session.receipt(native, { id: 'current', state: 'success', builderPlatform: 'ios' }, prepared),
        /BUILD_TASK_SCOPE_MISMATCH/);
});

for (const mode of ['snapshot', 'transient', 'mismatch', 'history', 'symlink']) {
    test('3.x parameter snapshot is independent of task identity: ' + mode, async t => {
        const fs = require('node:fs');
        const { join } = require('node:path');
        const { persistedTasks } = require('../executor/adapters/creator3/task-evidence');
        const { createBuildSession } = require('../executor/adapters/creator3/frozen-build');
        const { executionHold } = require('../executor/core/execution/dispatch-order');
        const project = fs.realpathSync(fs.mkdtempSync(join(require('node:os').tmpdir(), 'creator-snapshot-')));
        t.after(() => fs.rmSync(project, { recursive: true, force: true }));
        const folder = join(project, 'profiles/v2/packages'), output = join(project, 'build/android/proj');
        fs.mkdirSync(folder, { recursive: true });
        const profile = join(folder, 'android.json'), history = join(folder, 'builder.json');
        const value = 'com.qa.test', id = 'own';
        const settings = { platform: 'android', buildMode: 'normal', buildPath: 'project://build',
            outputName: 'android', packages: { android: { packageName: value } } };
        const builder = { getSupportedPlatforms: () => ['android'], preferences: { get: async () => settings },
            getPlatformBuildSchema: () => android({ packageName: { type: 'string' } }) };
        const field = control('package', packageKey, 'text');
        let clicks = 0;
        const button = {
            filter() { return this; }, isVisible: async () => true, isEnabled: async () => true, count: async () => 1,
            isEditable: async () => true, inputValue: async () => value, evaluateAll: async () => ({ fields: [field] }),
            click() {
                clicks++;
                const options = structuredClone(settings);
                if (mode === 'mismatch') options.packages.android.packageName = 'com.qa.other';
                const task = { id, type: 'build', state: 'success', stage: 'build', options };
                fs.writeFileSync(history, mode === 'history' ? 'private-invalid' :
                    JSON.stringify({ BuildTaskManager: { taskMap: { [id]: task } } }));
                if (mode === 'symlink') fs.symlinkSync(history, profile);
                else fs.writeFileSync(profile, 'private-invalid');
                if (mode === 'transient') setTimeout(() => fs.writeFileSync(profile, JSON.stringify({
                    taskOptionsMap: { [id]: options.packages.android },
                })), 15);
                fs.mkdirSync(output, { recursive: true });
                fs.writeFileSync(join(output, 'gradle.properties'), 'APPLICATION_ID=' + value);
            },
        };
        const root = { childFrames: () => [], locator: () => button };
        const report = await observeBuilder({
            host: { version: '3.8.8', os: process.platform, projectPath: project, builderUiVersion: 'test', builderWebVersion: 'test' },
            view: { root, page: { frames: () => [{ evaluate: async () => ({ invalid: [] }) }] } },
            builder, build: createBuildSession(project, builder),
            readCatalog: () => ({ catalog: { categories: [{ id: platform.categoryId }],
                platforms: [{ id: 'android', categoryId: platform.categoryId, title: 'Android' }] } }),
            readQueue: () => ({ free: true, tasks: clicks ? [{ id, state: 'success', platform: 'android' }] : [] }),
            readNative: () => {
                const records = persistedTasks(project, { allowUninitialized: true }) || {};
                return { count: Object.keys(records).length, idle: true, records, taskRecords: records };
            },
            createNavigationAdapter: () => ({ root, navigation: () => ({ route: 'form', category: platform.categoryId }),
                platformId: entry => entry.id, isForm: () => true, buildControl: () => button,
                bindForm: () => ({ status: 'read', fields: [field] }) }),
            selections: [{ platform, steps: [{ purpose: packageKey, target: value }] }], run: { id: 'snapshot' },
        });
        const row = report.execution?.cases[0];
        assert.equal(clicks, 1, report.error || row?.reason);
        assert.doesNotMatch(JSON.stringify(report), /private-invalid/);
        if (mode === 'history' || mode === 'symlink') {
            assert.ok(executionHold(report));
            assert.equal(row.reason, mode === 'history' ? 'BUILD_NATIVE_JSON_UNREADABLE' : 'CREATOR3_PACKAGE_SNAPSHOT_SYMLINK');
            return;
        }
        assert.equal(row.task?.state, 'success', row.reason);
        assert.equal(executionHold(report), undefined);
        assert.equal(row.outcome, { snapshot: 'unknown', mismatch: 'failed', transient: 'passed' }[mode]);
        if (mode === 'snapshot') {
            assert.equal(row.reason, 'BUILD_TASK_PARAMETERS_UNVERIFIED');
            assert.deepEqual(report.tasks.readRetries.map(retry => retry.stage), ['receipt', 'receipt', 'task', 'task']);
            assert.match(row.checks.find(check => check.id === 'native-parameters').reason, /快照无法解析/);
            assert.equal(row.task.parameters[packageKey], undefined);
            assert.equal(row.submission.receipt.parameters[packageKey], undefined);
        }
        if (mode === 'mismatch') assert.equal(row.reason, 'BUILD_TASK_PARAMETERS_CHANGED');
    });
}

test('a replaced editor cannot supply the original SDK query', async () => {
    const { queryAndroidTools } = await import('../executor/adapters/creator3/android-tools.mjs');
    const session = androidSession();
    const original = session.page.evaluate;
    session.page.evaluate = async (...args) => {
        session.page = androidSession().page;
        return original(...args);
    };
    await assert.rejects(queryAndroidTools(session), /会话已变化/);
});

test('a Builder control that omits a declared rule does not cancel the schema requirement', () => {
    const schema = android({ packageName: { type: 'string', external: { verifyRules: ['required'] } } });
    projectBuilderForm(schema, [{ id: 'name', binding: { pluginId: 'android', key: 'packageName' },
        kind: 'text', label: '包名' }]);
    const { field } = modelFields(fieldDefinitions(identity, schema), identity, platform).get(packageKey);
    assert.equal(field.constraints.builderRequired, true);
    assert.equal(field.constraints.allowEmpty, undefined);
    assert.equal(field.constraints.pattern, undefined);
});

function toolEditor(profile, runtime, hooks = {}) {
    const Editor = {
        Package: { getPackages: () => hooks.packages?.() ?? toolPackages() },
        Profile: {
            async getConfig(pkg, key, scope) {
                if (scope === 'local') return hooks.local?.[key];
                hooks.read?.(key, pkg);
                return profile[key];
            },
            async setConfig(pkg, key, value, scope) {
                profile[key] = structuredClone(value);
                hooks.write?.(key, pkg, scope);
            },
        },
        Message: { async request(pkg, action, key) {
            assert.equal(pkg, 'program');
            assert.equal(action, 'query-program-info');
            return { path: runtime[key] };
        } },
    };
    return { version: '3.8.8', project: '/synthetic/GI',
        status: () => ({ state: 'connected', actualVersion: '3.8.8', projectPath: '/synthetic/GI', pid: 12 }),
        page: { async evaluate(fn, arg) {
            return structuredClone(await runInNewContext('(' + fn + ')(arg)', { Editor, arg }));
        } } };
}

const sdkRequest = { requested: [{ field: 'sdkPath', preference: 'androidSDK', title: 'SDK', path: '/new/sdk' }], rejected: [] };

test('Android paths follow the registered package while the program service reports the project override', async () => {
    const { configureAndroidTools, queryAndroidTools } = await import('../executor/adapters/creator3/android-tools.mjs');
    for (const [version, owner] of [['3.7.2', 'program'], ['3.8.4', 'android'], ['3.8.7', 'android'], ['3.8.8', 'android']]) {
        const local = { androidSDK: { path: '/project/sdk' } };
        const profile = { androidSDK: { path: '/old/sdk', commandArgument: 'keep' } };
        const reads = [], writes = [];
        const session = toolEditor(profile, { androidSDK: local.androidSDK.path, androidNDK: '/new/ndk' }, {
            packages: () => toolPackages(owner), local,
            read(key, pkg) { reads.push(pkg); },
            write(key, pkg, scope) { writes.push([key, pkg, scope]); },
        });
        session.version = version;
        session.status = () => ({ state: 'connected', actualVersion: version, projectPath: session.project, pid: 12 });
        const { items } = await configureAndroidTools(session, {}, { rejected: [], requested: [...sdkRequest.requested,
            { field: 'ndkPath', preference: 'androidNDK', title: 'NDK', path: '/new/ndk' }] });
        assert.deepEqual(items.map(row => row.values.status), ['saved', 'saved']);
        assert.equal(items[0].values.projectOverride, true);
        assert.equal(items[0].values.runtimeStatus, 'different');
        assert.equal(items[0].values.runtimePath, '/project/sdk');
        assert.equal(items[1].values.runtimeStatus, 'matched');
        assert.deepEqual(profile.androidSDK, { path: '/new/sdk', commandArgument: 'keep' });
        assert.deepEqual(local.androidSDK, { path: '/project/sdk' });
        const reopened = await queryAndroidTools(session);
        assert.equal(reopened.items[0].values.path, '/new/sdk');
        assert.equal(reopened.items[0].values.runtimePath, '/project/sdk');
        assert.ok(reads.every(pkg => pkg === owner));
        assert.deepEqual(writes, [['androidSDK', owner, 'global'], ['androidNDK', owner, 'global']]);
    }
});

test('Android user changes between the initial snapshot and either write are never overwritten', async () => {
    const { configureAndroidTools, readAndroidToolState } = await import('../executor/adapters/creator3/android-tools.mjs');
    for (const field of ['androidSDK', 'androidNDK']) {
        const profile = { androidSDK: { path: '/old/sdk' }, androidNDK: { path: '/old/ndk' } };
        const writes = [];
        const session = toolEditor(profile, {}, { write(key) {
            writes.push(key);
            if (key === 'androidSDK' && field === 'androidNDK') profile.androidNDK = { path: '/manual' };
        } });
        const evaluate = session.page.evaluate;
        session.page.evaluate = (fn, arg) => {
            if (field === 'androidSDK' && arg?.key === field) profile[field].path = '/manual';
            return evaluate(fn, arg);
        };
        const { items } = await configureAndroidTools(session, {}, { rejected: [], requested: [...sdkRequest.requested,
            { field: 'ndkPath', preference: 'androidNDK', title: 'NDK', path: '/new/ndk' }] });
        assert.equal(items[field === 'androidSDK' ? 0 : 1].values.status, 'failed');
        assert.ok(!writes.includes(field));
        assert.deepEqual(profile[field], { path: '/manual' });
        assert.deepEqual((await readAndroidToolState(session)).pending, []);
    }
});

test('Android path update merges into live options without reinstating removed fields', async () => {
    const { configureAndroidTools } = await import('../executor/adapters/creator3/android-tools.mjs');
    const profile = { androidSDK: { path: '/old/sdk', removed: true } };
    const session = toolEditor(profile, {});
    const evaluate = session.page.evaluate;
    session.page.evaluate = (fn, arg) => {
        if (arg?.key === 'androidSDK') profile.androidSDK = { option: 'manual', path: '/old/sdk' };
        return evaluate(fn, arg);
    };
    const result = await configureAndroidTools(session, {}, sdkRequest);
    assert.equal(result.items[0].values.status, 'saved');
    assert.deepEqual(profile.androidSDK, { option: 'manual', path: '/new/sdk' });
});

test('Android no-op NDK reports a concurrent change instead of its old matching path', async () => {
    const { configureAndroidTools } = await import('../executor/adapters/creator3/android-tools.mjs');
    const root = require('node:os').tmpdir();
    const writes = [], profile = { androidNDK: { path: root } };
    const session = toolEditor(profile, {}, { write(key) {
        writes.push(key);
        profile.androidNDK = { path: '/manual' };
    } });
    const { items } = await configureAndroidTools(session, {}, { rejected: [], requested: [...sdkRequest.requested,
        { field: 'ndkPath', preference: 'androidNDK', title: 'NDK', path: root }] });
    assert.deepEqual(writes, ['androidSDK']);
    assert.equal(items[1].values.status, 'failed');
    assert.equal(items[1].values.path, '/manual');
});

test('missing, ambiguous or changed Android registration cannot redirect a preference write', async () => {
    const { configureAndroidTools, readAndroidToolState } = await import('../executor/adapters/creator3/android-tools.mjs');
    for (const packages of [[], [...toolPackages('program'), ...toolPackages('android')], toolPackages('program')]) {
        let changed = false, writes = 0;
        const session = toolEditor({}, {}, {
            packages: () => packages.length === 2 && !changed ? toolPackages('android') : packages,
            read() { changed = true; },
            write() { writes++; },
        });
        const result = await configureAndroidTools(session, {}, sdkRequest);
        assert.equal(result.items[0].values.status, 'failed');
        assert.equal(writes, 0);
        assert.deepEqual((await readAndroidToolState(session)).pending, []);
    }
});

test('Android settings confirmation cannot come from a different project with the same configured path', async () => {
    const { configureAndroidTools, readAndroidToolState } = await import('../executor/adapters/creator3/android-tools.mjs');
    const profile = {};
    const original = toolEditor(profile, {});
    const second = toolEditor({ androidSDK: { path: '/new/sdk' } }, {});
    second.project = '/synthetic/other';
    second.status = () => ({ state: 'connected', actualVersion: second.version, projectPath: second.project, pid: 13 });
    await assert.rejects(configureAndroidTools(second, { projectPath: original.project }, sdkRequest), /工程不匹配/);
    const evaluate = original.page.evaluate;
    original.page.evaluate = (fn, arg) => typeof arg === 'object' ? Promise.reject(new Error('reply lost')) : evaluate(fn, arg);
    try {
        const reply = await configureAndroidTools(original, {}, sdkRequest);
        assert.equal(reply.items[0].values.status, 'unknown');
        assert.deepEqual((await readAndroidToolState(second)).pending, ['sdkPath']);
    } finally {
        profile.androidSDK = { path: '/new/sdk' };
        assert.deepEqual((await readAndroidToolState(original)).pending, []);
    }
});

test('Android settings never apply an old preference to a replacement page', async () => {
    const { configureAndroidTools } = await import('../executor/adapters/creator3/android-tools.mjs');
    const next = { androidSDK: { path: '/other' } };
    const session = toolEditor({ androidSDK: { path: '/old' } }, {}, {
        read() { session.page = toolEditor(next, {}).page; },
    });
    await assert.rejects(configureAndroidTools(session, {}, sdkRequest), /会话已变化/);
    assert.equal(next.androidSDK.path, '/other');
});

test('Android settings separate a rejected save from a matching readback and a stale runtime', async () => {
    const { configureAndroidTools } = await import('../executor/adapters/creator3/android-tools.mjs');
    const session = toolEditor({}, { androidSDK: '/new/sdk', androidNDK: '/previous/ndk' }, {
        write(key) { if (key === 'androidSDK') throw new Error('rejected after cache update'); },
    });
    const response = await configureAndroidTools(session, { version: session.version, projectPath: session.project }, {
        requested: [...sdkRequest.requested, { field: 'ndkPath', preference: 'androidNDK', title: 'NDK', path: '/new/ndk' }],
        rejected: [],
    });
    const [sdk, ndk] = response.items.map(item => item.values);
    assert.equal(sdk.status, 'failed');
    assert.equal(sdk.path, '/new/sdk');
    assert.equal(ndk.status, 'saved');
    assert.equal(ndk.path, '/new/ndk');
    assert.equal(ndk.runtimeStatus, 'different');
    assert.equal(ndk.runtimePath, '/previous/ndk');
});

test('Android review: only a fresh, verified editor for the same installation can release an exited writer', async () => {
    const { resolve } = require('node:path');
    const { configureAndroidTools, readAndroidToolState } = await import('../executor/adapters/creator3/android-tools.mjs');
    const nextSdk = resolve('/new/sdk');
    const profile = { androidSDK: { path: resolve('/old') } };
    const original = toolEditor(profile, {});
    let state = 'connected', processState = 'running', writes = 0;
    original.status = () => ({ state, processState, pid: 12, actualVersion: original.version, projectPath: original.project });
    const evaluate = original.page.evaluate;
    original.page.url = () => 'file:///Creator.app/static/windows/main.html';
    original.page.evaluate = async (fn, arg) => {
        if (typeof arg !== 'object') return evaluate(fn, arg);
        writes++;
        throw new Error('reply lost');
    };
    const replacement = toolEditor({ androidSDK: { path: nextSdk } }, {}, { write() { writes++; } });
    replacement.status = () => ({ state: 'connected', processState: 'running', pid: 14,
        actualVersion: replacement.version, projectPath: replacement.project });
    replacement.page.url = original.page.url;
    const before = await readAndroidToolState(original);
    const result = await configureAndroidTools(original, { creatorPath: '/Creator.app' }, sdkRequest);
    try {
        for (state of ['disconnected', 'handed-off', 'closed'])
            assert.deepEqual((await readAndroidToolState(replacement)).pending, ['sdkPath']);
        processState = 'closed';
        replacement.page.url = () => 'file:///Other.app/static/windows/main.html';
        assert.deepEqual((await readAndroidToolState(replacement)).pending, ['sdkPath']);
        replacement.page.url = original.page.url;
        replacement.version = '3.8.7';
        assert.deepEqual((await readAndroidToolState(replacement)).pending, ['sdkPath']);
        replacement.version = original.version;
        replacement.project = '/synthetic/other';
        assert.deepEqual((await readAndroidToolState(replacement)).pending, ['sdkPath']);
        replacement.project = original.project;
        const read = replacement.page.evaluate;
        replacement.page.evaluate = async () => ({ owner: 'program', config: { path: nextSdk } });
        assert.deepEqual((await readAndroidToolState(replacement)).pending, ['sdkPath']);
        replacement.page.evaluate = async () => ({ owner: 'android', config: { path: 4 } });
        assert.deepEqual((await readAndroidToolState(replacement)).pending, ['sdkPath']);
        replacement.page.evaluate = read;
        const recovered = await readAndroidToolState(replacement);
        assert.deepEqual(recovered.pending, []);
        assert.equal(recovered.sdkRevision, before.sdkRevision + 1);
        assert.equal(result.items[0].values.status, 'unknown');
        assert.equal(writes, 1);
    } finally {
        state = 'connected'; processState = 'running'; profile.androidSDK.path = nextSdk;
        await readAndroidToolState(original);
    }
});

test('Android review: a lost NDK response retains the preceding SDK result and stops further writes', async () => {
    const { configureAndroidTools, readAndroidToolState } = await import('../executor/adapters/creator3/android-tools.mjs');
    const request = { requested: [...sdkRequest.requested,
        { field: 'ndkPath', preference: 'androidNDK', title: 'NDK', path: '/new/ndk' }], rejected: [] };
    for (const fail of ['androidNDK', 'androidSDK']) {
        const writes = [];
        const session = toolEditor({}, {}, { write(key) {
            writes.push(key);
            if (key === fail) session.page = toolEditor({}, {}, { write() { assert.fail('replayed'); } }).page;
        } });
        const page = session.page;
        try {
            const { items } = await configureAndroidTools(session, {}, request);
            assert.deepEqual(items.map(row => row.values.status), fail === 'androidNDK' ? ['saved', 'unknown'] : ['unknown', 'skipped']);
            if (fail === 'androidNDK') assert.equal(items[0].values.path, '/new/sdk');
            assert.deepEqual(writes, fail === 'androidNDK' ? ['androidSDK', 'androidNDK'] : ['androidSDK']);
        } finally { session.page = page; await readAndroidToolState(session); }
    }
});

test('Android review: a rejected write followed by the same cached value cannot become a successful save', async () => {
    const { configureAndroidTools } = await import('../executor/adapters/creator3/android-tools.mjs');
    let writes = 0;
    const session = toolEditor({}, {}, { write() { writes++; throw new Error('rejected'); } });
    assert.equal((await configureAndroidTools(session, {}, sdkRequest)).items[0].values.status, 'failed');
    assert.equal((await configureAndroidTools(session, {}, sdkRequest)).items[0].values.status, 'read');
    assert.equal(writes, 1);
});

test('Android package evidence never substitutes a later read for an absent admission or an unfinished task', async () => {
    const { applyFieldChecks } = await import('../plugin/results.mjs');
    const value = 'com.example.application';
    const member = { selection: { platform, steps: [{ purpose: packageKey, target: value }] },
        definition: { parameters: { properties: { [packageKey]: { title: '包名' } } } } };
    const checks = (receipt, task) => {
        const item = { status: 'passed', checks: [] };
        applyFieldChecks(item, { configuration: { saved: { [packageKey]: value }, controls: { [packageKey]: value } },
            submission: { status: 'submitted', receipt }, task }, member);
        return Object.fromEntries(item.checks.map(check => [check.id, check]));
    };
    const running = { id: 'one', state: 'running', parameters: { [packageKey]: value } };
    const missing = checks({ ...running, parameters: {} }, { ...running, state: 'success' });
    assert.equal(missing[packageKey + '.native-admission']?.status, 'unknown');
    assert.equal(missing[packageKey + '.native-parameter'].actual, value);
    const interrupted = checks(running, running);
    assert.equal(interrupted[packageKey + '.native-admission'].actual, value);
    assert.equal(interrupted[packageKey + '.native-parameter'].status, 'unknown');
    assert.equal(interrupted[packageKey + '.native-parameter'].actual, undefined);
});
