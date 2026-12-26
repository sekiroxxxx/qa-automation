import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { dashboardOwnership, dashboardReceipt, dashboardWitness } from '../connectors/launcher/dashboard-ownership.mjs';
import { dashboardDriver } from '../connectors/launcher/dashboard.mjs';
import { CreatorSessions } from '../executor/session.mjs';
import { projectIdentity } from '../connectors/launcher/project.mjs';

async function fixture(t) {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dashboard-owner-')));
    t.after(() => rm(root, { force: true, recursive: true }));
    const app = { appPath: root, resourcesPath: root, executable: join(root, 'Dashboard'), version: '2.2.2' };
    const state = { rows: [] };
    const host = {
        processes: () => state.rows,
        isExecutable: row => row.command === app.executable || row.command.startsWith(app.executable + ' '),
        ownedProcess: owner => state.rows.find(p => p.pid === owner.pid && p.command === owner.command &&
            p.startedAt === owner.startedAt),
    };
    const take = () => dashboardOwnership(app, root, host);
    const first = await take();
    t.after(() => first.release());
    const owner = { pid: 18, startedAt: 'first', command: app.executable + ' --manual' };
    state.rows = [owner];
    await first.bind(owner);
    return { root, app, state, first, take, owner, host };
}

test('C01–C07: fresh access uses the live process and lock, not old management rights', async t => {
    const { first, state, owner, take } = await fixture(t);
    await first.verify();
    await assert.rejects(take(), /控制锁/);
    await first.release();
    const results = await Promise.allSettled([take(), take()]);
    const acquired = results.filter(r => r.status === 'fulfilled');
    assert.equal(acquired.length, 1);
    const next = acquired[0].value;
    t.after(() => next.release());
    assert.equal(next.borrowed, true);
    await next.bind(next.owner);
    assert.notEqual(first.token, next.token);
    await assert.rejects(first.intent('register'));
    await next.verify();
    state.rows = [{ ...owner, startedAt: 'replacement' }];
    await assert.rejects(next.verify());
});

test('an in-place Dashboard upgrade ignores settled state but preserves outstanding requests', async t => {
    const { first, state, app, take, owner } = await fixture(t);
    await first.intent('register', 'before-upgrade', { version: '3.8.4' });
    await first.release();
    state.rows = [];
    app.version = '2.2.3';
    await assert.rejects(take(), /更新前的操作/);
    app.version = '2.2.2';
    state.rows = [owner];
    const prior = await take();
    await prior.complete({ version: '3.8.4' });
    await prior.release();
    state.rows = [];
    app.version = '2.2.3';
    const upgraded = await take();
    t.after(() => upgraded.release());
    assert.equal(upgraded.last, undefined);
    assert.equal(upgraded.pending, undefined);
    await assert.rejects(upgraded.proof('before-upgrade'), /回执身份不符/);
});

test('C08: lost creation reply requires exact renderer receipt and original directory, no second dispatch', async t => {
    const { first, state, owner, take, host, app, root } = await fixture(t);
    const project = join(root, 'Hello');
    const target = { project, version: '3.7.2', appPath: '/Creator.app', template: 'hello-world' };
    await first.intent('project-create', 'one', target);
    await first.release();
    const next = await take();
    t.after(() => next.release());
    await next.bind(next.owner);
    await assert.rejects(next.intent('register'), /待核对/);
    let receipt;
    const actions = [];
    const driver = dashboardDriver(host, { evaluate(_, input) {
        actions.push(input.action);
        assert.equal(input.operationId, 'one');
        return receipt;
    } }, app, owner.pid, next);
    const check = () => driver.reconcile(Date.now() + 3000);
    await assert.rejects(check(), /可信回执/);
    await mkdir(join(project, 'assets'), { recursive: true });
    await writeFile(join(project, 'package.json'), '{}');
    receipt = { created: true, project, directoryIdentity: 'other' };
    await assert.rejects(check(), /目录身份/);
    receipt.directoryIdentity = await projectIdentity(project);
    await next.complete((await check()).receipt);
    assert.equal(next.last.id, 'one');
    assert.deepEqual(actions, ['reconcile','reconcile','reconcile']);
});

test('R8: different data directories share a pending request and keep proof after receipt rotation', async t => {
    const { first, host, app, root, owner } = await fixture(t);
    const other = () => dashboardOwnership(app, join(root, 'other'), host);
    const target = { project: join(root, 'game'), appPath: '/Creator.app', version: '3.7.2', template: 'gi' };
    await first.intent('project-create', 'create-1', target);
    await assert.rejects(other(), /控制锁/);
    await first.release();
    const second = await other();
    t.after(() => second.release());
    assert.equal(second.pending.id, 'create-1');
    await assert.rejects(second.intent('project-create', 'create-2', target), /待核对/);
    assert.equal(second.owner.pid, owner.pid);
    await second.complete({ created: false });
    await second.intent('register', 'register-1', { version: '3.7.2', appPath: '/Creator.app' });
    await second.complete({ ready: true });
    await second.release();
    const third = await dashboardOwnership(app, root, host);
    t.after(() => third.release());
    assert.deepEqual(await third.proof('create-1'), { id: 'create-1', stage: 'project-create', target, receipt: { created: false } });
    await assert.rejects(third.intent('project-create', 'create-1', target), /已有回执/);
});

test('R8: import a local pending request under the shared lock without inheriting management rights', async t => {
    const { createHash } = await import('node:crypto');
    const { first, host, app, root, owner, take } = await fixture(t);
    await first.release();
    const hash = createHash('sha256').update(app.executable.normalize().toLowerCase()).digest('hex');
    const pending = { id: 'older', stage: 'register', target: { version: '3.7.2', appPath: '/Creator.app' } };
    await mkdir(join(root, 'dashboard-ownership'));
    await writeFile(join(root, 'dashboard-ownership', hash + '.json'), JSON.stringify({
        appPath: app.appPath, version: app.version, owner, pending,
    }));
    const migrated = await take();
    t.after(() => migrated.release());
    assert.equal(migrated.borrowed, true);
    assert.deepEqual(migrated.pending, pending);
    await migrated.release();
    const other = await dashboardOwnership(app, join(root, 'B'), host);
    t.after(() => other.release());
    await assert.rejects(other.intent('register', 'different', pending.target), /待核对/);
    await other.complete({ ...pending.target, ready: true });
    await other.release();
    const again = await take();
    t.after(() => again.release());
    assert.equal(again.pending, undefined);
    assert.equal((await again.proof(pending.id)).receipt.ready, true);
});

test('R8/R10: a replacement process cannot provide an old receipt or issue a second launch', async t => {
    const { first, host, app, state, owner } = await fixture(t);
    await first.intent('dashboard', 'launch', { project: '/project' });
    await first.release();
    state.rows = [{ ...owner, pid: 20, startedAt: 'newer' }];
    const next = await dashboardOwnership(app, undefined, host);
    t.after(() => next.release());
    assert.equal(next.borrowed, true);
    assert.equal(next.originalProcess, false);
    await assert.rejects(next.complete({ accepted: false }), /进程已变化/);
    await assert.rejects(next.intent('register'), /待核对/);
});

test('C03/C05: ordinary input permits verified open and registration but never restores close rights', () => {
    const listeners = {};
    let modal = false;
    const runtime = { document: { querySelectorAll: () => modal ? [{ getClientRects: () => [1] }] : [] },
        addEventListener: (type, fn) => listeners[type] = fn };
    const probe = (install, action, token = 'launch') => runInNewContext(
        '(' + dashboardWitness + ')(' + JSON.stringify({ token, install, action }) + ')', runtime);
    assert.equal(probe(false), false);
    assert.equal(probe(false, 'open'), false);
    assert.equal(probe(true), true);
    listeners.focus?.({ isTrusted: true });
    assert.equal(probe(false), true);
    modal = true;
    assert.equal(probe(false, 'open'), false);
    listeners.pointerdown({ isTrusted: true });
    modal = false;
    for (const kind of ['pointerdown', 'keydown', 'input', 'paste', 'drop']) {
        listeners[kind]({ isTrusted: true });
        assert.equal(probe(false, 'open'), true);
        assert.equal(probe(false, 'open', 'stale'), false);
        assert.equal(probe(false, 'register'), true);
        for (const action of ['create', 'close']) assert.equal(probe(false, action), false);
    }
    probe(true, undefined, 'next');
    assert.equal(probe(false, 'open'), false);
    assert.equal(probe(false, 'open', 'next'), true);
    assert.equal(probe(false, 'close', 'next'), false);
    assert.equal(probe(false), false);
});

async function launcher(t) {
    const { connectDashboard } = await import('../connectors/launcher/index.mjs');
    const { state, first, app, host, root } = await fixture(t);
    await first.release();
    state.rows = [];
    let launches = 0, exits = 0, connected, takeover = false, marker;
    Object.assign(host, {
        readApp: () => app,
        spawnWithCdp(executable, args) {
            launches++;
            state.rows = [{ command: [executable, ...args].join(' '), startedAt: 'new', parent: process.pid, pid: 33 }];
            return 33;
        },
        waitForOwnedCdp: () => 'fake',
        stopOwnedProcess() { exits++; },
    });
    const page = {
        url: () => 'file://' + root + '/dashboard-render/static/html/main.html',
        evaluate(fn, input) {
            if (!input) return true;
            if (fn === dashboardWitness) {
                if (input.install) marker = input.token;
                return marker === input.token && !takeover;
            }
            if (input.action === 'list') return [];
            assert.equal(input.action, 'inspect');
            return { version: app.version, canOpen: true };
        },
    };
    const start = () => connectDashboard({ dashboardPath: root, dataDirectory: root, timeoutMs: 2500 }, host,
        async () => {
            connected = true;
            return { contexts: () => [{ pages: () => [page] }], isConnected: () => connected, close() { connected = false; } };
        });
    return { start, root, state, host, app, counts: () => [launches, exits],
        loseConnection() { connected = false; }, takeover() { takeover = true; } };
}

test('Dashboard 2.2.3 can start and read installations with a matching renderer', async t => {
    const { start, app } = await launcher(t);
    app.version = '2.2.3';
    const dashboard = await start();
    t.after(() => dashboard.retire());
    assert.equal(dashboard.version, app.version);
    assert.deepEqual(await dashboard.listCreators(), []);
});

test('C01–C05: reconnect without respawn, takeover permits queries but not writes or close', async t => {
    const { start, loseConnection, takeover, counts } = await launcher(t);
    const current = await start();
    t.after(() => current.retire());
    assert.equal(await current.ensureConnected(), 'connected');
    loseConnection();
    assert.equal(await current.ensureConnected(), 'reconnected');
    await current.retire();
    takeover();
    const restored = await start();
    t.after(() => restored.retire());
    assert.equal(restored.borrowed, true);
    await assert.rejects(current.listCreators(), /失效/);
    assert.deepEqual(await restored.listCreators(), []);
    await assert.rejects(restored.addCreator('/Creator'), /接手/);
    await assert.rejects(restored.close(), /保留/);
    assert.deepEqual(counts(), [1, 0]);
});


for (const parked of [false, true]) {
    test('R10: replace ' + (parked ? 'parked' : 'active') + ' Dashboard without restarting or closing the new PID', async t => {
        const { root, state, start, counts } = await launcher(t);
        const sessions = new CreatorSessions({ dashboard: start });
        t.after(() => sessions.shutdown());
        const acquire = () => sessions.dashboardFor(root, 'query');
        const original = await acquire();
        if (parked) await sessions.finishDashboard(true);
        state.rows = [{ ...state.rows[0], pid: 72, startedAt: 'replacement' }];
        const current = await acquire();
        assert.equal(current.pid, 72);
        assert.equal(current.borrowed, true);
        assert.equal(await acquire(), current);
        assert.deepEqual(await current.listCreators(), []);
        await assert.rejects(original.listCreators(), /失效/);
        await sessions.shutdown();
        assert.deepEqual(counts(), [1, 0]);
    });
}

for (const scenario of ['takeover', 'already exited', 'replaced PID', 'ordinary exit']) {
    test('R3: shutdown releases the lease on ' + scenario, async t => {
        const { start, root, takeover, counts, state, host } = await launcher(t);
        const sessions = new CreatorSessions({ dashboard: start });
        await sessions.dashboardFor(root, 'query');
        if (scenario === 'takeover') takeover();
        if (scenario === 'already exited') state.rows = [];
        if (scenario === 'replaced PID') host.ownedProcess = () => { throw new Error('changed'); };
        await sessions.shutdown();
        if (scenario === 'replaced PID') host.ownedProcess = owner => state.rows.find(row => row.pid === owner.pid);
        assert.equal(sessions.dashboard, undefined);
        assert.deepEqual(counts(), [1, 0]);
        const next = await start();
        await next.retire();
    });
}

test('upgrade reads pre-existing shared receipt and pending record written under the legacy installation key', async t => {
    const { createHash } = await import('node:crypto');
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dashboard-upgrade-')));
    t.after(() => rm(root, { force: true, recursive: true }));
    const executable = join(root, 'CocosDashboard.app', 'Contents', 'MacOS', 'CocosDashboard');
    const app = { appPath: join(root, 'CocosDashboard.app'), resourcesPath: root, executable, version: '2.2.2' };
    const owner = { pid: 99, startedAt: 'legacy-owner', command: executable };
    const state = { rows: [owner] };
    const host = {
        processes: () => state.rows,
        isExecutable: row => row.command === app.executable || row.command.startsWith(app.executable + ' '),
        ownedProcess: proc => state.rows.find(p => p.pid === proc.pid && p.command === proc.command && p.startedAt === proc.startedAt),
    };
    const digest = value => createHash('sha256').update(value).digest('hex');
    const legacyHash = digest(app.executable.normalize().toLowerCase());
    const sharedDir = join(homedir(), '.creator-build', 'dashboard-operations', legacyHash);
    t.after(() => rm(sharedDir, { force: true, recursive: true }));
    await mkdir(sharedDir, { recursive: true, mode: 0o700 });
    const settled = { id: 'settled-1', stage: 'project-create', target: { name: 'Demo' }, receipt: { created: true } };
    const pending = { id: 'pending-1', stage: 'register', target: { version: '3.8.8', appPath: '/Creator.app' } };
    await writeFile(join(sharedDir, digest(settled.id) + '.receipt.json'), JSON.stringify({
        appPath: app.appPath, version: app.version, owner: { pid: owner.pid, startedAt: owner.startedAt }, last: settled,
    }));
    await writeFile(join(sharedDir, 'current.json'), JSON.stringify({
        appPath: app.appPath, version: app.version, owner: { pid: owner.pid, startedAt: owner.startedAt }, pending,
    }));
    assert.deepEqual(await dashboardReceipt(app, settled.id), settled);
    const session = await dashboardOwnership(app, root, host);
    t.after(() => session.release());
    assert.deepEqual(session.pending, pending);
    await assert.rejects(session.intent('register', 'new-op', pending.target), /待核对/);
    await session.complete({ ready: true });
    await session.release();
    const again = await dashboardOwnership(app, root, host);
    t.after(() => again.release());
    await assert.rejects(again.intent('project-create', settled.id, settled.target), /已有回执/);
});
