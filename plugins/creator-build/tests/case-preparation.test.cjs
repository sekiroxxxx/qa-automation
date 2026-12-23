'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const { runInNewContext } = require('node:vm');
const runtimeChoices = require('../executor/core/configuration/runtime-choices');
const { waitForRuntimeChoices } = runtimeChoices;
const { collectObservation, preparePlatformForm } = require('../executor/core/execution/builder-ui');
const { preparationHold } = require('../executor/core/execution/dispatch-order');
const { projectBuilderForm } = require('../executor/adapters/creator3/form-model');
const { fieldDefinitions } = require('../executor/core/configuration/case-fields');
const { modelFields } = require('../executor/core/configuration/case-preparation');
const { gameKey, gameDiagnostic } = require('../executor/core/configuration/openpaas-game');

const gamePlatform = { platformId: 'openpaas', categoryId: 'game' };
const gameIdentity = { adapter: 'creator3', creatorVersion: '3.8.7' };
const gameChoices = [{ value: '812', label: '812 (Existing game)' }];

async function coldSudForm({ finishOnPoll, holdAction, submitOnPoll, withRenderedField, serviceError,
    platform = 'openpaas', provider = 'openpaas', owner = provider } = {}) {
    const { openBuilder } = await import('../executor/adapters/creator3/session.mjs');
    const options = { platform }, contextId = 'cold-sud';
    const view = { games: [] };
    const port = { locked: Boolean(holdAction), interaction: false, patching: false,
        schemaContext: contextId, schemaPlatform: options.platform, initialPackageValidationRequest: 1,
        openpaas: { options, context: contextId, view } };
    function finish() {
        panel.sharedOpenPaasLoading = false;
        port.initialPackageValidationRequest = undefined;
        view.games = gameChoices.map(({ value, label }) => ({ id: value, label }));
        view.error = serviceError;
    }
    const reads = [];
    const panel = { task: { options }, sharedSubmitting: Boolean(holdAction), isDBReady: true, sharedContextId: contextId,
        sharedOpenPaasLoading: true, configurationState: { optionsReady: true } };
    panel._sharedUi = { port, controller: {
        getSnapshot() {
            const lockedReason = panel.sharedOpenPaasLoading || panel.sharedSubmitting ? 'Builder form is locked' : undefined;
            return { contextId, platform: options.platform, lockedReason, fields: [
                { id: 'debug', kind: 'boolean' },
                { id: 'package:' + provider + ':appid', kind: 'select', readonly: panel.sharedOpenPaasLoading,
                    binding: { pluginId: provider, key: 'appid', builtin: true } },
            ] };
        },
    } };
    const nativeRequire = () => path.posix;
    nativeRequire.cache = { '/builder/host/index.js': { exports: { methods: { 'change-debug-mode'() {} } } } };
    const surface = { filter() { return this; }, first() { return this; }, async waitFor() {} };
    const root = { locator: () => surface, async evaluate(fn, args) {
        if (!args && String(fn).includes('getPackages'))
            return { modulePath: '/builder/builder-api/creator.js', creatorVersion: '3.8.7', builderUiVersion: 'fixture' };
        if (args.kind === 'schema') return { context: { id: platform, owner, template: provider, resourcePlatform: provider }, schema: {
            common: { properties: { ...(withRenderedField && { valueFromLegacyControl: { type: 'string' } }) } },
            platformOptions: { plugins: [{ pluginId: provider, optionsKey: 'packages.' + platform, builtin: true,
                views: [{}], properties: { appid: { type: 'string' } } }] },
        } };
        reads.push(args.mode);
        if (args.mode === 'choices') {
            if (finishOnPoll && reads.filter(mode => mode === 'choices').length === finishOnPoll) finish();
            if (submitOnPoll) panel.sharedSubmitting = true;
        }
        if (holdAction && reads.length === 2) {
            finish();
            port.locked = panel.sharedSubmitting = false;
        }
        return structuredClone(runInNewContext('(' + fn + ')(args)', { args, require: nativeRequire,
            window: { pluginManager: {}, __builderVm: panel } }));
    } };
    const window = { url: () => 'file:///creator/sub.html', mainFrame: () => root, setDefaultTimeout() {} };
    const editor = { url: () => 'file:///creator/main.html', evaluate: async () => ({ url: 'https://fixture.invalid', version: 'fixture' }) };
    const session = { version: '3.8.7', project: '/fixture', status: () => ({ state: 'connected' }),
        page: editor, browser: { contexts: () => [{ pages: () => [window] }] } };
    return { builder: (await openBuilder(session)).builder, reads };
}

test('the Creator startup lock caused by SUD loading uses field-scoped polling and publishes the existing games', async () => {
    const { builder, reads } = await coldSudForm({ finishOnPoll: 2 });
    const observation = await builder.getPlatformFormObservation('openpaas');
    assert.equal(observation.modelOnly, false);
    assert.deepEqual(observation.runtimeChoices[gameKey], { state: 'ready', choices: gameChoices });
    assert.deepEqual(reads, ['prepare', 'choices', 'choices']);
});

test('a rejected previous package context does not hide a loaded game list or confirm an application', async () => {
    const { builder } = await coldSudForm({ finishOnPoll: 1, serviceError: 'OpenPaaS API error: /api/game/package/context, code=3000' });
    const observation = await builder.getPlatformFormObservation('openpaas');
    assert.deepEqual(observation.runtimeChoices[gameKey], { state: 'ready', choices: gameChoices });
    assert.equal((await builder.gameState('openpaas')).applied, undefined);
});

test('OpenPaaS reports a safe service diagnosis and retains other fields without exposing provider details', async () => {
    const failures = [
        ['Missing OpenPaaS token in Editor user data', 'FIELD_CHOICES_CREDENTIAL_MISSING', /缺少 SUD 登录凭据/],
        ['HTTP 401', 'FIELD_CHOICES_AUTH_FAILED', /鉴权/],
        ['HTTP 403', 'FIELD_CHOICES_FORBIDDEN', /权限/],
        ['HTTP 503', 'FIELD_CHOICES_SERVICE_ERROR', /服务返回错误/],
        ['connect ETIMEDOUT', 'FIELD_CHOICES_NETWORK_ERROR', /连接游戏服务/],
        ['Unexpected response', 'FIELD_CHOICES_READ_FAILED', /未就绪/],
    ];
    for (const [message, code, title] of failures) {
        const { builder } = await coldSudForm({ finishOnPoll: 1, serviceError: message + ' token=fixture-secret' });
        const observation = await builder.getPlatformFormObservation('openpaas');
        assert.doesNotMatch(JSON.stringify(observation), /fixture-secret/);
        const result = await preparePlatformForm({}, {}, observation, { identity: gameIdentity },
            gamePlatform, async () => true, async () => true);
        const issue = result.fieldDiagnostics.find(field => field.key === gameKey);
        assert.equal(issue.reason, code);
        assert.match(gameDiagnostic(issue.reason), title);
        assert.deepEqual(result.editableFields.map(field => field.id), ['debug']);
    }
});

test('SUD candidate timeout delivers the readable model fields even while the rendered form remains locked', async t => {
    t.mock.method(runtimeChoices, 'waitForRuntimeChoices', (read, state, options) =>
        waitForRuntimeChoices(read, state, { ...options, timeoutMs: 10, intervalMs: 1 }));
    const { builder, reads } = await coldSudForm({ withRenderedField: true });
    const observation = await builder.getPlatformFormObservation('openpaas');
    assert.ok(reads.includes('choices'));
    assert.equal(observation.modelOnly, true);
    const adapter = { get root() { assert.fail('The locked renderer cannot verify additional controls'); } };
    const result = await preparePlatformForm(adapter, {}, observation, { identity: gameIdentity },
        gamePlatform, async () => true, async () => true);
    assert.deepEqual(result.editableFields.map(field => field.id), ['debug']);
    assert.equal(result.fieldDiagnostics.find(field => field.key === gameKey).reason, 'FIELD_CHOICES_LOADING_TIMEOUT');
    assert.equal(result.fieldDiagnostics.find(field => field.key === 'valueFromLegacyControl').reason, 'FIELD_PRESENTATION_UNVERIFIED');
});

test('a real submit lock still waits for the form instead of starting SUD field polling', async () => {
    const { builder, reads } = await coldSudForm({ holdAction: true });
    const observation = await builder.getPlatformFormObservation('openpaas');
    assert.deepEqual(reads, ['prepare', 'prepare']);
    assert.deepEqual(observation.runtimeChoices[gameKey], { state: 'ready', choices: gameChoices });
});

test('a submit lock acquired while polling candidates interrupts preparation', async () => {
    const { builder, reads } = await coldSudForm({ submitOnPoll: true });
    await assert.rejects(builder.getPlatformFormObservation('openpaas'), {
        message: 'BUILDER_FORM_STATE_UNSAFE', stopObservation: true,
    });
    assert.deepEqual(reads, ['prepare', 'choices']);
});

test('an unsafe form stops navigation and reaches the dispatch decision even with an unchanged queue', async () => {
    const { builder } = await coldSudForm({ submitOnPoll: true });
    let state = { route: 'home', category: 'game' };
    const adapter = {
        navigation: async () => state,
        platformId: entry => entry.id,
        openCategory: async () => { state = { route: 'home', category: 'game' }; },
        openForm: async card => { state = { route: 'form', category: card.category, title: card.label }; },
        isForm: (current, card) => current.title === card.label,
        restore: async () => assert.fail('A user action is in progress'),
        root: { evaluate: async () => {}, locator: () => ({
            filter() { return this; }, first() { return this; }, waitFor: async () => {},
            count: async () => 0, evaluateAll: async () => [{ label: 'SUD' }], allTextContents: async () => [],
        }) },
    };
    const catalog = { categories: [{ id: 'game' }], platforms: [{ id: 'openpaas', categoryId: 'game', title: 'SUD' }] };
    const report = await collectObservation({ catalog, identity: gameIdentity, platformIds: ['openpaas'], registered: ['openpaas'] },
        async method => method === 'form-observation' ? builder.getPlatformFormObservation('openpaas') : true, adapter);
    assert.equal(state.route, 'form');
    assert.equal(report.status, 'failed');
    assert.equal(report.holdReason, 'BUILDER_FORM_STATE_UNSAFE');
    assert.equal(report.restoration.reason, report.holdReason);
    assert.equal(preparationHold({ ...report, buildSubmitted: false, tasks: { idle: true, unchanged: true } }), report.holdReason);
});

test('only a loading candidate source is polled, and completion, timeout and cancellation remain distinct', async () => {
    const loading = { state: 'loading' };
    for (const state of ['ready', 'empty', 'failed', 'unconfirmed']) {
        let reads = 0;
        const final = { state };
        const read = async () => ++reads === 1 ? loading : final;
        assert.equal(await waitForRuntimeChoices(read, loading, { intervalMs: 1 }), final);
        assert.equal(reads, 2);
        assert.equal(await waitForRuntimeChoices(() => assert.fail('A finished source must not be polled'), final), final);
    }
    assert.deepEqual(await waitForRuntimeChoices(async () => loading, loading, { intervalMs: 1, timeoutMs: 5 }), { state: 'timeout' });
    const cancel = new AbortController();
    cancel.abort();
    await assert.rejects(waitForRuntimeChoices(() => assert.fail('Cancelled sources must not be read'), loading, {
        signal: cancel.signal,
    }), /RUN_STOP_REQUESTED/);
});

test('a custom renderer requires rendered evidence for both scalar and nested model fields', () => {
    const identity = { adapter: 'creator3', creatorVersion: '3.8.7' };
    const schema = projectBuilderForm({ common: { properties: {} }, platformOptions: { plugins: [
        { pluginId: 'fixture', optionsKey: 'packages.fixture', properties: {} },
    ] } }, [
        { id: 'debug', kind: 'boolean' },
        { id: 'view:fixture', kind: 'custom', view: { pluginId: 'fixture' } },
        { id: 'package:fixture:caption', kind: 'text', binding: { pluginId: 'fixture', key: 'caption' } },
        { id: 'package:fixture:orientation', kind: 'object', binding: { pluginId: 'fixture', key: 'orientation' },
            properties: { portrait: { kind: 'boolean' } } },
    ]);
    const template = fieldDefinitions(identity, schema);
    const covered = modelFields(template, identity, { platformId: 'fixture' });
    assert.deepEqual([...covered.keys()], ['debug']);
    assert.equal(template['packages.fixture.caption'].property.builderControlId, 'field-package:fixture:caption');
    assert.equal(template['packages.fixture.orientation.portrait'].property.builderControlId, 'field-package:fixture:orientation-portrait');
});

test('runtime game diagnostics preserve ordinary fields and only offer verified existing games', async () => {
    const identity = { adapter: 'creator3', creatorVersion: '3.8.7' };
    const platform = { platformId: 'openpaas', categoryId: 'game' };
    const schema = projectBuilderForm({ common: { properties: {} }, platformOptions: { plugins: [
        { pluginId: 'openpaas', optionsKey: 'packages.openpaas', builtin: true, views: [{}],
            properties: { appid: { type: 'string' } } },
    ] } }, [
        { id: 'debug', kind: 'boolean' },
        { id: 'sourceMaps', kind: 'select', choices: [{ value: 'off', label: 'Off' },
            { value: 'on', label: 'On', disabled: true }, { value: 'inline', label: 'Inline', missing: true }] },
    ]);
    const adapter = { get root() { assert.fail('Complete model fields must skip DOM observation'); } };
    const cases = [
        [{ state: 'ready', choices: [{ value: '812', label: '812 (Existing game)' }] }, undefined],
        [{ state: 'empty' }, 'FIELD_CHOICES_EMPTY'],
        [{ state: 'failed' }, 'FIELD_CHOICES_READ_FAILED'],
        [{ state: 'timeout' }, 'FIELD_CHOICES_LOADING_TIMEOUT'],
    ];
    for (const [source, reason] of cases) {
        const result = await preparePlatformForm(adapter, {}, { schema, hasModel: true, runtimeChoices: { [gameKey]: source } },
            { identity }, platform, async () => true, async () => true);
        assert.ok(result.editableFields.some(field => field.id === 'debug'));
        assert.deepEqual(result.editableFields.find(field => field.id === 'sourceMaps').choices, [{ value: 'off', label: 'Off' }]);
        if (reason) {
            assert.equal(result.fieldDiagnostics.find(field => field.key === gameKey).reason, reason);
            assert.equal(result.editableFields.some(field => field.key === gameKey), false);
        } else {
            assert.deepEqual(result.editableFields.find(field => field.key === gameKey).choices, source.choices);
        }
    }
});

test('a shared game selector receives choices only for the current platform and verified owner', async () => {
    for (const [platform, provider] of [['zhongxing', 'openpaas'], ['gi-bytedance', 'gi-openpaas']]) {
        const key = 'packages.' + platform + '.appid';
        for (const owner of [provider, 'other']) {
            const { builder } = await coldSudForm({ platform, provider, owner, finishOnPoll: 1 });
            const observed = await builder.getPlatformFormObservation(platform);
            const prepared = await preparePlatformForm({}, {}, observed, { identity: gameIdentity },
                { platformId: platform }, async () => true, async () => true);
            if (owner === provider) {
                assert.deepEqual(observed.runtimeChoices, { [key]: { state: 'ready', choices: gameChoices } });
                assert.deepEqual(prepared.editableFields.map(item => item.key), ['debug', key]);
            } else {
                assert.equal(observed.runtimeChoices, undefined);
                assert.deepEqual(prepared.editableFields.map(item => item.key), ['debug']);
            }
        }
    }
});
