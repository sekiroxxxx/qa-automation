import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, mkdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CreatorSessions } from '../executor/session.mjs';
import { createPlugin } from '../plugin/index.mjs';
import { collectObservation } from '../executor/core/execution/builder-ui.js';

async function fixture(t, observe) {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'creator-life-')));
    t.after(() => rm(root, { force: true, recursive: true }));
    const path = name => join(root, name);
    for (const name of ['D', '384', '372', 'Hello']) await mkdir(path(name));
    await symlink(path('Hello'), path('alias'));
    const target = { version: '3.8.4', launchMode: 'dashboard', projectPath: path('Hello'),
        dashboardPath: path('D'), creatorPath: path('384') };
    const other = { parentDirectory: root, projectName: 'New', version: '3.7.2', template: 'hello-world',
        dashboardPath: path('D'), creatorPath: path('372') };
    const calls = [], state = { ready: false, idle: true };
    const dashboard = {
        ensureConnected: () => 'connected',
        async createProjectFromTemplate(input) { calls.push('create'); await mkdir(input.projectPath); return input; },
        openCreator(input) {
            calls.push('creator');
            let connection = 'connected';
            return {
                project: input.projectPath, version: input.version, browser: {},
                status: () => ({ state: connection, actualVersion: input.version, projectPath: input.projectPath,
                    pid: state.pid ?? 42, processState: 'running' }),
                connect() { connection = 'connected'; }, disconnect() { connection = 'disconnected'; return this.status(); },
                inspectWindow: () => ({ automationOwned: true, safeToClose: !state.login, humanEditing: false,
                    loginPending: !!state.login, reasons: state.login ? ['login'] : [] }),
                page: { async evaluate(fn) {
                    if (String(fn).includes('query-tasks-info')) {
                        if (!state.ready) throw Object.assign(new Error('queue-timeout'), { code: 'LAUNCH_TIMEOUT' });
                        return { free: state.idle, queue: {} };
                    }
                    if (String(fn).includes('query-builder-web')) {
                        if (state.wait) return state.wait();
                        if (!state.ready) throw Object.assign(new Error('extension-timeout'), { code: 'LAUNCH_TIMEOUT' });
                        return { version: 'fixture', url: 'https://fixture.invalid' };
                    }
                    if (String(fn).includes('query-ready')) return state.ready;
                    calls.push('write');
                } },
            };
        },
    };
    const dataDirectory = path('data');
    const sessions = new CreatorSessions({ dashboard: () => dashboard, dataDirectory });
    const plugin = createPlugin({ dataDirectory, outputDirectory: path('tasks') }, { sessions, prepare: observe });
    const prepare = (requestId = 'take') => plugin.prepareCases({ chainId: 'build', target, targetItemId: 'A', requestId },
        { chainId: 'build', draftId: 'main', bindingRev: 1, inputRev: 1 });
    const setup = (actionId, input = {}) => plugin.setupAction({ chainId: 'build', actionId, input });
    const create = (requestId, changes) => setup('createProject', { ...other, requestId, ...changes })
        .then(reply => reply.items[0].values);
    return { plugin, prepare, setup, create, target, state, calls, path, sessions, dataDirectory, dashboard };
}

test('R1/B01–B03: double timeout ends the read, protects the project and permits an independent creation', async t => {
    const f = await fixture(t);
    const result = await f.prepare();
    assert.equal(result.status, 'failed');
    assert.match(result.diagnostics[0].reason, /BUILDER_EXTENSION_NOT_READY/);
    assert.equal(result.dispatchHold, undefined);
    assert.ok(result.instanceRef);
    assert.deepEqual((await f.setup('queryLifecycle')).lifecycle, []);
    assert.equal((await f.create('nested', { parentDirectory: f.path('alias') })).status, 'blocked');
    assert.equal((await f.create('new')).status, 'created');
    assert.equal((await f.create('new')).status, 'created');
    assert.deepEqual(f.calls, ['creator', 'create']);
    f.state.login = true;
    await assert.rejects(f.sessions.acquire(f.target, 'retry'), /登录/);
    f.state.login = false;
    const session = await f.sessions.acquire(f.target, 'next');
    assert.equal(session.status().pid, 42);
    assert.deepEqual(f.calls, ['creator', 'create']);
});

test('R1: existing panel model timeout leaves no permanent hold even after original exit', async t => {
    const f = await fixture(t);
    f.state.ready = true;
    const open = f.dashboard.openCreator;
    f.dashboard.openCreator = input => {
        const s = open(input);
        s.page.url = () => 'file:///fixture/main.html';
        s.page.mainFrame = () => ({
            locator: () => ({ filter() { return this; }, first() { return this; }, async waitFor() {} }),
            async evaluate() { throw Object.assign(new Error('slow'), { code: 'LAUNCH_TIMEOUT' }); },
        });
        s.browser.contexts = () => [{ pages: () => [s.page] }];
        const status = s.status;
        s.status = () => f.state.closed ? { ...status(), state: 'closed', processState: 'closed' } : status();
        return s;
    };
    const result = await f.prepare();
    assert.match(result.diagnostics[0].reason, /BUILDER_PRODUCT_MODEL_NOT_READY/);
    assert.equal(result.dispatchHold, undefined);
    f.state.closed = true;
    assert.equal((await f.create('new')).status, 'created');
    assert.deepEqual(f.calls, ['creator', 'create']);
});

test('retained Creator accepts preparation and execution after unrelated input on the same PID', async t => {
    const f = await fixture(t, async session => ({ status: 'passed', buildSubmitted: false, tasks: { idle: true, unchanged: true },
        restoration: { status: 'passed' }, identity: { creatorVersion: session.version, projectPath: session.project },
        cases: [{ platform: { categoryId: 'native', platformId: 'web-desktop' }, title: 'Web', editableFields: [], steps: [] }] }));
    const session = await f.sessions.acquire(f.target, 'first', { targetItemId: 'A', retainWindow: true });
    await f.sessions.release();
    session.inspectWindow = () => ({ automationOwned: true, safeToClose: false, humanEditing: true,
        reasons: ['input-observed'], loginPending: false, builderEdits: 0 });
    const result = await f.prepare('retry');
    assert.equal(result.status, 'ready', result.diagnostics?.[0]?.reason);
    assert.equal(result.actualTarget.pid, 42);
    assert.equal(await f.sessions.acquire(f.target, 'execute', { targetItemId: 'A' }), session);
    await f.sessions.release();
    assert.deepEqual(f.calls, ['creator']);
});

test('R4: incomplete evidence permits observation but never interactive reuse', async t => {
    for (const reason of ['input-observed','frame-unreadable','observation-missing','frame-changed','document-loading','modal-visible']) {
        const f = await fixture(t);
        const session = await f.sessions.acquire(f.target, 'first', { targetItemId: 'A', retainWindow: true });
        await f.sessions.release();
        session.inspectWindow = () => ({ automationOwned: true, safeToClose: false, reasons: [reason] });
        const result = await f.prepare();
        assert.match(result.diagnostics[0].reason, /无法确认原窗口/);
        assert.deepEqual(f.calls, ['creator']);
        assert.deepEqual((await f.setup('queryLifecycle')).lifecycle, []);
        assert.equal((await f.create('independent')).status, 'created');
    }
});

async function stopAtGate(f, gate) {
    const done = f.prepare();
    await gate.promise;
    const [live] = (await f.setup('queryLifecycle')).lifecycle;
    await assert.rejects(f.setup('stopPreparation', { operationId: 'other' }));
    await f.setup('stopPreparation', { operationId: live.operationId });
    return done;
}

for (const mode of ['clean', 'takeover', 'restore', 'queue']) {
    test('3.8.8 stop in the last platform read: ' + mode, async t => {
        const gate = Promise.withResolvers();
        const ids = ['gi-bytedance', 'gi-yalla'];
        const catalog = { categories: [], platforms: ids.map(id => ({ id, title: id, categoryId: 'game', nativeEntry: true })) };
        const f = await fixture(t, async (session, { signal }) => {
            const identity = { adapter: 'creator3', creatorVersion: session.version, projectPath: session.project };
            let state = { route: 'home', category: 'game' };
            const adapter = {
                navigation: async () => state,
                openCategory() { state = { route: 'home', category: 'game' }; },
                openForm(card) { state = { route: 'form', category: 'game', platform: card.id }; },
                isForm: (current, card) => current.platform === card.id,
                restore(initial) {
                    if (mode === 'restore') throw new Error('restore failed');
                    state = initial;
                },
            };
            const result = await collectObservation({ signal, catalog, identity, platformIds: ids, registered: ids },
                async method => {
                    if (method === 'guard') return;
                    assert.equal(method, 'form-observation');
                    if (state.platform === ids[0]) throw new Error('BUILDER_ENGINE_PROFILE_FAILED');
                    gate.resolve();
                    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
                    if (mode === 'takeover') state = { route: 'history' };
                    throw new Error('RUN_STOP_REQUESTED');
                }, adapter);
            assert.deepEqual(result.platforms.map(row => row.reason), ['BUILDER_ENGINE_PROFILE_FAILED', 'RUN_STOP_REQUESTED']);
            return { ...result, identity, cases: [], buildSubmitted: false, tasks: { idle: true, unchanged: mode !== 'queue' } };
        });
        f.target.version = '3.8.8';
        const stopped = await stopAtGate(f, gate);
        assert.deepEqual(stopped.definitions, []);
        assert.equal(stopped.diagnostics.some(d => d.code === 'CREATOR_PREPARATION_STOPPED'), mode === 'clean');
        if (mode === 'clean') {
            assert.equal(stopped.diagnostics.length, 1);
            assert.equal(stopped.diagnostics[0].status, 'blocked');
            assert.equal(stopped.dispatchHold, undefined);
            assert.equal(stopped.actualTarget.state, 'disconnected');
        } else assert.ok(stopped.dispatchHold, JSON.stringify(stopped));
    });
}

test('Creator 3 preparation reconnects after stop on the original PID without granting execution or close permission', async t => {
    const gate = Promise.withResolvers();
    let first = true;
    const f = await fixture(t, async (session, { signal }) => {
        if (first) {
            first = false;
            gate.resolve();
            await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
            return { status: 'stopped', cases: [], error: 'RUN_STOP_REQUESTED', buildSubmitted: false };
        }
        return { status: 'passed', buildSubmitted: false, tasks: { idle: true, unchanged: true },
            restoration: { status: 'passed' }, identity: { creatorVersion: session.version, projectPath: session.project },
            cases: [{ platform: { categoryId: 'native', platformId: 'web-desktop' }, title: 'Web', editableFields: [], steps: [] }] };
    });
    Object.assign(f.target, { version: '3.7.2', creatorPath: f.path('372') });
    const stopped = await stopAtGate(f, gate);
    const original = f.sessions.session;
    original.inspectWindow = () => ({ automationOwned: true, humanEditing: false, loginPending: false, safeToClose: false, reasons: [] });
    const result = await f.prepare('retry');
    assert.equal(result.status, 'ready');
    assert.equal(result.actualTarget.pid, stopped.actualTarget.pid);
    assert.equal(result.actualTarget.state, 'disconnected');
    assert.ok(result.sessionRef);
    assert.equal(f.sessions.session, original);
    f.state.ready = true;
    assert.deepEqual(await f.sessions.inspectSession(original, f.target), {
        safeToClose: false, reasons: ['unverified'], frameCount: undefined,
    });
    await f.sessions.release();
    original.inspectWindow = () => ({ automationOwned: true, humanEditing: true, safeToClose: false, reasons: ['modified'] });
    await assert.rejects(f.sessions.acquire(f.target, 'formal'), /无法确认原窗口/);
    assert.deepEqual(f.calls, ['creator']);
    assert.deepEqual((await f.setup('queryLifecycle')).lifecycle, []);
});

for (const stage of ['cdp-endpoint', 'editor-ready']) {
    test('B03: a read-only reconnect timeout after stop isolates the original window at ' + stage, async t => {
        const f = await fixture(t);
        Object.assign(f.target, { version: '3.7.2', creatorPath: f.path('372') });
        const gate = Promise.withResolvers();
        f.state.wait = () => { gate.resolve(); return new Promise(() => {}); };
        const stopped = await stopAtGate(f, gate);
        assert.equal(stopped.diagnostics[0].code, 'CREATOR_PREPARATION_STOPPED');
        assert.equal(stopped.dispatchHold, undefined);
        const original = f.sessions.session;
        const connect = original.connect;
        let attempts = 0;
        original.connect = async () => {
            attempts++;
            throw Object.assign(new Error('reconnect timeout'), {
                code: 'LAUNCH_TIMEOUT', stage, outcome: 'blocked', session: original,
            });
        };
        const retry = await f.prepare('retry');
        assert.equal(retry.status, 'failed');
        assert.equal(retry.diagnostics[0].reason, 'reconnect timeout');
        assert.equal(retry.dispatchHold, undefined);
        assert.equal(retry.actualTarget.pid, stopped.actualTarget.pid);
        assert.equal(retry.actualTarget.state, 'disconnected');
        assert.deepEqual((await f.setup('queryLifecycle')).lifecycle, []);
        const other = { version: '3.8.4', creatorPath: f.path('384') };
        assert.equal((await f.create('nested', { ...other, parentDirectory: f.path('alias') })).status, 'blocked');
        const created = await f.create('independent', other);
        assert.equal(created.status, 'created');
        assert.deepEqual(await f.create('independent', other), created);
        f.state.wait = undefined;
        const independent = await f.plugin.prepareCases({ chainId: 'build',
            target: { ...f.target, ...other, projectPath: created.projectPath },
            targetItemId: 'B', requestId: 'second' }, { chainId: 'build', draftId: 'main', bindingRev: 1, inputRev: 1 });
        assert.equal(independent.actualTarget.actualVersion, '3.8.4');
        assert.match(independent.diagnostics[0].reason, /BUILDER_EXTENSION_NOT_READY/);
        assert.equal(independent.dispatchHold, undefined);
        assert.equal(attempts, 1);
        original.connect = connect;
        const resumed = await f.prepare('again');
        assert.match(resumed.diagnostics[0].reason, /BUILDER_EXTENSION_NOT_READY/);
        assert.equal(f.sessions.session, original);
        assert.equal(resumed.actualTarget.pid, stopped.actualTarget.pid);
        assert.deepEqual(f.calls, ['creator', 'create', 'creator']);
    });
}

for (const mode of ['unknown-owner', 'identity-mismatch', 'unconfirmed-detach', 'submission', 'dashboard', 'native-recheck']) {
    test('B03: reconnect isolation keeps protection for ' + mode, async t => {
        const f = await fixture(t);
        const session = await f.sessions.acquire(f.target, 'initial', { targetItemId: 'A', requestId: 'first' });
        await f.sessions.release();
        session.connect = async () => {
            throw Object.assign(new Error('connection failed'), { session,
                outcome: mode === 'unknown-owner' ? 'unknown' : 'blocked',
                stage: mode === 'identity-mismatch' ? 'creator-identity' : 'cdp-endpoint',
                code: 'LAUNCH_TIMEOUT' });
        };
        if (mode === 'unconfirmed-detach') session.disconnect = () => { throw new Error('detach failed'); };
        if (mode === 'submission') f.sessions.hold('missing native receipt', { stage: 'submission', buildSubmitted: null });
        if (mode === 'dashboard') f.dashboard.pendingOperation = true;
        if (mode === 'native-recheck') {
            f.sessions.recoveredAudits.set(session, { reason: 'native busy', audit: { stage: 'idle', native: true,
                identity: { creatorVersion: session.version, projectPath: session.project } } });
        }
        const retry = await f.prepare('retry');
        assert.equal(retry.status, 'failed');
        assert.equal((await f.create('independent')).status, 'blocked');
        if (mode === 'submission') assert.equal(f.sessions.pending.audit.stage, 'submission');
        if (mode === 'native-recheck') assert.equal(f.sessions.pending.audit.native, true);
        assert.deepEqual(f.calls, ['creator']);
    });
}

for (const phase of ['probe', 'delay', 'observation']) {
    test('A05: stopping preparation during ' + phase + ' reports a clean stop on the original request', async t => {
        const gate = Promise.withResolvers();
        const f = await fixture(t, phase === 'observation' ? async (_session, { signal }) => {
            gate.resolve();
            await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
            return { status: 'stopped', cases: [], error: 'RUN_STOP_REQUESTED', buildSubmitted: false };
        } : undefined);
        f.state.wait = () => {
            if (phase === 'delay') { setImmediate(gate.resolve); return; }
            gate.resolve();
            return new Promise(() => {});
        };
        const result = await stopAtGate(f, gate);
        assert.equal(result.status, 'failed'); // No new definitions under the existing contract.
        assert.equal(result.requestId, 'take');
        assert.deepEqual(result.diagnostics, [{ code: 'CREATOR_PREPARATION_STOPPED', status: 'blocked',
            targetItemId: 'A', reason: '已停止获取用例' }]);
        assert.deepEqual(result.definitions, []);
        assert.equal(result.dispatchHold, undefined);
        assert.equal(result.sessionRef, undefined);
        assert.equal(result.actualTarget.state, 'disconnected');
        assert.deepEqual((await f.setup('queryLifecycle')).lifecycle, []);
        assert.deepEqual(f.calls, ['creator']);
        assert.equal((await f.create('independent')).status, 'created');
    });
}

for (const mode of ['pending-open', 'cleanup', 'real-error']) {
    test('A05: a stop request never masks ' + mode, async t => {
        const gate = Promise.withResolvers();
        const f = await fixture(t, async (session, { signal }) => {
            gate.resolve();
            await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
            if (mode === 'real-error') throw new Error('real-error');
            if (mode === 'pending-open') throw Object.assign(new Error('pending-open'), {
                outcome: 'unknown', startupAudit: { stage: 'builder-opening', buildSubmitted: false,
                    identity: { creatorVersion: session.version, projectPath: session.project } },
            });
            session.disconnect = () => { throw new Error('cleanup'); };
            return { status: 'stopped', cases: [], error: 'RUN_STOP_REQUESTED', buildSubmitted: false };
        });
        const result = await stopAtGate(f, gate);
        assert.equal(result.status, 'failed');
        assert.ok(result.diagnostics.some(d => d.reason === mode), JSON.stringify(result));
        assert.equal(result.diagnostics.some(d => d.code === 'CREATOR_PREPARATION_STOPPED'), false);
        if (mode !== 'real-error') assert.ok(result.dispatchHold);
    });
}

test('D08: temporary reads are never restored as blocking history', async t => {
    const f = await fixture(t);
    await f.prepare();
    const life = f.sessions.lifecycle;
    assert.equal(life.read('prepare-take'), undefined);
    life.write({ operationId: 'legacy', status: 'unknown', pending: [
        { operationId: 'old', stage: 'readiness', dispatch: 'not-opened' },
    ] }, true);
    const restarted = new CreatorSessions({ dataDirectory: f.dataDirectory });
    assert.deepEqual(restarted.lifecycle.snapshot(), []);
    assert.equal(restarted.session, undefined);
});

test('R2/B07: a durable resolution survives receipt rotation without clearing sibling holds', async t => {
    const { sessions, dataDirectory, target } = await fixture(t);
    const source = { ...target, taskId: 'task-X', requestId: 'r1' };
    const proofs = new Map();
    const restart = () => new CreatorSessions({ dataDirectory, dashboard: () => ({
        reconcileOperation: id => proofs.get(id),
    }) });
    await sessions.lifecycle.run('original', () => {
        for (const id of ['open-A', 'open-B']) sessions.lifecycle.hold(id, { id, stage: 'dashboard' }, undefined, source);
    });
    const receipt = id => ({ stage: 'dashboard', id, target: { version: target.version, project: target.projectPath,
        taskId: source.taskId }, receipt: { accepted: false } });
    const first = restart();
    proofs.set('open-A', receipt('open-A'));
    const path = first.lifecycle.acknowledgement;
    first.lifecycle.acknowledgement = () => join(dataDirectory, 'nonexistent', 'receipt');
    assert.equal((await first.recheck(first.pending.id)).length, 2, 'ack failure must leave both holds intact');
    first.lifecycle.acknowledgement = path;
    assert.deepEqual((await first.recheck(first.pending.id)).map(r => r.reason), ['open-B']);
    proofs.clear();
    const second = restart();
    assert.deepEqual(second.lifecycle.snapshot().map(r => r.reason), ['open-B']);
    proofs.set('open-B', receipt('open-B'));
    assert.deepEqual(await second.recheck(second.pending.id), []);
    proofs.clear();
    assert.equal(restart().lifecycle.read('original').status, 'settled');
    assert.deepEqual(restart().lifecycle.snapshot(), []);
});

test('C08: late project receipt reconciles the original request, never creates a second project', async t => {
    const f = await fixture(t);
    const { projectIdentity } = await import('../connectors/launcher/project.mjs');
    let proof;
    f.dashboard.createProjectFromTemplate = async input => {
        f.calls.push('create');
        await mkdir(input.projectPath);
        proof = { id: input.requestId, stage: 'project-create', target: { appPath: input.creatorPath,
            project: input.projectPath, version: input.version, template: input.template }, receipt: {
            project: input.projectPath, created: true, directoryIdentity: await projectIdentity(input.projectPath) } };
        throw Object.assign(new Error('lost'), { outcome: 'unknown' });
    };
    assert.equal((await f.create('once')).status, 'unknown');
    assert.equal((await f.create('once')).status, 'unknown');
    const query = async () => (await f.setup('getProjectCreationStatus', { requestId: 'once' })).items[0].values;
    f.dashboard.reconcileOperation = () => ({ ...proof, id: 'different' });
    assert.equal((await query()).status, 'unknown');
    f.dashboard.reconcileOperation = () => proof;
    assert.equal((await query()).creationReceiptId, 'once');
    assert.equal((await f.create('once')).status, 'created');
    assert.deepEqual(f.calls, ['create']);
    assert.deepEqual(f.sessions.lifecycle.snapshot(), []);
});

test('R9: a lost AGC acknowledgement survives a later version and requires both path and exact contents', async t => {
    const { createHash } = await import('node:crypto');
    const { writeFile } = await import('node:fs/promises');
    const { projectIdentity } = await import('../connectors/launcher/project.mjs');
    const { executionEvidence } = await import('../executor/recovery.mjs');
    const { prepareAgcMaterial } = await import('../executor/core/configuration/agc-material.js');
    const { sessions, target, dataDirectory, path } = await fixture(t);
    const project = target.projectPath;
    const destination = join(project, 'settings', 'agconnect-services.json');
    const source = path('input.json');
    await mkdir(join(project, 'settings'));
    await writeFile(source, '{}');
    const original = { ...target, pid: 10, startedAt: 'start', directoryIdentity: await projectIdentity(project) };
    const identity = { creatorVersion: target.version, projectPath: project };
    const other = { ...target, projectPath: path('372'), creatorPath: path('372') };
    let live = [{ pid: original.pid, startedAt: original.startedAt }];
    const restart = () => new CreatorSessions({ dataDirectory, processList: () => live });
    let sent = 0;
    await sessions.lifecycle.run('agc-action', async () => {
        const report = { identity, buildSubmitted: false, tasks: { idle: true, unchanged: true } };
        await assert.rejects(prepareAgcMaterial({
            projectPath: project, platformId: 'registered-fixture', material: { sourcePath: source },
            state: async () => ({ valid: !!sent, path: destination }),
            beginWrite(write) {
                sessions.lifecycle.stage('configuration', { ...original, pendingWrite: write });
                assert.equal(restart().pending.audit.pendingWrite.kind, 'agc');
                assert.equal(restart().pending.audit.pendingWrite.platformId, 'registered-fixture');
                Object.assign(report, { configurationPending: true, pendingWrite: write });
            },
            async importConfig(_, start) {
                start();
                sent++;
                await writeFile(destination, '{}');
                throw new Error('lost');
            },
        }), { code: 'AGC_IMPORT_UNCONFIRMED' });
        const audit = executionEvidence(report);
        assert.equal(audit.stage, 'configuration');
        assert.equal(audit.pendingWrite.sha256, createHash('sha256').update('{}').digest('hex'));
        sessions.lifecycle.hold('AGC', audit, undefined, original);
        assert.equal(sessions.afterFailure(other), 'continue');
        sessions.lifecycle.stage('connection', other);
        sessions.lifecycle.stage('starting', other);
        assert.equal(restart().lifecycle.holds.size, 2);
        sessions.lifecycle.stage('connected', other);
        assert.equal(restart().pending.source.projectPath, project);
    });
    const second = restart();
    await second.checkAdmission('execute', [other]);
    await assert.rejects(second.checkAdmission('execute', [target]), /配置/);
    live = [];
    await writeFile(destination, 'changed');
    await assert.rejects(second.checkAdmission('execute', [target]), /配置/);
    await writeFile(destination, '{}');
    await second.checkAdmission('execute', [target]);
    assert.equal(restart().pending, undefined);
    assert.equal(sent, 1);
});

test('R5: a busy native history cannot be released by an idle API queue alone', async t => {
    const { observeBuilder } = await import('../executor/core/execution/builder-observation.js');
    const { executionEvidence, checkRecovery } = await import('../executor/recovery.mjs');
    const { writeFile } = await import('node:fs/promises');
    const { sessions, target, state } = await fixture(t);
    state.ready = true;
    const session = await sessions.acquire(target, 'native');
    const report = await observeBuilder({
        host: { version: target.version, projectPath: target.projectPath },
        readQueue: () => ({ free: true, tasks: [] }),
        readNative: () => ({ idle: false }),
    });
    const audit = executionEvidence(report);
    assert.equal(audit.stage, 'idle');
    assert.equal(report.detachOnly, undefined);
    const folder = join(target.projectPath, 'profiles/v2/packages');
    await mkdir(folder, { recursive: true });
    const save = state => writeFile(join(folder, 'builder.json'), JSON.stringify({
        BuildTaskManager: { taskMap: { x: { id: 'x', state, options: {} } } },
    }));
    await save('building');
    assert.equal(await checkRecovery(session, audit, false), 'unknown');
    await save('success');
    assert.equal(await checkRecovery(session, audit, false), 'safe');
});

for (const mode of ['native-then-api', 'native-then-timeout', 'native-then-api-finished', 'api-then-native', 'changed-then-api']) {
    test('R15: preserve queue evidence after navigation, ' + mode, async t => {
        const { observeBuilder } = await import('../executor/core/execution/builder-observation.js');
        const { executionHold } = await import('../executor/core/execution/dispatch-order.js');
        const { executionEvidence } = await import('../executor/recovery.mjs');
        const { persistedTasks } = await import('../executor/adapters/creator3/task-evidence.js');
        const { isTerminalState } = await import('../executor/core/evidence/history-checks.js');
        const { writeFileSync } = await import('node:fs');
        const projectPath = await realpath(await mkdtemp(join(tmpdir(), 'creator-queue-')));
        t.after(() => rm(projectPath, { recursive: true, force: true }));
        const folder = join(projectPath, 'profiles/v2/packages');
        await mkdir(folder, { recursive: true });
        const save = state => writeFileSync(join(folder, 'builder.json'), JSON.stringify({
            BuildTaskManager: { taskMap: state ? { x: { id: 'x', state, options: {} } } : {} },
        }));
        save();
        const target = { version: '3.8.8', launchMode: 'direct', projectPath, creatorPath: projectPath };
        let connection = 'connected', apiFree = true, closes = 0;
        const session = { version: target.version, project: projectPath,
            status: () => ({ pid: 42, actualVersion: target.version, projectPath, state: connection,
                processState: connection === 'closed' ? 'closed' : 'running' }),
            connect() { connection = 'connected'; }, disconnect() { connection = 'disconnected'; return this.status(); },
            close() { closes++; connection = 'closed'; return this.status(); },
            page: { evaluate: () => ({ free: apiFree, queue: {} }) },
        };
        const sessions = new CreatorSessions({ direct: () => session, dataDirectory: join(projectPath, 'data') });
        await sessions.acquire(target, 'queue');
        let category = 'home', readsAfterCategory = 0, platformsOpened = 0;
        const root = { childFrames: () => [], evaluate: async () => true, locator(selector) {
            return { filter() { return this; }, first() { return this; }, async waitFor() {},
                allTextContents: () => [], evaluateAll: () => [], count: () => Number(selector.startsWith('.platform-card,')) };
        } };
        const report = await observeBuilder({ host: { version: target.version, projectPath, os: process.platform,
            builderUiVersion: '1', builderWebVersion: '1' }, view: { root },
            selections: [{ platform: { categoryId: 'native', platformId: 'web-desktop' }, steps: [] }], build: {}, run: { id: 'queue' },
            builder: { getSupportedPlatforms: () => ['web-desktop'] },
            readCatalog: () => ({ catalog: { categories: [{ id: 'native' }],
                platforms: [{ id: 'web-desktop', title: 'Web', categoryId: 'native', nativeEntry: true }] } }),
            readQueue() {
                if (category === 'home') return { free: true, tasks: [] };
                const count = ++readsAfterCategory;
                if (mode === 'api-then-native' && count === 1) return { free: false, tasks: [] };
                if (count === (mode === 'api-then-native' ? 2 : 1)) save(mode === 'changed-then-api' ? 'success' : 'building');
                if (count > 1 && mode === 'native-then-timeout') throw new Error('queue-timeout');
                return { free: count === 1 || mode === 'api-then-native', tasks: [] };
            },
            readNative() {
                const records = persistedTasks(projectPath);
                return { records, taskRecords: records, count: Object.keys(records).length,
                    idle: Object.values(records).every(task => isTerminalState(task.state)) };
            },
            readCategory: () => category, openCategory: value => { category = value; }, openPlatform: () => { platformsOpened++; },
        });
        assert.equal(report.buildSubmitted, false);
        assert.ok(readsAfterCategory > 1);
        assert.equal(platformsOpened, 0);
        assert.ok(executionHold(report));
        const audit = executionEvidence(report);
        if (mode === 'changed-then-api') {
            assert.equal(report.tasks.scopeChanged, true);
            assert.equal(audit.stage, 'observation');
        } else {
            assert.equal(audit.stage, 'idle');
            assert.equal(audit.native, true);
        }
        if (mode === 'native-then-api-finished') save('success');
        if (mode === 'api-then-native') sessions.hold('API busy', { stage: 'idle', identity: audit.identity });
        await sessions.release(executionHold(report), audit);
        if (mode === 'native-then-api-finished') {
            assert.equal(sessions.pending, undefined);
            await sessions.closeCurrent();
            assert.equal(closes, 1);
            return;
        }
        assert.ok(sessions.pending);
        await assert.rejects(sessions.closeCurrent(), /待核对/);
        assert.equal(closes, 0);
        if (mode === 'changed-then-api') {
            // Both sources are already idle, but the earlier task-set
            // mismatch cannot be reconciled by a generic idle check.
            await sessions.recheck(sessions.pending.id);
            assert.ok(sessions.pending);
            return;
        }
        await sessions.recheck(sessions.pending.id);
        assert.ok(sessions.pending);
        apiFree = false;
        save('success');
        await sessions.recheck(sessions.pending.id);
        assert.ok(sessions.pending);
        apiFree = true;
        await sessions.recheck(sessions.pending.id);
        assert.equal(sessions.pending, undefined);

        // Recovery is a fresh observation. A later API failure must not
        // replace the native check before an actual close is authorized.
        save('building');
        await assert.rejects(sessions.closeCurrent(), /队列状态再次变化/);
        assert.equal(sessions.pending.audit.native, true);
        save('success');
        await sessions.recheck(sessions.pending.id);
        assert.equal(sessions.pending, undefined);
        save('building');
        apiFree = false;
        await assert.rejects(sessions.closeCurrent(), /在途任务/);
        assert.equal(sessions.pending.audit.native, true);
        apiFree = true;
        await sessions.recheck(sessions.pending.id);
        assert.ok(sessions.pending);
        assert.equal(closes, 0);
        save('success');
        await sessions.recheck(sessions.pending.id);
        assert.equal(sessions.pending, undefined);
        await sessions.closeCurrent();
        assert.equal(closes, 1);
    });
}

test('A02: late ready probe crosses the old 15s budget, hung IPC respects a hard deadline', async () => {
    const { waitStartup } = await import('../executor/adapters/creator3/session.mjs');
    const real = Date.now;
    let elapsed = 0;
    try {
        Date.now = () => real() + elapsed;
        await waitStartup(() => { elapsed += 17000; return elapsed > 17000; }, 'import', undefined, Date.now() + 120000);
        assert.equal(elapsed, 34000);
    } finally { Date.now = real; }
    await assert.rejects(waitStartup(() => new Promise(() => {}), 'import', undefined, Date.now() + 15),
        { code: 'LAUNCH_TIMEOUT' });
});

test('D01: critical journal failure prevents dispatch and duplicate preparation cannot be replayed', async t => {
    const f = await fixture(t);
    const save = f.sessions.lifecycle.write;
    f.sessions.lifecycle.write = () => { throw new Error('disk full'); };
    assert.match((await f.prepare()).diagnostics[0].reason, /disk full/);
    assert.deepEqual(f.calls, []);
    f.sessions.lifecycle.write = save;
    await assert.rejects(f.prepare());
    assert.deepEqual(f.calls, []);
});

test('D01/D08: restart needs admission, paired intent and receipt, terminal linked tasks and original project', async t => {
    const f = await fixture(t);
    const { randomUUID } = await import('node:crypto');
    const { submissionJournal } = await import('../executor/storage/submissions.mjs');
    const { writeJson } = await import('../shared/json.mjs');
    const { projectIdentity } = await import('../connectors/launcher/project.mjs');
    const taskId = randomUUID(), requestId = 'run', previewId = 'build-plan';
    const root = f.path('reports'), directory = join(root, taskId);
    const projectPath = f.target.projectPath;
    const ref = { taskId, requestId, previewId };
    await writeJson(directory, 'admission.json', { ...ref, targets: [{ targetItemId: 'A', target: f.target }] });
    const source = { ...ref, pid: 42, startedAt: 'editor', targetItemId: 'A', version: f.target.version, projectPath,
        directoryIdentity: await projectIdentity(projectPath) };
    const manager = f.sessions.lifecycle;
    let path;
    const hooks = submissionJournal({ directory, ...ref, writeJson,
        onEvidence(_kind, relative) { path = relative; },
    })({ targetItemId: 'A', items: [{ id: 'case', target: 'web' }] });
    await hooks.beforeSubmit({ caseId: 'group', platformId: 'web', baselineTaskIds: [], outputPath: '/test', parametersDigest: 'd' });
    await manager.run('task-' + requestId, () => {
        manager.stage('submission', { ...source, submissionPath: path });
        manager.hold('lost reply', { stage: 'submission', identity: { creatorVersion: f.target.version, projectPath } }, undefined, source);
    });
    const restarted = new CreatorSessions({ dataDirectory: f.dataDirectory, outputDirectory: root, processList: () => [] });
    const id = restarted.pending.id;
    const history = state => writeJson(join(projectPath, 'profiles/v2/packages'), 'builder.json', {
        BuildTaskManager: { taskMap: { one: { id: 'one', state: 'success', options: {} }, two: { id: 'two', state, options: {} } } },
    });
    await history('success');
    assert.equal((await restarted.recheck(id)).length, 1);
    await hooks.onReceipt({ caseId: 'group', platformId: 'web', id: 'one', linkedTaskIds: ['two'], parametersMatch: true });
    await history('building');
    assert.equal((await restarted.recheck(id)).length, 1);
    await history('success');
    assert.deepEqual(await restarted.recheck(id), []);
    assert.deepEqual(f.calls, []);
});


test('R4: lack of close permission alone does not block verified use or a read-only check', async t => {
    const f = await fixture(t);
    const session = await f.sessions.acquire(f.target, 'first', { targetItemId: 'A', retainWindow: true });
    await f.sessions.release();
    session.inspectWindow = () => ({ automationOwned: true, safeToClose: false, reasons: ['frame-unreadable'] });
    f.state.ready = true;
    await f.sessions.checkOwnedTargets([f.target]);
    assert.deepEqual(f.calls, ['creator']);
    session.inspectWindow = () => ({ automationOwned: true, safeToClose: false, humanEditing: false,
        loginPending: false, reasons: [] });
    assert.equal(await f.sessions.acquire(f.target, 'retry'), session);
    assert.deepEqual(f.calls, ['creator']);
});

test('R4: losing observation during a cold start prevents the panel request', async t => {
    const f = await fixture(t);
    f.state.ready = true;
    const open = f.dashboard.openCreator;
    f.dashboard.openCreator = input => {
        const session = open(input);
        session.page.url = () => 'file:///fixture/main.html';
        session.browser.contexts = () => [{ pages: () => [] }];
        session.inspectWindow = () => ({ automationOwned: true, reasons: ['frame-changed'], safeToClose: false });
        return session;
    };
    const result = await f.prepare();
    assert.match(result.diagnostics[0].reason, /无法确认原窗口/);
    assert.equal(result.dispatchHold, undefined);
    assert.deepEqual(f.calls, ['creator']);
});

test('Creator 3.8.4 cold preparation can open Builder and reach catalog reads with positive Builder evidence', async t => {
    const f = await fixture(t);
    f.state.ready = true;
    const open = f.dashboard.openCreator;
    f.dashboard.openCreator = input => {
        const session = open(input);
        session.inspectWindow = () => ({ automationOwned: true, humanEditing: false, loginPending: false, safeToClose: false, reasons: [] });
        const root = {
            locator: () => ({ filter() { return this; }, first() { return this; }, async waitFor() {} }),
            evaluate(_fn, args) {
                if (args?.kind === 'platforms') {
                    f.calls.push('read-platforms');
                    throw new Error('OBSERVATION_CATALOG_UNAVAILABLE');
                }
                return { creatorVersion: input.version, builderUiVersion: 'fixture', modulePath: '/fixture/creator.js' };
            },
        };
        const panel = { url: () => 'file:///fixture/sub.html', mainFrame: () => root, setDefaultTimeout() {} };
        session.page.url = () => 'file:///fixture/main.html';
        const evaluate = session.page.evaluate;
        let opened = false;
        session.page.evaluate = async fn => {
            if (String(fn).includes('Panel.open')) {
                f.calls.push('open-builder');
                opened = true;
                return;
            }
            return evaluate(fn);
        };
        session.browser.contexts = () => [{ pages: () => opened ? [panel] : [] }];
        return session;
    };
    const result = await f.prepare();
    assert.equal(result.status, 'failed'); // The fake catalog was deliberately unavailable.
    assert.equal(result.dispatchHold, undefined);
    assert.deepEqual(f.calls, ['creator', 'open-builder', 'read-platforms']);
    assert.deepEqual((await f.setup('queryLifecycle')).lifecycle, []);
});

test('B07: active queue and unknown submission are not downgraded to ordinary read failures', async t => {
    const f = await fixture(t);
    f.state.ready = true;
    f.state.wait = () => { throw new Error('read'); };
    f.state.idle = false;
    const result = await f.prepare();
    assert.equal(result.dispatchHold.lifecycle.stage, 'idle');
    f.sessions.hold('unknown submission', { stage: 'submission' });
    f.state.idle = true;
    const { lifecycle } = await f.setup('recheckLifecycle', { operationId: result.dispatchHold.lifecycle.operationId });
    assert.deepEqual(lifecycle.map(row => row.reason), ['unknown submission']);
    assert.equal((await f.create('unknown')).status, 'blocked');
});

test('B: connection queue isolates a pending Dashboard creation from an independent direct project', async t => {
    const f = await fixture(t);
    const { writeFile } = await import('node:fs/promises');
    await mkdir(f.path('Hello/assets'));
    await writeFile(f.path('Hello/package.json'), JSON.stringify({ creator: { version: f.target.version } }));
    f.dashboard.createProjectFromTemplate = () => {
        f.calls.push('create');
        throw Object.assign(new Error('lost creation'), { outcome: 'unknown' });
    };
    f.dashboard.disconnect = () => {};
    f.sessions.assertIdle = () => {};
    f.sessions.startCreator = input => {
        const session = f.dashboard.openCreator(input);
        const status = session.status;
        session.status = () => ({ ...status(), taskId: input.taskId, versionItemId: input.versionItemId });
        session.close = () => {
            f.calls.push('close');
            return { ...session.status(), state: 'closed', processState: 'closed' };
        };
        return session;
    };
    const request = { requestId: 'queue', chainId: 'connect', title: 'queue',
        collection: { id: 'set', title: 'queue', pluginId: 'creator-build', chainId: 'connect', revision: '1', cases: [] },
        target: { versionItems: [
            { ...f.target, versionItemId: 'A', template: 'hello-world', projectPath: f.path('new'), cleanup: 'close' },
            { ...f.target, versionItemId: 'B', launchMode: 'direct', cleanup: 'close' },
        ] } };
    const preview = await f.plugin.preview(request);
    assert.equal(preview.canStart, true, preview.reason);
    const task = await f.plugin.start(preview.id);
    for (let i = 0; i < 100; i++) {
        const detail = await f.plugin.detail(task.id);
        if (detail.record) {
            assert.equal(detail.task.outcome, 'unknown');
            assert.deepEqual(detail.task.actualTarget.versionItems.map(row => row.state), ['unknown','closed']);
            assert.deepEqual(f.calls, ['create','creator','close']);
            assert.equal(f.sessions.pending.audit.stage, 'project-create');
            await f.plugin.shutdown();
            return;
        }
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('no queue report');
});

test('silent Builder IPC ends a read without a second queue wait or a durable hold', async t => {
    const { prepareCases } = await import('../executor/index.mjs');
    const requests = [];
    const session = { version: '3.8.4', browser: {}, status: () => ({ state: 'connected' }),
        page: { evaluate(fn) {
            requests.push(String(fn).includes('query-builder-web') ? 'extension' : 'unexpected');
            return new Promise(() => {});
        } } };
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
    const done = assert.rejects(prepareCases(session), error =>
        error.code === 'LAUNCH_TIMEOUT' && error.outcome === 'blocked' && error.preserve === true &&
        !error.startupAudit && /BUILDER_EXTENSION_NOT_READY/.test(error.message));
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(8000);
    await done;
    assert.deepEqual(requests, ['extension']);
});

test('a responsive project import can outlast a single read, stop interrupts a queue fallback', async () => {
    const { waitStartup } = await import('../executor/adapters/creator3/session.mjs');
    const { prepareCases } = await import('../executor/index.mjs');
    const now = Date.now;
    let elapsed = 0;
    try {
        Date.now = () => now() + elapsed;
        await waitStartup(() => { elapsed += 6000; return elapsed >= 12000; },
            'CREATOR_PROJECT_NOT_READY', undefined, Date.now() + 120000);
    } finally { Date.now = now; }
    assert.equal(elapsed, 12000);
    const controller = new AbortController();
    const waiting = Promise.withResolvers();
    const session = { version: '3.8.4', browser: {}, status: () => ({ state: 'connected' }),
        page: { evaluate(fn) {
            if (String(fn).includes('query-builder-web')) throw new Error('extension failed');
            waiting.resolve();
            return new Promise(() => {});
        } } };
    const done = assert.rejects(prepareCases(session, { signal: controller.signal }), { outcome: 'stopped' });
    await waiting.promise;
    controller.abort();
    await done;
});

test('a pending Builder open never reconnects A when admitting an independent B, even across restart', async t => {
    const f = await fixture(t);
    const a = await f.sessions.acquire(f.target, 'opener', { targetItemId: 'A', requestId: 'first' });
    await f.sessions.release();
    let reconnects = 0;
    a.connect = () => { reconnects++; throw new Error('A is offline'); };
    const b = { ...f.target, version: '3.7.2', projectPath: f.path('Other'), creatorPath: f.path('372') };
    const audit = { stage: 'builder-opening', buildSubmitted: false,
        identity: { pid: a.status().pid, creatorVersion: a.version, projectPath: a.project } };
    await f.sessions.lifecycle.run('unconfirmed-open', () => f.sessions.hold('lost open', audit, a));
    for (const sessions of [f.sessions, new CreatorSessions({ dataDirectory: f.dataDirectory })]) {
        await sessions.checkAdmission('prepare', [b]);
        assert.equal(sessions.pendingFor([b]), undefined);
        assert.equal(sessions.afterFailure(b), 'continue');
        assert.ok(sessions.pendingFor([f.target]));
        assert.ok(sessions.pendingFor([{ ...b, projectPath: f.path('alias') }]));
        sessions.hold('submission receipt lost', { stage: 'submission' });
        assert.equal(sessions.afterFailure(b), 'stop');
    }
    assert.equal(reconnects, 0);
});

for (const configured of [false, true]) test('B finishes independently of ' +
    (configured ? 'a configured A that must stay open' : 'an optional inspection of temporary A'), async t => {
    const f = await fixture(t, async session => ({ status: 'passed', buildSubmitted: false,
        tasks: { idle: true, unchanged: true }, restoration: { status: 'passed' },
        identity: { projectPath: session.project, creatorVersion: session.version },
        cases: [{ platform: { categoryId: 'native', platformId: 'web-desktop' }, title: 'Web', editableFields: [], steps: [] }] }));
    f.state.ready = true;
    if (configured) assert.equal((await f.prepare()).status, 'ready');
    else {
        const input = { draftId: 'main', targetItemId: 'A', bindingRev: 1, requestId: 'temporary', target: f.target };
        await f.sessions.beginPreparation(input);
        const handle = await f.sessions.acquire(f.target, 'temporary', input);
        f.sessions.completePreparation(input, handle);
        await f.sessions.release();
    }
    const original = f.sessions.session;
    const gate = Promise.withResolvers();
    const order = [];
    original.connect = async () => { order.push('A-inspect'); await gate.promise; throw new Error('unresponsive A'); };
    const projectPath = f.path('Other');
    await mkdir(projectPath);
    const b = { ...f.target, version: '3.7.2', projectPath, creatorPath: f.path('372') };
    const prepare = f.dashboard.openCreator;
    f.dashboard.openCreator = input => { order.push('B-open'); return prepare(input); };
    try {
        const result = await f.plugin.prepareCases({ chainId: 'build', target: b, targetItemId: 'B', requestId: 'second' },
            { chainId: 'build', draftId: 'main', bindingRev: 1, inputRev: 2 });
        assert.equal(result.status, 'ready');
        assert.deepEqual(order, configured ? ['B-open'] : ['B-open', 'A-inspect']);
        assert.equal(f.sessions.retiring.size, configured ? 0 : 1);
    } finally { gate.resolve(); await Promise.all(f.sessions.retiring); }
    assert.equal(f.sessions.pending, undefined);
    assert.equal(original.status().state, 'disconnected');
});

test('a disconnect failure cannot leak a successful preparation reference into a failed response', async t => {
    const f = await fixture(t, async session => {
        session.disconnect = async () => { throw new Error('detach failed'); };
        return { status: 'passed', buildSubmitted: false, tasks: { unchanged: true, idle: true },
            identity: { creatorVersion: session.version, projectPath: session.project },
            cases: [{ platform: { categoryId: 'native', platformId: 'web-desktop' }, title: 'Web', editableFields: [], steps: [] }] };
    });
    const result = await f.prepare();
    assert.equal(result.status, 'failed');
    assert.equal(result.sessionRef, undefined);
    assert.ok(result.instanceRef);
    assert.deepEqual(result.definitions, []);
    assert.equal(f.sessions.registry.lastPreparation('main'), null);
});
