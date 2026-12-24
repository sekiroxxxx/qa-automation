'use strict';

const assert = require('node:assert/strict');
const { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { agcConfigControl, agcConfigField, prepareAgcMaterial } = require('../executor/core/configuration/agc-material');
const { fieldDefinitions } = require('../executor/core/configuration/case-fields');
const { projectBuilderForm } = require('../executor/adapters/creator3/form-model');
const { observeBuilder } = require('../executor/core/execution/builder-observation');
const { buildPlan } = require('../executor/core/execution/builder-ui');
const { prepareBuildIntent } = require('../executor/core/planning/prepare-plan');

function waitFor(predicate) {
    return predicate().then(result => assert.equal(result, true));
}

test('AGC import rebinds the explicit Android package; later invalidation must not echo the saved value', async t => {
    const { freezePlan } = require('../executor/core/planning/frozen-plan');
    const { contentDigest } = require('../executor/core/content-digest');
    const projectPath = await realpath(await mkdtemp(join(tmpdir(), 'creator-package-reread-')));
    t.after(() => rm(projectPath, { recursive: true, force: true }));
    const sourcePath = join(projectPath, 'material.json'), destination = join(projectPath, 'settings/agconnect-services.json');
    await mkdir(join(projectPath, 'settings'));
    await writeFile(sourcePath, '{}');
    const key = 'packages.android.packageName', id = 'field-package:android:packageName', target = 'com.example.explicit';
    const platform = { categoryId: 'native', platformId: 'huawei-agc' };
    const identity = { adapter: 'creator3', creatorVersion: '3.8.8', os: process.platform, builderUiVersion: 'test',
        builderWebVersion: 'test', projectPath };
    const plan = freezePlan({ identity, mode: 'build', scope: [platform], cases: [{
        id: 'agc', platform, intent: { steps: [{ purpose: key, target }], agcMaterial: { sourcePath } },
        operations: [], requirements: [], retained: [], source: { hostDigest: contentDigest(identity) },
    }], diagnostics: [] });
    const schema = { common: { properties: {} }, platformOptions: { plugins: [
        { pluginId: 'android', optionsKey: 'packages.android', builtin: true, views: [{}], properties: { packageName: { type: 'string' } } },
        { pluginId: 'huawei-agc', optionsKey: 'packages.huawei-agc', builtin: true, views: [{}], properties: { serviceConfigPath: { type: 'string' } } },
    ] } };
    const fields = [{ key, id }, { key: agcConfigField, id: agcConfigControl }].map(field =>
        ({ ...field, visible: true, editable: true, controlType: 'text' }));
    let imported = false, rendered = target, saved = target;
    const edits = [];
    const root = { childFrames: () => [], locator(selector) {
        const material = selector.includes(agcConfigControl);
        return { filter() { return this; }, count: async () => 1, evaluateAll: async () => ({ fields }),
            isVisible: async () => true, isEditable: async () => true, isEnabled: async () => true,
            inputValue: async () => rendered, async fill(value) {
                if (!material) { edits.push(value); rendered = value; }
            }, async press() {
                if (material) {
                    await copyFile(sourcePath, destination);
                    imported = true;
                    rendered = 'com.example.frommaterial';
                }
                saved = rendered;
            } };
    } };
    const adapter = { root, navigation: async () => ({ route: 'form', category: 'native', title: 'AGC', rebuild: false }),
        platformId: entry => entry.id, isForm: state => state.route === 'form', bindForm: () => ({ status: 'read', fields }),
        buildControl: () => ({ filter() { return this; }, count: async () => 1, isVisible: async () => true,
            isEnabled: async () => false, click: async () => assert.fail('Unexpected submission') }) };
    const page = { frames: () => [{ evaluate: async () => {
        rendered = '';
        return { invalid: [{ controlId: id, label: '应用 ID 名称', messages: ['不能为空'] }] };
    } }] };
    const result = await buildPlan(page, { configuration: { approval: { identity, digest: plan.digest }, plan, runId: 'package' },
        identity, registered: [platform.platformId], catalog: { platforms: [{ id: platform.platformId,
            categoryId: platform.categoryId, title: 'AGC' }] } }, async method => {
        if (method === 'task-state') return { taskIds: [], idle: true };
        if (method === 'schema') return schema;
        if (method === 'guard' || method === 'resolve-build') return true;
        if (method === 'agc-config-state') return { valid: imported, path: destination };
        if (method === 'saved-fields') return { [key]: saved };
        assert.fail('Unexpected action ' + method);
    }, adapter);
    const [row] = result.execution.cases;
    assert.match(row.reason, /不能为空/);
    assert.equal(row.submission.status, 'not-submitted');
    assert.deepEqual(edits, [target]);
    assert.equal(row.configuration.saved[key], target);
    assert.equal(row.configuration.fieldIssues.find(issue => issue.stage === 'validation').actual, '');
});

test('optional AGC material leaves the existing configuration and native validation in control', async () => {
    const input = {
        projectPath: '/fixture/project',
        importConfig: () => assert.fail('Unexpected import'),
        waitFor,
    };
    assert.deepEqual(await prepareAgcMaterial({
        ...input, material: { sourcePath: '/supplied.json' }, state: async () => ({ valid: true }),
    }), { status: 'existing' });
    assert.equal((await prepareAgcMaterial({
        ...input, state: async () => assert.fail('A run without material should reach Builder without a material precheck'),
    })).status, 'skipped');
    assert.equal((await prepareAgcMaterial({
        ...input, material: { sourcePath: 'relative.json' }, state: async () => ({ valid: false }),
    })).status, 'skipped');
});

test('AGC imports the supplied file through Builder and confirms the destination, with explicit replacement', async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'creator-agc-material-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const projectPath = join(root, 'project'), sourcePath = join(root, 'source.json');
    const target = join(projectPath, 'settings', 'agconnect-services.json');
    await mkdir(join(projectPath, 'settings'), { recursive: true });
    await writeFile(sourcePath, '{"fixture":true}');
    let imported = 0;
    const input = {
        projectPath, material: { sourcePath },
        state: async () => imported ? { valid: true, path: target } : { valid: false },
        async importConfig(path, started) {
            assert.equal(path, sourcePath);
            started();
            await copyFile(path, target);
            imported++;
        },
        waitFor,
    };
    let pending;
    await assert.rejects(prepareAgcMaterial({
        ...input, platformId: 'registered-fixture',
        beginWrite(write) { pending = write; return () => { pending = undefined; }; },
        async importConfig(_, start) {
            start();
            assert.equal(pending.platformId, 'registered-fixture');
            throw Object.assign(new Error('control refused input'), { inputRefused: true, stopObservation: true });
        },
    }), { inputRefused: true });
    assert.equal(pending, undefined);
    assert.equal(imported, 0);
    assert.deepEqual(await prepareAgcMaterial(input), { status: 'imported' });
    assert.equal(await readFile(target, 'utf8'), '{"fixture":true}');
    await writeFile(target, '{"existing":true}');
    imported = 0;
    await assert.rejects(prepareAgcMaterial(input), { code: 'AGC_REPLACEMENT_REQUIRED' });
    assert.equal(imported, 0);
    assert.equal(await readFile(target, 'utf8'), '{"existing":true}');
    assert.deepEqual(await prepareAgcMaterial({
        ...input, material: { sourcePath, replaceExisting: true },
    }), { status: 'imported' });
    assert.equal(await readFile(target, 'utf8'), '{"fixture":true}');

    imported = 0;
    await assert.rejects(prepareAgcMaterial({
        ...input, material: { sourcePath, replaceExisting: true },
        async importConfig(_path, started) { started(); await writeFile(target, '{"wrong":true}'); imported++; },
    }), { code: 'AGC_IMPORT_UNCONFIRMED', stopObservation: true });
});

test('AGC material stays in the target while ordinary platform fields remain available', async () => {
    const { createCaseExecution } = await import('../executor/index.mjs');
    const { describe, definitionFor, preparePreview } = await import('../plugin/cases.mjs');
    const identity = { adapter: 'creator3', creatorVersion: '3.8.7' };
    const schema = { common: { properties: {} }, platformOptions: { plugins: [{
        pluginId: 'huawei-agc', optionsKey: 'packages.huawei-agc', builtin: true, views: [{}],
        properties: { serviceConfigPath: { type: 'string' }, enabled: { type: 'boolean' } },
    }] } };
    const fields = fieldDefinitions(identity, schema);
    assert.equal(fields[agcConfigField], undefined);
    assert.equal(fields['packages.huawei-agc.enabled'].control, 'toggle');
    assert.equal(describe('0.1.0').chains[0].targetSchema.properties.agcServiceConfigPath.format, 'file');

    const platform = { categoryId: 'native', platformId: 'huawei-agc' };
    const web = { categoryId: 'native', platformId: 'web-desktop' };
    const definition = definitionFor({ platform, title: 'AGC', steps: [],
        editableFields: [{ id: 'packages.huawei-agc.enabled', label: '选项', control: 'toggle', scope: 'platform' }] }, identity);
    const webDefinition = definitionFor({ platform: web, title: 'Web', steps: [],
        editableFields: [{ id: 'debug', label: '调试', control: 'toggle', scope: 'common' }] }, identity);
    const request = { requestId: 'agc', chainId: 'build', title: 'AGC', definitions: [definition, webDefinition],
        collection: { pluginId: 'creator-build', chainId: 'build', cases: [{
            instanceId: 'web', caseId: webDefinition.id, caseRevision: webDefinition.revision, parameters: { debug: true },
        }, { instanceId: 'agc', caseId: definition.id, caseRevision: definition.revision,
            parameters: { 'packages.huawei-agc.enabled': true } }] } };
    const target = { platformIds: ['web-desktop', 'huawei-agc'], agcServiceConfigPath: '/agc.json', replaceAgcServiceConfig: true };
    const preview = preparePreview(request, { ...target, agcServiceConfigPath: 'relative.json' }).preview;
    assert.equal(preview.canStart, true);
    assert.equal(preview.items[0].reason, undefined);
    assert.match(preview.items[1].reason, /AGC 材料需要完整/);
    const legacyDefinition = definitionFor({ platform, title: 'AGC 原用例', steps: [],
        editableFields: [{ id: agcConfigField, label: 'AGC 原文件', control: 'text', scope: 'platform' }] }, identity);
    const legacy = preparePreview({ ...request, definitions: [webDefinition, legacyDefinition],
        collection: { ...request.collection, cases: [request.collection.cases[0], {
            instanceId: 'agc', caseId: legacyDefinition.id, caseRevision: legacyDefinition.revision,
            parameters: { [agcConfigField]: '/explicit-agc.json' },
        }] } }, target).preview;
    assert.equal(legacy.canStart, false);
    assert.deepEqual(legacy.items.map(item => item.status), ['ready', 'blocked']);
    assert.doesNotThrow(() => createCaseExecution({ cases: [{
        platform, steps: [{ purpose: agcConfigField, target: 'project://settings/agconnect-services.json' }],
    }] }));
    assert.doesNotThrow(() => createCaseExecution({ cases: [{
        platform: { categoryId: 'native', platformId: 'web-desktop' }, steps: [], useCurrentConfiguration: true,
    }] }, { expectedTarget: { ...target, agcServiceConfigPath: 'not-an-agc-run.json' } }));
});

test('AGC preflight happens before material handling and an unprovided file reaches the native build gate', async () => {
    const platform = { categoryId: 'native', platformId: 'huawei-agc' };
    const identity = { adapter: 'creator3', creatorVersion: '3.8.7', os: 'darwin',
        builderUiVersion: 'test', builderWebVersion: 'test', projectPath: '/fixture' };
    const { freezePlan } = require('../executor/core/planning/frozen-plan');
    const { contentDigest } = require('../executor/core/content-digest');
    const schema = { common: { properties: {} }, platformOptions: { plugins: [{
        pluginId: 'huawei-agc', optionsKey: 'packages.huawei-agc', builtin: true, views: [{}],
        properties: { serviceConfigPath: { type: 'string' } },
    }] } };
    const form = { filter() { return this; }, count: async () => 1 };
    const root = { childFrames: () => [], locator: selector => selector.includes('input[id]') ? ({
        evaluateAll: async () => ({ fields: [{ id: agcConfigControl, key: agcConfigField, visible: true, editable: true, controlType: 'text' }] }),
    }) : form };
    const adapter = { root, navigation: async () => ({ route: 'form', category: 'native', title: 'AGC', rebuild: false }),
        platformId: entry => entry.id, isForm: (state, card) => state.route === 'form' && state.title === card.label,
        bindForm: (_root, _card, _schema, fields) => ({ status: 'read', fields }),
        buildControl: () => ({ ...form, isVisible: async () => true, isEnabled: async () => false,
            click: async () => assert.fail('Native submission must not be triggered') }) };
    const page = { frames: () => [{ evaluate: async () => ({ invalid: [
        { label: 'AGC 服务配置文件', messages: ['Builder 要求配置文件'] },
    ] }) }] };
    for (const material of [undefined, { sourcePath: '/fixture/agc.json' }]) {
        const plan = freezePlan({ identity, mode: 'build', scope: [platform], cases: [{
            id: 'agc', platform, intent: { steps: [], ...(material && { agcMaterial: material }) },
            operations: [], requirements: [], retained: [], source: { hostDigest: contentDigest(identity) },
        }], diagnostics: [] });
        const methods = [];
        const api = async method => {
            methods.push(method);
            if (method === 'task-state') return { taskIds: [], idle: true };
            if (method === 'schema') return schema;
            if (method === 'resolve-build' && material) throw new Error('预检拒绝目标输出位置');
            if (method === 'guard' || method === 'resolve-build') return true;
            assert.fail('Unexpected action ' + method);
        };
        const result = await buildPlan(page, { configuration: { approval: { identity, digest: plan.digest }, plan, runId: 'agc-test' },
            identity, registered: [platform.platformId], catalog: { platforms: [{ id: platform.platformId,
                categoryId: platform.categoryId, title: 'AGC' }] } }, api, adapter);
        const [row] = result.execution.cases;
        assert.equal(row.submission.status, 'not-submitted');
        assert.match(row.reason, material ? /预检拒绝/ : /Builder 要求配置文件/);
        assert.equal(methods.includes('agc-config-state'), false);
        if (!material) assert.equal(row.agcMaterial.status, 'skipped');
    }
});

test('a newly registered platform generates fields from the Builder model and reuses the material entry with zero submissions', async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'creator-platform-material-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const projectPath = join(root, 'project');
    const sourcePath = join(root, 'approved.json');
    const destination = join(projectPath, 'settings', 'agconnect-services.json');
    await mkdir(join(projectPath, 'settings'), { recursive: true });
    await writeFile(sourcePath, '{"fixture":true}');

    const platform = { id: 'registered-fixture', categoryId: 'native', title: 'Registered fixture', nativeEntry: true };
    const other = { ...platform, id: 'unrelated-fixture', title: 'Unrelated fixture' };
    const platforms = [other, platform];
    const agcPlugin = {
        pluginId: 'huawei-agc', optionsKey: 'packages.huawei-agc', builtin: true, views: [{}],
        properties: { serviceConfigPath: { type: 'string' } },
    };
    const settingsPackage = 'fixture-settings';
    const modelField = (key, kind, extra) => ({ id: 'package:' + settingsPackage + ':' + key, kind, hidden: false,
        binding: { pluginId: settingsPackage, key }, ...extra });
    const schemaFor = id => projectBuilderForm({
        common: { properties: {} },
        platformOptions: { plugins: [{
            pluginId: settingsPackage, optionsKey: 'packages.' + settingsPackage,
            properties: { enabled: { type: 'boolean', hidden: true }, caption: { type: 'string' },
                quality: { type: 'number' }, orientation: { type: 'object' } },
        }, ...(id === platform.id ? [agcPlugin] : [])] },
    }, [
        modelField('enabled', 'boolean'), modelField('caption', 'text'),
        modelField('quality', 'select', { choices: [{ value: 1, label: 'Normal' }, { value: 2, label: 'High' }] }),
        modelField('orientation', 'object', { properties: { portrait: { kind: 'boolean' },
            landscape: { kind: 'boolean', readonly: true } } }),
    ]);
    const field = (id, controlType, label) => ({ id, controlType, label, visible: true, editable: true });
    const controls = [
        field('field-package:fixture-settings:enabled', 'checkbox', 'Enable option'),
        field('field-package:fixture-settings:caption', 'text', 'Caption'),
        field('field-package:fixture-settings:quality', 'button', 'Quality'),
        field('field-package:fixture-settings:orientation-portrait', 'checkbox', 'Portrait'),
        { ...field('field-package:fixture-settings:orientation-landscape', 'checkbox', 'Landscape'), editable: false },
        field('custom-import', 'button', 'Special import'),
    ];
    let active, menuOpen = false, pendingPath, imported = false;
    const opened = [], stateReads = [], preflights = [], formReads = [];
    const rootFrame = {
        childFrames: () => [],
        evaluate: async () => undefined,
        getByRole: () => ({ filter() { return this; }, count: async () => 0 }),
        locator(selector) {
            const menu = selector === '[id="quality-menu"]';
            const fieldId = /^\[id="([^"]+)"\]$/.exec(selector)?.[1];
            return {
                filter() { return this; },
                first() { return this; },
                waitFor: async () => undefined,
                async count() {
                    if (menu) return Number(menuOpen);
                    if (selector === '.builder-form-page,.configuration-build-buttons' || selector.startsWith('.builder-application-back'))
                        return Number(Boolean(active));
                    if (selector.startsWith('.platform-card,')) return Number(!active);
                    if (selector.startsWith('.configuration-build-buttons')) return 1;
                    return Number(Boolean(fieldId));
                },
                allTextContents: async () => [],
                getAttribute: async name => menu ? 'listbox'
                    : ({ id: fieldId, 'aria-expanded': String(menuOpen), 'aria-controls': 'quality-menu' })[name],
                innerText: async () => fieldId ? 'Normal' : active.title,
                isVisible: async () => menu ? menuOpen : true,
                isEnabled: async () => !selector.startsWith('.configuration-build-buttons'),
                isChecked: async () => false,
                inputValue: async () => 'From Builder',
                isEditable: async () => active === platform,
                getByRole: () => ({ evaluateAll: async () => [
                    { label: 'Normal', enabled: true }, { label: 'High', enabled: true },
                ] }),
                async evaluateAll() {
                    if (selector === '.platform-card') return [];
                    formReads.push(selector);
                    if (!selector.includes('input[id]')) {
                        return { fields: controls.filter(control => selector.includes('[id=' + JSON.stringify(control.id) + ']')) };
                    }
                    return { fields: active === platform ? [...controls, field(agcConfigControl, 'text', 'Service material')] : controls };
                },
                async click() {
                    if (selector === '.builder-application-back') { active = undefined; return; }
                    assert.equal(fieldId, controls[2].id, 'only the choices menu can be clicked');
                    menuOpen = !menuOpen;
                },
                async fill(path) {
                    assert.equal(fieldId, agcConfigControl);
                    assert.equal(active, platform);
                    assert.equal(path, sourcePath);
                    pendingPath = path;
                },
                async press(key) {
                    assert.equal(key, 'Tab');
                    await copyFile(pendingPath, destination);
                    imported = true;
                },
            };
        },
    };
    const session = {
        host: { version: '3.8.7', os: process.platform, builderUiVersion: 'test', builderWebVersion: 'test', projectPath },
        builder: {
            getSupportedPlatforms: async () => platforms.map(row => row.id),
            getPlatformBuildSchema: async id => schemaFor(id),
            getPlatformFormObservation: async id => ({ schema: schemaFor(id), hasModel: true }),
            async readAgcConfig(id) {
                stateReads.push(id);
                return imported ? { valid: true, path: destination } : { valid: false };
            },
        },
        view: { root: rootFrame, page: { frames: () => [{ evaluate: async () => ({
            invalid: [{ label: 'Builder native gate', messages: ['Fixture rejects submission'] }],
        }) }] } },
        readCatalog: async () => ({ catalog: { platforms, categories: [{ id: platform.categoryId }] } }),
        readCategory: async () => platform.categoryId,
        openCategory: async () => { active = undefined; },
        async openPlatform(id) {
            active = platforms.find(row => row.id === id);
            opened.push(id);
        },
        readQueue: async () => ({ tasks: [], free: true }),
        readNative: async () => ({ count: 0, records: {}, taskRecords: {} }),
    };
    const preparation = await observeBuilder({ ...session, platformIds: [platform.id] });
    assert.equal(preparation.status, 'passed', preparation.error || preparation.platforms?.[0]?.reason);
    assert.deepEqual(opened, [platform.id]);
    assert.equal(preparation.buildSubmitted, false);
    assert.equal(preparation.tasks.unchanged, true);
    const [prepared] = preparation.platforms;
    assert.equal(prepared.form.source, 'builder-form-model');
    assert.deepEqual(formReads, []);
    assert.deepEqual(prepared.editableFields.map(({ key, control }) => [key, control]), [
        ['packages.fixture-settings.enabled', 'toggle'],
        ['packages.fixture-settings.caption', 'text'],
        ['packages.fixture-settings.quality', 'menu'],
        ['packages.fixture-settings.orientation.portrait', 'toggle'],
    ]);
    assert.deepEqual(prepared.editableFields[2].choices, [{ value: 1, label: 'Normal' }, { value: 2, label: 'High' }]);
    assert.ok(prepared.fieldDiagnostics.some(row => row.key === 'packages.fixture-settings.orientation.landscape'
        && row.reason === 'FIELD_NOT_EDITABLE'));
    assert.deepEqual(stateReads, []);

    const orientation = 'packages.fixture-settings.orientation.';
    const checked = await observeBuilder({ ...session, platformIds: [platform.id, other.id], formChecks: [
        { id: 'orientation-toggles', required: true, controlKeys: [orientation + 'portrait', orientation + 'reverse'],
            appliesTo: ({ identity, platform: current }) => identity.projectPath === projectPath && current.platformId === platform.id,
            verify: ({ form }) => ['portrait', 'reverse'].some(key =>
                !form.fields.some(field => field.key === orientation + key && field.visible)) ? 'Fixture toggle missing' : undefined },
        { id: 'portrait', appliesTo: ({ platform: current }) => current.platformId === platform.id,
            controlKeys: [orientation + 'portrait'], verify: ({ form }) =>
                form.fields.some(field => field.key === orientation + 'portrait' && field.visible) ? undefined : 'Portrait missing' },
        { id: 'advisory', appliesTo: ({ platform: current }) => current.platformId === other.id, verify: () => 'Advisory only' },
    ] });
    assert.equal(checked.status, 'partial');
    assert.equal(checked.platforms[0].reason, 'Fixture toggle missing');
    assert.equal(checked.platforms[0].editableFields.length, 0);
    assert.deepEqual(checked.platforms[0].formChecks[1], { id: 'portrait', required: false, status: 'passed' });
    assert.equal(checked.platforms[1].status, 'read');
    assert.deepEqual(checked.platforms[1].formChecks, [{ id: 'advisory', required: false, status: 'failed', reason: 'Advisory only' }]);
    assert.equal(checked.tasks.unchanged, true);
    assert.deepEqual(formReads, ['.builder-form-page,[id="field-package:fixture-settings:orientation-portrait"]']);

    const execution = await observeBuilder({ ...session, run: { id: 'registered-fixture' },
        selections: platforms.map(({ id, categoryId }) => ({
            platform: { platformId: id, categoryId }, steps: [], agcMaterial: { sourcePath },
        })), build: {
            async preflight(caseDefinition) { preflights.push(caseDefinition.platform.platformId); },
            prepare: () => assert.fail('The native gate must prevent submission'),
        },
    });
    assert.deepEqual(preflights, [other.id, platform.id], execution.error);
    assert.deepEqual(stateReads, [platform.id, platform.id]);
    assert.equal(await readFile(destination, 'utf8'), '{"fixture":true}');
    assert.equal(execution.buildSubmitted, false);
    assert.deepEqual(execution.tasks.newNativeIds, []);
    const [unrelated, reused] = execution.execution.cases;
    assert.equal(unrelated.agcMaterial, undefined);
    assert.deepEqual(reused.agcMaterial, { status: 'imported' });
    for (const row of [unrelated, reused]) {
        assert.equal(row.outcome, 'blocked');
        assert.equal(row.submission.status, 'not-submitted');
        assert.match(row.reason, /Fixture rejects submission/);
    }
});
