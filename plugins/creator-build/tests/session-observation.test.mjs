import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { errors } from 'playwright-core';
import { openBuilder } from '../executor/adapters/creator3/session.mjs';
import { executeCases, prepareCases, prepareVersionBuild } from '../executor/index.mjs';
import { visibleLoginPrompt } from '../connectors/launcher/observed-controls.mjs';
import { checkRecovery, executionEvidence } from '../executor/recovery.mjs';
import { createPlugin } from '../plugin/index.mjs';
import { CreatorSessions } from '../executor/session.mjs';
import { observeBuilder, summarizeTasks } from '../executor/core/execution/builder-observation.js';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';

// Simulate the interval between the first renderer scan and asset-db readiness.
// The display query below executes the adapter's actual renderer function.
function fixture(version = '3.8.8') {
    const events = [];
    const state = { visible: false, connected: true, closed: false };
    const locator = (visible, selector = '') => ({
        filter() { return this; }, first() { return this; },
        async count() { return selector.includes(state.history ? 'history-list-scroll' : 'home-scroll') ? 1 : 0; },
        async waitFor() {
            if (!visible) throw new errors.TimeoutError();
            if (state.closeWhileLocating) {
                state.closed = true;
                throw new Error('renderer gone');
            }
        },
    });
    const editor = {
        url: () => 'file:///fixture/main.html', isClosed: () => false,
        mainFrame: () => ({ locator: () => locator(false) }),
        async evaluate(fn) {
            if (String(fn).includes('query-builder-web')) return { url: 'https://fixture.invalid/', version: 'fixture' };
            if (String(fn).includes('query-ready')) {
                events.push('ready');
                if (state.closeWhileLocating) throw new Error('unexpected second scan');
                if (state.assetReady) await state.assetReady;
                state.visible = !state.openOnDemand;
                return true;
            }
            if (String(fn).includes('query-tasks-info')) return { free: true, queue: {} };
            events.push('open');
            state.visible = true;
            state.closeWhileLocating = state.openOnDemand === 'locator';
        },
    };
    const root = {
        locator: selector => locator(true, selector), isDetached: () => state.closed, childFrames: () => [],
        async evaluate(fn, args) {
            if (!state.connected || state.closed) { events.push('stale'); throw new Error('stale evaluate'); }
            if (!args && String(fn).includes('getPackages')) {
                if (state.openOnDemand === 'renderer') state.closed = true;
                if (state.openOnDemand === 'disconnect') state.connected = false;
                return { modulePath: '/fixture/builder-api/creator.js', creatorVersion: version, builderUiVersion: 'fixture' };
            }
            if (typeof args === 'string') return { platforms: [{ id: 'web', title: 'Web', categoryId: 'native' },
                { id: 'windows', title: 'Windows', categoryId: 'native' }] };
            const req = () => path.posix;
            req.cache = {
                [args.modulePath]: { exports: { acquireCreatorBuilderApi: async () => ({
                    builder: { ...state.api, checkBuildOption: () => ({ valid: true }), preferences: { get: id =>
                        state.readPreference ? state.readPreference(id) : state.saved, update() {
                        events.push('write');
                        if (state.lostReply) throw new Error('reply lost');
                        if (state.mount) state.history = true;
                    } } }, dispose() {},
                }) } },
                '/fixture/host/plugin.js': { exports: { pluginManager: state.manager } },
                '/fixture/host/components/platform-home-options.js': { exports: state.home },
            };
            return structuredClone(await runInNewContext('(' + fn + ')(args)', { args, require: req, Editor: {} }));
        },
    };
    const panel = { url: () => 'file:///fixture/sub.html', isClosed: () => state.closed,
        mainFrame: () => root, setDefaultTimeout() {} };
    const browser = { isConnected: () => state.connected,
        contexts: () => [{ pages: () => state.visible ? [editor, panel] : [editor] }] };
    return { state, events, session: { browser, page: editor, version, project: '/fixture/GI',
        status: () => ({ state: state.connected ? 'connected' : 'disconnected' }) } };
}

test('a verified login prompt blocks the first write and a stopped probe never resumes readiness', async () => {
    const { session, events } = fixture();
    session.loginPending = () => true;
    await assert.rejects(openBuilder(session), error => error.preserve && error.outcome === 'blocked' &&
        /原窗口完成登录.*重新获取用例/.test(error.message));
    const controller = new AbortController();
    const pending = Promise.withResolvers();
    session.loginPending = () => pending.promise;
    const opening = openBuilder(session, { signal: controller.signal });
    await new Promise(resolve => setImmediate(resolve));
    controller.abort();
    await assert.rejects(opening, /RUN_STOP_REQUESTED/);
    pending.resolve(false);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, []);
});

test('a late login read after the extension deadline cannot restart the editor probe', async t => {
    const { session } = fixture();
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
    const pending = Promise.withResolvers();
    session.loginPending = () => pending.promise;
    let reads = 0;
    session.page.evaluate = () => { reads++; };
    const opening = openBuilder(session);
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(8000);
    await assert.rejects(opening, { code: 'LAUNCH_TIMEOUT', message: 'BUILDER_EXTENSION_NOT_READY' });
    pending.resolve(false);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, 0);
});

test('a single slow asset query can finish after 51s and reuse the restored Builder without a second open', async t => {
    const { session, state, events } = fixture();
    const ready = Promise.withResolvers();
    state.assetReady = ready.promise;
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
    const opening = openBuilder(session);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, ['ready']);
    t.mock.timers.tick(51445);
    ready.resolve();
    await opening;
    assert.deepEqual(events, ['ready']);
});

for (const end of ['stop', 'startup deadline']) {
    test('a pending asset query ends on ' + end + ' and a late reply never opens Builder', async t => {
        const { session, state, events } = fixture();
        const controller = new AbortController();
        const ready = Promise.withResolvers();
        state.assetReady = ready.promise;
        state.openOnDemand = true;
        t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
        const opening = openBuilder(session, { signal: controller.signal });
        t.mock.timers.tick(5000); // Time already spent before the asset query.
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(events, ['ready']);
        const done = assert.rejects(opening, end === 'stop'
            ? { outcome: 'stopped' }
            : { code: 'LAUNCH_TIMEOUT', message: 'CREATOR_PROJECT_NOT_READY' });
        t.mock.timers.tick(end === 'stop' ? 15000 : 115000);
        if (end === 'stop') controller.abort();
        await done;
        ready.resolve();
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(events, ['ready']);
    });
}

test('the Creator renderer can read the catalog without AbortSignal.timeout', async () => {
    const { session } = fixture();
    const builder = await openBuilder(session);
    const evaluate = builder.view.root.evaluate;
    builder.view.root.evaluate = (fn, args) => typeof args !== 'string' ? evaluate(fn, args)
        : runInNewContext('(' + fn + ')(url)', { url: args, AbortController, AbortSignal: {}, setTimeout, clearTimeout,
            fetch: async (url, { signal }) => {
                assert.equal(signal.aborted, false);
                return { ok: true, json: async () => ({ fixture: 'catalog' }) };
            } });
    assert.equal((await builder.readCatalog()).catalog.fixture, 'catalog');
});

test('a disappearing renderer during discovery is not proof that Builder was never open', async () => {
    const { session, state, events } = fixture();
    state.visible = state.closeWhileLocating = true;
    await assert.rejects(openBuilder(session), { code: 'BUILDER_TARGET_CHANGED' });
    assert.deepEqual(events, []);
});

test('a delayed original panel recovers after search, never after a form edit or with a different PID', async t => {
    const { session, state, events } = fixture();
    session.project = await mkdtemp(path.join(tmpdir(), 'creator-late-panel-'));
    t.after(() => rm(session.project, { recursive: true, force: true }));
    state.visible = true;
    session.status = () => ({ state: 'connected', pid: 42 });
    const audit = { stage: 'builder-opening', buildSubmitted: false,
        identity: { projectPath: session.project, creatorVersion: session.version, pid: 42 } };
    const evidence = { automationOwned: true, safeToClose: false, humanEditing: true, loginPending: false,
        reasons: ['input-observed'], builderEdits: 2 };
    session.inspectWindow = () => evidence;
    assert.equal(await checkRecovery(session, audit, false), 'unknown');
    evidence.builderEdits = 0;
    assert.equal(await checkRecovery(session, audit, false), 'safe');
    audit.identity.pid++;
    assert.equal(await checkRecovery(session, audit, false), 'unknown');
    assert.ok(!events.includes('open'));
});

test('a dispatched panel open cannot replay or recover from idle before the original process exits', async t => {
    const project = await mkdtemp(path.join(tmpdir(), 'creator-opening-'));
    t.after(() => rm(project, { recursive: true, force: true }));
    for (const phase of ['locator', 'renderer', 'disconnect']) {
        const { session, state, events } = fixture();
        state.openOnDemand = phase;
        session.project = project;
        session.status = () => ({
            state: state.exited ? 'closed' : state.connected ? 'connected' : 'disconnected',
            processState: state.exited || 'running', actualVersion: session.version, projectPath: project, pid: state.pid ?? 42,
        });
        session.connect = () => { state.connected = true; };
        session.disconnect = () => { state.connected = false; return session.status(); };
        const sessions = new CreatorSessions({ direct: () => session });
        const target = { version: session.version, projectPath: project, creatorPath: project, launchMode: 'direct' };
        if (phase === 'locator') {
            const plugin = createPlugin({ outputDirectory: project }, { sessions });
            const result = await plugin.prepareCases({ chainId: 'build', target, targetItemId: 'A', requestId: 'first' });
            assert.ok(result.dispatchHold);
        } else if (phase === 'renderer') {
            const prepared = await prepareVersionBuild(session, { expectedTarget: target, targetItemId: 'A' });
            assert.equal(prepared.discovery.status, 'interrupted');
            sessions.hold(prepared.holdReason, prepared.audit, session);
        } else {
            await assert.rejects(executeCases(session, { cases: [{ platform: { categoryId: 'native', platformId: 'web' },
                steps: [], useCurrentConfiguration: true }] }), error => {
                assert.equal(error.outcome, 'unknown');
                sessions.hold(error.message, error.startupAudit, session);
                return true;
            });
        }
        assert.equal(sessions.pending?.audit?.stage, 'builder-opening', phase);
        await assert.rejects(sessions.checkAdmission(), /现场待确认/);
        state.exited = 'unknown';
        await assert.rejects(sessions.checkAdmission(), /现场待确认/);
        state.exited = 'closed';
        state.pid = 43;
        await assert.rejects(sessions.checkAdmission(), /现场待确认/);
        state.pid = 42;
        await sessions.checkAdmission();
        assert.deepEqual(events, ['ready', 'open']);
    }
});

for (const failure of ['closed', 'disconnected']) {
    test('stop before reading a stale Builder after ' + failure, async () => {
        const { session, events, state } = fixture();
        state.visible = true;
        const builder = await openBuilder(session);
        if (failure === 'closed') state.closed = true;
        else state.connected = false;
        await assert.rejects(builder.readCatalog(['web']), {
            code: failure === 'closed' ? 'BUILDER_PAGE_CLOSED' : 'CREATOR_CONNECTION_LOST',
        });
        assert.deepEqual(events, []);
    });
}

test('a broken platform helper leaves Web available and unknown targets unconfirmed', async () => {
    const { session, state } = fixture();
    state.visible = true;
    const { readCatalog } = await openBuilder(session);
    state.home = {
        isHiddenByOS(id) { if (id === 'bad-os') throw Error('OS lookup'); return false; },
        categorizePlatform(id) { if (id === 'bad-category') throw Error('Category lookup'); return 'native'; },
    };
    state.manager = { getSupportPlatformInfoMap: () => ({ web: {}, 'bad-os': {}, 'bad-category': { label: 'Bad' } }) };
    const result = await readCatalog(['web','bad-os','bad-category']);
    assert.ok(result.catalog.platforms.some(row => row.id === 'web'));
    assert.deepEqual(result.unresolved.map(row => row.reason), ['platform-host-check-failed','platform-display-failed']);
});

test('missing display data only affects registered targets without a proven entry or OS exclusion', async () => {
    const { session, state } = fixture();
    state.visible = true;
    const { readCatalog } = await openBuilder(session);
    state.home = { isHiddenByOS: id => id === 'hidden' || id === 'windows', categorizePlatform: () => 'native' };
    const registered = ['web', 'hidden', 'missing', 'untranslated', 'native'];
    const absent = await readCatalog(registered);
    assert.deepEqual(absent.hiddenOnHost.sort(), ['hidden', 'windows']);
    assert.deepEqual(absent.unresolved.map(row => row.id), ['missing', 'untranslated', 'native']);
    state.manager = { getSupportPlatformInfoMap: () => ({
        web: { label: '' }, untranslated: { label: 'i18n:platform' }, native: { label: 'Native' },
    }) };
    const result = await readCatalog(registered);
    assert.deepEqual(result.catalog.platforms.map(p => p.id), ['web', 'windows', 'native']);
    assert.deepEqual(result.catalog.platforms.filter(p => p.nativeEntry).map(p => p.id), ['native']);
    assert.deepEqual(result.unresolved, [
        { id: 'missing', title: 'missing', reason: 'platform-not-available' },
        { id: 'untranslated', title: 'untranslated', reason: 'platform-not-in-catalog' },
    ]);
    state.manager.getSupportPlatformInfoMap = () => { throw new Error('map unavailable'); };
    state.api = { queryPlatformConfig() { throw new Error('query unavailable'); } };
    const partial = await readCatalog(registered);
    assert.deepEqual(partial.catalog.platforms.map(p => p.id), ['web', 'windows']);
    assert.deepEqual(partial.unresolved.map(row => row.id), ['missing', 'untranslated', 'native']);
});

test('Creator 3 skips only confirmed disabled linkage and rechecks queue and write permission otherwise', async t => {
    const { session, state, events } = fixture();
    session.project = await mkdtemp(path.join(tmpdir(), 'creator-read-'));
    t.after(() => rm(session.project, { recursive: true, force: true }));
    state.visible = true;
    const { builder } = await openBuilder(session);
    const run = audit => builder.preferences.disableAutomaticSudLinkage({
        initial: { route: 'home', category: undefined }, audit, guard: () => events.push('queue'),
        authorize(action) { events.push(action); throw new Error('write denied'); },
    });
    state.saved = { packages: { openpaas: { autoBuildWithOtherPlatforms: false } } };
    const audit = {};
    await run(audit);
    assert.equal(audit.write, 'not-needed');
    assert.deepEqual(events, []);
    for (const saved of [{ packages: { openpaas: { autoBuildWithOtherPlatforms: true } } }, {}]) {
        state.saved = saved;
        const denied = {};
        await assert.rejects(run(denied), /write denied/);
        assert.equal(denied.write, 'not-started');
        assert.deepEqual(events.splice(0), ['queue', 'configuration']);
    }
});

test('SUD checkpoints precede 2.x mounting reads but only actual 3.x writes', async t => {
    const { session, state, events } = fixture();
    session.project = await mkdtemp(path.join(tmpdir(), 'creator-linkage-'));
    t.after(() => rm(session.project, { recursive: true, force: true }));
    state.visible = true;
    const { builder } = await openBuilder(session);
    const run = (version, preferences) => observeBuilder({
        host: { version, projectPath: session.project }, view: { root: {} }, platformIds: ['web-desktop'],
        builder: { getSupportedPlatforms: () => ['openpaas'], preferences },
        readCatalog: () => ({ catalog: { categories: [], platforms: [{ id: 'openpaas', categoryId: 'game' }] } }),
        readQueue: () => ({ tasks: [], free: true }), readNative: () => ({ records: [], count: 0, taskRecords: {} }),
        createNavigationAdapter: () => ({ navigation: () => ({ route: 'home', category: undefined }) }),
        onStage: stage => events.push(stage),
    });
    state.readPreference = () => {
        events.push('read');
        return { packages: { openpaas: { autoBuildWithOtherPlatforms: state.linked } } };
    };
    state.linked = false;
    await run(session.version, builder.preferences);
    assert.deepEqual(events.splice(0), ['read', 'observation']);
    state.linked = state.lostReply = true;
    const lost = await run(session.version, builder.preferences);
    assert.deepEqual(events.splice(0), ['read', 'configuration', 'write']);
    assert.equal(lost.configurationPending, true);
    await run('2.4.12', { disableAutomaticSudLinkage() { events.push('mount'); } });
    assert.deepEqual(events, ['configuration', 'mount', 'observation']);
});

test('a preference write is guarded by the original route; a later change or missing reply is never replayed', async t => {
    const { session, state, events } = fixture();
    session.project = await mkdtemp(path.join(tmpdir(), 'creator-guard-'));
    t.after(() => rm(session.project, { recursive: true, force: true }));
    state.visible = true;
    const { builder } = await openBuilder(session);
    const run = audit => builder.preferences.disableAutomaticSudLinkage({
        initial: { route: 'home', category: undefined }, audit,
    });
    state.history = true;
    const before = {};
    await assert.rejects(run(before), { navigationChanged: true, stopObservation: true });
    assert.equal(before.write, 'not-started');
    assert.deepEqual(events, []);
    state.history = false;
    state.mount = true;
    const after = {};
    await assert.rejects(run(after), { navigationChanged: true, stopObservation: true });
    assert.equal(after.unexpected.route, 'history');
    assert.equal(after.after, undefined);
    assert.deepEqual(events, ['write']);
    state.history = false;
    state.lostReply = true;
    const missing = {};
    await assert.rejects(run(missing), /reply lost/);
    assert.equal(missing.write, 'pending');
    assert.deepEqual(events, ['write', 'write']);
});

test('matching navigation alone cannot release an editor with manual input or a pending login', async t => {
    const project = await mkdtemp(path.join(tmpdir(), 'creator-recovery-'));
    t.after(() => rm(project, { recursive: true, force: true }));
    const profile = path.join(project, 'profiles/v2/packages');
    await mkdir(profile, { recursive: true });
    await writeFile(path.join(profile, 'builder-ui.json'), '{"panelCategory":"native"}');
    const sessions = new CreatorSessions();
    const page = {
        url: () => 'file:///fixture/main.html',
        evaluate: async () => ({ free: true, queue: {} }),
        mainFrame: () => ({ childFrames: () => [], locator: selector => ({
            filter() { return this; }, first() { return this; }, async waitFor() {},
            count: async () => selector.includes('home-scroll') ? 1 : 0,
        }) }),
    };
    let state = 'disconnected';
    let evidence = { automationOwned: true, safeToClose: false, reasons: ['input-observed'] };
    const session = {
        version: '3.8.8', project, page, browser: { contexts: () => [{ pages: () => [page] }] },
        status: () => ({ state, processState: 'running', projectPath: project, actualVersion: '3.8.8' }),
        connect() { state = 'connected'; }, disconnect() { state = 'disconnected'; return this.status(); },
        async inspectWindow() { return evidence; },
    };
    const before = { api: summarizeTasks([], 0), native: summarizeTasks({}, 0) };
    sessions.hold('next', { stage: 'observation', buildSubmitted: false,
        identity: { projectPath: project, creatorVersion: session.version }, navigationChanged: true,
        tasks: { before, after: before, unchanged: true }, initialNavigation: { route: 'home', category: 'native' } }, session);
    await assert.rejects(sessions.checkAdmission(), /现场待确认/);
    await sessions.checkAdmission('create', path.join(tmpdir(), 'hello_372'));
    for (const reasons of [['frame-unreadable'], ['observation-missing'], ['frame-changed'], ['document-loading'],
        ['input-observed', 'frame-unreadable'], ['modal-visible'], []]) {
        evidence = { automationOwned: true, safeToClose: false, reasons };
        await assert.rejects(sessions.checkAdmission('prepare', [{ projectPath: project }]), /现场待确认/);
    }
    evidence = { automationOwned: true, safeToClose: false, loginPending: true, reasons: ['input-observed'] };
    await assert.rejects(sessions.checkAdmission('prepare', [{ projectPath: project }]), /现场待确认/);
    evidence = undefined;
    await assert.rejects(sessions.checkAdmission('prepare', [{ projectPath: project }]), /现场待确认/);
    evidence = { automationOwned: true, safeToClose: false, humanEditing: true, loginPending: false,
        reasons: ['input-observed'], builderEdits: 1 };
    await assert.rejects(sessions.checkAdmission('prepare', [{ projectPath: project }]), /现场待确认/);
    evidence.builderEdits = 0;
    await sessions.checkAdmission();
    assert.equal(state, 'disconnected');
});

test('an interrupted catalog read can recover only with its unchanged baseline and no dispatch', async t => {
    const project = await mkdtemp(path.join(tmpdir(), 'creator-catalog-'));
    t.after(() => rm(project, { recursive: true, force: true }));
    const { session } = fixture();
    session.project = project;
    session.inspectWindow = async () => ({ automationOwned: true, safeToClose: false, reasons: ['frame-unreadable'] });
    const before = { api: summarizeTasks([], 0), native: summarizeTasks({}, 0) };
    const report = { identity: { projectPath: project, creatorVersion: session.version }, catalogInterrupted: true,
        buildSubmitted: false, pageClosed: true, tasks: { before, after: before, idle: true, unchanged: true },
        restoration: { status: 'not-needed' } };
    const check = (change, closed) => checkRecovery(session, executionEvidence({ ...report, ...change }), closed);
    assert.equal(await check({}, false), 'unknown');
    assert.equal(await check({ pageClosed: false }, false), 'unknown');
    assert.equal(await check({}, true), 'safe');
    assert.equal(await check({ pageClosed: false }, true), 'safe');
    for (const change of [{ catalogInterrupted: false }, { buildSubmitted: null }, { buildSubmitted: true },
        { configurationPending: true }, { tasks: {} }, { tasks: { before, unchanged: false } },
        { tasks: { before, newNativeIds: ['unexpected'] } }, { tasks: { before, idle: false } },
        { execution: { cases: [{ submission: { status: 'unknown' } }] } }])
        assert.equal(await check(change, true), 'unknown');
});

test('an editor exiting during the final preview check revokes that permit exactly once', async () => {
    const sessions = new CreatorSessions({ assertIdle() {} });
    let state = 'disconnected';
    sessions.session = { status: () => ({ state, processState: state === 'closed' ? 'closed' : 'running' }),
        connect() { state = 'connected'; }, disconnect() { state = 'closed'; return this.status(); } };
    const revision = sessions.revision;
    await sessions.checkOwnedTargets([]);
    assert.notEqual(sessions.revision, revision);
    assert.equal(sessions.session, undefined);
    const afterExit = sessions.revision;
    await sessions.checkOwnedTargets([]);
    assert.equal(sessions.revision, afterExit);
});

test('R9: verify only matching saved values on an already open 3.x Builder, never mount or update', async t => {
    const { contentDigest } = await import('../executor/core/content-digest.js');
    const { projectIdentity } = await import('../connectors/launcher/project.mjs');
    const { session, state, events } = fixture();
    session.project = await realpath(await mkdtemp(path.join(tmpdir(), 'creator-config-')));
    t.after(() => rm(session.project, { recursive: true, force: true }));
    session.directoryIdentity = await projectIdentity(session.project);
    const audit = { stage: 'configuration', buildSubmitted: false, configurationPending: true, projectOnly: true,
        identity: { projectPath: session.project, creatorVersion: session.version },
        pendingWrite: { kind: 'restore', platformId: 'web', keys: ['name'], sha256: contentDigest({ name: 'old' }) } };
    await assert.rejects(checkRecovery(session, audit, false), /原 Builder/);
    state.visible = true;
    state.saved = { name: 'other' };
    assert.equal(await checkRecovery(session, audit, false), 'unknown');
    state.saved.name = 'old';
    assert.equal(await checkRecovery(session, audit, false), 'safe');
    assert.equal(await checkRecovery(session, { ...audit, projectOnly: false }, false), 'unknown');
    assert.deepEqual(events, []);
});

test('R14: AGC recheck requires the original registered platform even with identical file contents', async t => {
    const { createHash } = await import('node:crypto');
    const { projectIdentity } = await import('../connectors/launcher/project.mjs');
    const { session, state } = fixture();
    session.project = await realpath(await mkdtemp(path.join(tmpdir(), 'creator-platform-')));
    t.after(() => rm(session.project, { recursive: true, force: true }));
    session.directoryIdentity = await projectIdentity(session.project);
    state.visible = true;
    const file = path.join(session.project, 'settings', 'agconnect-services.json');
    await mkdir(path.dirname(file));
    await writeFile(file, '{}');
    const original = 'registered-fixture';
    const write = { kind: 'agc', platformId: original, sha256: createHash('sha256').update('{}').digest('hex') };
    const audit = executionEvidence({ identity: { creatorVersion: session.version, projectPath: session.project },
        buildSubmitted: false, configurationPending: true, pendingWrite: write, tasks: { idle: true, unchanged: true } });
    for (const valid of [original, 'huawei-agc', undefined]) {
        const queried = [];
        state.readPreference = id => {
            queried.push(id);
            return id === valid ? { packages: { 'huawei-agc': { serviceConfigPath: file } } } : {};
        };
        assert.equal(await checkRecovery(session, audit, false), valid === original ? 'safe' : 'unknown');
        assert.deepEqual(queried, [original]);
    }
    state.readPreference = () => assert.fail('must not guess the platform of an old record');
    const legacy = { ...audit, pendingWrite: { ...write, platformId: undefined, pathVerified: true } };
    assert.equal(await checkRecovery(session, legacy, false), 'unknown');
    assert.equal(await checkRecovery(session, legacy, true), 'unknown');
});

for (const suffix of ['.js', '.ccc']) {
    test('enabled Builder package resolves ' + suffix + ' modules, host APIs and internal templates together', async () => {
        const { session, state } = fixture();
        state.visible = true;
        const panel = session.browser.contexts()[0].pages()[1].mainFrame();
        const base = '/fixture/app.asar/extension/builder-ui';
        const registered = ['openharmony', 'linux', 'xiaomi-quick-game', 'wechatprogram', 'gi-openpaas', 'gi-yalla', 'windows'];
        let disposed = 0, configQueries = 0, dynamicQueries = 0;
        const aliasQueries = [];
        const builder = {
            resolveRuntimePlatformId: id => { aliasQueries.push(id); return id === 'harmonyos-next' ? 'openharmony' : null; },
            getPlatformContext: id => ({ id, owner: 'gi-openpaas', template: 'gi-openpaas', resourcePlatform: 'gi-openpaas' }),
            getPlatformBuildSchema: id => ({ common: { properties: {} }, platformOptions: { plugins: [
                { pluginId: 'gi-openpaas', builtin: true, optionsKey: 'packages.' + id, properties: { versionName: { type: 'string' } } },
            ] } }),
            queryPlatformConfig: () => { configQueries++; throw new Error('optional query unavailable'); },
            getDynamicPlatformDefinitions: () => { dynamicQueries++; throw new Error('optional definitions unavailable'); },
        };
        const req = id => { assert.equal(id, 'path'); return path.posix; };
        req.resolve = name => name;
        req.cache = {
            [base + '/dist/builder-api/creator' + suffix]: { exports: {
                acquireCreatorBuilderApi: async () => ({ builder, dispose() { disposed++; } }),
            } },
            [base + '/dist/host/plugin' + suffix]: { exports: { pluginManager: {
                getSupportPlatformInfoMap: () => ({ openharmony: { label: 'Harmony' }, 'gi-yalla': { label: 'GI Yalla' } }),
            } } },
            [base + '/dist/host/index' + suffix]: { exports: { methods: { 'change-debug-mode'() {} } } },
            [base + '/dist/adapters/builtin-view-schemas' + suffix]: { exports: { builtinViewSchemas: {} } },
            [base + '/dist/host/components/platform-home-options' + suffix]: { exports: {
                categorizePlatform: id => id === 'linux' ? 'native' : id.startsWith('gi-') ? 'gi' : 'game',
                isHiddenByOS: id => id === 'windows',
            } },
        };
        const Editor = { App: { version: session.version }, Package: { getPackages: ({ name }) => name === 'builder-ui'
            ? [{ path: base, version: 'fixture' }]
            : [{ name: 'gi-openpaas', path: '/fixture/gi-openpaas', info: { name: 'gi-openpaas',
                creator: { builder: { internal: true, platforms: ['gi-openpaas'] } } } }] } };
        const window = { pluginManager: {}, __builderVm: { _sharedUi: { controller: { getSnapshot: () => ({
            platform: 'gi-yalla', fields: [{ id: 'package:gi-openpaas:versionName', kind: 'text',
                binding: { pluginId: 'gi-openpaas', builtin: true, key: 'versionName' } }],
        }) } } } };
        panel.evaluate = async (fn, args) => typeof args === 'string'
            ? { platforms: [{ id: 'harmonyos-next', categoryId: 'native', title: 'Harmony' }] }
            // Creator 3.7.2 and 3.8.4 use Electron 13, without Object.hasOwn.
            : structuredClone(await runInNewContext('Object.hasOwn = undefined; (' + fn + ')(args)', { args, require: req, Editor, window }));
        const host = await openBuilder(session);
        const result = await host.readCatalog(registered);
        assert.deepEqual(result.catalog.platforms.map(row => row.id), ['openharmony', 'gi-yalla']);
        assert.equal(result.catalog.platforms[1].categoryId, 'gi');
        assert.deepEqual(result.hiddenOnHost, ['windows']);
        assert.deepEqual(result.unresolved.map(row => row.reason), [
            'platform-not-available', 'platform-not-available', 'platform-not-available', 'platform-internal-template',
        ]);
        assert.deepEqual(aliasQueries, ['harmonyos-next']);
        assert.equal(configQueries, 0);
        assert.equal(dynamicQueries, 1);
        const observed = await host.builder.getPlatformFormObservation('gi-yalla');
        assert.equal(observed.hasModel, true);
        const [plugin] = observed.schema.platformOptions.plugins;
        assert.equal(plugin.builderTarget, 'gi-yalla');
        assert.equal(plugin.properties.versionName.builderControlId, 'field-package:gi-openpaas:versionName');
        assert.equal(disposed, 4);
    });
}

for (const expired of [true, false]) {
    test('Creator readiness: ' + (expired ? 'explicit expired heading' : 'unclassified project timeout') +
        ' stays read-only and allows an explicit re-read', async t => {
        const project = await realpath(await mkdtemp(path.join(tmpdir(), 'creator-ready-')));
        t.after(() => rm(project, { recursive: true, force: true }));
        const { session, state, events } = fixture('3.8.7');
        session.project = project;
        session.status = () => ({ state: state.connected ? 'connected' : 'disconnected', processState: 'running',
            actualVersion: session.version, projectPath: project, pid: 42 });
        session.connect = () => { state.connected = true; return session; };
        session.disconnect = () => { state.connected = false; return session.status(); };
        const label = { getClientRects: () => [1], innerText: '登录已过期' };
        const dialog = {
            getClientRects: () => [1],
            get innerText() { assert.fail('must not read dialog body'); },
            querySelectorAll: selector => selector.includes('button') ? [label] : [],
        };
        let prompt = true;
        // A native message box is outside the renderer. No DOM evidence there.
        const document = { querySelectorAll: () => prompt && expired ? [dialog] : [] };
        session.loginPending = detail => runInNewContext('(' + visibleLoginPrompt + ')(detail)', { document, detail });
        assert.equal(runInNewContext('(' + visibleLoginPrompt + ')()', { document }), expired);
        if (!expired) state.assetReady = { then(_, reject) {
            reject(Object.assign(new Error('internal probe'), { code: 'LAUNCH_TIMEOUT' }));
        } };
        const sessions = new CreatorSessions({ direct: () => session });
        const target = { version: session.version, projectPath: project, creatorPath: project, launchMode: 'direct' };
        const plugin = createPlugin({ outputDirectory: project }, { sessions,
            async prepare(current, options) {
                assert.equal(current, session);
                if (prompt) return prepareCases(current, options);
                // After recovery use the same editor's real adapter, with a synthetic catalog.
                const builder = await openBuilder(current, options);
                const { catalog } = await builder.readCatalog(['web']);
                return { status: 'passed', buildSubmitted: false, tasks: { unchanged: true, idle: true },
                    identity: { creatorVersion: current.version, projectPath: project },
                    cases: catalog.platforms.slice(0, 1).map(p => ({ platform: { categoryId: p.categoryId, platformId: p.id },
                        title: p.title, steps: [], editableFields: [] })) };
            },
        });
        const read = requestId => plugin.prepareCases({ chainId: 'build', target, targetItemId: 'A', requestId });
        const result = await read('first');
        assert.equal(result.status, 'failed');
        assert.equal(result.dispatchHold, undefined);
        const [{ status, reason }] = result.diagnostics;
        assert.equal(status, 'blocked');
        assert.match(reason, expired ? /登录已过期.*原窗口.*重新获取用例/ : /原窗口.*导入进度.*重新获取用例/);
        if (!expired) {
            assert.match(reason, /如提示登录过期.*CREATOR_PROJECT_NOT_READY/);
            assert.doesNotMatch(reason, /登录已过期|internal probe/);
        }
        assert.deepEqual(events, expired ? [] : ['ready']);
        assert.equal(state.connected, false);
        prompt = false;
        state.assetReady = undefined;
        const retried = await read('second');
        assert.equal(retried.status, 'ready', JSON.stringify(retried.diagnostics));
        assert.equal(retried.definitions.length, 1);
        assert.deepEqual(events, expired ? ['ready'] : ['ready', 'ready']);
    });
}

test('Creator readiness: only an explicit visible expiry label carries the expiry reason', () => {
    const label = { getClientRects: () => [1] };
    const dialog = { getClientRects: () => [1], querySelectorAll: s => s.includes('heading') ? [label] : [] };
    const document = { querySelectorAll: () => [dialog] };
    const classify = () => runInNewContext('(' + visibleLoginPrompt + ')("expiry")', { document });
    for (const text of ['您的登录状态已过期，请重新登录 Cocos Creator 。',
        'Your login credentials have expired, please re-login Cocos Creator.']) {
        label.innerText = text;
        assert.equal(classify(), 'expired');
    }
    label.innerText = '重新登录';
    assert.equal(classify(), true);
    label.innerText = 'Cancel';
    assert.equal(classify(), false);
    label.innerText = '登录已过期';
    label.getClientRects = () => [];
    assert.equal(classify(), false);
});
