import assert from 'node:assert/strict';
import { basename, resolve } from 'node:path';
import { test } from 'node:test';
import { CreatorSessions } from '../executor/session.mjs';
import { SessionRegistry } from '../executor/session-registry.mjs';
import { createCreatorApplication } from '../executor/application/creator-application.mjs';

const p = name => resolve('/' + name);
const label = file => '/' + basename(file);
const target = name => ({ launchMode: 'direct', version: '3.8.8', creatorPath: resolve('/Creator.app'), projectPath: p(name) });
const batch = (...ids) => ({ requestId: 'start', previewId: 'preview', taskId: 'run',
    targets: ids.map(targetItemId => ({ targetItemId, target: target(targetItemId) })) });
const item = (targetItemId, options = {}) => ({ draftId: 'main', targetItemId, bindingRev: 1,
    requestId: 'prepare-' + targetItemId, target: target(targetItemId), ...options });
const reference = row => ({ preparationRequestId: row.requestId, targetItemId: row.targetItemId,
    referenceId: row.sessionRef.referenceId, sessionId: row.sessionRef.sessionId });
const release = row => ({ requestId: 'release-' + row.requestId, ...reference(row) });
const safe = { automationOwned: true, safeToClose: true, humanEditing: false, loginPending: false };

function windowFor(input, calls = [], pid = 11) {
    let state = 'connected';
    const status = () => ({ state, pid, processState: state === 'closed' ? 'closed' : 'running',
        actualVersion: input.version, projectPath: input.projectPath });
    return {
        status, version: input.version, project: input.projectPath,
        async connect() { if (state === 'closed' || state === 'handed-off') throw new Error(state); state = 'connected'; },
        async disconnect() { if (state === 'connected') state = 'disconnected'; return status(); },
        async close() { calls.push('close ' + label(input.projectPath)); state = 'closed'; return status(); },
        async handoff() { calls.push('handoff ' + label(input.projectPath)); state = 'handed-off'; return status(); },
    };
}

function fixture(inspectPreparationWindow) {
    const calls = [];
    const sessions = new CreatorSessions({
        async direct(input) { calls.push('open ' + label(input.projectPath)); return windowFor(input, calls); },
        async assertIdle() {}, inspectPreparationWindow,
    });
    async function prepare(input) {
        await sessions.beginPreparation(input);
        const handle = await sessions.acquire(input.target, 'preparing-' + input.requestId, input);
        const row = sessions.completePreparation(input, handle);
        await sessions.release();
        await Promise.all(sessions.retiring);
        return { handle, row };
    }
    return { calls, sessions, prepare };
}

test('registration is atomic, replay-safe and independent of a mutable draft', () => {
    const registry = new SessionRegistry();
    const request = batch('A', 'B');
    const key = { ...request, targetItemId: 'B' };
    assert.throws(() => registry.registerTaskTargets(batch('A', 'A')), /重复/);
    assert.equal(registry.queryTaskTarget(key), null);
    const rows = registry.registerTaskTargets(request);
    assert.notEqual(rows[0].usageId, rows[1].usageId);
    assert.deepEqual(registry.registerTaskTargets(request), rows);
    assert.equal(registry.queryTaskTarget({ taskId: 'run', targetItemId: 'B' }), null);
    assert.equal(registry.queryTaskTarget({ ...key, taskId: 'wrong' }), null);
    assert.equal(registry.queryTaskTarget({ ...key, previewId: 'wrong' }), null);
    assert.equal(registry.queryTaskTarget({ requestId: 'start', targetItemId: 'B' }).status, 'queued');
    assert.ok(!Object.hasOwn(rows[1], 'sessionId'));
    assert.deepEqual(registry.taskTargetUses(request), rows.map(({ targetItemId, usageId }) =>
        ({ targetItemId, referenceId: usageId, state: 'registered' })));
    rows[1].target.projectPath = '/other';
    request.targets[1].target = target('C');
    assert.equal(registry.queryTaskTarget(key).target.projectPath, p('B'));
    assert.throws(() => registry.registerTaskTargets(request), /不同/);
    assert.throws(() => registry.registerTaskTargets({ ...batch('A', 'B'), requestId: 'other' }), /不同/);
    assert.throws(() => registry.registerTaskTargets({ ...batch('A', 'B'), previewId: 'later' }), /不同/);
    assert.throws(() => registry.finishTaskTarget({ ...key, usageId: rows[0].usageId }), /不一致/);
});

test('S1: changing B to C during confirmation cannot drop the B usage, even before admission returns', async () => {
    const { sessions, prepare, calls } = fixture(async () => safe);
    const { handle, row } = await prepare(item('B'));
    const request = batch('A', 'B');
    const key = { ...request, targetItemId: 'B' };
    sessions.beginConfirmation({ ...request, references: [reference(row)] });
    const operation = release(row);
    assert.equal(sessions.releaseSessionRef(operation).status, 'blocked');
    assert.equal(sessions.resolveConfirmation({ ...request, status: 'unknown' }), 'pending');
    assert.equal(sessions.resolveConfirmation({ ...request, status: 'accepted' }), 'pending');
    await prepare(item('B', { requestId: 'prepare-C', target: target('C'), bindingRev: 2 }));
    const [, usage] = sessions.registerTaskTargets(request);
    assert.equal(sessions.releaseSessionRef(operation).status, 'blocked');
    assert.equal(sessions.resolveConfirmation({ ...request, status: 'accepted' }), 'accepted');
    assert.equal(sessions.releaseSessionRef(operation).status, 'released');
    assert.equal(sessions.registry.isInUse(handle), true);
    assert.deepEqual(calls, ['open /B', 'open /C']);
    assert.equal(sessions.queryTaskTarget(key).sessionId, undefined);
    const attached = await sessions.acquire(target('B'), request.taskId, { targetItemId: 'B', retainWindow: true });
    assert.equal(attached, handle);
    const live = sessions.queryTaskTarget(key);
    assert.equal(live.sessionId, row.sessionRef.sessionId);
    assert.equal(live.referenceId, usage.usageId);
    assert.notEqual(live.referenceId, row.sessionRef.referenceId);
    assert.equal(live.state, 'connected');
    await sessions.release();
    assert.equal(sessions.registry.isInUse(handle), true);
    sessions.finishTaskTarget(key);
    assert.equal(sessions.registry.isInUse(handle), false);
    assert.equal(sessions.queryTaskTarget(key).state, 'released');
});

test('a sealed refusal allows the original release, an unknown response or unsealed refusal does not', async () => {
    const { sessions, prepare } = fixture();
    const { row, handle } = await prepare(item('A'));
    const request = batch('A');
    sessions.beginConfirmation({ ...request, references: [reference(row)] });
    assert.equal(sessions.releaseSessionRef(release(row)).status, 'blocked');
    const refusal = { requestId: request.requestId, previewId: request.previewId, status: 'not-accepted' };
    assert.equal(sessions.resolveConfirmation(refusal), 'pending');
    assert.equal(sessions.registry.isInUse(handle), true);
    assert.equal(sessions.resolveConfirmation({ ...refusal, sealed: true }), 'not-accepted');
    assert.equal(sessions.registry.isInUse(handle), false);
    assert.throws(() => sessions.registerTaskTargets(request), /拒绝/);
});

test('R2: a later sealed refusal settles the original pending release after an unreadable cancellation', async () => {
    const { sessions, prepare } = fixture();
    const { row, handle } = await prepare(item('B'));
    const ref = { requestId: 'start', previewId: 'build-original' };
    const request = { requestId: ref.requestId, chainId: 'build', target: {} };
    let readable = false;
    const app = createCreatorApplication({
        sessions,
        planFor: async () => ({ request, target: target('B'), preview: { ...request, id: ref.previewId, canStart: true } }),
        store: {
            async sealRejected() {},
            async resolveStart(requestId, previewId) {
                return readable && requestId === ref.requestId && previewId === ref.previewId
                    ? { ...ref, status: 'not-accepted', sealed: true, reason: 'cancelled' }
                    : { requestId, previewId, status: 'unknown' };
            },
        },
    });
    const preview = await app.preview(request, { draftId: 'main', inputRev: 1,
        origin: { targets: [{ targetItemId: 'B', bindingRev: 1 }] } });
    assert.equal(preview.canStart, true, preview.reason);
    app.beginConfirmation(ref);
    assert.equal(sessions.releaseSessionRef(release(row)).status, 'blocked');
    assert.equal((await app.cancelConfirmation(ref)).status, 'unknown');
    await assert.rejects(app.start(ref.previewId), /预览/);
    readable = true;
    assert.equal((await app.resolveStart(ref.requestId, 'build-other')).status, 'unknown');
    assert.equal(sessions.registry.isInUse(handle), true);
    assert.equal((await app.resolveStart(ref.requestId, ref.previewId)).status, 'not-accepted');
    const result = await sessions.sessionAction('queryOperation', { operationId: release(row).requestId });
    assert.equal(result.status, 'released');
    assert.equal(sessions.registry.isInUse(handle), false);
});

test('S1: a registration rolled back before publication does not prove acceptance', async () => {
    const { sessions, prepare } = fixture();
    const { row, handle } = await prepare(item('B'));
    const request = batch('A', 'B');
    sessions.beginConfirmation({ ...request, references: [reference(row)] });
    sessions.releaseSessionRef(release(row));
    const wrong = batch('A', 'B');
    wrong.targets[1].target = target('C');
    assert.throws(() => sessions.registerTaskTargets(wrong), /确认引用/);
    assert.equal(sessions.queryTaskTarget({ ...request, targetItemId: 'A' }), null);
    sessions.registerTaskTargets(request);
    sessions.releaseQueuedTargets(request);
    assert.equal(sessions.resolveConfirmation({ ...request, status: 'accepted' }), 'pending');
    assert.equal(sessions.registry.isInUse(handle), true);
    const { requestId, previewId } = request;
    assert.equal(sessions.resolveConfirmation({ requestId, previewId, status: 'not-accepted', sealed: true }), 'not-accepted');
    assert.equal(sessions.registry.isInUse(handle), false);
});

test('a queued target and a live preparation on the same window remain independently releasable', async () => {
    const { sessions, prepare, calls } = fixture();
    const { row, handle } = await prepare(item('B'));
    const [usage] = sessions.registerTaskTargets(batch('B'));
    const active = await sessions.acquire(target('B'), usage.taskId, { targetItemId: 'B' });
    assert.equal(active, handle);
    assert.equal(sessions.queryTaskTarget(usage).sessionId, row.sessionRef.sessionId);
    await assert.rejects(sessions.handoff(), /其他使用关系/);
    assert.equal((await sessions.closeCurrent()).state, 'disconnected');
    assert.deepEqual(calls, ['open /B']);
    sessions.finishTaskTarget(usage);
    assert.equal(sessions.registry.isInUse(handle), true);
    assert.equal(sessions.releaseSessionRef(release(row)).status, 'released');
    assert.equal(sessions.registry.isInUse(handle), false);
});

test('a different draft item may share the verified handle, never the preparation reference', async () => {
    const { sessions, prepare, calls } = fixture(async () => safe);
    const one = await prepare(item('B'));
    const other = await prepare(item('retry-B', { draftId: 'retry', target: target('B') }));
    assert.equal(one.handle, other.handle);
    assert.notEqual(one.row.sessionRef.referenceId, other.row.sessionRef.referenceId);
    assert.equal(sessions.releaseSessionRef(release(other.row)).status, 'released');
    assert.equal(sessions.registry.isInUse(one.handle), true);
    assert.deepEqual(calls, ['open /B']);
});

test('a rerun with a different item ID reuses the same window and cannot close the other draft', async () => {
    const { sessions, prepare, calls } = fixture();
    const original = await prepare(item('B'));
    const request = batch('retry-B');
    request.targets[0].target = target('B');
    const [use] = sessions.registerTaskTargets(request);
    const handle = await sessions.acquire(target('B'), request.taskId, { targetItemId: use.targetItemId, retainWindow: true });
    assert.equal(handle, original.handle);
    await sessions.release();
    const cleanup = [];
    await sessions.closeRetainedVersions(new Map([[use.targetItemId, handle]]), (_, result) => cleanup.push(result.state));
    assert.deepEqual(cleanup, ['disconnected']);
    assert.equal(sessions.queryTaskTarget(use).status, 'released');
    assert.equal(sessions.registry.isInUse(handle), true);
    assert.deepEqual(calls, ['open /B']);
});

test('a registration cannot attach to a mismatched or unverified window', async () => {
    const sessions = new CreatorSessions({ direct: async () => windowFor(target('other')) });
    const [usage] = sessions.registerTaskTargets(batch('A'));
    await assert.rejects(sessions.acquire(target('A'), 'run', { targetItemId: 'A' }), { outcome: 'unknown' });
    assert.ok(sessions.uncertain);
    assert.equal(sessions.queryTaskTarget(usage).sessionId, undefined);
    assert.equal(sessions.queryTaskTarget(usage).state, 'registered');
});

test('stop releases only undispatched targets and cannot redirect a dispatched one', async () => {
    const { sessions, calls } = fixture();
    const request = batch('A', 'B', 'C');
    const [a, b, c] = sessions.registerTaskTargets(request);
    await assert.rejects(sessions.acquire(target('X'), 'run', a), /目标不一致/);
    assert.deepEqual(calls, []);
    await sessions.acquire(target('A'), 'run', a);
    sessions.beginTaskTarget(b);
    assert.deepEqual(sessions.releaseQueuedTargets(request).map(row => row.targetItemId), ['C']);
    assert.deepEqual(sessions.releaseQueuedTargets(request), []);
    await assert.rejects(sessions.acquire(target('C'), 'run', c), /已结束/);
    await assert.rejects(sessions.acquire(target('A'), 'run', a), /已派发/);
    assert.equal(sessions.queryTaskTarget(a).status, 'attached');
    assert.equal(sessions.queryTaskTarget(b).status, 'dispatching');
    assert.equal(sessions.queryTaskTarget(c).status, 'released');
    assert.deepEqual(calls, ['open /A']);
});

test('S2: independent drafts, duplicate release and a late result never revoke a newer reference', async () => {
    const { sessions, prepare, calls } = fixture(async () => safe);
    const first = await prepare(item('B'));
    const same = await prepare(item('B', { requestId: 'rerun', draftId: 'rerun' }));
    assert.equal(first.handle, same.handle);
    assert.notEqual(first.row.sessionRef.referenceId, same.row.sessionRef.referenceId);
    const lookup = sessions.queryPreparation({ requestId: 'rerun', targetItemId: 'B' });
    assert.equal(lookup.status, 'found');
    assert.deepEqual(lookup.sessionRef, same.row.sessionRef);
    assert.equal(sessions.queryPreparation({ requestId: 'rerun', targetItemId: 'C' }).status, 'unknown');
    await prepare(item('C'));
    const back = await prepare(item('B', { requestId: 'back', bindingRev: 3 }));
    const freed = sessions.releaseSessionRef(release(first.row));
    assert.equal(freed.status, 'released');
    assert.deepEqual(sessions.releaseSessionRef(release(first.row)), freed);
    assert.throws(() => sessions.releaseSessionRef({ ...release(same.row), requestId: freed.requestId }), /其他引用/);
    assert.throws(() => sessions.releaseSessionRef({ ...release(same.row), referenceId: back.row.sessionRef.referenceId }), /不属于/);
    assert.equal(sessions.registry.isInUse(back.handle), true);
    sessions.releaseSessionRef(release(same.row));
    assert.equal(sessions.registry.isInUse(back.handle), true);
    assert.deepEqual(calls, ['open /B', 'open /C', 'close /C']);
});

test('a failed repeat retains the last success and an out-of-order reply does not replace it', () => {
    const registry = new SessionRegistry();
    const first = item('B'), repeat = item('B', { requestId: 'repeat' });
    const session = windowFor(first.target);
    registry.beginPreparation(first);
    const ready = registry.completePreparation(first, session);
    registry.beginPreparation(repeat);
    assert.equal(registry.completePreparation(repeat).status, 'failed');
    assert.deepEqual(registry.lastPreparation('main'), ready);
    const late = item('B', { requestId: 'late' }), next = item('B', { requestId: 'next' });
    registry.beginPreparation(late);
    registry.beginPreparation(next);
    const newest = registry.completePreparation(next, session);
    assert.equal(registry.completePreparation(late, session).status, 'released');
    assert.deepEqual(registry.lastPreparation('main'), newest);
    registry.releaseSessionRef(release(newest));
    assert.equal(registry.isInUse(session), false);
});

test('a management receipt is scoped to one target binding and never becomes a successful preparation', () => {
    const registry = new SessionRegistry();
    const a = item('A');
    const old = windowFor(a.target);
    old.status = () => ({ state: 'blocked', pid: 11, processState: 'running', projectPath: p('A') });
    registry.beginPreparation(a);
    assert.equal(registry.completeInstance(a, old), undefined);
    registry.completePreparation(a);
    const row = registry.completeInstance(a, old);
    assert.equal(registry.liveReference(row.instanceRef).managementOnly, true);
    assert.equal(registry.queryPreparation(a).status, 'instance');
    assert.deepEqual(registry.confirmationReferences({ draftId: a.draftId, targets: [a] }), []);
    assert.equal(registry.completeInstance({ ...a, requestId: 'other' }, old), undefined);
    const b = item('B');
    registry.beginPreparation(b);
    registry.completePreparation(b);
    assert.equal(registry.queryPreparation(a).status, 'instance');
    registry.beginPreparation(item('A', { requestId: 'new-A', bindingRev: 2 }));
    assert.equal(registry.queryPreparation(a).status, 'unknown');
    assert.equal(registry.liveReference(row.instanceRef), undefined);
});

test('an explicit draft change rejects stale management replies but leaves other current bindings available', () => {
    const registry = new SessionRegistry();
    const a = item('A'), b = item('B'), c = item('C');
    for (const input of [a, b, c]) registry.beginPreparation(input);
    registry.completePreparation(a);
    registry.completePreparation(b);
    const ref = registry.completeInstance(a, windowFor(a.target));
    registry.completeInstance(b, windowFor(b.target));

    registry.invalidateManagementReferences({ draftId: 'main', origin: { targets: [
        { targetItemId: 'A', bindingRev: 1 }, { targetItemId: 'B', bindingRev: 2 },
    ] } });
    assert.deepEqual(registry.queryPreparation(a).instanceRef, ref.instanceRef);
    assert.equal(registry.queryPreparation(b).status, 'unknown');
    registry.completePreparation(c);
    assert.equal(registry.completeInstance(c, windowFor(c.target)), undefined);

    const newB = item('B', { bindingRev: 2, requestId: 'new-B' });
    registry.beginPreparation(newB);
    registry.completePreparation(newB);
    const newRef = registry.completeInstance(newB, windowFor(newB.target));
    registry.invalidateManagementReferences({ draftId: 'main', origin: { targets: [
        { targetItemId: 'A', bindingRev: 1 }, { targetItemId: 'B', bindingRev: 1 },
    ] } });
    assert.deepEqual(registry.queryPreparation(newB).instanceRef, newRef.instanceRef);
});

test('E1: only starting a different preparation can reap a verified idle window', async () => {
    const { sessions, prepare, calls } = fixture(async () => safe);
    const { row, handle } = await prepare(item('A'));
    sessions.queryPreparation(row);
    sessions.registry.lastPreparation('main');
    assert.deepEqual(calls, ['open /A']);
    await prepare(item('B'));
    assert.deepEqual(calls, ['open /A', 'open /B', 'close /A']);
    assert.equal(handle.status().state, 'closed');
    const reopened = await prepare(item('A', { requestId: 'new-A', bindingRev: 2 }));
    assert.notEqual(row.sessionRef.sessionId, reopened.row.sessionRef.sessionId);
    assert.equal(sessions.releaseSessionRef(release(row)).status, 'released');
    assert.equal(sessions.registry.isInUse(reopened.handle), true);
});

for (const [reason, inspect] of [
    ['human edit', async () => ({ ...safe, humanEditing: true })],
    ['login', async () => ({ ...safe, loginPending: true })],
    ['missing evidence', undefined],
    ['uncertain control', async () => ({ ...safe, automationOwned: false })],
    ['unreadable', async () => { throw new Error('unavailable'); }],
    ['explicit retention', async () => safe],
]) test('E1 preserves the old window on ' + reason, async () => {
    const { prepare, calls } = fixture(inspect);
    const { handle } = await prepare(item('A', { retain: reason === 'explicit retention' }));
    await prepare(item('B'));
    assert.deepEqual(calls, ['open /A', 'open /B']);
    assert.equal(handle.status().state, 'disconnected');
});

test('a queued task arriving during the last safety probe prevents closure', async () => {
    const { sessions, prepare, calls } = fixture(async () => {
        sessions.registerTaskTargets(batch('A'));
        return safe;
    });
    const { handle } = await prepare(item('A'));
    await prepare(item('B'));
    assert.equal(sessions.registry.isInUse(handle), true);
    assert.deepEqual(calls, ['open /A', 'open /B']);
});

test('a stale binding and a reused action number cannot affect the next association', async () => {
    const { sessions, prepare } = fixture();
    const old = await prepare(item('B'));
    const current = await prepare(item('B', { bindingRev: 3, requestId: 'back' }));
    await assert.rejects(sessions.beginPreparation(item('B', { requestId: 'late', bindingRev: 2 })), /已过期/);
    await assert.rejects(sessions.beginPreparation(item('B', { requestId: 'other', bindingRev: 3, target: target('C') })), /冲突/);
    assert.equal(sessions.releaseSessionRef(release(old.row)).status, 'released');
    assert.equal(sessions.registry.isInUse(current.handle), true);
});

test('a late registration cannot cross the irreversible closure boundary', async () => {
    const { sessions, prepare } = fixture(async () => safe);
    const { handle } = await prepare(item('A'));
    const gate = Promise.withResolvers(), entered = Promise.withResolvers();
    const close = handle.close;
    handle.close = async () => { entered.resolve(); await gate.promise; return close(); };
    const next = prepare(item('B'));
    await entered.promise;
    try {
        assert.throws(() => sessions.registerTaskTargets(batch('C', 'A')), /回收或交接/);
        assert.equal(sessions.queryTaskTarget({ requestId: 'start', targetItemId: 'C' }), null);
    } finally { gate.resolve(); }
    await next;
    assert.equal(sessions.registerTaskTargets(batch('A'))[0].status, 'queued');
});

test('an unconfirmed close protects its original project while the next independent versions proceed', async () => {
    const { sessions, prepare, calls } = fixture(async () => safe);
    const { handle } = await prepare(item('A'));
    handle.close = async () => { throw new Error('lost close reply'); };
    assert.equal((await prepare(item('B'))).row.status, 'ready');
    assert.match(sessions.uncertain, /lost close reply/);
    assert.ok(sessions.pendingFor([target('A')]));
    assert.equal((await prepare(item('C'))).row.status, 'ready');
    assert.deepEqual(calls, ['open /A', 'open /B', 'open /C', 'close /B']);
});

test('R8: two accepted rounds transfer only their own temporary references and leave no live occupancy', async () => {
    const { sessions, prepare, calls } = fixture(async () => safe);
    const uses = [], preparations = [];
    for (const round of [1, 2]) {
        const { handle, row } = await prepare(item('A', { requestId: 'prepare' + round }));
        const request = { ...batch('A'), requestId: 'request' + round, taskId: 'task' + round, previewId: 'preview' + round };
        sessions.beginConfirmation({ ...request, references: [reference(row)] });
        const [registration] = sessions.registerTaskTargets(request);
        const proof = sessions.taskTargetUses(request);
        assert.equal(sessions.resolveConfirmation({ ...request, status: 'accepted', targetUses: [
            { ...proof[0], referenceId: 'other' },
        ] }), 'pending');
        assert.equal(sessions.resolveConfirmation({ ...request, status: 'accepted', targetUses: proof }), 'accepted');
        assert.equal(sessions.registry.lastPreparation('main'), null);
        assert.equal(await sessions.acquire(target('A'), request.taskId, { targetItemId: 'A' }), handle);
        if (round === 2) {
            sessions.finishTaskTarget(uses[0]);
            sessions.releaseSessionRef(release(preparations[0]));
            assert.notEqual(row.sessionRef.sessionId, preparations[0].sessionRef.sessionId);
        }
        assert.equal(sessions.registry.isInUse(handle), true);
        assert.equal((await sessions.closeCurrent()).state, 'closed');
        assert.equal(sessions.registry.isInUse(handle), false);
        assert.deepEqual(sessions.taskTargetUses(request), [{ ...proof[0], state: 'released' }]);
        assert.equal(sessions.retainedVersions.size, 0);
        uses.push(registration);
        preparations.push(row);
    }
    assert.deepEqual(calls, ['open /A', 'close /A', 'open /A', 'close /A']);
});

test('an unresolved operation prevents E1 from retiring a previous preparation', async () => {
    const { sessions, prepare, calls } = fixture(async () => safe);
    const { handle, row } = await prepare(item('A'));
    sessions.uncertain = 'pending build';
    await assert.rejects(sessions.beginPreparation(item('B')), /现场待确认/);
    assert.deepEqual(sessions.registry.lastPreparation('main'), row);
    assert.equal(sessions.registry.isInUse(handle), true);
    assert.deepEqual(calls, ['open /A']);
});
