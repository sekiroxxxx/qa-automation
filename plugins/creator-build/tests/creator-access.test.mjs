import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { assertBuilderIdle, createCaseExecution, prepareVersionBuild } from '../executor/index.mjs';
import { CreatorSessions } from '../executor/session.mjs';
import { createCreatorApplication } from '../executor/application/creator-application.mjs';
import { verifyLive } from '../executor/application/task-uses.mjs';
import { executeVersions } from '../plugin/version-execution.mjs';

// The observer is deliberately given no sessions, page, task controller or executor.
function readVersion(reader) {
    try {
        const { actualVersion, projectPath, pid } = reader.identity();
        return { actualVersion, projectPath, pid };
    } finally { reader.release(); }
}

function fixture() {
    const target = { creatorPath: resolve('Creator.app'), projectPath: resolve('Project'),
        version: '3.8.8', launchMode: 'direct' };
    const trace = [];
    const config = { state: 'connected', pid: 101, edits: 0 };
    const session = {
        startedAt: 'start-1', directoryIdentity: 'dir-1', page: {}, browser: {},
        project: target.projectPath, version: target.version,
        status: () => ({ taskId: config.taskId, versionItemId: 'A', state: config.state,
            processState: config.processState ?? 'running', pid: config.pid, actualVersion: target.version,
            projectPath: session.project, connectionGeneration: 1 }),
        connect() { trace.push('connect'); config.state = 'connected'; return session; },
        inspectWindow() {
            trace.push('inspect');
            config.duringCheck?.();
            if (config.idleWindow) return { automationOwned: true, loginPending: false, humanEditing: false,
                safeToClose: true, reasons: [], builderEdits: 0 };
            return { automationOwned: true, loginPending: false, humanEditing: true, safeToClose: false,
                reasons: ['input-observed'], builderEdits: config.edits };
        },
        disconnect() { trace.push('disconnect'); config.state = 'disconnected'; return session.status(); },
        handoff() { trace.push('handoff'); config.state = 'handed-off'; return session.status(); },
        close(options) { assert.equal(options.requireSafe, true); trace.push('close'); config.state = 'closed'; return session.status(); },
    };
    const sessions = new CreatorSessions({
        direct(input) { trace.push('launch'); config.taskId = input.taskId; return session; },
        assertIdle() { trace.push('idle'); if (config.busy) throw new Error('queue busy'); },
    });
    const ref = { taskId: 'job', requestId: 'request', targetItemId: 'A' };
    const register = () => sessions.registerTaskTargets({ ...ref, targets: [{ target, targetItemId: 'A' }] })[0];
    return { sessions, session, target, trace, config, register, ref };
}

test('reader returns its use before the Builder gets the same verified target', async () => {
    const { sessions, session, target, trace, config, register, ref } = fixture();
    const use = register();
    const offer = await sessions.openTarget(target, ref.taskId, { targetItemId: 'A' });
    const stale = offer.reader;
    assert.deepEqual(Object.keys(stale), ['identity', 'release']);
    assert.ok(Object.isFrozen(stale.identity()));
    assert.equal(sessions.registry.isInUse(session), true);
    await assert.rejects(sessions.acquire(target, 'other'), /读取身份/);
    await assert.rejects(sessions.registry.dispose(session, undefined, session.close), /持有/);
    assert.deepEqual(readVersion(stale), { actualVersion: target.version, projectPath: target.projectPath, pid: 101 });
    assert.deepEqual(trace, ['launch']);
    config.duringCheck = () => assert.throws(() => stale.identity(), /已结束/);
    const build = await offer.takeForBuild();
    assert.notEqual(build, session);
    assert.ok(Object.isFrozen(build));
    assert.deepEqual(trace, ['launch', 'inspect']);
    verifyLive(build, target);
    assert.equal(sessions.registry.usageId(session), use.usageId);
    assert.throws(() => stale.identity(), /已结束/);
    assert.equal(stale.release(), false);
    await assert.rejects(offer.takeForBuild(), error => error.expiredUse && !error.session);
    for (const op of ['close', 'connect', 'disconnect', 'page', 'browser', 'write']) assert.equal(stale[op], undefined);
    await assert.rejects(sessions.registry.dispose(session, 'expired', session.close), /已结束/);
    assert.throws(() => sessions.finishTaskTarget({ ...ref, usageId: 'expired' }), /不一致/);
    assert.equal(sessions.registry.usageId(session), use.usageId);
    sessions.finishTaskTarget(ref);
    assert.equal(sessions.registry.usageId(session), undefined);
    assert.equal(config.state, 'connected');
    await sessions.release();
    assert.equal(config.state, 'disconnected');
    await sessions.handoff();
    assert.equal(config.state, 'handed-off');
    assert.ok(!trace.includes('close'));
});

test('pure waiting connection reads a busy editor, a later close still checks the queue', async () => {
    const { sessions, target, trace, config } = fixture();
    const item = { ...target, versionItemId: 'A', cleanup: 'wait' };
    await sessions.acquire(target, 'first');
    await sessions.release();
    config.busy = true;
    config.edits = 1;
    const application = createCreatorApplication({ sessions, planFor: request => ({
        request, queue: [item], preview: { id: 'connect-preview', canStart: true },
    }) });
    const preview = await application.preview({ chainId: 'connect', requestId: 'inspect', target: {} });
    assert.equal(preview.canStart, true, preview.reason);
    const queue = await sessions.openVersionItem(item, 'inspect', () => {});
    assert.equal(queue.status().pid, 101);
    await queue.disconnect();
    assert.equal((await queue.connect()).page, undefined);
    assert.ok(!trace.includes('inspect') && !trace.includes('idle'));
    await assert.rejects(queue.close(), /queue busy/);
    assert.ok(trace.includes('idle') && !trace.includes('close'));
});

for (const [name, change] of Object.entries({
    'new window': f => f.session.page = {},
    'same PID reused': f => f.session.startedAt = 'start-2',
    'directory replaced': f => f.session.directoryIdentity = 'dir-2',
    'project changed': f => f.session.project = resolve('Other'),
    'installation changed': f => f.target.creatorPath = resolve('New.app'),
    'manual handoff': f => f.config.state = 'handed-off',
    'actual edit': f => f.config.edits++,
    'pending submission': f => f.sessions.hold('待核对', { stage: 'submission', buildSubmitted: true }),
    'window replaced during recheck': f => f.config.duringCheck = () => f.session.page = {},
    'stopped during recheck': (f, abort) => f.config.duringCheck = () => abort.abort(),
})) test('no substitution, reissue or close on ' + name, async () => {
    const f = fixture(), abort = new AbortController();
    f.register();
    const offer = await f.sessions.openTarget(f.target, 'job', { targetItemId: 'A', signal: abort.signal });
    const stale = offer.reader;
    readVersion(stale);
    change(f, abort);
    await assert.rejects(offer.takeForBuild(), error =>
        !error.session && error.preserve && error.outcome === (abort.signal.aborted ? 'stopped' : 'blocked'));
    assert.throws(() => stale.identity(), /已结束/);
    assert.equal(f.sessions.registry.usageId(f.session), undefined);
    assert.deepEqual(f.trace.filter(action => action !== 'inspect'), ['launch']);
});

test('failed or cancelled observations cannot grant access', async () => {
    const { sessions, session, target, config } = fixture();
    const offer = await sessions.openTarget(target, 'job');
    config.pid++;
    assert.throws(() => readVersion(offer.reader), error => !error.session && !error.cause && /身份已失效/.test(error.message));
    offer.cancel();
    assert.equal(sessions.registry.isInUse(session), false);
    await assert.rejects(offer.takeForBuild(), error => error.expiredUse && !error.session);
});

for (const registered of [false, true]) test('expired queue has no authority, registered=' + registered, async () => {
    const { sessions, target, trace, register, ref, session } = fixture();
    if (registered) register();
    const old = await sessions.openVersionItem({ ...target, versionItemId: 'A' }, ref.taskId);
    const original = sessions.registry.usageId(session);
    assert.ok(original);
    if (registered) sessions.finishTaskTarget(ref);
    else sessions.registry.releaseLocal(session, original);
    const next = sessions.registry.attachLocal(session, target);
    assert.notEqual(next, original);
    for (const op of ['disconnect','connect','close','handoff']) await assert.rejects(old[op](), /已结束/);
    sessions.registry.releaseLocal(session, original);
    assert.equal(sessions.registry.usageId(session), next);
    assert.deepEqual(trace, ['launch']);
});

test('real version runner safely retires its prior window, dispatches one offline group and retains this one', async t => {
    const f = fixture();
    const directory = await mkdtemp(join(tmpdir(), 'creator-access-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const { target, sessions, ref, trace, config } = f;
    const prior = fixture();
    prior.target.projectPath = prior.session.project = resolve('Previous');
    prior.config.pid = 100;
    prior.config.idleWindow = true;
    const launch = sessions.startCreator;
    const check = sessions.assertIdle;
    sessions.assertIdle = owned => owned === prior.session ? prior.sessions.assertIdle(owned) : check(owned);
    sessions.startCreator = prior.sessions.startCreator;
    await sessions.acquire(prior.target, 'previous');
    await sessions.release();
    sessions.startCreator = launch;
    const use = f.register();
    const row = { versionItemId: 'A', state: 'pending' };
    const group = { targetItemId: 'A', groupId: 'g', status: 'pending', checks: [], evidence: [] };
    const task = { id: ref.taskId, requestId: ref.requestId, targetUses: sessions.taskTargetUses(ref),
        actualTarget: { versionItems: [row] }, counts: { completed: 0 }, groups: [group], items: [], errors: [] };
    const platform = { platformId: 'web-desktop' };
    config.duringCheck = () => assert.equal(row.pid, 101);
    let executed;
    const unit = { members: [], selection: { platform }, async execute(owned) {
        executed = owned;
        assert.notEqual(owned, f.session);
        assert.equal(owned.page, undefined);
        assert.equal(owned.close, undefined);
        verifyLive(owned, target);
        assert.equal(sessions.registry.usageId(f.session), use.usageId);
        await sessions.assertIdle(owned);
        trace.push('dispatch');
        return { buildSubmitted: true, identity: { creatorVersion: target.version }, tasks: { idle: true },
            execution: { status: 'finished', cases: [{ platform, outcome: 'passed', task: { id: 'fixture', state: 'success' },
                submission: { status: 'submitted', receipt: { id: 'fixture' } } }] } };
    } };
    await executeVersions({ task, directory, abort: new AbortController() },
        { targets: [{ target, targetItemId: 'A', groups: [unit] }] }, sessions, [], () => {});
    assert.equal(task.outcome, 'passed', task.errors.join(', '));
    assert.deepEqual(prior.trace, ['launch', 'disconnect', 'connect', 'idle', 'close']);
    assert.deepEqual(trace.filter(x => ['launch', 'dispatch', 'close'].includes(x)), ['launch', 'dispatch']);
    assert.equal(row.cleanupState, 'retained');
    assert.throws(() => executed.status(), { expiredUse: true });
    assert.equal(config.state, 'disconnected');
});

test('reading another target parks an unretained editor without checking or closing its Builder', async () => {
    const a = fixture(), b = fixture();
    b.target.projectPath = b.session.project = resolve('ProjectB');
    b.config.pid = 102;
    const sessions = a.sessions;
    await sessions.acquire(a.target, 'initial');
    a.config.busy = true;
    sessions.startCreator = b.sessions.startCreator;
    const offer = await sessions.openTarget(b.target, 'read-b', { targetItemId: 'B' });
    assert.equal(readVersion(offer.reader).pid, 102);
    offer.cancel();
    assert.deepEqual(a.trace, ['launch', 'disconnect']);
    assert.deepEqual(b.trace, ['launch']);
    assert.equal(a.config.state, 'disconnected');
    assert.equal([...sessions.retainedVersions.values()].some(entry => entry.session === a.session), true);
});

test('a finished build cannot inspect, submit or close through the next use of the same launcher', async () => {
    const { sessions, session, target, trace } = fixture();
    // Only the trusted Builder adapter can reach this page.
    let reads = 0;
    session.page.evaluate = async () => { reads++; return { free: true, queue: {} }; };
    const execution = createCaseExecution({ cases: [{
        platform: { categoryId: 'game', platformId: 'web-desktop' }, steps: [], useCurrentConfiguration: true,
    }] }, { expectedTarget: target });
    async function take(taskId) {
        const ref = { taskId, requestId: 'request-' + taskId, targetItemId: 'A' };
        sessions.registerTaskTargets({ ...ref, targets: [{ target, targetItemId: 'A' }] });
        const offer = await sessions.openTarget(target, taskId, { targetItemId: 'A', retainWindow: true });
        readVersion(offer.reader);
        const use = await offer.takeForBuild();
        assert.equal(use.status().pid, 101);
        assert.equal(sessions.session, session);
        return { use, ref };
    }
    const first = await take('first');
    await assertBuilderIdle(first.use);
    sessions.finishTaskTarget(first.ref);
    assert.throws(() => first.use.status(), { expiredUse: true });
    const next = await take('next');
    assert.notEqual(first.use, next.use);
    for (const op of ['close','connect','disconnect','handoff','unbind','page','browser','release'])
        assert.equal(first.use[op], undefined);
    await assert.rejects(assertBuilderIdle(first.use), { expiredUse: true });
    await assert.rejects(execution(first.use), { expiredUse: true });
    await assert.rejects(prepareVersionBuild(first.use, { targetItemId: 'A', expectedTarget: target }), { expiredUse: true });
    assert.equal(reads, 1);
    await assertBuilderIdle(next.use);
    assert.equal(reads, 2);
    assert.equal(trace.filter(x => x === 'launch').length, 1);
    assert.ok(!trace.includes('close') && !trace.includes('disconnect'));
    verifyLive(next.use, target);
    sessions.finishTaskTarget(next.ref);
    await sessions.release();
});

for (const disconnectFails of [false, true]) test('pending submission keeps reconciliation, not build access; disconnect fails=' + disconnectFails, async t => {
    const { sessions, session, target, ref, register, trace } = fixture();
    const directory = await mkdtemp(join(tmpdir(), 'creator-pending-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const { taskId, targetItemId, requestId } = ref;
    const { usageId } = register();
    const task = { id: taskId, requestId, targetUses: sessions.taskTargetUses(ref),
        actualTarget: { versionItems: [{ versionItemId: targetItemId }] }, counts: { completed: 0 },
        groups: [{ targetItemId, groupId: 'g', status: 'pending', evidence: [] }], items: [], errors: [] };
    let old, reads = 0, checks = 0, settled = false;
    session.page.evaluate = async () => { reads++; return { free: true, queue: {} }; };
    const disconnect = session.disconnect;
    if (disconnectFails) session.disconnect = () => { throw new Error('disconnect failed'); };
    const platform = { categoryId: 'game', platformId: 'web-desktop' };
    const unit = { members: [], selection: { platform }, async execute(use) {
        old = use;
        trace.push('dispatch');
        await assertBuilderIdle(use);
        return { identity: { creatorVersion: target.version, projectPath: target.projectPath },
            buildSubmitted: null, recheckBuild() { checks++; return settled; } };
    } };
    await executeVersions({ task, directory, abort: new AbortController() },
        { targets: [{ target, targetItemId, groups: [unit] }] }, sessions, [], () => {});
    assert.equal(task.outcome, 'unknown');
    assert.equal(sessions.registry.usageId(session), usageId);
    const pending = sessions.pendingFor([target]);
    assert.equal(pending.audit.stage, 'submission');
    assert.equal(checks, 1);
    if (disconnectFails) assert.equal(pending.detail, 'disconnect failed');
    const before = reads;
    await assert.rejects(assertBuilderIdle(old), { expiredUse: true });
    await assert.rejects(prepareVersionBuild(old, { targetItemId, expectedTarget: target }), { expiredUse: true });
    const execute = createCaseExecution({ cases: [{ platform, steps: [], useCurrentConfiguration: true }] }, { expectedTarget: target });
    await assert.rejects(execute(old), { expiredUse: true });
    assert.equal(reads, before);
    assert.equal(sessions.pendingFor([target]), pending);
    assert.equal(sessions.queryTaskTarget(ref).status, 'attached');

    session.disconnect = disconnect;
    settled = true;
    await sessions.recheck(pending.id);
    assert.equal(checks, 2);
    assert.equal(sessions.queryTaskTarget(ref).status, 'released');
    assert.ok(!sessions.pendingFor([target]));
    assert.throws(() => old.status(), { expiredUse: true });
    assert.deepEqual(trace.filter(x => ['launch', 'dispatch', 'close'].includes(x)), ['launch', 'dispatch']);
});

for (const phase of ['read', 'take', 'claim', 'pending', 'read-query', 'take-query', 'read-detach', 'read-still-connected-query']) {
    test('version handoff: ' + phase + ' before attach', async t => {
        const { sessions, session, target, config, ref, register, trace } = fixture();
        const open = sessions.openTarget.bind(sessions);
        let first;
        sessions.openTarget = async (...args) => {
            const offer = await open(...args);
            if (!first) {
                first = offer;
                if (phase.startsWith('read')) session.page = {};
                if (phase.startsWith('take')) config.duringCheck = () => { session.page = {}; };
                if (phase.endsWith('-query') || phase === 'read-detach') {
                    const detach = session.disconnect;
                    t.mock.method(session, 'disconnect', () => {
                        if (phase !== 'read-detach') {
                            detach();
                            config.processState = 'unknown';
                        }
                        throw Object.assign(Error('session-detach'), { outcome: 'unknown', session });
                    }, { times: 1 });
                }
                if (phase === 'claim') {
                    const attach = sessions.registry.attachTaskTarget.bind(sessions.registry);
                    t.mock.method(sessions.registry, 'attachTaskTarget', (...params) => {
                        config.state = 'disconnected';
                        return attach(...params);
                    }, { times: 1 });
                }
                if (phase === 'pending') sessions.hold('original', { stage: 'submission', buildSubmitted: true });
            }
            return offer;
        };
        register();
        const task = { id: ref.taskId, requestId: ref.requestId, targetUses: sessions.taskTargetUses(ref),
            actualTarget: { versionItems: [{ versionItemId: 'A' }] }, counts: { completed: 0 },
            groups: [{ targetItemId: 'A', groupId: 'g', status: 'pending', evidence: [] }], items: [], errors: [] };
        const unit = { async execute() { trace.push('unexpected dispatch'); } };
        await executeVersions({ task, abort: new AbortController() },
            { targets: [{ target, targetItemId: 'A', groups: [unit] }] }, sessions, [], () => {});
        sessions.releaseQueuedTargets(ref);
        assert.throws(() => first.reader.identity());
        assert.ok(!trace.some(x => ['close', 'handoff', 'unexpected dispatch'].includes(x)));
        if (phase === 'read-detach') {
            assert.equal(config.state, 'connected');
            assert.ok(sessions.pending);
            return;
        }
        assert.equal(config.state, 'disconnected');
        if (phase === 'pending') {
            assert.equal(sessions.pending.audit.stage, 'submission');
            await assert.rejects(sessions.checkAdmission('execute', [target]), /现场待确认/);
            return;
        }
        assert.equal(task.outcome, 'blocked');
        assert.equal(sessions.queryTaskTarget(ref).status, 'released');
        assert.equal(sessions.pending, undefined);
        assert.equal(sessions.registry.isInUse(session), false);
        if (phase.endsWith('-query')) {
            assert.equal(task.actualTarget.versionItems[0].processState, 'unknown');
            assert.equal(sessions.handleFor(sessions.registry.sessionId(session)), session);
            const app = createCreatorApplication({ sessions, planFor: request => ({
                request, target: request.target, preview: { id: request.requestId, canStart: true },
            }) });
            const preview = (requestId, target) => app.preview({ chainId: 'build', requestId, target });
            const unavailable = () => { throw Error('process unavailable'); };
            session.checkProcess = unavailable;
            const connect = t.mock.method(session, 'connect', unavailable);
            const disconnect = t.mock.method(session, 'disconnect', unavailable);
            assert.equal((await preview('unverified', target)).canStart, false);
            assert.equal(sessions.pending, undefined);
            assert.equal((await preview('other', { ...target, projectPath: resolve('Independent') })).canStart, true);
            connect.mock.restore();
            disconnect.mock.restore();
            // The process query may recover before preview, then fail again
            // after the idle check. A failed disconnect must still be held.
            session.checkProcess = () => config.processState = 'running';
            const detach = session.disconnect;
            t.mock.method(session, 'disconnect', () => {
                if (phase !== 'read-still-connected-query') detach();
                config.processState = 'unknown';
                throw Object.assign(Error('preview detach'), { outcome: 'unknown', session });
            }, { times: 1 });
            assert.equal((await preview('lost-again', target)).canStart, false);
            assert.equal(trace.at(-1), phase === 'read-still-connected-query' ? 'idle' : 'disconnect');
            assert.ok(!trace.some(x => ['close', 'handoff', 'unexpected dispatch'].includes(x)));
            assert.equal(trace.filter(x => x === 'launch').length, 1);
            if (phase === 'read-still-connected-query') {
                assert.equal(config.state, 'connected');
                assert.ok(sessions.pending);
                return;
            }
            assert.equal(config.state, 'disconnected');
            assert.equal(sessions.pending, undefined);
            assert.equal((await preview('other-again', { ...target, projectPath: resolve('Independent') })).canStart, true);
            session.checkProcess = () => {
                if (phase === 'read-query') return config.processState = 'running';
                config.state = 'closed';
                return config.processState = 'closed';
            };
            assert.equal((await preview('verified', target)).canStart, true);
            if (phase === 'take-query') {
                // Only a fresh request that has confirmed the old PID exited can launch again.
                t.mock.method(sessions, 'startCreator', input => {
                    assert.equal(input.taskId, 'next');
                    assert.equal(config.processState, 'closed');
                    trace.push('launch');
                    const replacement = fixture();
                    Object.assign(replacement.config, { pid: 102, taskId: input.taskId });
                    return replacement.session;
                });
            }
        }
        config.duringCheck = undefined;
        const next = { taskId: 'next', requestId: 'next-request', targetItemId: 'A' };
        sessions.registerTaskTargets({ ...next, targets: [{ target, targetItemId: 'A' }] });
        const fresh = await sessions.openTarget(target, next.taskId, { targetItemId: 'A' });
        assert.equal(readVersion(fresh.reader).pid, phase === 'take-query' ? 102 : 101);
        const build = await fresh.takeForBuild();
        verifyLive(build, target);
        assert.equal(trace.filter(x => x === 'launch').length, phase === 'take-query' ? 2 : 1);
        if (phase === 'read-query') assert.ok(trace.includes('connect'));
        fresh.cancel();
        sessions.finishTaskTarget(next);
        await sessions.release();
    });
}
