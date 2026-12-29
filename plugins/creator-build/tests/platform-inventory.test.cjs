'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { observeBuilder } = require('../executor/core/execution/builder-observation');
const { preparationHold } = require('../executor/core/execution/dispatch-order');
const { matchPlatformCards } = require('../executor/core/configuration/form-observation');
const { prepareAutomaticVersion } = require('../executor/core/planning/automatic-version');

const platforms = [
    { id: 'web-desktop', title: 'Web Desktop', categoryId: 'native' },
    { id: 'duplicate-a', title: 'Same', categoryId: 'native' },
    { id: 'duplicate-b', title: 'Same', categoryId: 'native' },
];
const catalog = { categories: [{ id: 'native' }], platforms };

test('Creator 2 keeps unknown and conflicting runtime identities alongside resolved aliases', async () => {
    const { platformInventory } = await import('../executor/adapters/creator2/session.mjs');
    const inventory = platformInventory(catalog, [
        { runtime: 'web', ids: ['web-desktop'] },
        { runtime: 'new', ids: ['new'], title: 'New Platform' },
        { runtime: 'runtime-a', ids: ['duplicate-a'] },
        { runtime: 'runtime-b', ids: ['duplicate-a'] },
        { runtime: 'new-valid', ids: [], categoryId: 'native', title: 'New native platform' },
    ]);
    assert.deepEqual([...inventory.routes], [['web-desktop', 'web'], ['new-valid', 'new-valid']]);
    assert.equal(inventory.aliases.get('web'), 'web-desktop');
    assert.deepEqual(inventory.registered, ['web-desktop', 'new-valid', 'new', 'runtime-a', 'runtime-b']);
    assert.deepEqual(inventory.unresolved.map(row => [row.id, row.reason]), [
        ['new', 'platform-not-in-catalog'], ['runtime-a', 'ambiguous-platform-binding'], ['runtime-b', 'ambiguous-platform-binding'],
    ]);
});

for (const mode of ['stop', 'takeover', 'restore-failed', 'lookup-and-restore-failed']) {
    test('Creator 3 secondary tab before card click: ' + mode, async () => {
        const controller = new AbortController(), clicks = [];
        let active = 0, targetVisits = 0, cardClicks = 0;
        const tabs = {
            filter() { return this; }, count: async () => 2, allTextContents: async () => ['First', 'Web'],
            nth: index => ({
                getAttribute: async () => String(index === active),
                click: async () => {
                    clicks.push(index);
                    if (index === 0 && targetVisits === 2 && mode.endsWith('restore-failed')) throw new Error('restore refused');
                    active = index;
                    // Discovery reads and restores the tabs before selection.
                    if (index === 1 && ++targetVisits === 2 && mode !== 'lookup-and-restore-failed') controller.abort();
                },
            }),
        };
        const root = {
            childFrames: () => [], evaluate: async () => {}, getByText: () => ({}),
            locator: selector => selector === '.home-tabs [role="tab"]' ? tabs : {
                filter() { return this; }, first() { return this; }, waitFor: async () => {},
                evaluateAll: async () => active ? [{ label: 'Web Desktop' }] : [],
                count: async () => {
                    if (selector === '.platform-card') {
                        if (targetVisits === 2 && mode === 'lookup-and-restore-failed') throw new Error('lookup failed');
                        return active;
                    }
                    return Number(selector.startsWith('.platform-card,'));
                },
                click() { cardClicks++; throw new Error('unexpected card click'); },
            },
        };
        const report = await observeBuilder({
            host: { version: '3.8.8', os: 'darwin', projectPath: '/fixture' }, signal: controller.signal, view: { root },
            builder: { getSupportedPlatforms: () => ['web-desktop'] }, platformIds: ['web-desktop'],
            readCatalog: () => ({ catalog }), readCategory: () => 'native', openCategory() {},
            readQueue: () => ({ free: true, tasks: [] }), readNative: () => ({ count: 0, records: {}, taskRecords: {} }),
            guardInteraction() {
                if (controller.signal.aborted && mode === 'takeover') throw new Error('manual takeover');
            },
        });
        assert.equal(report.buildSubmitted, false);
        assert.equal(cardClicks, 0);
        if (mode === 'stop') {
            assert.equal(report.status, 'stopped');
            assert.equal(active, 0, 'reported stopped without restoring the original tab');
            assert.equal(preparationHold(report), undefined);
        } else {
            assert.equal(active, 1);
            assert.equal(report.status, 'failed');
            assert.equal(report.restoration.status, 'failed');
            if (mode === 'takeover') {
                // A verified idle queue lets unrelated work continue. Never click
                // back into a window that has been handed to the user.
                assert.equal(report.interactionBlocked, 'manual takeover');
                assert.equal(report.preserveWindow, true);
                assert.equal(report.detachOnly, true);
            } else assert.equal(preparationHold(report), 'restore refused');
        }
        assert.deepEqual(clicks, mode === 'takeover' ? [1, 0, 1] : [1, 0, 1, 0]);
    });
}

test('duplicate rendered labels affect only their own platform', () => {
    const result = matchPlatformCards(platforms, 'native', [{ label: 'Web Desktop' }, { label: 'Web Desktop' }, { label: 'Unknown' }]);
    assert.equal(result[0].reason, 'ambiguous-card');
    assert.equal(result[0].id, 'web-desktop');
    assert.equal(result[1].reason, undefined);
});

function fixture(initial, requested) {
    let state = initial;
    const calls = [];
    const root = { evaluate: async () => {}, locator: () => ({
        filter() { return this; }, first() { return this; }, waitFor: async () => {}, count: async () => 0,
        evaluateAll: async () => [{ label: 'Same' }, { label: 'Web Desktop' }], allTextContents: async () => [],
    }) };
    const adapter = {
        root, platformId: entry => entry.id, navigation: async () => state,
        isForm: (current, card) => current.route === 'form' && current.title === card.label,
        async openCategory(category) { calls.push('category'); state = { route: 'home', category }; },
        async openForm(card) { calls.push(card.id); state = { route: 'form', title: card.label, category: card.category }; },
        async restore(original) { calls.push('restore'); state = original; },
    };
    const builder = {
        getSupportedPlatforms: async () => [...platforms.map(row => row.id), 'openpaas', 'unmapped'],
        preferences: { disableAutomaticSudLinkage: async () => calls.push('sud') },
        async getPlatformFormObservation(id) {
            calls.push('read-' + id);
            return { hasModel: true, schema: { common: { properties: {} }, platformOptions: { plugins: [] } } };
        },
    };
    const input = { host: { version: '3.8.7', os: 'darwin', projectPath: '/fixture', builderUiVersion: '1', builderWebVersion: '1' },
        view: { root }, platformIds: requested, builder, createNavigationAdapter: () => adapter,
        readQueue: async () => ({ free: true, tasks: [] }), readNative: async () => ({ count: 0, records: {}, taskRecords: {} }),
        readCatalog: async () => ({ catalog, unresolved: [{ id: 'unmapped', title: 'Unmapped', reason: 'platform-not-in-catalog' }] }) };
    return { input, calls };
}

test('a late validation rejection leaves the next platform eligible without submitting either group', async () => {
    const { input, calls } = fixture({ route: 'home', category: 'native' });
    const entries = [{ id: 'gi-yalla', categoryId: 'gi', title: 'Yalla', nativeEntry: true }, platforms[0]];
    const adapter = input.createNavigationAdapter();
    const root = adapter.root;
    const locator = root.locator;
    root.childFrames = () => [];
    root.locator = selector => selector.includes('.builder-form-page') ? {
        filter() { return this; }, count: async () => 1,
        evaluateAll: async () => ({ fields: [{ id: 'game', visible: true }] }),
    } : locator(selector);
    adapter.bindForm = () => ({ status: 'read', fields: [{ id: 'game', key: 'packages.gi-yalla.appid', visible: true }] });
    adapter.buildControl = () => ({ filter() { return this; }, count: async () => 1, isVisible: async () => true, isEnabled: async () => true });
    let reads = 0;
    input.view.page = { frames: () => [{ evaluate: async () => ({
        invalid: ++reads === 2 ? [{ controlId: 'game', label: 'Game', messages: ['Required'] }] : [],
    }) }] };
    input.builder.getSupportedPlatforms = async () => entries.map(e => e.id);
    input.builder.getPlatformBuildSchema = async () => ({ common: { properties: {} }, platformOptions: { plugins: [] } });
    input.readCatalog = async () => ({ catalog: { categories: [], platforms: entries } });
    const intents = [];
    const report = await observeBuilder({ ...input,
        selections: entries.map(e => ({ platform: { platformId: e.id, categoryId: e.categoryId }, steps: [] })),
        build: { preflight: async () => {}, prepare: async test => ({
            outputPath: '/fixture/out', platformId: test.platform.platformId, expected: {},
        }) },
        run: { id: 'validation', beforeSubmit: async intent => {
            intents.push(intent.platformId);
            return intent.platformId === 'gi-yalla';
        } },
    });
    assert.deepEqual(intents, ['gi-yalla','web-desktop']);
    assert.ok(calls.includes('web-desktop'));
    assert.equal(report.execution.cases[0].configuration.fieldIssues[0].field, 'packages.gi-yalla.appid');
    assert.deepEqual(report.execution.cases.map(row => row.outcome), ['blocked','blocked']);
    assert.equal(report.tasks.unchanged, true);
    assert.equal(report.buildSubmitted, false);
});

test('only an owned BuilderForm failure on the current target ends its engine-profile wait', () => {
    const { EventEmitter } = require('node:events');
    const { collectBuilderErrors } = require('../executor/core/evidence/builder-console');
    const page = new EventEmitter();
    const capture = collectBuilderErrors({ page });
    const failure = { type: () => 'warning', text: () => '[BuilderForm] ' + JSON.stringify({
        platform: 'playable', event: 'load-failed', phase: 'settings-initialize', step: 'engine-profile',
    }) };
    capture.phase('form', 'web-desktop');
    page.emit('console', failure);
    assert.equal(capture.formFailure('web-desktop'), undefined);
    capture.phase('form', 'playable');
    page.emit('console', failure);
    assert.equal(capture.formFailure('playable'), 'BUILDER_ENGINE_PROFILE_FAILED');
    capture.phase('form', 'web-desktop');
    assert.equal(capture.formFailure('playable'), undefined);
    capture.finish();
    assert.equal(page.listenerCount('console'), 0);
});

test('same-title catalog entries do not prevent reading the adjacent Web Desktop form', async () => {
    const { input, calls } = fixture({ route: 'home', category: 'native' });
    const report = await observeBuilder(input);
    assert.equal(report.status, 'partial');
    assert.equal(report.tasks.unchanged, true);
    assert.deepEqual(calls, ['sud', 'category', 'category', 'web-desktop', 'read-web-desktop', 'restore']);
    assert.equal(report.platforms[0].status, 'read');
    assert.deepEqual(report.platforms.slice(1, 3).map(row => row.reason), ['ambiguous-card', 'ambiguous-card']);
    assert.equal(report.platforms.at(-1).cardLabel, 'Unmapped');
    const plan = prepareAutomaticVersion({ ...report, cases: [{ platform: { categoryId: 'native', platformId: 'web-desktop' } }] },
        { targetItemId: 'A', makeExecution: () => async () => {} });
    assert.deepEqual(plan.groups.map(row => row.platformId), ['web-desktop']);
    assert.equal(plan.discovery.platforms.at(-1).readiness, 'blocked');
});

test('a history edit is preserved before any navigation, preference update or configuration read', async () => {
    for (const requested of [['web-desktop'], []]) {
        const { input, calls } = fixture({ route: 'form', category: 'native', title: 'Web Desktop', rebuild: true }, requested);
        const report = await observeBuilder(input);
        assert.deepEqual(calls, []);
        assert.ok(report.platforms.every(row => row.status === 'failed' && row.reason.includes('历史构建')));
        assert.equal(report.preserveWindow, true);
        assert.equal(report.buildSubmitted, false);
        assert.equal(report.restoration.status, 'not-needed');
        assert.equal(report.tasks.unchanged, true);
    }
});

test('catalog enrichment receives the verified registry and separates missing mappings from native entries', async () => {
    const { input, calls } = fixture({ route: 'home', category: 'native' });
    const registered = ['web-desktop', 'missing', 'native-only'];
    input.builder.getSupportedPlatforms = async () => registered;
    let received;
    input.readCatalog = async ids => {
        received = ids;
        return { catalog: { ...catalog, platforms: [platforms[0], {
            id: 'native-only', categoryId: 'native', title: 'Native', nativeEntry: true,
        }] }, unresolved: [{ id: 'missing', title: 'Missing', reason: 'platform-not-in-catalog' }] };
    };
    const report = await observeBuilder(input);
    assert.deepEqual(received, registered);
    assert.notEqual(received, registered);
    assert.deepEqual(report.platforms.filter(p => p.status === 'read').map(p => p.id), ['web-desktop', 'native-only']);
    assert.deepEqual(report.diagnostics.map(d => [d.platformId, d.code]), [['missing', 'PLATFORM_NOT_IN_CATALOG']]);
    assert.ok(!calls.includes('missing'));
    assert.equal(report.buildSubmitted, false);
    assert.equal(report.tasks.unchanged, true);
});

test('a verified 3.x native route remains usable when the rendered cards in its category cannot be read', async () => {
    const { input, calls } = fixture({ route: 'home', category: 'native' });
    input.builder.getSupportedPlatforms = async () => ['web-desktop', 'native-only'];
    input.readCatalog = async () => ({ catalog: { ...catalog, platforms: [platforms[0], {
        id: 'native-only', categoryId: 'native', title: 'Native', nativeEntry: true,
    }] } });
    const locate = input.view.root.locator;
    input.view.root.locator = selector => {
        const locator = locate(selector);
        if (selector.includes('platform-card')) locator.evaluateAll = () => { throw new Error('PLATFORM_CARDS_UNAVAILABLE'); };
        return locator;
    };
    const report = await observeBuilder(input);
    assert.equal(report.platforms[0].reason, 'PLATFORM_CARDS_UNAVAILABLE');
    assert.equal(report.platforms[1].status, 'read');
    assert.ok(calls.includes('read-native-only'));
    assert.equal(report.tasks.unchanged, true);
    assert.equal(report.restoration.status, 'passed');
});

test('a visible card cannot override the host OS exclusion during discovery or explicit rebinding', async () => {
    const { input, calls } = fixture({ route: 'home', category: 'native' });
    const ids = ['web-desktop', 'windows', 'unregistered'];
    input.builder.getSupportedPlatforms = async () => ['web-desktop'];
    input.readCatalog = async () => ({
        catalog: { ...catalog, platforms: ids.map(id => ({ id, categoryId: 'native', title: id === 'web-desktop' ? 'Web Desktop' : id })) },
        hiddenOnHost: ['web-desktop', 'windows'],
    });
    const report = await observeBuilder(input);
    assert.deepEqual(report.registeredPlatformIds, ['web-desktop']);
    assert.deepEqual(report.platforms.map(row => row.reason), ['platform-hidden-on-os', 'platform-hidden-on-os', 'platform-not-registered']);
    assert.ok(report.diagnostics.every(issue => issue.status === 'not-applicable'));
    assert.equal(report.buildSubmitted, false);
    const selected = await observeBuilder({ ...input, run: { id: 'hidden' }, build: {},
        selections: ids.map(platformId => ({ platform: { categoryId: 'native', platformId }, steps: [] })) });
    assert.deepEqual(selected.intent.cases, []);
    assert.deepEqual(selected.intent.diagnostics.map(issue => issue.platform.platformId), ids);
    assert.equal(selected.intent.diagnostics[0].reason, 'platform-hidden-on-os');
    assert.equal(selected.buildSubmitted, false);
    assert.deepEqual(calls, []);
});

test('an unreadable category cannot prove a missing card; the other category remains usable', async () => {
    const { input, calls } = fixture({ route: 'home', category: 'native' });
    input.builder.getSupportedPlatforms = async () => ['web-desktop', 'game-a'];
    input.readCatalog = async () => ({ catalog: { categories: [...catalog.categories, { id: 'game' }],
        platforms: [platforms[0], { id: 'game-a', title: 'Game', categoryId: 'game' }] } });
    const adapter = input.createNavigationAdapter();
    const open = adapter.openCategory;
    adapter.openCategory = async id => {
        if (id === 'game') throw new Error('OBSERVATION_VIEW_NOT_READY');
        return open(id);
    };
    const report = await observeBuilder(input);
    assert.equal(report.platforms[0].status, 'read');
    assert.equal(report.platforms[1].reason, 'OBSERVATION_VIEW_NOT_READY');
    assert.ok(!calls.includes('game-a'));
    assert.deepEqual(report.diagnostics.map(d => [d.platformId, d.code]), [['game-a', 'OBSERVATION_VIEW_NOT_READY']]);
    assert.equal(report.tasks.unchanged, true);
    assert.equal(report.buildSubmitted, false);
});

test('interrupted registry or catalog reads hold the next group even when the editor queue is idle', async () => {
    const { executionHold } = require('../executor/core/execution/dispatch-order');
    for (const stage of ['registry', 'catalog', 'later', 'ordinary']) {
        const { input, calls } = fixture({ route: 'home', category: 'native' });
        let closed = false;
        input.view.page = { isClosed: () => closed };
        const interrupt = () => {
            closed = stage === 'catalog';
            throw Object.assign(new Error('observation interrupted'), { stopObservation: true });
        };
        if (stage === 'registry') input.builder.getSupportedPlatforms = interrupt;
        if (stage === 'catalog') input.readCatalog = interrupt;
        if (stage === 'later') input.createNavigationAdapter = interrupt;
        if (stage === 'ordinary') input.readCatalog = () => { throw new Error('OBSERVATION_CATALOG_UNAVAILABLE'); };
        const report = await observeBuilder({ ...input, run: { id: 'first' }, build: {},
            selections: [{ platform: { categoryId: 'native', platformId: 'web-desktop' }, steps: [] }] });
        assert.equal(report.buildSubmitted, false);
        assert.equal(report.tasks.idle, true);
        assert.equal(report.tasks.unchanged, true);
        assert.deepEqual(calls, []);
        assert.equal(executionHold(report), stage === 'ordinary' ? undefined : 'observation interrupted', stage);
        assert.equal(report.catalogInterrupted, ['registry', 'catalog'].includes(stage) ? true : undefined, stage);
        assert.equal(report.pageClosed, closed || undefined, stage);
    }
});

for (const at of ['category', 'form', 'never']) {
    test('R7: 3.x checks ownership at platform open and return, takeover at ' + at, async () => {
        const actions = [];
        let route = 'home', risk = false, count = 0;
        const root = { childFrames: () => [], evaluate: async () => true, locator(selector) {
            return {
                filter() { return this; }, first() { return this; }, waitFor() {},
                allTextContents: () => [], evaluateAll: () => [], innerText: () => 'Web',
                count() {
                    if (selector.startsWith('.platform-card,')) return Number(route === 'home');
                    if (selector.startsWith('.builder-application-back')) return Number(route === 'form');
                    return 0;
                },
                click() { actions.push('back'); route = 'home'; },
            };
        } };
        const report = await observeBuilder({
            host: { version: '3.8.8', projectPath: '/fixture' }, view: { root }, platformIds: ['web'],
            guardInteraction() { if (risk) throw new Error('takeover'); },
            readQueue: () => ({ free: true, tasks: [] }), readNative: () => ({ count: 0, records: {}, idle: true }),
            builder: { getSupportedPlatforms: () => ['web'], getPlatformFormObservation() {
                risk = at === 'form';
                throw new Error('no form');
            } },
            readCatalog: () => ({ catalog: { categories: [{ id: 'native' }],
                platforms: [{ id: 'web', categoryId: 'native', title: 'Web', nativeEntry: true }] } }),
            readCategory: () => 'native',
            openCategory() { if (++count === 1 && at === 'category') risk = true; },
            openPlatform() { actions.push('open'); route = 'form'; },
        });
        assert.deepEqual(actions, at === 'category' ? [] : at === 'form' ? ['open'] : ['open', 'back']);
        if (at !== 'never') {
            assert.equal(report.interactionBlocked, 'takeover');
            assert.equal(report.preserveWindow, true);
            assert.equal(report.detachOnly, true);
            assert.equal(report.configurationPending, undefined);
        } else assert.equal(report.restoration.status, 'passed');
    });
}

async function checkTabAdmission(report, reason) {
    const { mkdir, writeFile } = require('node:fs/promises');
    const { join } = require('node:path');
    const { CreatorSessions } = await import('../executor/session.mjs');
    const { executionEvidence } = await import('../executor/recovery.mjs');
    const { projectPath: project, creatorVersion: version } = report.identity;
    const nativeBusy = report.tasks.busy === 'native';
    const dir = join(project, 'profiles/v2/packages');
    await mkdir(dir, { recursive: true });
    const native = tasks => writeFile(join(dir, 'builder.json'), JSON.stringify({ BuildTaskManager: { taskMap: tasks } }));
    let state = 'connected', idle = false, closes = 0;
    const session = { version, project, page: { evaluate: () => ({ free: idle || nativeBusy, queue: {} }) },
        status: () => ({ state, actualVersion: version, projectPath: project, processState: state === 'closed' ? 'closed' : 'running', pid: 42 }),
        connect() { state = 'connected'; }, disconnect() { state = 'disconnected'; return this.status(); },
        close() { closes++; },
    };
    const sessions = new CreatorSessions({ direct: () => session });
    await sessions.acquire({ version, launchMode: 'direct', projectPath: project, creatorPath: project }, 'tab-busy');
    const audit = executionEvidence(report);
    const running = { x: { id: 'x', state: 'building', options: {} } };
    await native(nativeBusy ? running : {});
    await sessions.release(reason, audit);
    assert.ok(sessions.pending);

    // The queue settles, but the original window is still on the wrong tab.
    idle = true;
    await native({});
    await assert.rejects(sessions.checkAdmission(), /现场待确认/);
    assert.equal(audit.stage, 'observation');
    assert.equal(audit.restoration.scope, 'secondary-tab');
    assert.ok(sessions.pending);
    await assert.rejects(sessions.closeCurrent(), /待核对/);
    assert.equal(closes, 0);

    // Keep the existing closed-process proof: only native busy has a disk recheck.
    state = 'closed';
    if (nativeBusy) {
        await native(running);
        await assert.rejects(sessions.checkAdmission(), /现场待确认/);
        await native({});
        await sessions.checkAdmission();
        assert.equal(sessions.pending, undefined);
    } else await assert.rejects(sessions.checkAdmission(), /现场待确认/);
    assert.equal(closes, 0);
    assert.equal(executionEvidence({ ...report, restoration: { status: 'passed' } }).stage, 'idle');
}

for (const fault of ['queue-read', 'manual-takeover', 'api-busy', 'native-busy']) {
    test('build secondary tab cleanup after failed card read: ' + fault, async t => {
        const { executionHold } = require('../executor/core/execution/dispatch-order');
        const { input, calls } = fixture({ route: 'home', category: 'native' });
        const stop = new AbortController(), clicks = [];
        let tab = 0, restoring = false;
        const busy = fault.endsWith('-busy');
        if (busy) {
            const { mkdtemp, rm } = require('node:fs/promises');
            const project = await mkdtemp(require('node:path').join(require('node:os').tmpdir(), 'tab-busy-'));
            t.after(() => rm(project, { recursive: true, force: true }));
            input.host.projectPath = project;
        }
        const tabs = {
            filter() { return this; }, allTextContents: () => ['Main', 'Web'],
            nth: index => ({
                getAttribute: () => String(tab === index),
                click() { clicks.push(index); tab = index; },
            }),
        };
        const locator = input.view.root.locator;
        input.view.root.locator = selector => {
            if (selector.includes('.home-tabs')) return tabs;
            const control = locator(selector);
            if (selector === '.platform-card' && tab === 1) control.evaluateAll = () => {
                stop.abort();
                restoring = true;
                throw Error('card read failed');
            };
            return control;
        };
        input.builder.getSupportedPlatforms = () => ['web-desktop'];
        input.readQueue = () => {
            if (restoring && fault === 'queue-read') {
                restoring = false;
                throw Error('temporary queue read failure');
            }
            return { free: !(restoring && fault === 'api-busy'), tasks: [] };
        };
        input.readNative = () => ({ count: 0, records: {}, taskRecords: {}, idle: !(restoring && fault === 'native-busy') });
        input.guardInteraction = () => {
            if (restoring && fault === 'manual-takeover') throw Error('manual takeover');
        };
        const report = await observeBuilder({ ...input, run: { id: 'read-stop', signal: stop.signal }, build: {},
            selections: [{ platform: { categoryId: 'native', platformId: 'web-desktop' }, steps: [] }] });
        const [row] = report.execution.cases;
        assert.deepEqual(clicks, [1]);
        assert.deepEqual(calls, ['category']);
        assert.equal(report.buildSubmitted, false);
        assert.equal(row.reason, 'card read failed');
        assert.equal(report.restoration.status, 'failed');
        if (busy) {
            assert.equal(report.tasks.busy, fault === 'api-busy' ? 'api' : 'native');
            assert.equal(report.tasks.idle, false);
            assert.deepEqual([row.outcome, report.detachOnly, !!executionHold(report)], ['unknown', undefined, true]);
            await checkTabAdmission(report, executionHold(report));
            return;
        }
        assert.equal(report.tasks.idle, true);
        assert.equal(report.tasks.unchanged, true);
        if (fault === 'queue-read') {
            assert.equal(report.tasks.readInterrupted, true);
            assert.equal(report.restoration.reason, 'temporary queue read failure');
            assert.deepEqual([row.outcome, report.detachOnly, !!executionHold(report)], ['unknown', undefined, true]);
        } else {
            assert.equal(report.interactionBlocked, 'manual takeover');
            assert.equal(report.preserveWindow, true);
            assert.equal(report.detachOnly, true);
            assert.equal(executionHold(report), undefined);
        }
    });
}

test('an already open form with only failed reads can still detach after an idle audit', async () => {
    const { executionHold } = require('../executor/core/execution/dispatch-order');
    const { input, calls } = fixture({ route: 'form', category: 'native', title: 'Web Desktop' });
    let restoring = false;
    input.builder.getSupportedPlatforms = () => ['web-desktop'];
    input.builder.getPlatformBuildSchema = () => { restoring = true; throw Error('schema read failed'); };
    input.readQueue = () => {
        if (restoring) { restoring = false; throw Error('temporary queue read failure'); }
        return { free: true, tasks: [] };
    };
    const report = await observeBuilder({ ...input, run: { id: 'form-read' }, build: {},
        selections: [{ platform: { categoryId: 'native', platformId: 'web-desktop' }, steps: [] }] });
    assert.deepEqual(calls, []);
    assert.equal(report.execution.cases[0].reason, 'schema read failed');
    assert.equal(report.restoration.status, 'failed');
    assert.equal(report.tasks.readInterrupted, true);
    assert.equal(report.tasks.unchanged, true);
    assert.equal(report.detachOnly, true);
    assert.equal(executionHold(report), undefined);
});

for (const at of ['first-task-check', 'catalog-and-final-read', 'catalog-then-busy']) {
    test('R5: interrupted read before first interaction, ' + at, async () => {
        const { preparationHold, executionHold } = require('../executor/core/execution/dispatch-order');
        const { input, calls } = fixture({ route: 'home', category: 'native' });
        let reads = 0;
        input.readQueue = () => {
            if (++reads > 1) {
                if (at === 'catalog-then-busy') return { free: false, tasks: [] };
                if (at !== 'first-task-check' || reads === 2) throw new Error('temporary read failure');
            }
            return { free: true, tasks: [] };
        };
        input.builder.getSupportedPlatforms = () => ['web-desktop'];
        if (at !== 'first-task-check') input.readCatalog = () => { throw new Error('catalog read failed'); };
        const report = await observeBuilder({ ...input, run: { id: 'first' }, build: {},
            selections: [{ platform: { categoryId: 'native', platformId: 'web-desktop' }, steps: [] }] });
        assert.equal(report.buildSubmitted, false);
        assert.deepEqual(calls, []);
        if (at === 'catalog-then-busy') {
            assert.ok(executionHold(report));
            assert.ok(preparationHold(report));
        } else {
            assert.equal(report.detachOnly, true);
            assert.equal(executionHold(report), undefined);
        }
    });
}

for (const fault of ['busy-mid', 'busy-still', 'busy-then-timeout', 'queue-final', 'history-final', 'changed']) {
    test('R13: no native submission on ' + fault, async () => {
        const { executionHold } = require('../executor/core/execution/dispatch-order');
        const { executionEvidence } = await import('../executor/recovery.mjs');
        const { input, calls } = fixture({ route: 'form', category: 'native', rebuild: true });
        let reads = 0;
        input.builder.getSupportedPlatforms = () => ['web-desktop'];
        input.readQueue = () => {
            reads++;
            if (reads === 4 && fault === 'queue-final' || reads === 3 && fault === 'busy-then-timeout') throw Error('timeout');
            if (fault === 'changed' && reads === 2) return { free: true, tasks: [{ id: 'foreign', state: 'success' }] };
            return { free: !(fault.startsWith('busy') && reads === 2 || fault === 'busy-still' && reads > 2), tasks: [] };
        };
        const native = input.readNative;
        input.readNative = () => {
            if (reads === 4 && fault === 'history-final') throw Error('temporary history failure');
            return native();
        };
        const report = await observeBuilder({ ...input, run: { id: 'no-submit' }, build: {},
            selections: [{ platform: { categoryId: 'native', platformId: 'web-desktop' }, steps: [] }] });
        assert.equal(report.buildSubmitted, false);
        assert.deepEqual(calls, []);
        assert.notEqual(executionEvidence(report).stage, 'submission');
        if (['busy-still', 'busy-then-timeout', 'changed'].includes(fault)) {
            assert.ok(executionHold(report));
            assert.equal(report.detachOnly, undefined);
            if (fault !== 'changed') assert.equal(executionEvidence(report).stage, 'idle');
        } else {
            assert.equal(executionHold(report), undefined);
            assert.equal(report.detachOnly, true);
            assert.notEqual(report.status, 'passed');
        }
    });
}

test('2.x needs both a card and the native classification from Creator for an uncategorized native route', async () => {
    const { platformInventory } = await import('../executor/adapters/creator2/session.mjs');
    const runtime = 'android-instant';
    const cards = [{ runtime, title: 'Android Instant', ids: [runtime] },
        { runtime: 'win32', title: 'Windows', ids: ['windows'] }];
    const baseline = { platforms: [{ id: 'windows', categoryId: 'native', title: 'Windows' }] };
    const native = { ...cards[0], isNative: true };
    const inventory = platformInventory(baseline, [native, cards[1]], 'darwin');
    assert.deepEqual([...inventory.routes], [[runtime, runtime], ['windows', 'win32']]);
    assert.deepEqual(inventory.hiddenOnHost, ['windows']);
    assert.equal(inventory.catalog.platforms[1].categoryId, 'native');
    for (const unclassified of [cards[0], { ...native, isNative: false }]) {
        const result = platformInventory(baseline, [unclassified, cards[1]], 'win32');
        assert.equal(result.routes.has(runtime), false);
        assert.deepEqual(result.hiddenOnHost, []);
    }
});

test('3.x maps an explicit card alias once, preserving the registered target and refusing a rebound alias', async () => {
    const { platformInventory } = require('../executor/adapters/creator3/platform-inventory');
    const { buildPlatformScope } = require('../executor/core/planning/build-platform-scope');
    const { prepareBuildIntent } = require('../executor/core/planning/prepare-plan');
    const { definitionFor, preparePreview } = await import('../plugin/cases.mjs');
    const alias = 'harmonyos-next';
    for (const runtime of ['openharmony', 'open-harmonyos']) {
        const { input, calls } = fixture({ route: 'home', category: 'native' }, [alias]);
        const live = platformInventory({ ...catalog, platforms: [{ ...platforms[0], id: alias }] }, [runtime], {
            display: [{ id: runtime, aliases: [alias] }], resolutions: [[alias, runtime], [runtime, runtime]],
            hiddenOnHost: [], internal: [],
        }, 'darwin');
        input.builder.getSupportedPlatforms = async () => [runtime];
        input.readCatalog = async () => live;
        const report = await observeBuilder(input);
        assert.deepEqual(report.platforms.map(row => [row.id, row.catalogId, row.status]), [[runtime, alias, 'read']]);
        assert.deepEqual(calls.filter(call => call.startsWith('read-')), ['read-' + runtime]);
        const both = await observeBuilder({ ...input, platformIds: [alias, runtime] });
        assert.deepEqual(both.platforms.map(row => row.id), [runtime]);
        const target = { categoryId: 'native', platformId: runtime, catalogId: alias };
        const definition = definitionFor({ platform: target, title: 'Harmony', editableFields: [], steps: [] }, report.identity);
        const request = { requestId: 'alias', chainId: 'build', definitions: [definition],
            collection: { pluginId: 'creator-build', chainId: 'build', cases: [{ instanceId: 'a', caseId: definition.id,
                caseRevision: definition.revision, parameters: { useCurrentConfiguration: true } }] } };
        assert.equal(preparePreview(request, { platformIds: ['other'] }).preview.canStart, false);
        const preview = preparePreview(request, { platformIds: [alias] });
        assert.equal(preview.preview.plannedSubmissions, 1);
        const plan = availability => prepareBuildIntent({ ...report.identity, adapter: 'creator3' },
            [preview.members[0].selection], buildPlatformScope(live.catalog, [runtime], item => item.id, availability));
        assert.equal(plan(live).cases.length, 1);
        assert.equal(plan({}).diagnostics[0].reason, 'BUILD_PLATFORM_ALIAS_CHANGED');
    }
});

test('3.x uses the runtime resolver for aliases and preserves independent targets, templates and OS exclusions', () => {
    const { platformInventory } = require('../executor/adapters/creator3/platform-inventory');
    const { buildPlatformScope } = require('../executor/core/planning/build-platform-scope');
    const registered = ['ios', 'mac', 'windows', 'openpaas', 'gi-openpaas', 'xz', 'xy', 'linux', 'hidden'];
    const entries = ['ios', 'mac', 'windows', 'openpaas', 'same'].map(id => ({ id, title: id, categoryId: 'native' }));
    const baseline = { ...catalog, platforms: [...entries, { id: 'missing', builder: { template: 'openpaas' }, categoryId: 'game' }] };
    const metadata = { internal: ['gi-openpaas'], hiddenOnHost: [], resolutions: [['same', 'xz'], ['missing', 'openpaas'], ['hidden', null]],
        display: registered.map(id => ({ id, title: id, categoryId: 'native', available: id !== 'hidden', aliases: id.startsWith('x') ? ['same'] : [] })) };
    const live = platformInventory(baseline, registered, metadata, 'darwin');
    assert.deepEqual(live.hiddenOnHost, ['windows']);
    assert.deepEqual(platformInventory(baseline, registered, metadata, 'win32').hiddenOnHost, ['ios', 'mac']);
    const scope = buildPlatformScope(live.catalog, registered, item => item.id, live);
    assert.equal(scope.get('windows').reason, 'platform-hidden-on-os');
    assert.equal(scope.get('gi-openpaas').reason, 'platform-internal-template');
    assert.equal(scope.get('openpaas').categoryId, 'native');
    assert.equal(scope.get('linux').categoryId, 'native');
    assert.equal(scope.get('hidden').reason, 'platform-not-available');
    assert.equal(scope.has('missing'), false);
    assert.deepEqual(scope.get('xz'), { categoryId: 'native', aliases: ['same'] });
    assert.deepEqual(scope.get('xy'), { categoryId: 'native' });
});

test('disabled targets cannot be rebound to a provider, and a failed alias lookup only affects the alias', () => {
    const { platformInventory } = require('../executor/adapters/creator3/platform-inventory');
    const { buildPlatformScope } = require('../executor/core/planning/build-platform-scope');
    const ids = ['ok', 'disabled', 'delisted', 'openharmony'];
    const catalogIds = ['ok', 'disabled', 'delisted', 'harmonyos-next', 'disabled-target'];
    const live = platformInventory({ platforms: catalogIds.map(id => ({ id, categoryId: 'game', title: id })) }, ids,
        { internal: [], disabled: ['disabled', 'disabled-target'], hiddenOnHost: [],
            resolutions: [['harmonyos-next', false], ['disabled-target', 'ok']],
            display: ids.map(id => ({ id, title: id, categoryId: 'native', available: id !== 'delisted' })) }, 'darwin');
    const scope = buildPlatformScope(live.catalog, ids, item => item.id, live);
    assert.deepEqual([...scope.values()], [{ categoryId: 'game' }, { reason: 'platform-disabled' },
        { reason: 'platform-not-available' }, { categoryId: 'native' }]);
    assert.deepEqual([...live.aliases], []);
    assert.equal(live.catalog.platforms.find(row => row.id === 'openharmony').nativeEntry, true);
    assert.equal(live.unresolved.find(row => row.id === 'harmonyos-next').reason, 'platform-resolution-failed');
    assert.equal(live.unresolved.find(row => row.id === 'disabled-target').reason, 'platform-disabled');
});
