import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CreatorSessions } from '../executor/session.mjs';
import { createPlugin } from '../plugin/index.mjs';
import { sessionActions } from '../plugin/session-actions.mjs';

const target = name => ({ launchMode: 'direct', version: '3.8.8', creatorPath: resolve('/test/Creator.app'), projectPath: resolve('/' + name) });
const safe = { automationOwned: true, humanEditing: false, loginPending: false, safeToClose: true, reasons: [] };
const stop = { taskId: 'T', requestId: 'start' };
const key = targetItemId => ({ ...stop, targetItemId });
const ids = ref => ({ sessionId: ref.sessionId, referenceId: ref.referenceId });

function fixture() {
    const calls = [], windows = [];
    const options = { evidence: safe, connects: 0, probes: 0, processChecks: 0 };
    const sessions = new CreatorSessions({
        async assertIdle() { if (options.busy) throw new Error('active'); },
        async direct(input) {
            let state = 'connected';
            const pid = windows.length + 11;
            const handle = {
                project: input.projectPath, version: input.version,
                status: () => ({ state, actualVersion: input.version, projectPath: input.projectPath,
                    processState: state === 'closed' ? 'closed' : 'running', pid }),
                async inspectWindow() { options.probes++; await options.probe?.(); return options.evidence; },
                async checkProcess() {
                    options.processChecks++;
                    if (options.processUnknown) throw new Error('原进程身份无法读取');
                    if (options.exited) state = 'closed';
                    return state === 'closed' ? 'closed' : 'running';
                },
                async connect() {
                    options.connects++;
                    if (options.offline) throw new Error('offline');
                    if (options.exited) { state = 'closed'; throw new Error('gone'); }
                    state = 'connected';
                },
                async disconnect() { state = 'disconnected'; return handle.status(); },
                async unbind() { calls.push('unbind:' + pid); await options.onUnbind?.(pid); state = 'unbound'; return handle.status(); },
                async handoff() {
                    calls.push('handoff:' + pid);
                    await options.onHandoff?.(pid);
                    state = 'handed-off';
                    return handle.status();
                },
                async close() {
                    calls.push('close:' + pid);
                    if (options.closeUnknown) throw new Error('lost native reply');
                    state = 'closed';
                    return handle.status();
                },
            };
            windows.push(handle);
            return handle;
        },
    });
    const register = (keep = false) => sessions.registerTaskTargets({ ...stop, previewId: 'p',
        targets: ['A', 'B'].map(id => ({ targetItemId: id, target: target(id), retainAfterBuild: id === 'A' && keep })) });
    const acquire = id => sessions.acquire(target(id), 'T', { targetItemId: id });
    const action = (actionId, input) => sessions.sessionAction(actionId, input);
    async function prepare(id) {
        const input = { draftId: 'draft', bindingRev: 1, targetItemId: id, target: target(id), requestId: 'read-' + id };
        await sessions.beginPreparation(input);
        const session = await sessions.acquire(input.target, 'prep', input);
        const result = sessions.completePreparation(input, session);
        await sessions.release();
        await Promise.all(sessions.retiring);
        return ids(result.sessionRef);
    }
    return { sessions, register, acquire, action, calls, windows, options, prepare };
}

test('an omitted choice reuses the interactive editor and a later explicit close can retire it', async () => {
    const { sessions, windows, calls } = fixture();
    let previous;
    for (const round of [1, 2, 3]) {
        const ref = { taskId: 'T' + round, requestId: 'R' + round, targetItemId: 'A' };
        const row = { targetItemId: 'A', target: target('A') };
        if (round === 3) row.retainAfterBuild = false;
        sessions.registerTaskTargets({ ...ref, targets: [row] });
        assert.equal(sessions.taskActions(ref.taskId)[0].id, round === 3 ? 'retainSession' : 'cancelRetention');
        const handle = await sessions.acquire(row.target, ref.taskId, ref);
        assert.equal(handle, windows[0]);
        const result = await sessions.settleTaskTarget(ref);
        if (previous) assert.equal(sessions.registry.liveReference(previous), undefined);
        if (round === 3) {
            assert.equal(result.status, 'not-requested');
            await sessions.closeCurrent();
        } else {
            assert.equal(result.status, 'retained');
            assert.ok(sessions.registry.liveReference(result.sessionRef));
            assert.equal(handle.status().state, 'disconnected');
            previous = result.sessionRef;
        }
        sessions.finishTaskTarget(ref);
    }
    assert.equal(windows.length, 1);
    assert.deepEqual(calls, ['close:11']);
});

test('automatic discovery releases a temporary editor but respects a previously configured instance', async () => {
    const { sessions, prepare, calls, windows } = fixture();
    const ref = await sessions.lifecycle.run('configure', () => prepare('A'), { kind: 'prepare' });
    sessions.releaseSessionRef({ ...ref, targetItemId: 'A', preparationRequestId: 'read-A', requestId: 'release' });
    sessions.registerTaskTargets({ ...stop, targets: ['A', 'B'].map(id => ({
        targetItemId: id, target: target(id), project: { source: 'existing' },
    })) });
    assert.equal(await sessions.acquire(target('A'), 'T', { targetItemId: 'A' }), windows[0]);
    assert.equal((await sessions.settleTaskTarget(key('A'))).status, 'retained');
    await sessions.acquire(target('B'), 'T', { targetItemId: 'B' });
    assert.equal((await sessions.settleTaskTarget(key('B'))).status, 'not-requested');
    await sessions.closeCurrent();
    assert.deepEqual(calls, ['close:12']);
});

test('an explicit hold still protects the same editor against a later close request', async () => {
    const { sessions, calls } = fixture();
    for (const retainAfterBuild of [true, false]) {
        const ref = { taskId: 'T' + retainAfterBuild, requestId: 'R' + retainAfterBuild, targetItemId: 'A' };
        sessions.registerTaskTargets({ ...ref, targets: [{ targetItemId: 'A', target: target('A'), retainAfterBuild }] });
        await sessions.acquire(target('A'), ref.taskId, { targetItemId: 'A' });
        const result = await sessions.settleTaskTarget(ref);
        assert.equal(result.status, retainAfterBuild ? 'retained' : 'protected');
        assert.equal(result.retained, true);
    }
    assert.deepEqual(calls, []);
});

for (const condition of ['explicit keep', 'request close', 'other item', 'other user', 'pending', 'detach failed', 'pid changed'])
test('retained editor: preserve the previous hold on ' + condition, async () => {
    const { sessions, options, calls } = fixture();
    options.evidence = { ...safe, humanEditing: true, safeToClose: false, reasons: ['input-observed'], builderEdits: 0 };
    const first = key('A');
    sessions.registerTaskTargets({ ...stop, targets: [{ targetItemId: 'A', target: target('A'),
        ...(condition === 'explicit keep' && { retainAfterBuild: true }) }] });
    const session = await sessions.acquire(target('A'), first.taskId, first);
    const previous = (await sessions.settleTaskTarget(first)).sessionRef;
    const second = { requestId: 'next', taskId: 'second', targetItemId: condition === 'other item' ? 'B' : 'A' };
    sessions.registerTaskTargets({ ...second, targets: [{ targetItemId: second.targetItemId, target: target('A'),
        ...(condition === 'request close' && { retainAfterBuild: false }) }] });
    assert.equal(await sessions.acquire(target('A'), second.taskId, second), session);
    options.evidence = safe;
    const disconnect = session.disconnect;
    session.disconnect = async () => {
        if (condition === 'detach failed') throw new Error('lost detach');
        if (condition === 'other user') sessions.registerTaskTargets({ requestId: 'queued', taskId: 'other',
            targets: [{ targetItemId: 'C', target: target('A') }] });
        if (condition === 'pending') sessions.hold('manual check needed', { stage: 'close' }, session);
        if (condition === 'pid changed') {
            const status = session.status;
            session.status = () => ({ ...status(), pid: 101 });
        }
        return disconnect();
    };
    const result = sessions.settleTaskTarget(second);
    if (condition === 'detach failed' || condition === 'pid changed') {
        await assert.rejects(result, { outcome: 'unknown' });
        assert.ok(sessions.uncertain);
    } else {
        const retained = await result;
        assert.equal(retained.sessionRef, undefined);
        assert.equal(retained.retained, true);
        assert.match(retained.reason, /未取得管理引用/);
    }
    assert.ok(sessions.registry.liveReference(previous));
    assert.deepEqual(calls, []);
});

test('R3/R4: retain during the final probe, then reject late changes to A while B is still queued', async () => {
    const { sessions, options, register, acquire, action, calls } = fixture();
    const [original] = register(false);
    await acquire('A');
    const gate = Promise.withResolvers(), entered = Promise.withResolvers();
    options.probe = async () => { entered.resolve(); await gate.promise; };
    const closing = sessions.settleTaskTarget(key('A'));
    await entered.promise;
    const hold = { actionId: 'retainSession', targetId: 'A', requestId: 'hold-a' };
    try {
        assert.equal(sessions.taskAction('T', hold).status, 'accepted');
        assert.throws(() => sessions.taskAction('T', { ...hold, targetId: 'B' }), /冲突/);
    } finally { gate.resolve(); }
    const result = await closing;
    assert.equal(result.status, 'retained');
    assert.notEqual(result.sessionRef.referenceId, original.usageId);
    assert.deepEqual(sessions.taskActions('T').map(item => item.targetId), ['B']);
    assert.throws(() => sessions.taskAction('T', { ...hold, requestId: 'late' }), /收尾/);
    assert.equal(sessions.taskAction('T', hold).status, 'accepted');
    assert.equal((await action('queryOperation', { operationId: 'late' })).status, 'blocked');
    assert.equal(sessions.queryTaskTarget(key('A')).state, 'released');
    assert.equal((await action('querySession', ids(result.sessionRef))).status, 'available');
    assert.deepEqual(calls, []);
});

test('R4: cancellation takes effect before cleanup, old decisions cannot reverse it', async () => {
    const { register, acquire, sessions, calls } = fixture();
    register(true);
    await acquire('A');
    const cancel = { requestId: 'drop', actionId: 'cancelRetention', targetId: 'A' };
    sessions.taskAction('T', cancel);
    assert.equal((await sessions.settleTaskTarget(key('A'))).retained, false);
    await sessions.closeCurrent();
    assert.equal(sessions.taskAction('T', cancel).retainAfterBuild, false);
    assert.deepEqual(calls, ['close:11']);
});

test('R4: retained references survive disconnect but never grant ownership to a restarted executor', async () => {
    const { register, acquire, sessions, action, options, calls } = fixture();
    register(true);
    await acquire('A');
    const { sessionRef } = await sessions.settleTaskTarget(key('A'));
    const ref = ids(sessionRef);
    assert.equal((await fixture().action('querySession', ref)).status, 'unknown');
    options.offline = true;
    const counts = [options.connects, options.probes];
    assert.equal((await action('querySession', ref)).status, 'available');
    assert.deepEqual([options.connects, options.probes], counts);
    assert.equal((await action('reconnectSession', { ...ref, requestId: 'offline' })).status, 'blocked');
    options.offline = false;
    const live = await action('querySession', ref);
    assert.equal(live.control, 'executor');
    assert.equal(live.targetItemId, 'A');
    assert.ok(live.actions.includes('handoffSession'));
    const transfer = { ...ref, requestId: 'transfer' };
    const gate = Promise.withResolvers(), entered = Promise.withResolvers();
    options.onHandoff = () => { entered.resolve(); return gate.promise; };
    const first = action('handoffSession', transfer);
    await entered.promise;
    const second = action('handoffSession', transfer);
    assert.equal((await action('queryOperation', { operationId: 'transfer' })).status, 'pending');
    gate.resolve();
    const result = await first;
    assert.equal(result.status, 'handed-off');
    assert.deepEqual(await second, result);
    assert.deepEqual(await action('queryOperation', { operationId: 'transfer' }), result);
    await assert.rejects(action('closeSession', transfer), /冲突/);
    assert.equal((await action('closeSession', { ...ref, requestId: 'later' })).status, 'unknown');
    await sessions.shutdown();
    assert.deepEqual(calls, ['handoff:11']);
});

for (const [name, evidence] of [['login', { ...safe, loginPending: true }], ['edit', { ...safe, humanEditing: true }],
    ['incomplete', { automationOwned: true }]]) {
    test('R8: preserve on ' + name + ', even if the previous observation said safe', async () => {
        const { register, acquire, sessions, action, options, calls } = fixture();
        register();
        await acquire('A');
        options.evidence = evidence;
        const result = await sessions.settleTaskTarget(key('A'));
        assert.equal(result.status, 'protected');
        const ref = ids(result.sessionRef);
        options.evidence = safe;
        assert.ok((await action('querySession', ref)).actions.includes('closeSession'));
        options.evidence = evidence;
        assert.equal((await action('closeSession', { ...ref, requestId: 'unsafe' })).status, 'blocked');
        options.evidence = safe;
        assert.equal((await action('closeSession', { ...ref, requestId: 'unsafe' })).status, 'blocked');
        assert.equal((await action('closeSession', { ...ref, requestId: 'safe' })).status, 'closed');
        assert.deepEqual(calls, ['close:11']);
    });
}

test('close receipt explains preflight refusal through the session action without attributing input', async () => {
    const { prepare, sessions, options, calls } = fixture();
    const { perform } = sessionActions(sessions, { exclusive: run => run() });
    const action = async (id, input) => (await perform(id, input)).items[0].values;
    const ref = await prepare('A');
    options.evidence = { ...safe, safeToClose: false, humanEditing: true,
        reasons: ['input-observed', 'frame-unreadable', 'private page text'] };
    const result = await action('closeSession', { ...ref, requestId: 'refusal' });
    assert.equal(result.status, 'blocked');
    assert.match(result.reason, /输入事件.*页面无法读取.*未发出关闭请求/);
    assert.doesNotMatch(result.reason, /人工编辑|private|登录/);
    assert.deepEqual(await action('queryOperation', { operationId: 'refusal' }), result);
    assert.deepEqual(calls, []);
    options.evidence = safe;
    assert.equal((await action('closeSession', { ...ref, requestId: 'new' })).status, 'closed');
    assert.deepEqual(calls, ['close:11']);
});

test('close receipt keeps dispatch distinct from confirmed exit in the workbench action', async () => {
    for (const request of ['sent', 'not-sent', 'unknown']) {
        const { sessions, prepare, windows } = fixture();
        const { perform } = sessionActions(sessions, { exclusive: run => run() });
        const ref = await prepare('A');
        const close = windows[0].close;
        const closeReport = { phase: 'exit', request, exit: 'closed', reasons: [] };
        windows[0].close = async () => ({ ...await close(), closeReport });
        const result = await perform('closeSession', { ...ref, requestId: 'close' });
        assert.equal(result.items[0].values.status, 'closed');
        assert.deepEqual(result.items[0].values.closeReport, closeReport);
        assert.match(result.message, request === 'sent' ? /已发出/ : request === 'not-sent' ? /未发出/ : /回执不明/);
        assert.deepEqual(await perform('queryOperation', { operationId: 'close' }).then(r => r.items[0].values),
            result.items[0].values);
    }
});

test('close receipt keeps queue errors private and preserves the refusal on disconnect failure', async () => {
    const { sessions, prepare, windows, action, calls } = fixture();
    const ref = await prepare('A');
    sessions.assertIdle = () => { throw new Error('private renderer text'); };
    windows[0].disconnect = () => { throw new Error('private transport text'); };
    const result = await action('closeSession', { ...ref, requestId: 'close' });
    assert.equal(result.status, 'unknown');
    assert.match(result.reason, /队列.*未发出关闭请求.*连接未确认释放/);
    assert.doesNotMatch(JSON.stringify([result, sessions.uncertain]), /private/);
    assert.deepEqual(calls, []);
});

test('close receipt for CLI idle and detach failures keeps the original no-dispatch fact', async () => {
    const { sessions, calls } = fixture();
    const owned = await sessions.acquire(target('A'), 'T');
    sessions.assertIdle = () => { throw new Error('private renderer text'); };
    owned.disconnect = () => { throw new Error('private transport text'); };
    await assert.rejects(sessions.closeCurrent(), { outcome: 'unknown', message: /未发出关闭请求.*连接未确认释放/ });
    assert.match(sessions.uncertain, /未发出关闭请求/);
    assert.doesNotMatch(JSON.stringify(sessions.lifecycle.snapshot()), /private/);
    assert.deepEqual(calls, []);
});

test('close receipt for automatic retirement belongs solely to the previous preparation', async () => {
    for (const late of [false, true]) {
        const { sessions, prepare, windows, calls } = fixture();
        const a = await prepare('A');
        sessions.releaseSessionRef({ ...a, requestId: 'drop', preparationRequestId: 'read-A', targetItemId: 'A' });
        if (late) windows[0].close = async () => {
            throw Object.assign(new Error('原生退出接口不可用，未发出关闭请求'),
                { closeIssued: false, closeReport: { phase: 'dispatch', request: 'not-sent' } });
        };
        else windows[0].inspectWindow = async () => ({ ...safe, safeToClose: false, reasons: ['modified'] });
        const b = await prepare('B');
        const lookup = id => sessionActions(sessions, {}).perform('queryPreparation',
            { requestId: 'read-' + id, targetItemId: id });
        assert.match((await lookup('A')).message, late ? /原生退出接口不可用/ : /未保存/);
        const current = await lookup('B');
        assert.doesNotMatch(current.message, /原生退出接口|未保存/);
        assert.equal(current.items[0].values.sessionRef.referenceId, b.referenceId);
        assert.equal(windows[0].status().state, 'disconnected');
        assert.deepEqual(calls, []);
    }
});

test('the retention report carries verifiable evidence without attributing input to QA or inventing a login', async () => {
    const { sessions, register, acquire, options, calls } = fixture();
    register();
    await acquire('A');
    options.evidence = { automationOwned: true, safeToClose: false, frameCount: 4,
        reasons: ['input-observed', 'observation-missing'] };
    const result = await sessions.settleTaskTarget(key('A'));
    assert.equal(result.requested, false);
    assert.equal(result.status, 'protected');
    assert.deepEqual(result.windowCheck, { safeToClose: false, frameCount: 4,
        reasons: ['input-observed', 'observation-missing'] });
    assert.doesNotMatch(result.reason, /登录|人工编辑/);
    assert.deepEqual(calls, []);
});

test('E1: an explicit retention survives preparing a different version, and a lost close is never retried', async () => {
    const { sessions, prepare, calls, action, options } = fixture();
    const ref = await prepare('A');
    assert.equal((await action('retainSession', { ...ref, requestId: 'pin' })).status, 'retained');
    await prepare('B');
    assert.deepEqual(calls, []);
    options.closeUnknown = true;
    const request = { ...ref, requestId: 'close' };
    assert.equal((await action('closeSession', request)).status, 'unknown');
    options.closeUnknown = false;
    assert.equal((await action('closeSession', request)).status, 'unknown');
    const pending = await action('querySession', ref);
    assert.deepEqual(pending.actions, ['unbindSession']);
    assert.match(pending.reason, /关闭结果尚未确认/);
    assert.equal((await action('closeSession', { ...ref, requestId: 'again' })).status, 'blocked');
    assert.match(sessions.uncertain, /lost native reply/);
    options.exited = true;
    assert.equal((await action('querySession', ref)).status, 'closed');
    assert.equal(sessions.pending, undefined);
    assert.equal((await action('querySession', ref)).status, 'unknown');
    assert.deepEqual(calls, ['close:11']);
});

test('a release racing a live probe invalidates the command before handoff', async () => {
    const { sessions, prepare, options, action, calls } = fixture();
    const ref = await prepare('A');
    options.probe = () => sessions.releaseSessionRef({ ...ref, requestId: 'drop', preparationRequestId: 'read-A', targetItemId: 'A' });
    assert.equal((await action('handoffSession', { ...ref, requestId: 'take' })).status, 'blocked');
    assert.deepEqual(calls, []);
});

test('releasing a stale binding does not close its window until the next actual preparation', async () => {
    const { sessions, prepare, calls } = fixture();
    const ref = await prepare('A');
    sessions.releaseSessionRef({ ...ref, requestId: 'drop', preparationRequestId: 'read-A', targetItemId: 'A' });
    assert.deepEqual(calls, []);
    await prepare('B');
    assert.deepEqual(calls, ['close:11']);
});

test('a pending release result can be looked up after confirmation without sending the command again', async () => {
    const { sessions, prepare, action } = fixture();
    const ref = await prepare('A');
    const old = { ...ref, preparationRequestId: 'read-A', targetItemId: 'A' };
    const start = { requestId: 'start', previewId: 'plan' };
    sessions.beginConfirmation({ ...start, references: [old] });
    assert.equal(sessions.releaseSessionRef({ ...old, requestId: 'drop' }).status, 'blocked');
    sessions.resolveConfirmation({ ...start, status: 'not-accepted', sealed: true });
    assert.equal((await action('queryOperation', { operationId: 'drop' })).status, 'released');
});

test('a task number is not a live session credential and a lost window never reports successful handoff', async () => {
    const { register, acquire, sessions, action, options, calls } = fixture();
    register(true);
    await acquire('A');
    const result = await sessions.settleTaskTarget(key('A'));
    assert.equal((await action('querySession', key('A'))).status, 'unknown');
    assert.equal((await action('handoffSession', { ...key('A'), requestId: 'no-ref' })).status, 'unknown');
    options.exited = true;
    const ref = ids(result.sessionRef);
    assert.equal((await action('handoffSession', { ...ref, requestId: 'take' })).status, 'blocked');
    assert.deepEqual((await action('querySession', ref)).actions, []);
    assert.deepEqual(calls, []);
});

test('a bad reference does not claim the operation ID; accepted operations reject changes', async () => {
    const { prepare, action, calls } = fixture();
    const ref = await prepare('A');
    const request = { ...ref, requestId: 'handoff' };
    assert.equal((await action('handoffSession', { ...request, referenceId: 'other' })).status, 'unknown');
    assert.equal((await action('handoffSession', request)).status, 'handed-off');
    await assert.rejects(action('handoffSession', { ...request, referenceId: 'other' }), /冲突/);
    assert.deepEqual(calls, ['handoff:11']);
});

test('a failed preparation reference authorizes instance management without business access', async () => {
    const { sessions, options, action, calls } = fixture();
    const input = { draftId: 'draft', bindingRev: 1, targetItemId: 'A', target: target('A'), requestId: 'failed' };
    await sessions.beginPreparation(input);
    const session = await sessions.acquire(input.target, 'prep', input);
    sessions.completePreparation(input);
    await sessions.release();
    const row = sessions.registry.completeInstance(input, sessions.boundInstance(input));
    assert.ok(row.instanceRef);
    assert.equal(row.sessionRef, undefined);
    const ref = ids(row.instanceRef);
    assert.equal(sessions.queryPreparation(input).status, 'instance');
    assert.deepEqual(sessions.registry.confirmationReferences({ draftId: input.draftId, targets: [input] }), []);
    assert.throws(() => sessions.beginConfirmation({ requestId: 'start', previewId: 'plan', references: [
        { ...ref, targetItemId: 'A', preparationRequestId: input.requestId },
    ] }), /不属于/);
    options.offline = true;
    const counts = [options.connects, options.probes];
    const query = await action('querySession', ref);
    assert.equal(query.status, 'available');
    assert.equal(query.state, 'disconnected');
    assert.deepEqual(query.actions, ['reconnectSession', 'unbindSession', 'closeSession']);
    assert.deepEqual([options.connects, options.probes], counts);
    assert.equal((await action('retainSession', { ...ref, requestId: 'retain' })).status, 'blocked');
    assert.equal((await action('handoffSession', { ...ref, requestId: 'handoff' })).status, 'blocked');
    options.offline = false;
    const connected = await action('reconnectSession', { ...ref, requestId: 'reconnect' });
    assert.equal(connected.status, 'connected');
    assert.deepEqual(connected.sessionRef, row.instanceRef);
    assert.equal(sessions.queryPreparation(input).status, 'instance');
    options.processUnknown = true;
    const limited = await action('querySession', ref);
    assert.equal(limited.status, 'available');
    assert.deepEqual(limited.actions, ['unbindSession']);
    const unbind = { ...ref, requestId: 'unbind' };
    const checks = options.processChecks;
    const result = await action('unbindSession', unbind);
    assert.equal(result.status, 'unbound');
    assert.deepEqual(result.sessionRef, row.instanceRef);
    assert.equal(options.processChecks, checks);
    assert.deepEqual(await action('unbindSession', unbind), result);
    assert.deepEqual(await action('queryOperation', { operationId: unbind.requestId }), result);
    assert.equal(sessions.queryPreparation(input).status, 'unknown');
    assert.equal((await action('reconnectSession', { ...ref, requestId: 'later' })).status, 'unknown');
    assert.equal(sessions.handleFor(ref.sessionId), undefined);
    assert.equal(session.status().state, 'unbound');
    assert.deepEqual(calls, ['unbind:11']);
});

test('unbinding a preparation with a queued use releases only its own reference', async () => {
    const { sessions, register, prepare, action, acquire, calls, windows } = fixture();
    const ref = await prepare('A');
    register();
    const result = await action('unbindSession', { ...ref, requestId: 'unbind-shared' });
    assert.equal(result.status, 'unbound');
    assert.equal(sessions.queryPreparation({ requestId: 'read-A', targetItemId: 'A' }).status, 'unknown');
    assert.equal((await action('querySession', ref)).status, 'unknown');
    assert.equal(windows[0].status().state, 'disconnected');
    assert.equal(sessions.registry.isInUse(windows[0]), true);
    assert.equal(await acquire('A'), windows[0]);
    assert.deepEqual(calls, []);
});

test('queue and close protection are checked when closing, while a pre-dispatch refusal leaves the binding usable', async () => {
    const { sessions, prepare, action, options, windows, calls } = fixture();
    const ref = await prepare('A');
    options.busy = true;
    assert.ok((await action('querySession', ref)).actions.includes('closeSession'));
    const busy = await action('closeSession', { ...ref, requestId: 'busy-close' });
    assert.equal(busy.status, 'blocked');
    assert.equal(sessions.uncertain, undefined);
    assert.deepEqual(calls, []);
    options.busy = false;
    const close = windows[0].close;
    windows[0].close = async () => { throw Object.assign(new Error('关闭前窗口已变化'), { closeIssued: false }); };
    const refused = await action('closeSession', { ...ref, requestId: 'unsafe-close' });
    assert.equal(refused.status, 'blocked');
    assert.equal(sessions.uncertain, undefined);
    assert.deepEqual(await action('queryOperation', { operationId: 'unsafe-close' }), refused);
    windows[0].close = close;
    assert.equal((await action('closeSession', { ...ref, requestId: 'retry-close' })).status, 'closed');
    assert.deepEqual(calls, ['close:11']);
});

for (const failure of ['CDP', '取例', '主动停止', '未核实启动', '草稿关联已换']) {
    test('plugin returns management access only for a confirmed process after ' + failure, async t => {
        const root = await realpath(await mkdtemp(join(tmpdir(), 'creator-management-')));
        t.after(() => rm(root, { recursive: true, force: true }));
        const projectPath = join(root, 'project');
        await mkdir(projectPath);
        const input = { launchMode: 'direct', creatorPath: root, version: '3.8.8', projectPath };
        let state = 'connecting', actualVersion, attempts = 0, probes = 0;
        const handle = {
            project: projectPath, get version() { return actualVersion; },
            status: () => ({ state, pid: 234, projectPath, actualVersion, processState: 'running' }),
            async checkProcess() { return 'running'; },
            async connect() { attempts++; actualVersion = input.version; state = 'connected'; return handle; },
            async disconnect() { state = 'disconnected'; return handle.status(); },
            async unbind() { state = 'unbound'; return handle.status(); },
            async handoff() { state = 'handed-off'; return handle.status(); },
            async inspectWindow() { probes++; return safe; },
        };
        const sessions = new CreatorSessions({
            async direct() {
                if (failure === '未核实启动') throw Object.assign(new Error('启动归属未知'), { outcome: 'unknown' });
                if (failure === 'CDP') throw Object.assign(new Error('CDP 尚未就绪'),
                    { outcome: 'blocked', beforeObservation: true, session: handle });
                return handle.connect();
            },
            async assertIdle() {},
        });
        let observed;
        const entered = Promise.withResolvers();
        const plugin = createPlugin({ dataDirectory: join(root, 'data'), outputDirectory: join(root, 'tasks') }, {
            sessions, async prepare(_session, { signal }) {
                if (failure === '主动停止' || failure === '草稿关联已换') {
                    entered.resolve();
                    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
                    return { status: 'stopped', buildSubmitted: false, cases: [], platforms: [], tasks: { unchanged: true, idle: true } };
                }
                observed = true;
                return { status: 'failed', buildSubmitted: false, cases: [], platforms: [], tasks: { unchanged: true, idle: true } };
            },
        });
        const request = { chainId: 'build', target: input, requestId: 'prep', targetItemId: 'item' };
        const resultPromise = plugin.prepareCases(request, { draftId: 'draft', chainId: 'build', inputRev: 1, bindingRev: 1 });
        if (failure === '主动停止' || failure === '草稿关联已换') {
            await entered.promise;
            if (failure === '草稿关联已换') plugin.invalidateDraft({ draftId: 'draft', chainId: 'build', inputRev: 2,
                origin: { targets: [{ targetItemId: 'item', bindingRev: 2 }] } });
            const [pending] = sessions.lifecycle.snapshot();
            await plugin.setupAction({ chainId: 'build', actionId: 'stopPreparation', input: { operationId: pending.operationId } });
        }
        const result = await resultPromise;
        const perform = async (actionId, input) => (await plugin.setupAction({ chainId: 'build', actionId, input })).items[0].values;
        assert.equal(result.status, 'failed');
        assert.equal(result.sessionRef, undefined);
        if (failure === '未核实启动' || failure === '草稿关联已换') {
            assert.equal(result.instanceRef, undefined);
            assert.equal((await perform('queryPreparation', request)).status, 'unknown');
            if (failure === '草稿关联已换') await plugin.shutdown();
            return;
        }
        assert.ok(result.instanceRef, result.diagnostics.map(row => row.reason).join('\n'));
        assert.equal(observed, failure === '取例' ? true : undefined);
        assert.deepEqual((await perform('resolvePreparation', { requestId: 'prep', targetItemId: 'item' })).instanceRef, result.instanceRef);
        const ref = ids(result.instanceRef);
        const counts = [attempts, probes];
        const facts = await perform('querySession', ref);
        assert.equal(facts.state, 'disconnected');
        if (failure === 'CDP') assert.equal(facts.actualVersion, undefined);
        assert.deepEqual([attempts, probes], counts);
        await assert.rejects(perform('queryAndroidTools', ref), /有效且空闲/);
        assert.equal((await perform('reconnectSession', { ...ref, requestId: 'connect' })).status, 'connected');
        assert.equal((await perform('unbindSession', { ...ref, requestId: 'unbind' })).status, 'unbound');
        assert.equal((await perform('resolvePreparation', { requestId: 'prep', targetItemId: 'item' })).status, 'unknown');
        await plugin.shutdown();
    });
}

test('shutdown attempts other windows after one failure and retries only disconnect for the unresolved one', async () => {
    const { sessions, calls, options } = fixture();
    for (const id of ['A', 'B', 'C']) {
        await sessions.acquire(target(id), 'prepare-' + id, { targetItemId: id, requestId: 'read-' + id });
        await sessions.release();
    }
    options.onUnbind = pid => { if (pid === 12) throw new Error('unbind failed'); };
    await assert.rejects(sessions.shutdown(), /unbind failed/);
    assert.deepEqual(calls, ['unbind:11', 'unbind:12', 'unbind:13']);
    assert.equal(sessions.retainedVersions.size, 1);
    await assert.rejects(sessions.checkOwnedTargets([target('B')]), /上次退出/);
    await assert.rejects(sessions.closeOwned(sessions.retainedVersions.values().next().value.session), /待核对/);
    await sessions.shutdown();
    assert.equal(sessions.retainedVersions.size, 0);
    assert.equal(sessions.shutdownRetries.size, 0);
    assert.deepEqual(calls, ['unbind:11', 'unbind:12', 'unbind:13']);
});
