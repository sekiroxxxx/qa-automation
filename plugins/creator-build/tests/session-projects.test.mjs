import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CreatorSessions } from '../executor/session.mjs';
import { projectCreationActions } from '../plugin/project-creation.mjs';
import { connectionPreview } from '../plugin/connect-definition.mjs';

async function fixture(t) {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'creator-C-projects-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const paths = { creatorPath: join(root, 'Creator.app'), dashboardPath: join(root, 'Dashboard.app') };
    await Promise.all(Object.values(paths).map(path => mkdir(path)));
    const item = { ...paths, launchMode: 'dashboard', version: '3.8.7', versionItemId: 'B',
        projectPath: join(root, 'GI'), template: 'gi', cleanup: 'wait' };
    const request = { ...paths, version: item.version, requestId: 'one', targetItemId: 'B',
        parentDirectory: root, projectName: 'GI', template: 'gi' };
    const calls = [], options = {};
    async function createDirectory() {
        await mkdir(join(item.projectPath, 'assets'), { recursive: true });
        await writeFile(join(item.projectPath, 'package.json'), JSON.stringify({ creator: { version: '3.5.2' } }));
    }
    const dashboard = {
        async createProjectFromTemplate(input) {
            calls.push('create');
            await options.beforeCreate?.();
            await createDirectory();
            await options.afterCreate?.();
            return { ...input, ...options.override };
        },
        async openCreatedProject(input, receipt) {
            calls.push('open');
            assert.equal(receipt.firstOpen, true);
            if (options.reject) throw Object.assign(new Error('explicit rejection'), { outcome: 'blocked' });
            return { status: () => ({ taskId: input.taskId, versionItemId: input.versionItemId,
                pid: 10, processState: 'running', state: 'connected', projectPath: input.projectPath,
                actualVersion: item.version }) };
        },
        openCreatorFromTemplate() { assert.fail('connection queue bypassed the receipt'); },
    };
    const sessions = new CreatorSessions({ dashboard: async () => dashboard });
    const service = () => projectCreationActions({ dataDirectory: join(root, 'data'), sessions, exclusive: fn => fn() });
    return { item, request, sessions, service, calls, options, createDirectory };
}

test('a queued GI creation survives a failed first open and can only use the initial version exception once', async t => {
    const { item, sessions, service, calls, options } = await fixture(t);
    const projects = service();
    const events = [];
    options.reject = true;
    await assert.rejects(sessions.openVersionItem(item, 'run', event => events.push(event)), /explicit rejection/);
    const requestId = events.find(event => event.creationReceiptId)?.creationReceiptId;
    assert.ok(requestId);
    const status = await projects.status({ requestId });
    assert.equal(status.items[0].values.status, 'created');
    const { template, ...existing } = item;
    existing.creationReceiptId = requestId;
    const preview = () => connectionPreview({ title: 'open', requestId: 'reopen', chainId: 'connect',
        collection: { pluginId: 'creator-build', chainId: 'connect', cases: [] }, target: { versionItems: [existing] } }, projects);
    assert.equal((await preview()).preview.canStart, true);
    options.reject = false;
    await sessions.openVersionItem(existing, 'retry');
    assert.equal((await service().receipt(requestId, existing)).firstOpen, false);
    assert.equal((await preview()).preview.canStart, false);
    assert.deepEqual(calls, ['create', 'open', 'open']);
});

test('replacing a created directory invalidates its receipt even with the same manifest and path', async t => {
    const { service, item, request, createDirectory } = await fixture(t);
    const projects = service();
    await projects.create(request);
    await rename(item.projectPath, item.projectPath + '-old');
    await createDirectory();
    await assert.rejects(projects.receipt(request.requestId, item), /替换/);
});

test('automatic template admission binds the original creation request before opening', async t => {
    const { item, sessions, calls } = await fixture(t);
    const { template, ...target } = item;
    sessions.registerTaskTargets({ taskId: 'T', requestId: 'run', targets: [{ targetItemId: 'B', target,
        project: { source: 'template', template }, creationRequestId: 'frozen-creation' }] });
    await assert.rejects(sessions.acquire({ ...target, creationReceiptId: 'other-creation' }, 'T', { targetItemId: 'B' }),
        /并非本次登记/);
    assert.deepEqual(calls, []);
});

test('two services racing a request can issue only one native creation', async t => {
    const { request, service, calls, options } = await fixture(t);
    const a = service(), b = service();
    const gate = Promise.withResolvers(), entered = Promise.withResolvers();
    options.beforeCreate = () => { entered.resolve(); return gate.promise; };
    const jobs = [a.create(request), b.create(request), a.create(request)];
    await entered.promise;
    try {
        const other = await b.create({ ...request, projectName: 'other' });
        assert.equal(other.items[0].values.reasonCode, 'request_conflict');
    } finally { gate.resolve(); }
    const replies = await Promise.all(jobs);
    assert.ok(replies.some(reply => reply.items[0].values.status === 'created'));
    assert.equal((await b.create(request)).items[0].values.status, 'created');
    assert.deepEqual(calls, ['create']);
});

test('stop after creation preserves the receipt but cannot start the editor', async t => {
    const { service, options, sessions, calls, item } = await fixture(t);
    const abort = new AbortController(), events = [];
    const projects = service();
    options.afterCreate = () => abort.abort();
    await assert.rejects(sessions.openVersionItem(item, 'task', event => events.push(event), abort.signal), { outcome: 'stopped' });
    const requestId = events.at(-1).creationReceiptId;
    assert.equal((await projects.status({ requestId })).items[0].values.status, 'created');
    assert.deepEqual(calls, ['create']);
});

for (const [reason, outcome] of [['template_unavailable', 'blocked'], ['lost-reply', 'unknown'], ['wrong-install', 'unknown']]) {
    test('creation result and original request remain distinct: ' + reason, async t => {
        const { service, request, options, calls, sessions } = await fixture(t);
        request.requestId = 'internal-creation-request';
        const projects = service();
        if (reason === 'wrong-install') options.override = { creatorPath: '/other' };
        else options.beforeCreate = () => { throw Object.assign(new Error(reason), { reasonCode: reason }); };
        const result = await projects.create(request);
        assert.equal(result.items[0].values.status, outcome);
        assert.equal(Boolean(sessions.uncertain), outcome === 'unknown');
        if (outcome === 'unknown') {
            assert.match(sessions.uncertain, /核对/);
            assert.ok(!sessions.uncertain.includes(request.requestId));
            assert.equal(sessions.pending.audit.requestId, request.requestId);
            assert.equal((await projects.status({ requestId: request.requestId })).items[0].values.requestId, request.requestId);
        }
        assert.deepEqual(await projects.create(request), result);
        assert.deepEqual(calls, ['create']);
    });
}

test('Dashboard pending requests still block dispatch without exposing the internal request number', async () => {
    const dashboard = { pendingOperation: true, pendingId: 'internal-dashboard-request', ensureConnected: async () => 'connected' };
    const sessions = new CreatorSessions({ dashboard: async () => dashboard });
    const path = '/test/Dashboard';
    await assert.rejects(sessions.dashboardFor(path), { message: 'Dashboard 上一条请求仍待核实' });
    await assert.rejects(sessions.dashboardFor(path), { message: 'Dashboard 原请求待核对' });
    assert.equal(await sessions.dashboardFor(path, 'query'), dashboard);
    assert.equal(dashboard.pendingId, 'internal-dashboard-request');
});
