import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mock, test } from 'node:test';

const require = createRequire(import.meta.url);
const observation = require('../executor/core/execution/builder-observation.js');
let observe;
mock.method(observation, 'observeBuilder', input => observe(input));
mock.module(new URL('../executor/adapters/creator3/session.mjs', import.meta.url), {
    exports: {
        openBuilder: async (session, { onPanelOpen }) => {
            if (session.openPanel) {
                await onPanelOpen();
                session.openPanel();
            }
            return {};
        },
        readCreator3QueueWhenReady: async () => assert.fail('No live queue is needed for the mocked observation'),
    },
});
test('preparation preserves platform order and available choices without a default step', async () => {
    const desktop = { id: 'web-desktop', categoryId: 'native', cardLabel: 'Web 桌面端', status: 'read',
        editableFields: [{ id: 'name', key: 'name', control: 'text', constraints: {} }] };
    const mobile = { id: 'web-mobile', categoryId: 'native', cardLabel: 'Web 手机端', status: 'read',
        editableFields: [{ id: 'debug', key: 'debug', control: 'toggle' }] };
    const missing = { id: 'missing', status: 'unavailable', reason: 'no-registered-navigable-card' };
    const platformIds = [desktop.id, mobile.id, missing.id];
    const requested = [];
    observe = async input => {
        requested.push(input.platformIds);
        assert.equal(input.selections, undefined);
        return {
            status: 'partial', buildSubmitted: false, tasks: { unchanged: true, idle: true },
            restoration: { status: 'passed' },
            identity: { creatorVersion: '3.8.7', builderUiVersion: '1.1.56', builderWebVersion: '0.1.76' },
            platforms: [desktop, mobile, missing],
        };
    };
    const { prepareCases } = await import('../executor/index.mjs');
    const session = { version: '3.8.7', status: () => ({ state: 'connected', actualVersion: '3.8.7' }) };
    const report = await prepareCases(session, { platformIds });
    assert.equal(report.status, 'partial');
    assert.equal(report.buildSubmitted, false);
    assert.deepEqual(report.platforms.map(row => row.id), platformIds);
    assert.deepEqual(report.cases.map(row => row.platform.platformId), [desktop.id, mobile.id]);
    assert.deepEqual(report.cases[0].steps, [{ purpose: 'name', target: 'selftest_web_desktop' }]);
    assert.deepEqual(report.cases[1].steps, []);
    assert.deepEqual(report.cases[1].editableFields, mobile.editableFields);
    assert.equal(report.identity.builderWebVersion, '0.1.76');
    assert.equal(report.cases[0].catalogIdentity, undefined);
    const all = await prepareCases(session);
    assert.deepEqual(requested, [platformIds, []]);
    assert.deepEqual(all.cases, report.cases);
});

test('Creator 3 preparation uses positive Builder evidence at opening and navigation without relaxing formal execution', async () => {
    const { prepareCases, prepareVersionBuild, createCaseExecution } = await import('../executor/index.mjs');
    const evidence = { automationOwned: true, humanEditing: false, loginPending: false, safeToClose: false, reasons: [] };
    const events = [];
    let window = evidence;
    const target = { version: '3.8.4', projectPath: '/fixture/project' };
    const platform = { categoryId: 'native', platformId: 'web-desktop' };
    const session = { version: target.version, project: target.projectPath,
        status: () => ({ state: 'connected', actualVersion: target.version, projectPath: target.projectPath }),
        inspectWindow() { events.push('inspect'); return window; }, openPanel() { events.push('open'); } };
    const read = () => prepareCases(session, { platformId: platform.platformId });
    const execute = createCaseExecution({ cases: [{ platform, steps: [], useCurrentConfiguration: true }] });
    observe = async ({ guardInteraction }) => {
        for (const action of ['navigate', 'preference-check', 'restore']) {
            await guardInteraction();
            events.push(action);
        }
        return { status: 'passed', buildSubmitted: false, tasks: { unchanged: true }, restoration: { status: 'passed' }, platforms: [] };
    };
    assert.equal((await read()).status, 'passed');
    assert.deepEqual(events, ['inspect', 'open', 'inspect', 'inspect', 'navigate', 'inspect', 'preference-check', 'inspect', 'restore']);
    events.length = 0;
    window = { ...evidence, humanEditing: true };
    await assert.rejects(execute(session), /无法确认原窗口/);
    const automatic = await prepareVersionBuild(session, { targetItemId: 'v1', expectedTarget: target });
    assert.match(automatic.discovery.reason, /无法确认原窗口/);
    assert.deepEqual(events, ['inspect', 'inspect']);

    window = evidence;
    // Permission is rechecked immediately before each action, including after
    // an earlier successful interaction in this same preparation.
    events.length = 0;
    observe = async ({ guardInteraction }) => {
        await guardInteraction();
        events.push('navigate');
        window = { ...evidence, humanEditing: true };
        await guardInteraction();
        assert.fail('Late human input must prevent the next action');
    };
    await assert.rejects(read(), /无法确认原窗口/);
    assert.deepEqual(events, ['inspect', 'open', 'inspect', 'inspect', 'navigate', 'inspect']);
});

test('Builder evidence does not override missing ownership, risk, unreadable inspection or Creator 2', async () => {
    const { assertInteractive } = await import('../executor/lifecycle.mjs');
    const evidence = { automationOwned: true, humanEditing: false, loginPending: false, safeToClose: false, reasons: [] };
    const session = { version: '3.7.2', inspectWindow: () => evidence };
    await assertInteractive(session);
    await assertInteractive({ ...session, version: '2.4.15' });
    for (const patch of [{ humanEditing: undefined }, { automationOwned: false }, { humanEditing: true }, { loginPending: true },
        ...['frame-unreadable', 'modified', 'input-observed', 'modal-visible', 'frame-changed', 'document-loading'].map(reason => ({ reasons: [reason] })),
        { reasons: ['observation-missing', 'modified'] }]) {
        await assert.rejects(assertInteractive({ ...session, inspectWindow: () => ({ ...evidence, ...patch }) }), /无法确认原窗口/);
    }
    await assert.rejects(assertInteractive({ ...session, version: '2.4.15', inspectWindow: () => ({ ...evidence, loginPending: true }) }), /无法确认原窗口/);
    await assert.rejects(assertInteractive({ ...session, inspectWindow() { throw new Error('read failed'); } }), /无法确认原窗口/);
});

test('execution validates the target, prepared scope and empty draft before opening Creator', async () => {
    const { createCaseExecution } = await import('../executor/index.mjs');
    const target = { version: '3.8.7', projectPath: '/fixture/project' };
    const desktop = { platform: { categoryId: 'native', platformId: 'web-desktop' },
        steps: [{ purpose: 'name', target: 'qa_fixture' }] };
    const mobile = { ...desktop, platform: { ...desktop.platform, platformId: 'web-mobile' } };
    assert.throws(() => createCaseExecution({}), /BUILD_CASES_REQUIRED/);
    const execute = createCaseExecution({ cases: [desktop] }, { expectedTarget: target });
    await assert.rejects(execute({ version: '3.8.6', project: target.projectPath }), /BUILD_CASE_TARGET_CHANGED/);
    await assert.rejects(execute({ version: target.version, project: '/different-project' }), /BUILD_CASE_TARGET_CHANGED/);
    assert.throws(() => createCaseExecution({ cases: [mobile] },
        { preparedCases: [desktop] }), /BUILD_PLATFORM_OUTSIDE_PREPARATION: web-mobile/);
    assert.throws(() => createCaseExecution({ cases: [{ ...desktop, steps: [] }] }), /BUILD_STEPS_REQUIRED/);
    assert.equal(typeof createCaseExecution({ cases: [{ ...desktop, steps: [], useCurrentConfiguration: true }] }), 'function');
});

test('a saved case with legacy version metadata can enter a plan for the actual host', async () => {
    const { createCaseExecution } = await import('../executor/index.mjs');
    const { prepareBuildIntent } = require('../executor/core/planning/prepare-plan.js');
    const { bindCaseSteps } = require('../executor/core/planning/case-generation.js');
    const target = { version: '3.8.7', projectPath: '/fixture/project' };
    const actual = {
        adapter: 'creator3', os: 'darwin', creatorVersion: target.version, projectPath: target.projectPath,
        builderUiVersion: '1.1.56', builderWebVersion: '0.1.76',
    };
    const oldCatalog = { creatorVersion: '3.8.6', builderUiVersion: '1.1.55', builderWebVersion: '0.1.65' };
    const row = {
        platform: { categoryId: 'native', platformId: 'web-desktop' },
        steps: [{ purpose: 'name', target: 'qa_fixture' }],
        catalogIdentity: oldCatalog,
    };
    assert.equal(typeof createCaseExecution({
        identity: { ...oldCatalog, projectPath: '/former/project' }, cases: [row],
    }, { expectedTarget: target }), 'function');
    const plan = prepareBuildIntent(actual, [row], new Map([['web-desktop', { categoryId: 'native' }]]));
    assert.deepEqual(plan.cases[0].intent.steps, row.steps);
    assert.deepEqual(plan.identity, actual);
    const platform = row.platform;
    const missingField = bindCaseSteps(plan.cases[0], {
        platform, identity: actual, template: {}, form: { platform, status: 'read' },
        schemaFields: [], controls: [], safety: { draft: 'safe', tasks: 'idle' },
    });
    assert.equal(missingField.caseDefinition, undefined);
    assert.equal(missingField.diagnostics[0].reason, 'TARGET_UNSUPPORTED');
});
