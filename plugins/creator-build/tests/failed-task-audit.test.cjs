'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { observeBuilder } = require('../executor/core/execution/builder-observation');
const { createBuildSession } = require('../executor/adapters/creator3/frozen-build');
const { executionHold } = require('../executor/core/execution/dispatch-order');

async function failedWeb(t, change, admission = () => {}, packageRead) {
    const project = realpathSync(mkdtempSync(join(tmpdir(), 'creator-failure-')));
    t.after(() => rmSync(project, { recursive: true, force: true }));
    const platform = { categoryId: 'native', platformId: 'web-desktop' };
    const options = { platform: platform.platformId, buildMode: 'normal', buildPath: 'project://build',
        outputName: 'web-desktop', md5Cache: true, debug: false };
    const schema = { common: { properties: { md5Cache: { type: 'boolean' } } }, platformOptions: { properties: {} } };
    const fields = [{ id: 'md5', key: 'md5Cache', controlType: 'checkbox', editable: true, visible: true, label: 'MD5', value: true }];
    const steps = [{ purpose: 'md5', target: true }];
    if (packageRead) {
        const width = 'packages.web-desktop.resolution.designWidth';
        options.packages = { 'web-desktop': { resolution: { designWidth: 960 } } };
        schema.platformOptions.plugins = [{ pluginId: 'web-desktop', optionsKey: 'packages.web-desktop',
            properties: { resolution: { properties: { designWidth: { type: 'number' } } } } }];
        fields.push({ id: 'width', key: width, controlType: 'number', editable: true, visible: true, label: 'Width', value: 960 });
        steps.push({ purpose: width, target: 960 });
    }
    const builder = { getSupportedPlatforms: () => [platform.platformId], preferences: { get: async () => options },
        getPlatformBuildSchema: () => schema };
    let clicks = 0, terminal = false;
    const button = {
        filter() { return this; }, isVisible: async () => true, isEnabled: async () => true, count: async () => 1,
        isChecked: async () => true, isEditable: async () => true, inputValue: async () => '960',
        evaluateAll: async () => ({ fields }), click() { clicks++; },
    };
    const root = { childFrames: () => [], locator: () => button };
    const snapshot = () => {
        const old = { type: 'build', stage: 'build', options, id: 'prior', state: 'success', progress: 1 };
        const failed = { ...old, options: { ...options }, id: 'own', state: 'failure', progress: 0.48, message: 'invalid entry template' };
        const native = structuredClone(clicks ? { prior: old, own: failed } : { prior: old });
        const queue = { free: true, tasks: structuredClone(Object.values(native)) };
        if (terminal) change(native, queue);
        else if (clicks) admission(native, queue);
        return { native, queue };
    };
    const report = await observeBuilder({
        host: { version: '3.8.8', os: process.platform, projectPath: project, builderUiVersion: 'test', builderWebVersion: 'test' },
        view: { root, page: { frames: () => [{ evaluate: async () => ({ invalid: [] }) }] } },
        builder, build: createBuildSession(project, builder, '3.8.8'),
        readCatalog: () => ({ catalog: { categories: [{ id: platform.categoryId }],
            platforms: [{ id: platform.platformId, categoryId: platform.categoryId, title: 'Web' }] } }),
        readQueue: () => snapshot().queue,
        readNative: () => {
            if (clicks) packageRead?.(project, terminal);
            const { native } = snapshot();
            return { count: Object.keys(native).length, idle: true, records: native, taskRecords: native };
        },
        createNavigationAdapter: () => ({ root, navigation: () => ({ route: 'form', category: platform.categoryId }),
            platformId: entry => entry.id, isForm: () => true, buildControl: () => button,
            bindForm: () => ({ status: 'read', fields }) }),
        selections: [{ platform, steps }],
        run: { id: 'failure', onProgress: task => { if (task.state === 'failed') terminal = true; } },
    });
    const row = report.execution?.cases[0];
    assert.equal(clicks, 1, report.error || row?.reason);
    assert.equal(terminal, true, row?.reason);
    return { report, row, recheck: () => report.recheckBuild(snapshot().queue), clicks: () => clicks,
        queue: () => snapshot().queue };
}

for (const stage of ['audit', 'recheck']) for (const mode of ['same', 'native-only', 'conflict', 'missing', 'unreadable']) {
    test('failed task with identical queues checks package snapshot at ' + stage + ': ' + mode, async t => {
        let verified = 0, rechecking = false;
        const { report, row, recheck, clicks } = await failedWeb(t, native => { native.own.progress = 1; },
            undefined, (project, terminal) => {
                // The first post-terminal read accepts a progress update. Only the
                // independent package file changes on a later, identical queue read.
                if (terminal) verified++;
                if (mode === 'native-only') return;
                const changed = verified > 1 && (stage === 'audit' || rechecking);
                const folder = join(project, 'profiles/v2/packages');
                mkdirSync(folder, { recursive: true });
                const own = { resolution: { designWidth: changed && mode === 'conflict' ? 800 : 960 } };
                const taskOptionsMap = changed && mode === 'missing' ? { other: own }
                    : { own, other: { resolution: { designWidth: changed ? 900 : 960 } } };
                writeFileSync(join(folder, 'web-desktop.json'), changed && mode === 'unreadable'
                    ? '{' : JSON.stringify({ builder: { taskOptionsMap } }));
            });
        assert.equal(row.task.parametersMatch, true);
        assert.equal(row.task.state, 'failed');
        assert.ok(verified >= 2);
        const valid = mode === 'same' || mode === 'native-only';
        assert.equal(Boolean(executionHold(report)), stage === 'audit' && !valid);
        if (valid || stage === 'recheck') assert.equal(row.outcome, 'failed');
        rechecking = true;
        assert.equal(await recheck(), valid);
        assert.equal(clicks(), 1);
    });
}

for (const [label, change] of Object.entries({
    unchanged() {},
    progress(native) { native.own.progress = 1; },
    detail(native, queue) { queue.tasks[1].detailMessage = 'cleanup finished'; },
    api(native, queue) { queue.tasks[1].progress = 1; },
})) test('settled Creator 3 failure stays failed: ' + label, async t => {
    const { report, row, recheck, clicks } = await failedWeb(t, change);
    const recovered = await recheck();
    assert.deepEqual([row.outcome, row.reason, executionHold(report), recovered, clicks()],
        ['failed', 'BUILD_TASK_FAILED', undefined, true, 1]);
    assert.equal(row.task.progress, 0.48);
    assert.equal(row.task.failureMessage, 'invalid entry template');
    if (label !== 'unchanged') {
        assert.equal(report.tasks.failedReceipts[0].id, 'own');
        assert.notDeepEqual(report.tasks.failedReceipts[0].observed, report.tasks.after);
    }
    assert.deepEqual(report.tasks.newNativeIds, ['own']);
});

test('read-only recovery checks the original project and failure again without changing its verdict', async t => {
    const { checkRecovery, executionEvidence } = await import('../executor/recovery.mjs');
    let progress = 0.48;
    const { report, queue, clicks } = await failedWeb(t, native => { native.own.progress = progress; });
    const audit = executionEvidence(report);
    const session = { project: report.identity.projectPath, version: '3.8.8', status: () => ({ state: 'connected' }),
        page: { evaluate: async () => ({ free: true, queue: Object.fromEntries(queue().tasks.map(task => [task.id, task])) }) } };
    const original = JSON.stringify(report);
    progress = 1;
    assert.equal(await checkRecovery({ ...session, project: join(session.project, 'other') }, audit, false), 'unknown');
    assert.equal(await checkRecovery(session, audit, true), 'unknown');
    assert.equal(await checkRecovery(session, audit, false), 'safe');
    assert.equal(JSON.stringify(report), original);
    assert.equal(clicks(), 1);
});

for (const [label, change] of Object.entries({
    prior(native) { native.prior.progress = 0.5; },
    parameters(native) { native.own.options.md5Cache = false; },
    identity(native) { native.own.options.outputName = 'other'; },
    terminal(native, queue) { queue.tasks[1].state = 'success'; },
    extra(native, queue) {
        native.other = { ...native.own, id: 'other' };
        queue.tasks.push(native.other);
    },
    linked(native, queue) {
        native.own.options.__builderUiBuildAllBatchTime = 42;
        native.link = { ...native.own, id: 'link', state: 'building', options: {
            platform: 'openpaas', __builderUiAutoLinkedBuild: true, __builderUiBuildAllBatchTime: 42,
        } };
        queue.tasks.push(native.link);
    },
})) test('failure audit preserves unresolved scope: ' + label, async t => {
    const { report, recheck, clicks } = await failedWeb(t, (native, queue) => {
        native.own.progress = 1;
        change(native, queue);
    });
    assert.ok(executionHold(report));
    assert.equal(await recheck(), false);
    assert.equal(clicks(), 1);
});

test('a matching failure cannot substitute for an unverified admission or a different receipt', async t => {
    let reads = 0;
    const missing = await failedWeb(t, native => { native.own.progress = 1; }, native => {
        if (++reads === 1) delete native.own.options.md5Cache;
    });
    assert.equal(missing.row.submission.receipt.parametersMatch, undefined);
    assert.ok(executionHold(missing.report));
    assert.equal(await missing.recheck(), false);

    const { row, recheck, clicks } = await failedWeb(t, native => { native.own.progress = 1; });
    row.submission.receipt.id = 'other';
    assert.equal(await recheck(), false);
    assert.equal(clicks(), 1);
});
