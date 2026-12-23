const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { runInNewContext } = require('node:vm');

test('Android API Level uses the Builder menu and publishes only currently selectable values', async () => {
    const { schemaFormFields } = require('../executor/adapters/creator3/field-applicability');
    const { readCaseFields, selectableFields } = require('../executor/core/configuration/live-case-observation');
    const { definitionFor } = await import('../plugin/cases.mjs');
    const platform = { categoryId: 'native', platformId: 'android' };
    const key = 'packages.android.apiLevel';
    const id = 'custom-package:android:apiLevel';
    const schema = { common: { properties: {} }, platformOptions: { plugins: [{
        pluginId: 'android', optionsKey: 'packages.android', builtin: true, views: [{}],
        properties: { apiLevel: { type: 'number' } },
    }] } };
    assert.equal(schemaFormFields(schema, { fields: [] }).find(field => field.key === key).id, id);
    let open = false, menuRendered = false;
    const control = {
        count: async () => 1, isVisible: async () => true, isEnabled: async () => true,
        filter() { return this; },
        getAttribute: async name => ({ id, 'aria-expanded': String(open), 'aria-controls': 'levels' })[name],
        innerText: async () => 'android-26',
        click: async () => { open = !open; },
    };
    const list = { count: async () => menuRendered ? 1 : 0, isVisible: async () => open, getAttribute: async () => 'listbox',
        async waitFor({ state }) {
            assert.equal(open, state === 'visible');
            menuRendered = open;
        },
        getByRole: () => ({ evaluateAll: async () => [
            { label: 'android-27', enabled: true }, { label: 'android-28', enabled: false },
            { label: '设置 Android SDK', enabled: true },
        ] }) };
    const frame = { locator: selector => selector === '[id="levels"]' ? list : control };
    const identity = { adapter: 'creator3', creatorVersion: '3.8.7' };
    const observed = await readCaseFields(frame, { status: 'read', fields: [{
        key, id, label: 'Target API Level', controlType: 'button', editable: true, visible: true,
    }] }, schema, identity, platform, null);
    assert.equal(open, false);
    assert.equal(observed.controls[0].value, 26);
    const [field] = selectableFields(observed);
    const result = definitionFor({ platform, title: 'Android', steps: [], editableFields: [field] }, identity);
    assert.deepEqual(result.parameters.properties[key].enum, [27]);
    assert.deepEqual(result.parameters.properties[key].enumLabels, { 27: 'android-27' });
    assert.equal(Object.hasOwn(schema.platformOptions.plugins[0].properties.apiLevel, 'enum'), false);
    const { fieldResult } = require('../executor/core/configuration/case-credibility');
    assert.equal(fieldResult(observed, observed.template[key], key, { explicit: true, target: 28, requiredChoices: [] }).reason,
        'TARGET_DISABLED');
    assert.equal(fieldResult(observed, observed.template[key], key, { explicit: true, target: 29, requiredChoices: [] }).reason,
        'TARGET_NOT_IN_SCHEMA');
});

test('the Android tools preparation validates paths independently before acquiring Creator', async t => {
    const { createPlugin } = await import('../plugin/index.mjs');
    const dir = await mkdtemp(join(tmpdir(), 'creator-android-tools-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const preferences = { androidSDK: { path: '/original', localOption: true }, androidNDK: { path: '/ndk' } };
    const writes = [];
    let programQueries = 0;
    const Editor = {
        Package: { getPackages: () => [{ name: 'android', info: { contributions: {
            program: { properties: { androidSDK: {}, androidNDK: {} } },
        } } }] },
        Profile: {
            async getConfig(pkg, key, scope) {
                assert.equal(pkg, 'android');
                return scope === 'global' ? preferences[key] : null;
            },
            async setConfig(pkg, key, value, scope) {
                assert.equal(pkg, 'android');
                assert.equal(scope, 'global');
                writes.push(key);
                preferences[key] = value;
            },
        },
        Message: { async request(pkg, action, key) {
            assert.equal(pkg, 'program');
            assert.equal(action, 'query-program-info');
            if (++programQueries === 1) throw new Error('Message does not exist: program - query-program-info');
            return preferences[key];
        } },
    };
    let acquired = 0, released = 0;
    const plugin = createPlugin({ outputDirectory: dir }, { sessions: {
        async acquire() {
            acquired++;
            return { version: '3.8.7', status: () => ({ state: 'connected' }),
                page: { async evaluate(fn, fields) {
                    return structuredClone(await runInNewContext('(' + fn.toString() + ')(fields)', { Editor, fields }));
                } } };
        },
        async release() {
            if (++released === 2) throw new Error('private disconnect trace');
        },
    } });
    const chain = (await plugin.describe()).chains.find(row => row.id === 'build');
    const action = chain.setupActions[0];
    assert.equal(action.inputSchema.properties.sdkPath.format, 'directory');
    const target = { creatorPath: dir, projectPath: dir, version: '3.8.7', launchMode: 'direct' };
    const invalid = await plugin.setupAction({ chainId: chain.id, actionId: action.id,
        input: { ...target, ndkPath: 'relative-ndk' } });
    assert.equal(invalid.items[0].values.status, 'failed');
    assert.equal(acquired, 0);
    const result = await plugin.setupAction({ chainId: chain.id, actionId: action.id,
        input: { ...target, sdkPath: dir, ndkPath: 'relative-ndk' } });
    assert.equal(result.items[0].values.path, preferences.androidSDK.path);
    assert.deepEqual(result.items.map(item => item.values.status), ['saved', 'failed']);
    assert.equal(programQueries, 2);
    assert.equal(preferences.androidSDK.localOption, true);
    assert.deepEqual(preferences.androidNDK, { path: '/ndk' });
    assert.deepEqual(writes, ['androidSDK']);
    assert.equal(acquired, 1);
    assert.equal(released, 1);
    const partial = await plugin.setupAction({ chainId: chain.id, actionId: action.id,
        input: { ...target, sdkPath: 'relative-sdk', ndkPath: dir } });
    assert.deepEqual(partial.items.map(item => item.values.status), ['failed', 'saved']);
    assert.match(partial.message, /现场收尾失败/);
    assert.doesNotMatch(JSON.stringify(partial), /private disconnect trace/);
    assert.deepEqual(writes, ['androidSDK', 'androidNDK']);
    assert.equal(released, 2);
});

test('an unconfirmed SDK write waits for Creator readback before allowing another tool write', async t => {
    const { configureAndroidTools, readAndroidToolState } = await import('../executor/adapters/creator3/android-tools.mjs');
    const { realpath } = require('node:fs/promises');
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'creator-android-readback-')));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const paths = { androidSDK: '/old-sdk', androidNDK: '/old-ndk' };
    const writes = [];
    const Editor = {
        Package: { getPackages: () => [{ name: 'android', info: { contributions: {
            program: { properties: { androidSDK: {}, androidNDK: {} } },
        } } }] },
        Profile: { getConfig: async (pkg, key, scope) =>
            pkg === 'android' && scope === 'global' ? { path: paths[key] } : null },
        Message: { request: async () => ({}) },
    };
    const session = { version: '3.8.7', status: () => ({ state: 'connected' }),
        page: { async evaluate(fn, input) {
            if (typeof input === 'object') {
                writes.push(input.key);
                throw new Error('The renderer response was lost after sending the write');
            }
            return structuredClone(await runInNewContext('(' + fn.toString() + ')(input)', { Editor, input }));
        } } };
    const before = await readAndroidToolState(session);
    const result = await configureAndroidTools(session, { sdkPath: dir, ndkPath: dir });
    assert.deepEqual(result.items.map(item => item.values.status), ['unknown', 'skipped']);
    assert.deepEqual(writes, ['androidSDK']);
    assert.deepEqual((await readAndroidToolState(session)).pending, ['sdkPath']);
    paths.androidSDK = dir;
    const confirmed = await readAndroidToolState(session);
    assert.deepEqual(confirmed.pending, []);
    assert.equal(confirmed.sdkRevision, before.sdkRevision + 1);
});

test('the OpenPaaS draft exposes all enabled games and preserves the chosen ID', async () => {
    const { fieldDefinitions, schemaFields } = require('../executor/core/configuration/case-fields');
    const { selectableFields } = require('../executor/core/configuration/live-case-observation');
    const { fieldResult } = require('../executor/core/configuration/case-credibility');
    const { definitionFor, preparePreview } = await import('../plugin/cases.mjs');
    const identity = { adapter: 'creator3', creatorVersion: '3.8.7' };
    const platform = { categoryId: 'game', platformId: 'openpaas' };
    const key = 'packages.openpaas.appid';
    const schema = { common: { properties: {} }, platformOptions: { plugins: [
        { pluginId: 'openpaas', optionsKey: 'packages.openpaas', builtin: true, views: [{}],
            properties: { appid: { type: 'string', hidden: true } } },
        { pluginId: 'wechatgame', optionsKey: 'packages.wechatgame', properties: { appid: { type: 'string' } } },
    ] } };
    assert.equal(schemaFields(identity, schema).find(field => field.key === 'packages.wechatgame.appid').unavailable, 'FIELD_PROTECTED');
    const template = fieldDefinitions(identity, schema);
    const binding = template[key].binding;
    const control = { binding, id: 'game', type: 'button', label: 'OpenPaaS 游戏 ID', visible: true, editable: true, value: '',
        choices: [{ value: '1234567890123456789', label: 'First', enabled: true },
            { value: '9876543210987654321', label: 'Current', enabled: true },
            { value: '1111111111111111111', label: 'Disabled', enabled: false }] };
    const observation = { identity, platform, template, controls: [control], schemaFields: [{ binding, type: 'string' }] };
    const [first, second] = control.choices;
    const row = { platform, title: 'SUD', steps: [], editableFields: selectableFields(observation) };
    const definition = definitionFor(row, identity);
    assert.deepEqual(definition.parameters.properties[key].enum, [first.value, second.value]);
    assert.deepEqual(definition.defaults, {});
    control.value = second.value;
    control.choices = [second, first];
    assert.deepEqual(selectableFields(observation)[0].choices, [
        { value: second.value, label: second.label }, { value: first.value, label: first.label },
    ]);
    const request = { requestId: 'openpaas', chainId: 'build', title: 'SUD', definitions: [definition],
        collection: { pluginId: 'creator-build', chainId: 'build', cases: [{
            instanceId: 'sud', caseId: definition.id, caseRevision: definition.revision, parameters: { [key]: first.value },
        }] } };
    const plan = preparePreview(request, { platformIds: ['openpaas'] });
    assert.deepEqual(plan.members[0].selection.steps, [{ purpose: key, target: first.value }]);
    assert.equal(fieldResult(observation, template[key], key, { explicit: true, target: first.value,
        requiredChoices: [] }).status, 'verified');
    control.choices = [second];
    assert.equal(fieldResult(observation, template[key], key, { explicit: true, target: first.value,
        requiredChoices: [] }).reason, 'OPENPAAS_GAME_UNAVAILABLE');
});

test('the OpenPaaS View produces an enum and four independent timeout inputs only where Builder exposes them', async () => {
    const { projectOpenPaasForm, uploadTimeoutKey } = require('../executor/core/configuration/openpaas-form');
    const { fieldDefinitions, schemaFields } = require('../executor/core/configuration/case-fields');
    const { schemaFormFields } = require('../executor/adapters/creator3/field-applicability');
    const { bindFormPresentation } = require('../executor/core/configuration/form-observation');
    const { readCaseFields, selectableFields } = require('../executor/core/configuration/live-case-observation');
    const { definitionFor, preparePreview } = await import('../plugin/cases.mjs');
    const identity = { adapter: 'creator3', creatorVersion: '3.8.7' };
    const platform = { categoryId: 'game', platformId: 'openpaas' };
    const prefix = 'packages.openpaas.';
    const orientation = prefix + 'deviceOrientation';
    const timeoutKeys = ['XMLHttpRequest', 'Websocket', 'uploadFile', 'downloadFile'];
    const keys = [orientation, ...timeoutKeys.map(key => prefix + 'networkTimeout.' + key)];
    const schema = { common: { properties: {} }, platformOptions: { plugins: [{
        pluginId: 'openpaas', optionsKey: 'packages.openpaas', builtin: true, views: [{}],
        properties: {
            deviceOrientation: { type: 'string', hidden: true, enum: ['portrait', 'landscape'], enumDescriptions: ['竖屏', '横屏'] },
            networkTimeout: { type: 'object', hidden: true },
            uploadEnv: { type: 'string' },
        },
    }] } };
    const textInput = { default: '6000', render: { ui: 'ui-input' } };
    const view = { deviceOrientation: { hidden: false }, networkTimeout: { hidden: false, itemConfigs:
        Object.fromEntries([...timeoutKeys, 'uploadKey'].map(key => [key, textInput])) } };
    const thirdParty = structuredClone(schema);
    thirdParty.platformOptions.plugins[0].builtin = false;
    projectOpenPaasForm(thirdParty, view);
    assert.equal(thirdParty.platformOptions.plugins[0].properties.deviceOrientation.hidden, true);
    assert.equal(thirdParty.platformOptions.plugins[0].properties.networkTimeout.properties, undefined);

    assert.deepEqual(Object.keys(fieldDefinitions(identity, schema)), []);
    projectOpenPaasForm(schema, view);
    assert.deepEqual(Object.keys(fieldDefinitions(identity, schema)), keys);
    assert.equal(schemaFields(identity, schema).find(field => field.key === prefix + 'uploadEnv').unavailable, 'FIELD_PROTECTED');

    const metadata = schemaFormFields(schema, { fields: [] }).filter(row => keys.includes(row.key));
    const fields = metadata.map(row => ({ id: row.id, visible: true, editable: true, label: row.key,
        controlType: row.key === orientation ? 'button' : 'text' }));
    let open = false;
    const frame = { locator(selector) {
        const id = JSON.parse(selector.slice(4, -1));
        return {
            filter() { return this; },
            count: async () => 1,
            isVisible: async () => id === 'orientation-menu' ? open : true,
            isEnabled: async () => true,
            innerText: async () => '竖屏',
            inputValue: async () => '6000',
            async waitFor({ state }) { assert.equal(open, state === 'visible'); },
            getAttribute: async name => ({ id, role: id === 'orientation-menu' ? 'listbox' : 'button',
                'aria-controls': 'orientation-menu', 'aria-expanded': String(open) })[name],
            getByRole: () => ({ evaluateAll: async () => ['竖屏', '横屏'].map(label => ({ label, enabled: true })) }),
            click: async () => { open = !open; },
        };
    } };
    const form = bindFormPresentation(metadata, fields);
    const edited = selectableFields(await readCaseFields(frame, form, schema, identity, platform, null));
    assert.equal(open, false);
    const disabled = bindFormPresentation(metadata, fields.map(field => ({ ...field, editable: false })));
    assert.deepEqual(selectableFields(await readCaseFields(frame, disabled, schema, identity, platform, null)), []);

    const definition = definitionFor({ platform, title: 'SUD', steps: [], editableFields: edited }, identity);
    assert.deepEqual(definition.parameters.properties[orientation].enum, ['portrait', 'landscape']);
    for (const key of keys.slice(1)) assert.equal(definition.parameters.properties[key].type, 'string');
    const request = { requestId: 'sud-timeouts', chainId: 'build', title: 'SUD', definitions: [definition],
        collection: { pluginId: 'creator-build', chainId: 'build', cases: [{
            instanceId: 'sud', caseId: definition.id, caseRevision: definition.revision,
            parameters: { [orientation]: 'landscape', [uploadTimeoutKey]: '7000' },
        }] } };
    const plan = preparePreview(request, { platformIds: ['openpaas'] });
    assert.deepEqual(plan.members[0].selection.steps, [
        { purpose: orientation, target: 'landscape' }, { purpose: uploadTimeoutKey, target: '7000' },
    ]);
});

test('a missing game list leaves other platform fields available and reports the affected field', async t => {
    const { createPlugin } = await import('../plugin/index.mjs');
    const dir = await mkdtemp(join(tmpdir(), 'creator-openpaas-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const platform = { categoryId: 'game', platformId: 'openpaas' };
    const gameKey = 'packages.openpaas.appid';
    const plugin = createPlugin({ outputDirectory: dir }, {
        sessions: { async acquire() { return { status: () => ({ actualVersion: '3.8.7' }) }; }, async release() {} },
        prepare: async () => ({
            identity: { creatorVersion: '3.8.7', projectPath: dir },
            status: 'passed', buildSubmitted: false,
            platforms: [{ id: 'openpaas', status: 'read',
                fieldDiagnostics: [{ key: gameKey, reason: 'OPENPAAS_GAMES_UNAVAILABLE' }] }],
            cases: [{ title: 'SUD', platform, steps: [],
                editableFields: [{ id: 'debug', label: '调试模式', control: 'toggle', scope: 'common' }] }],
        }),
    });
    const result = await plugin.prepareCases({ chainId: 'build',
        target: { creatorPath: dir, projectPath: dir, version: '3.8.7', launchMode: 'direct', platformIds: ['openpaas'] } });
    assert.equal(result.status, 'partial');
    assert.deepEqual(result.diagnostics.map(({ targetId, status }) => ({ targetId, status })), [
        { targetId: gameKey, status: 'blocked' },
    ]);
    assert.equal(result.definitions[0].parameters.properties.debug.type, 'boolean');
});

test('Builder groups follow the schema owner and never change the platform selection or revision', async () => {
    const { definitionFor, preparePreview } = await import('../plugin/cases.mjs');
    const identity = { creatorVersion: '3.8.7', projectPath: '/fixture' };
    const platform = { categoryId: 'native', platformId: 'web-desktop' };
    const width = 'packages.web-desktop.resolution.designWidth';
    const editableFields = [
        { id: width, scope: 'platform', label: '设计宽度', control: 'number' },
        { id: 'md5', scope: 'common', label: 'MD5 缓存', control: 'toggle' },
        { id: 'name', scope: 'common', label: '游戏名称', control: 'text' },
    ];
    const row = { platform, title: 'Web 桌面端', editableFields, steps: [] };
    const definition = definitionFor(row, identity);
    assert.deepEqual(definition.fieldGroups, [
        { title: '公共配置', fieldIds: ['md5', 'name'] },
        { title: '平台专属配置', fieldIds: [width] },
    ]);
    assert.ok(definition.parameters.properties.useCurrentConfiguration);
    assert.deepEqual(definition.defaults, {});
    const legacy = definitionFor({ ...row, editableFields: editableFields.map(({ scope, ...field }) => field) }, identity);
    assert.equal(legacy.fieldGroups, undefined);
    assert.equal(legacy.revision, definition.revision);
    const parameters = { md5: false, [width]: 960 };
    const request = { requestId: 'grouped', chainId: 'build', title: row.title, collection: {
        pluginId: 'creator-build', chainId: 'build', cases: [{ instanceId: 'web', caseId: definition.id,
            caseRevision: definition.revision, parameters }],
    } };
    for (const snapshot of [definition, legacy]) {
        const plan = preparePreview({ ...request, definitions: [snapshot] }, { platformIds: ['web-desktop'] });
        assert.equal(plan.preview.canStart, true);
        assert.equal(plan.preview.plannedSubmissions, 1);
        assert.deepEqual(plan.members[0].selection.steps, [{ purpose: 'md5', target: false }, { purpose: width, target: 960 }]);
    }
});

test('a saved dynamic definition accepts boolean false after reopening and binds results to its member', async t => {
    const { createPlugin } = await import('../plugin/index.mjs');
    const { preparePreview } = await import('../plugin/cases.mjs');
    const { newTask, applyReport } = await import('../plugin/results.mjs');
    const dir = await mkdtemp(join(tmpdir(), 'creator-workbench-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const target = { creatorPath: dir, projectPath: dir, version: '3.8.7', launchMode: 'direct', platformIds: ['web-desktop'] };
    const platform = { categoryId: 'native', platformId: 'web-desktop' };
    const acquired = [];
    const identity = { creatorVersion: '3.8.7', projectPath: dir };
    const plugin = createPlugin({ outputDirectory: dir }, {
        sessions: { async acquire(value) { acquired.push(value); return { status: () => ({ actualVersion: '3.8.7' }) }; },
            async release() { return { actualVersion: '3.8.7', projectPath: dir, state: 'disconnected', processState: 'running' }; },
            async shutdown() {} },
        prepare: async () => ({ identity, status: 'passed', buildSubmitted: false, platforms: [{ id: 'web-desktop', status: 'read' }],
            cases: [{ title: 'Web 桌面端', platform,
                editableFields: [{ id: 'md5', control: 'toggle', label: 'MD5 缓存' }, { id: 'name', control: 'text', label: '游戏名称' }],
                steps: [{ purpose: 'name', target: 'selftest' }] }] }),
    });
    const prepared = await plugin.prepareCases({ chainId: 'build', target });
    assert.equal(prepared.status, 'ready');
    assert.equal(prepared.actualTarget.state, 'disconnected');
    const definitions = JSON.parse(JSON.stringify(prepared.definitions));
    const [definition] = definitions;
    assert.deepEqual(definition.defaults, { name: 'selftest' });
    const member = { instanceId: 'qa-web', caseId: definition.id, caseRevision: definition.revision, parameters: { md5: false } };
    const request = { requestId: 'req', title: 'MD5 关闭', chainId: 'build', target, definitions, collection: {
        id: 'set', title: '用例', pluginId: 'creator-build', chainId: 'build', revision: '1', cases: [member],
    } };
    const preview = await plugin.preview(request);
    assert.equal(preview.canStart, true);
    assert.equal(preview.plannedSubmissions, 1);
    assert.equal(acquired.length, 1);
    const plan = preparePreview(request, target);
    assert.deepEqual(plan.members[0].selection.steps, [{ purpose: 'md5', target: false }]);
    const task = newTask(plan, '0.1.0');
    const report = { identity, status: 'passed', buildSubmitted: true, tasks: { idle: true },
        execution: { cases: [{ platform, outcome: 'passed', task: { id: 'native-1', state: 'success', outputPath: dir, parameters: { md5Cache: false } },
            submission: { status: 'submitted', receipt: { id: 'native-1', parameters: { md5Cache: false } } },
            configuration: { saved: { md5Cache: false } },
            artifactCheck: { status: 'passed', nativeTaskId: 'native-1', path: join(dir, 'index.html'), size: 120 } }] } };
    applyReport(task, plan, report);
    assert.equal(task.outcome, 'passed');
    assert.equal(task.items[0].instanceId, member.instanceId);
    assert.equal(task.items[0].nativeTasks[0].id, 'native-1');
    assert.equal(task.items[0].checks.find(row => row.id === 'md5.native-parameter').actual, false);
    assert.equal(task.items[0].checks.find(row => row.id === 'artifact.index-html').status, 'passed');
    delete report.execution.cases[0].task.parameters.md5Cache;
    const missing = newTask(plan, '0.1.0');
    applyReport(missing, plan, report);
    assert.equal(missing.items[0].checks.find(row => row.id === 'md5.native-parameter').status, 'unknown');
    assert.notEqual(missing.outcome, 'passed');
    for (const params of [{}, { useCurrentConfiguration: true, md5: false }, { md5: 'false' }]) {
        member.parameters = params;
        assert.equal((await plugin.preview(request)).canStart, false);
    }
    member.parameters = { useCurrentConfiguration: true };
    assert.equal((await plugin.preview(request)).canStart, true);
    member.caseRevision = 'different';
    assert.equal((await plugin.preview(request)).canStart, false);
    await plugin.shutdown();
});

test('a blocked start consumes its preview and remains readable after the plugin restarts', async t => {
    const { createPlugin } = await import('../plugin/index.mjs');
    const { definitionFor } = await import('../plugin/cases.mjs');
    const dir = await mkdtemp(join(tmpdir(), 'creator-workbench-archive-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const platform = { categoryId: 'native', platformId: 'web-desktop' };
    const definition = definitionFor({ platform, title: 'Web 桌面端', editableFields: [], steps: [] },
        { creatorVersion: '3.8.7', projectPath: dir });
    const context = { outputDirectory: dir };
    let acquisitions = 0;
    const plugin = createPlugin(context, { sessions: {
        async acquire() { acquisitions++; throw Object.assign(new Error('现有 Dashboard 未释放'), { outcome: 'blocked' }); },
        async release() {}, async shutdown() {},
    } });
    const preview = await plugin.preview({ requestId: 'blocked', title: '沿用当前配置', chainId: 'build',
        definitions: [definition], target: { version: '3.8.7', projectPath: dir, creatorPath: dir,
            launchMode: 'direct', platformIds: ['web-desktop'] }, collection: {
            id: 'set', title: '原配置', pluginId: 'creator-build', chainId: 'build', revision: '1', cases: [
                { instanceId: 'web', caseId: definition.id, caseRevision: definition.revision, parameters: { useCurrentConfiguration: true } },
            ],
        } });
    const task = await plugin.start(preview.id);
    await assert.rejects(plugin.start(preview.id), /预览/);
    await plugin.shutdown();
    const reopened = createPlugin(context);
    const [summary] = await reopened.list();
    assert.equal(acquisitions, 1);
    assert.equal(summary.outcome, 'blocked');
    assert.equal(summary.id, task.id);
    const archived = await reopened.detail(task.id);
    assert.equal(archived.record.request.definitions[0].revision, definition.revision);
    assert.equal(archived.task.items[0].reason, '现有 Dashboard 未释放');
    assert.deepEqual(archived.task.items[0].nativeTasks, []);
    await writeFile(join(dir, task.id, 'task.json'), JSON.stringify(task));
    assert.equal((await reopened.list())[0].outcome, 'blocked');
    await reopened.stop(task.id);
    await reopened.shutdown();
});
