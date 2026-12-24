'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { projectBuilderForm } = require('../executor/adapters/creator3/form-model');
const { schemaFormFields } = require('../executor/adapters/creator3/field-applicability');
const { bindFormPresentation } = require('../executor/core/configuration/form-observation');
const { fieldDefinitions, readFieldValue } = require('../executor/core/configuration/case-fields');
const { modelFields } = require('../executor/core/configuration/case-preparation');
const { readCaseFields, fieldDiagnostics, selectableFields } = require('../executor/core/configuration/live-case-observation');
const { builderDiagnostics } = require('../executor/core/evidence/builder-diagnostics');
const { bindCaseSteps } = require('../executor/core/planning/case-generation');
const { applyObservedCase } = require('../executor/core/configuration/apply-observed-case');

const identity = { creatorVersion: '3.8.4', os: 'darwin', projectPath: '/fixture', adapter: 'creator3',
    builderUiVersion: '1.1.69', builderWebVersion: '0.1.103' };

function shared(platform, provider, customize) {
    const context = { id: platform, owner: provider, template: provider, resourcePlatform: provider };
    const plugin = { pluginId: provider, optionsKey: 'packages.' + platform, builtin: true, views: [{}],
        required: ['appid', 'versionName'], properties: {
            appid: { type: 'string' }, versionName: { type: 'string' }, accessToken: { type: 'string' },
            autoBuildWithOtherPlatforms: { type: 'boolean' }, encryptKey: { type: 'string' },
        } };
    const schema = { common: { properties: { debug: { type: 'boolean' } } }, platformOptions: { plugins: [plugin] } };
    const fields = ['appid', 'versionName', 'accessToken', 'autoBuildWithOtherPlatforms', 'encryptKey'].map(key => ({
        id: 'package:' + provider + ':' + key, kind: key === 'appid' ? 'select' : 'text', label: key,
        binding: { pluginId: provider, builtin: true, key },
    }));
    customize?.({ fields, plugin, schema, context });
    return projectBuilderForm(schema, fields, platform, context);
}

for (const id of ['zhongxing', 'redmagic-game-space', 'nubiya', 'huya', 'gi-bytedance', 'gi-yalla']) {
    test(id + ' binds the provider view but reads, applies and restores only the target package', async () => {
        const gi = id.startsWith('gi-');
        const provider = gi ? 'gi-openpaas' : 'openpaas';
        const platform = { categoryId: gi ? 'gi' : 'game', platformId: id };
        const schema = shared(id, provider);
        const template = fieldDefinitions(identity, schema);
        const prefix = 'packages.' + id;
        const key = prefix + '.versionName', game = prefix + '.appid';
        assert.deepEqual(Object.keys(template), ['debug', game, key]);
        assert.equal(template[game].control, 'game');
        assert.equal(template[key].binding.pluginId, provider);
        const model = modelFields(template, identity, platform, { runtimeChoices: {
            ['packages.' + provider + '.appid']: { state: 'ready', choices: [{ value: '99', label: 'wrong' }] },
            [game]: { state: 'ready', choices: [{ value: '11', label: 'Game' }] },
        } });
        assert.deepEqual(model.get(game).field.choices.map(choice => choice.value), ['11']);
        assert.equal(model.has(key), false);
        const saved = { packages: { [id]: { versionName: 'v1' }, [provider]: { versionName: 'provider' }, sibling: { versionName: 'other' } } };
        let text = 'v1';
        const controlId = 'field-package:' + provider + ':versionName';
        const form = bindFormPresentation(schemaFormFields(schema, { fields: [] }), [
            { id: controlId, visible: true, editable: true, controlType: 'text', label: '版本名' },
        ]);
        const control = { filter() { return this; }, count: async () => 1, isVisible: async () => true,
            isEnabled: async () => true, inputValue: async () => text,
            fill: async value => { text = value; }, press: async () => { saved.packages[id].versionName = text; } };
        const frame = { locator(selector) { assert.ok(selector.includes(controlId)); return control; } };
        const live = await readCaseFields(frame, form, schema, identity, platform, { [key]: 'v2' });
        const bound = bindCaseSteps({ platform, intent: { steps: [{ purpose: key, target: 'v2' }] } }, live);
        assert.equal(bound.caseDefinition.operations[0].binding.controlId, controlId);
        let restore;
        await applyObservedCase({ identity, template, testCase: bound.caseDefinition, frame, ownsForm: async () => true,
            api: async (method, args) => {
                if (method !== 'saved-fields') return true;
                assert.deepEqual(args, [id, [key]]);
                return { [key]: readFieldValue(saved, key) };
            }, waitFor: async check => assert.equal(await check(), true), onRecovery: action => { restore = action; } });
        assert.equal(saved.packages[id].versionName, 'v2');
        assert.deepEqual(await restore(), { status: 'passed' });
        assert.deepEqual(Object.values(saved.packages).map(item => item.versionName), ['v1', 'provider', 'other']);
    });
}

test('ambiguous ownership, missing paths, forged controls and free text AppID cannot become game inputs', async () => {
    for (const change of [
        ({ plugin }) => { delete plugin.optionsKey; },
        ({ plugin }) => { plugin.optionsKey = 'packages.sibling'; },
        ({ plugin }) => { plugin.optionsKey = 'packages.openpaas'; },
        ({ plugin }) => { plugin.builtin = false; },
        ({ context }) => { context.owner = 'other'; },
        ({ context }) => { context.id = 'sibling'; },
        ({ fields }) => { fields[0].binding.optionsKey = 'packages.sibling'; },
        ({ fields }) => { fields[0].id = 'package:sibling:appid'; },
        ({ fields }) => { fields[0].kind = 'text'; },
        ({ fields }) => { fields.push({ ...fields[0] }); },
        ({ schema, plugin }) => { schema.platformOptions.plugins.push(structuredClone(plugin)); },
    ]) {
        const schema = shared('huya', 'openpaas', change);
        const template = fieldDefinitions(identity, schema);
        assert.ok(template.debug);
        assert.ok(!Object.keys(template).some(key => /appid|accessToken|encryptKey|autoBuildWithOtherPlatforms/.test(key)));
        const form = { status: 'read', fields: [] };
        const live = await readCaseFields({}, form, schema, identity, { platformId: 'huya' }, null);
        const issues = fieldDiagnostics(live, schema, form, selectableFields(live));
        const diagnostics = builderDiagnostics({ identity, platforms: [{ id: 'huya', status: 'read', fieldDiagnostics: issues }] });
        assert.ok(diagnostics.some(row => row.fieldId === 'packages.huya.appid'));
        assert.ok(diagnostics.filter(row => row.fieldId?.endsWith('.appid')).every(row => row.fieldId === 'packages.huya.appid'));
        assert.doesNotMatch(JSON.stringify(diagnostics), /登录|鉴权|网络|游戏候选未就绪|accessToken|encryptKey/);
    }
});


test('app and version ownership failures retain target field diagnostics even when the raw schema is optional', async () => {
    const schema = shared('gi-bytedance', 'gi-openpaas', ({ plugin, fields, context }) => {
        delete plugin.required;
        plugin.properties.appid.hidden = true;
        fields[0].hidden = false;
        fields[0].required = true;
        context.failed = true;
    });
    const platform = { platformId: 'gi-bytedance' };
    const form = { status: 'read', fields: [] };
    const live = await readCaseFields({}, form, schema, identity, platform, null);
    const diagnostics = builderDiagnostics({ identity, platforms: [{ id: platform.platformId, status: 'read',
        fieldDiagnostics: fieldDiagnostics(live, schema, form, selectableFields(live)) }] });
    assert.deepEqual(diagnostics.map(({ fieldId, code }) => [fieldId, code]), [
        ['packages.gi-bytedance.appid', 'FIELD_OWNER_QUERY_FAILED'],
        ['packages.gi-bytedance.versionName', 'FIELD_OWNER_QUERY_FAILED'],
    ]);
});

test('a missing saved original blocks the entire shared-field change before the first control write', async () => {
    const platform = { platformId: 'gi-yalla', categoryId: 'gi' };
    const schema = shared(platform.platformId, 'gi-openpaas', ({ plugin, fields }) => {
        plugin.properties.deviceOrientation = { type: 'string' };
        fields.push({ id: 'package:gi-openpaas:deviceOrientation', kind: 'text',
            binding: { pluginId: 'gi-openpaas', key: 'deviceOrientation', builtin: true } });
    });
    const template = fieldDefinitions(identity, schema);
    const orientation = 'packages.gi-yalla.deviceOrientation', version = 'packages.gi-yalla.versionName';
    const saved = { [orientation]: 'landscape' };
    const operations = Object.entries({ [orientation]: ['landscape', 'portrait'], [version]: ['v1', 'v2'] })
        .map(([key, [before, target]]) => ({ purpose: key, binding: template[key].binding, before, target }));
    await assert.rejects(applyObservedCase({ identity, template, testCase: { platform, operations, requirements: [] },
        frame: { locator: () => assert.fail('must not touch any control') }, ownsForm: async () => true,
        api: async method => method === 'saved-fields' ? saved : true,
        beginWrite: () => assert.fail('must not start a write'),
    }), error => {
        assert.equal(error.code, 'CASE_CONFIGURATION_BASELINE_UNVERIFIED');
        assert.deepEqual(error.configuration.operations.map(operation => operation.steps), [[], []]);
        assert.equal(error.configuration.fieldIssues[0].field, version);
        assert.equal(error.configurationRestoration, undefined);
        return true;
    });
    assert.deepEqual(saved, { [orientation]: 'landscape' });
});

test('a shared task parameter is checked against the verified provider profile for the same native task', async t => {
    const { mkdtempSync, realpathSync, rmSync, mkdirSync, writeFileSync } = require('node:fs');
    const { join } = require('node:path');
    const { tmpdir } = require('node:os');
    const { createBuildSession } = require('../executor/adapters/creator3/frozen-build');
    const project = realpathSync(mkdtempSync(join(tmpdir(), 'creator-shared-params-')));
    t.after(() => rmSync(project, { recursive: true, force: true }));
    const platform = { platformId: 'gi-yalla', categoryId: 'gi' }, provider = 'gi-openpaas';
    const key = 'packages.gi-yalla.versionName';
    const schema = shared(platform.platformId, provider);
    const { binding } = fieldDefinitions(identity, schema)[key];
    const settings = { platform: 'gi-yalla', buildMode: 'normal', buildPath: 'project://build', outputName: 'yalla',
        packages: { 'gi-yalla': { versionName: 'v2' } } };
    const build = createBuildSession(project, { preferences: { get: async () => settings } });
    const prepared = await build.prepare({ platform, operations: [{ binding, target: 'v2' }] }, [platform.platformId]);
    const folder = join(project, 'profiles/v2/packages');
    mkdirSync(folder, { recursive: true });
    const writeProfile = (owner, taskOptionsMap) => writeFileSync(join(folder, owner + '.json'), JSON.stringify({ builder: { taskOptionsMap } }));
    writeProfile(platform.platformId, { current: { versionName: 'wrong-target-profile' } });
    writeProfile(provider, { wrong: { versionName: 'previous-task' }, current: { versionName: 'v2' } });
    const native = { id: 'current', type: 'build', stage: 'build', state: 'success', options: { ...settings, packages: {} } };
    const receipt = () => build.receipt(native, { state: 'success' }, prepared);
    assert.deepEqual(receipt().parameters, { [key]: 'v2' });
    assert.equal(receipt().parametersMatch, true);
    native.options.packages = { 'gi-yalla': { versionName: 'different' } };
    assert.equal(receipt().parametersMatch, false);
    native.options.packages = {};
    writeProfile(provider, { current: { versionName: 'wrong' }, wrong: { versionName: 'v2' } });
    assert.equal(receipt().parametersMatch, false);
    writeProfile(provider, { wrong: { versionName: 'v2' } });
    assert.equal(receipt().parametersMatch, undefined);
    native.options.packages = settings.packages;
    assert.equal(receipt().parametersMatch, true);
    await assert.rejects(build.prepare({ platform, operations: [{ binding: { ...binding, optionsKey: 'packages.sibling' }, target: 'v2' }] },
        [platform.platformId]), /BUILD_PACKAGE_BINDING_UNVERIFIED/);
});
