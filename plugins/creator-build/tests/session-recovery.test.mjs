import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createPlugin } from '../plugin/index.mjs';
import { CreatorSessions } from '../executor/session.mjs';
import { summarizeTasks } from '../executor/core/execution/builder-observation.js';
import { prepareAutomaticVersion } from '../executor/core/planning/automatic-version.js';
import { activeQueueCode } from '../executor/core/evidence/history-checks.js';

async function fixture(t) {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'creator-recovery-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const target = { launchMode: 'dashboard', dashboardPath: join(root, 'Dashboard.app'),
        creatorPath: join(root, '388.app'), version: '3.8.8', projectPath: join(root, 'GI') };
    const other = { dashboardPath: target.dashboardPath, version: '3.7.2', creatorPath: join(root, '372.app') };
    await Promise.all([target.dashboardPath, target.creatorPath, target.projectPath, other.creatorPath].map(path => mkdir(path)));
    const request = { chainId: 'build', title: 'GI', requestId: 'first',
        collection: { id: 'round', chainId: 'build', pluginId: 'creator-build', cases: [] },
        target: { buildMode: 'automatic', versionItems: [{ ...target, versionItemId: 'A' }] } };
    const context = { dataDirectory: join(root, 'data'), outputDirectory: join(root, 'runs') };
    const calls = [], state = { busy: false, exited: false };
    const dashboard = {
        ensureConnected() { return 'connected'; },
        listProjectTemplates() { calls.push('templates'); return [{ template: 'hello-world', status: 'available' }]; },
        async createProjectFromTemplate(input) {
            calls.push('create');
            await mkdir(input.projectPath);
            return input;
        },
        openCreator(input) {
            calls.push('open');
            state.exited = false;
            let status = 'connected';
            const page = {
                url: () => 'file:///fake/main.html',
                evaluate: async () => ({ free: !state.busy, queue: {} }),
                mainFrame: () => ({ childFrames: () => [], locator: selector => ({
                    filter() { return this; }, first() { return this; }, async waitFor() {},
                    count: async () => selector.includes('home-scroll') ? 1 : 0,
                }) }),
            };
            return {
                project: input.projectPath, version: input.version,
                status() { return { state: status, processState: status === 'closed' ? 'closed' : 'running',
                    actualVersion: this.version, projectPath: this.project, pid: 42 }; },
                page, browser: { contexts: () => [{ pages: () => [page] }] },
                connect() {
                    if (state.exited) { status = 'closed'; throw new Error('exited'); }
                    status = 'connected';
                },
                disconnect() { if (status !== 'closed') status = 'disconnected'; return this.status(); },
                close() { calls.push('close'); status = 'closed'; return this.status(); },
            };
        },
        disconnect() {},
        close() {},
    };
    const sessions = new CreatorSessions({ dashboard: () => dashboard });
    const before = { api: summarizeTasks([], 0), native: summarizeTasks({}, 0) };
    const report = { identity: { creatorVersion: target.version, projectPath: target.projectPath },
        buildSubmitted: false, tasks: { before, after: before, unchanged: true, idle: true },
        restoration: { status: 'not-needed' }, status: 'failed', cases: [],
        navigationChanged: true, holdReason: 'OBSERVATION_NAVIGATION_CHANGED' };
    const plugin = createPlugin(context, { sessions, prepare: async () => report,
        async prepareVersion(_, options) {
            calls.push('discover');
            return prepareAutomaticVersion(report, options);
        } });
    const setup = (actionId, input = other) => plugin.setupAction({ actionId, input, chainId: 'build' });
    const create = (options = {}) => setup('createProject', { ...other, requestId: 'new-372', template: 'hello-world',
        parentDirectory: root, projectName: 'hello_372', ...options }).then(result => result.items[0].values);
    async function run() {
        const preview = await plugin.preview(request);
        assert.equal(preview.canStart, true, preview.reason);
        const initial = await plugin.start(preview.id);
        const file = join(context.outputDirectory, initial.id, 'record.json');
        for (let i = 0; i < 150; i++) {
            try {
                const record = JSON.parse(await readFile(file, 'utf8'));
                // The report can be readable before the remaining archive writes
                // finish. The next user action starts after that round settles.
                const detail = await plugin.detail(initial.id);
                if (detail.record && (!detail.archive || detail.archive.status === 'saved')) return record.task;
            } catch (error) { if (error.code !== 'ENOENT') throw error; }
            await delay(10);
        }
        assert.fail('no archive');
    }
    return { target, request, state, plugin, sessions, setup, create, calls, report, run };
}

test('a lost GI page permits isolated 3.7.2 creation, never closes the QA window and recovers after exit', async t => {
    const f = await fixture(t);
    const first = await f.run();
    assert.equal(first.outcome, 'unknown');
    assert.equal(first.discoveries[0].status, 'interrupted');
    assert.equal((await f.plugin.preview(f.request)).canStart, false);
    await f.setup('listProjectTemplates');
    assert.equal((await f.create({ requestId: 'inside', parentDirectory: f.target.projectPath })).status, 'blocked');
    const created = await f.create();
    assert.equal(created.status, 'created');
    assert.deepEqual(await f.create(), created);
    assert.deepEqual(f.calls, ['open', 'discover', 'templates', 'create']);
    f.state.exited = true;
    f.request.requestId = 'second';
    delete f.report.holdReason;
    delete f.report.navigationChanged;
    const next = await f.run();
    assert.notEqual(next.id, first.id);
    assert.deepEqual(f.calls.slice(-3), ['open', 'discover', 'close']);
    assert.equal((await f.plugin.detail(first.id)).task.outcome, 'unknown');
});

test('recovery is shared by manual case preparation and automatic preview and rejects stale permits', async t => {
    const f = await fixture(t);
    const old = await f.plugin.preview(f.request);
    const result = await f.plugin.prepareCases({ chainId: 'build', target: f.target, targetItemId: 'A', requestId: 'cases' });
    assert.ok(result.dispatchHold);
    f.state.exited = true;
    const fresh = await f.plugin.preview(f.request);
    assert.equal(fresh.canStart, true, fresh.reason);
    await assert.rejects(f.plugin.start(old.id), /预览/);
    assert.deepEqual(await f.plugin.list(), []);
});

test('a closed Builder page with a failed UI restoration cannot strand a verified closed editor', async t => {
    const f = await fixture(t);
    delete f.report.navigationChanged;
    f.report.pageClosed = true;
    f.report.restoration = { status: 'failed' };
    await f.run();
    assert.equal((await f.plugin.preview(f.request)).canStart, false);
    f.state.exited = true;
    assert.equal((await f.plugin.preview(f.request)).canStart, true);
});

test('a transient navigation hold clears when the original home is verified without opening or changing the UI', async t => {
    const f = await fixture(t);
    const directory = join(f.target.projectPath, 'profiles/v2/packages');
    await mkdir(directory, { recursive: true });
    const select = category => writeFile(join(directory, 'builder-ui.json'), JSON.stringify({ panelCategory: category }));
    f.report.initialNavigation = { route: 'home', category: 'native' };
    await select('game');
    await f.run();
    assert.equal((await f.plugin.preview(f.request)).canStart, false);
    await select('native');
    f.request.requestId = 'after-navigation';
    const preview = await f.plugin.preview(f.request);
    assert.equal(preview.canStart, true, preview.reason);
    await select('game');
    await assert.rejects(f.plugin.start(preview.id), /重新预览/);
    assert.equal((await f.plugin.preview(f.request)).canStart, false);
    assert.equal((await f.plugin.list()).length, 1);
    assert.deepEqual(f.calls, ['open', 'discover']);
});

test('a reconnected Dashboard invalidates the preview that preceded the disconnection', async t => {
    const f = await fixture(t);
    await f.setup('listProjectTemplates');
    const preview = await f.plugin.preview(f.request);
    f.sessions.dashboard.ensureConnected = () => 'reconnected';
    await assert.rejects(f.plugin.start(preview.id), /重新预览/);
    assert.deepEqual(await f.plugin.list(), []);
    f.sessions.dashboard.ensureConnected = () => 'connected';
    assert.equal((await f.plugin.preview(f.request)).canStart, true);
    assert.deepEqual(f.calls, ['templates']);
});

test('an operation failing during shutdown cannot bypass disconnect', async () => {
    const pending = Promise.withResolvers(), started = Promise.withResolvers();
    let shutdowns = 0;
    const plugin = createPlugin({}, { sessions: {
        async dashboardFor() { started.resolve(); return pending.promise; },
        async shutdown() { shutdowns++; },
    } });
    const action = plugin.setupAction({ chainId: 'connect', actionId: 'listCreators', input: { dashboardPath: tmpdir() } });
    await started.promise;
    const closing = plugin.shutdown();
    pending.reject(new Error('connection lost'));
    await assert.rejects(action, /connection lost/);
    await closing;
    assert.equal(shutdowns, 1);
});

test('an interrupted initial connection is reusable only with matching identity and an idle queue', async t => {
    const f = await fixture(t);
    f.report.beforeObservation = true;
    delete f.report.navigationChanged;
    delete f.report.tasks;
    f.state.busy = true;
    await f.run();
    assert.equal((await f.plugin.preview(f.request)).canStart, false);
    f.state.busy = false;
    assert.equal((await f.plugin.preview(f.request)).canStart, true);
    assert.deepEqual(f.calls, ['open', 'discover']);
});

for (const issue of ['missing baseline', 'changed tasks', 'configuration pending', 'unknown submission']) {
    test('even editor exit cannot clear ' + issue, async t => {
        const f = await fixture(t);
        if (issue === 'missing baseline') delete f.report.tasks.before;
        if (issue === 'changed tasks') f.report.tasks.unchanged = false;
        if (issue === 'configuration pending') f.report.configurationPending = true;
        if (issue === 'unknown submission') f.report.buildSubmitted = null;
        await f.run();
        f.state.exited = true;
        assert.equal((await f.plugin.preview(f.request)).canStart, false);
        assert.equal((await f.create()).status, 'blocked');
        assert.deepEqual(f.calls, ['open', 'discover']);
    });
}

test('an initially busy editor recovers when idle and is rechecked before start', async t => {
    const f = await fixture(t);
    f.report.tasks = { error: activeQueueCode, idle: false };
    delete f.report.navigationChanged;
    f.report.holdReason = activeQueueCode;
    f.state.busy = true;
    await f.run();
    assert.equal((await f.plugin.preview(f.request)).canStart, false);
    f.state.busy = false;
    f.request.requestId = 'after-idle';
    const ready = await f.plugin.preview(f.request);
    assert.equal(ready.canStart, true, ready.reason);
    f.state.busy = true;
    await assert.rejects(f.plugin.start(ready.id), /在途任务/);
    assert.equal((await f.plugin.list()).length, 1);
    assert.deepEqual(f.calls, ['open', 'discover']);
});
