'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { runInNewContext } = require('node:vm');
const { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { preparationHold, executionHold, assessDispatch } = require('../executor/core/execution/dispatch-order');
const { observationEvidence } = require('../executor/core/planning/automatic-version');

const version = '2.4.12';
const mobile = { route: 'home', category: 'native', platform: 'web-mobile' };
const sud = { route: 'home', category: 'game', platform: 'openpaas' };
const key = 'runtimeSetting.autoBuildWithOtherPlatforms';

// Execute the adapter's renderer callbacks against an isolated panel. Like Builder
// 0.2.42, even a get(false) mounts the requested platform before returning.
async function fixture(t, { initial = mobile, linked = false, ready = true, includeSud = true } = {}) {
    const { prepareCases } = await import('../executor/index.mjs');
    const project = (realpathSync.native || realpathSync)(mkdtempSync(join(tmpdir(), 'creator2-prepare-')));
    t.after(() => rmSync(project, { recursive: true, force: true }));
    const platforms = [
        { id: 'web-mobile', categoryId: 'native', title: 'Web Mobile' },
        { id: 'web-desktop', categoryId: 'native', title: 'Web Desktop' },
        ...(includeSud ? [{ id: 'openpaas', categoryId: 'game', title: 'SUD' }] : []),
    ];
    const calls = [], events = new Map(), childEvents = new Map();
    const f = { calls, linked, ready, tasks: [], hooks: {} };
    const eventWindow = handlers => ({
        addEventListener(name, fn) { handlers.set(name, fn); },
        removeEventListener(name, fn) { if (handlers.get(name) === fn) handlers.delete(name); },
    });
    const window = eventWindow(events);
    f.input = (type, path = []) => events.get(type)?.({ isTrusted: true, type, composedPath: () => path });
    f.childInput = (type = 'input', path = []) => childEvents.get(type)?.({ isTrusted: true, type, composedPath: () => path });
    let selected = initial.platform, watcher;
    const panel = f.panel = {
        local: {
            get actualPlatform() { return selected; },
            set actualPlatform(id) { const prior = selected; selected = id; watcher?.(id, prior); },
        },
        $watch(property, callback) {
            assert.equal(property, 'local.actualPlatform');
            watcher = callback;
            return () => { watcher = undefined; };
        },
        route: initial.route, activeCategory: initial.category,
        editingHistoryTaskId: initial.rebuild ? 'existing' : undefined,
        _applicationState() { return { route: this.route, category: this.activeCategory }; },
        _actualPlatform2Platform: id => id,
        _cardPlatforms: () => platforms.map(p => ({ platform: p.id, displayName: p.title, category: p.categoryId })),
        async _applicationInvoke(action, id) {
            calls.push(id || action);
            if (action === 'category') this.activeCategory = id;
            else this.route = action;
            await f.hooks.invoke?.(action, id);
        },
        async _cardOpenBuildConfig(id) {
            calls.push('form:' + id);
            this.local.actualPlatform = id;
            this.route = 'form';
            await f.hooks.form?.(id);
        },
        _sharedUi: { async navigate(route) { panel.route = route; }, controller: { getSnapshot: () => ({ fields: [
            { id: 'debug', label: 'Debug', kind: 'boolean', binding: { key: 'debug', pluginId: 'common' } },
        ] }) } },
    };
    const preferences = {
        async get(platform) {
            calls.push('get:' + platform);
            if (!f.noMount) panel.local.actualPlatform = platform;
            await f.hooks.get?.();
            return { values: { [key]: f.linked, ...f.saved } };
        },
        async update(platform, patch) {
            calls.push('update:' + platform);
            assert.deepEqual(structuredClone(patch), { values: { [key]: false } });
            f.linked = false;
            await f.hooks.update?.();
        },
    };
    const Editor = {
        Panel: {
            find() { return f.ready === 'absent' ? undefined : { _vm: f.ready ? f.panel : undefined }; },
            open() { calls.push('open'); f.ready = true; },
        },
        url: () => '/fixture/builder/package.json',
        require: id => {
            assert.equal(id, 'app://editor/share/build-platforms');
            return f.hooks.platformTypes;
        },
        Ipc: { sendToMain: (_, cb) => cb(null, { version: '0.1.93', url: 'https://fixture.invalid/web/' }) },
    };
    function nativeRequire(id) {
        if (id === 'path') return require('node:path');
        if (id === 'fs') return { readFileSync: () => '{"version":"0.2.42"}' };
        if (/[\\/]index\.js$/.test(id)) return { normalizeTasks: () => f.tasks };
        if (/[\\/]creator\.js$/.test(id)) return { createCreatorBuilderApi: () => ({
            builder: { preferences, queryPlatformConfig: f.hooks.configs }, dispose() { calls.push('dispose'); },
        }) };
        throw new Error(id);
    }
    const execute = (fn, args, view = window) => runInNewContext('(' + fn + ')(args)', {
        Editor, URL, window: view, args, require: nativeRequire, requestAnimationFrame: resolve => resolve(),
        fetch: async () => ({ ok: true, json: async () => ({ categories: [{ id: 'native' }, { id: 'game' }], platforms }) }),
    });
    const root = {
        childFrames: () => f.frames || [],
        async evaluate(fn, args) { return structuredClone(await execute(fn, args)); },
        async evaluateHandle(fn, args) {
            const handle = await execute(fn, args, this.window);
            handle.evaluate = async (cb, arg) => structuredClone(await cb(handle, arg));
            handle.dispose = async () => {};
            return handle;
        },
        locator(selector) {
            if (f.controls?.[selector]) return f.controls[selector];
            return {
                filter() { return this; }, first() { return this; }, async waitFor() {},
                async count() { return selector.includes('builder-form-page') || selector.includes('field-debug') ? 1 : 0; },
                async allTextContents() { return []; }, async isChecked() { return false; },
                async evaluateAll() {
                    if (selector === '.platform-card') {
                        await f.hooks.cards?.();
                        return platforms.filter(p => p.categoryId === panel.activeCategory).map(p => ({ label: p.title }));
                    }
                    return { fields: f.presentation || [{ id: 'field-debug', label: 'Debug', controlType: 'checkbox', visible: true, editable: true }] };
                },
            };
        },
    };
    f.child = { ...root, window: eventWindow(childEvents), childFrames: () => [] };
    const page = { mainFrame: () => root, evaluate: async (fn, arg) => {
        const state = await root.evaluate(fn, arg);
        await f.hooks.probe?.(state);
        return state;
    } };
    f.pages = [page];
    f.session = { version, project, page, status: () => ({ state: 'connected' }),
        browser: { contexts: () => [{ pages: () => f.pages }] } };
    f.prepare = async (platformIds = ['web-desktop'], signal) => {
        const report = await prepareCases(f.session, { platformIds, signal });
        assert.equal(report.buildSubmitted, false);
        assert.equal(report.tasks.before.api.count, 0);
        assert.equal(report.tasks.before.native.count, 0);
        assert.equal(events.size, 0);
        assert.equal(childEvents.size, 0);
        assert.equal(watcher, undefined);
        return report;
    };
    return f;
}

function success(report, initial) {
    assert.equal(report.status, 'passed', report.error || report.restoration.reason || report.platforms?.[0]?.reason);
    assert.equal(report.holdReason, undefined);
    assert.equal(report.tasks.unchanged, true);
    assert.equal(report.tasks.idle, true);
    assert.deepEqual(report.initialNavigation, initial);
    assert.deepEqual(report.restoration, { status: 'passed', observed: initial });
    assert.deepEqual(report.cases.map(row => row.platform.platformId), ['web-desktop']);
}

test('a registered SUD get(false) mounts SUD but preserves the original Web Mobile home', async t => {
    const f = await fixture(t);
    const report = await f.prepare();
    success(report, mobile);
    assert.deepEqual(f.calls.filter(call => /^(get|update):/.test(call)), ['get:openpaas']);
    assert.equal(f.panel.local.actualPlatform, mobile.platform);
    assert.equal(report.cases[0].editableFields[0].id, 'debug');
    assert.deepEqual(JSON.parse(JSON.stringify(report.sudLinkage)), {
        before: mobile, after: { ...mobile, platform: 'openpaas' },
        original: false, write: 'not-needed', stage: 'complete',
    });
});

test('2.x unrelated input permits verified preference update and restoration, no unnecessary update', async t => {
    for (const linked of [false, true]) {
        const f = await fixture(t, { linked });
        f.session.inspectWindow = () => ({ automationOwned: true, safeToClose: false, humanEditing: true,
            reasons: ['input-observed'], loginPending: false, builderEdits: 0 });
        f.hooks.get = () => {
            f.input('keydown');
            const path = [{ matches: s => s.includes('input[type=search]') },
                { matches: s => s.includes('.builder-scene-box .builder-search') }];
            for (const type of ['pointerdown', 'click', 'beforeinput', 'input', 'change']) f.input(type, path);
        };
        const report = await f.prepare();
        success(report, mobile);
        assert.equal(f.linked, false);
        assert.equal(f.calls.filter(call => call === 'update:openpaas').length, Number(linked));
    }
});

test('2.x caret placement and unchanged stepper clicks do not interrupt the SUD mount or return home', async t => {
    const f = await fixture(t, { linked: true });
    const clicks = send => {
        for (const selector of ['input', '.builder-number-down', '.builder-number-actions button']) {
            const path = [{ matches: s => s === selector }];
            send('pointerdown', path);
            send('click', path);
        }
    };
    f.hooks.get = () => { clicks(f.input); clicks(f.childInput); };
    f.hooks.invoke = () => clicks(f.input);
    // Include the embedded document only during the preference operation.
    f.frames = [f.child];
    f.hooks.update = () => { f.frames = []; };
    success(await f.prepare(), mobile);
    assert.equal(f.linked, false);
});

test('an already ready panel is reused on consecutive preparations', async t => {
    const f = await fixture(t, { initial: sud });
    success(await f.prepare(), sud);
    success(await f.prepare(), sud);
    assert.ok(!f.calls.includes('open'));
});

for (const ready of ['absent', false]) {
    test(ready ? 'only a confirmed absence requests an open, once' : 'an initializing panel is awaited without another open', async t => {
        const f = await fixture(t, { ready });
        f.hooks.probe = state => { if (state === 'loading') f.ready = true; };
        success(await f.prepare(), mobile);
        assert.equal(f.calls.filter(call => call === 'open').length, ready ? 1 : 0);
    });
}

test('a panel that becomes available before open is reused', async t => {
    const f = await fixture(t, { ready: 'absent' });
    f.hooks.probe = state => { if (state === 'absent') f.ready = true; };
    success(await f.prepare(), mobile);
    assert.ok(!f.calls.includes('open'));
});

test('a separate panel is reused, ambiguous targets cannot be claimed', async t => {
    const f = await fixture(t, { ready: 'absent' });
    const window = { ...f.session.page, evaluate: async () => { f.ready = true; return 'ready'; } };
    f.pages.push(window);
    success(await f.prepare(), mobile);
    await assert.rejects(f.prepare(), { message: 'OBSERVATION_WINDOW_AMBIGUOUS', outcome: 'unknown' });
    assert.ok(!f.calls.includes('open'));
});

test('cancellation during lookup does not open the panel', async t => {
    const f = await fixture(t, { ready: 'absent' });
    const controller = new AbortController();
    f.hooks.probe = () => controller.abort();
    await assert.rejects(f.prepare([], controller.signal), /RUN_STOP_REQUESTED/);
    assert.deepEqual(f.calls, []);
});

test('recovery reads do not open the panel or mount the preferences', async t => {
    const { readCreator2Queue, inspectBuilderNavigation } = await import('../executor/adapters/creator2/session.mjs');
    const f = await fixture(t, { ready: 'absent' });
    const { browser, page, project } = f.session;
    assert.equal(await inspectBuilderNavigation(f.session), undefined);
    await assert.rejects(readCreator2Queue(browser, project, page, { requirePanel: true }), /实时核对/);
    assert.deepEqual(await readCreator2Queue(browser, project, page), { free: true, tasks: [] });
    f.ready = true;
    assert.deepEqual(await inspectBuilderNavigation(f.session), mobile);
    assert.deepEqual(await readCreator2Queue(browser, project, page, { requirePanel: true }), { free: true, tasks: [] });
    assert.deepEqual(f.calls, []);
});

test('a template without SUD still collects the requested platform', async t => {
    const f = await fixture(t, { includeSud: false });
    const report = await f.prepare();
    success(report, mobile);
    assert.equal(report.sudLinkage, undefined);
    assert.ok(!f.calls.some(call => call.includes('openpaas')));
});

for (const initial of [mobile, sud, { ...mobile, route: 'history' },
    { ...mobile, route: 'form', platform: 'web-desktop', rebuild: false }]) {
    test('enabled linkage is disabled once and verified, original ' + initial.platform + ' ' + initial.route + ' is restored', async t => {
        const f = await fixture(t, { initial, linked: true });
        const report = await f.prepare();
        success(report, initial);
        assert.equal(f.linked, false);
        assert.deepEqual(f.calls.filter(call => /^(get|update):/.test(call)), ['get:openpaas', 'update:openpaas', 'get:openpaas']);
        assert.deepEqual(report.sudLinkage, { before: initial, after: { ...initial, platform: 'openpaas' },
            original: true, write: 'confirmed', saved: false, stage: 'complete' });
        assert.equal(report.configurationPending, undefined);
    });
}

test('all platforms are prepared in one observation and the same project can be prepared again', async t => {
    const f = await fixture(t, { linked: true });
    for (let i = 0; i < 2; i++) {
        const report = await f.prepare([]);
        assert.equal(report.status, 'passed');
        assert.deepEqual(report.cases.map(row => row.platform.platformId), ['web-mobile', 'web-desktop', 'openpaas']);
        assert.equal(report.tasks.unchanged, true);
        assert.deepEqual(report.restoration.observed, mobile);
    }
    assert.equal(f.calls.filter(call => call.startsWith('update')).length, 1);
    assert.ok(!f.calls.includes('open'));
});

test('history rebuild never triggers a preference read, write or navigation', async t => {
    const f = await fixture(t, { initial: { ...mobile, route: 'form', rebuild: true }, linked: true });
    const report = await f.prepare();
    assert.ok(report.preserveWindow);
    assert.equal(report.tasks.unchanged, true);
    assert.deepEqual(f.calls, []);
});

for (const [what, interfere] of [
    ['manual input even on the expected platform', f => f.input('input')],
    ['manual platform selection', f => f.input('click', [{ matches: s => s.includes('.platform-card') }])],
    ['manual Build All', f => f.input('click', [{ matches: s => s.includes('.home-footer-build') }])],
    ['different platform', f => { f.panel.local.actualPlatform = 'web-desktop'; }],
    ['different category', f => { f.panel.activeCategory = 'game'; }],
    ['different route', f => { f.panel.route = 'history'; }],
    ['replacement panel with matching navigation', f => { f.panel = { ...f.panel }; }],
    ['lost panel', f => { f.ready = 'absent'; }],
    ['busy queue', f => { f.tasks = [{ id: 'outside', state: 'building' }]; }],
]) {
    test(what + ' during the read prevents the update and automatic restore', async t => {
        const f = await fixture(t, { linked: true });
        f.hooks.get = () => interfere(f);
        const report = await f.prepare();
        assert.equal(report.status, 'failed');
        assert.ok(preparationHold(report));
        assert.equal(report.configurationPending, undefined);
        assert.deepEqual(f.calls, ['get:openpaas', 'dispose']);
        assert.deepEqual(report.cases, []);
        assert.equal(f.linked, true);
    });
}

for (const mode of ['rejected', 'stale', 'user-edit']) {
    test('unconfirmed linkage write ' + mode + ' preserves the recovery hold', async t => {
        const f = await fixture(t, { linked: true });
        f.hooks.update = () => {
            if (mode === 'rejected') throw new Error('write interrupted');
            if (mode === 'stale') f.linked = true;
            if (mode === 'user-edit') f.input('change');
        };
        const report = await f.prepare();
        assert.equal(report.status, 'failed');
        assert.equal(observationEvidence(report).configurationPending, true);
        assert.ok(preparationHold(report));
        assert.ok(!f.calls.includes('home'));
        assert.equal(f.calls.filter(call => call.startsWith('update')).length, 1);
    });
}

test('cancellation after mount restores the initial platform without writing', async t => {
    const f = await fixture(t, { linked: true });
    const controller = new AbortController();
    f.hooks.get = () => controller.abort();
    const report = await f.prepare(undefined, controller.signal);
    assert.equal(report.error, 'RUN_STOP_REQUESTED');
    assert.equal(report.status, 'stopped');
    assert.deepEqual(report.restoration.observed, mobile);
    assert.equal(report.configurationPending, undefined);
    assert.equal(f.linked, true);
});

for (const mode of ['clean', 'rebound', 'takeover', 'busy']) {
    test('stop with an owned choice menu: ' + mode, async t => {
        const f = await fixture(t, { includeSud: false });
        const controller = new AbortController();
        let open = false, clicks = 0, association = 'menu';
        const options = [{ label: 'Low', value: 'low' }, { label: 'High', value: 'high' }];
        f.panel._sharedUi.controller.getSnapshot = () => ({ fields: [
            { id: 'quality', label: 'Quality', kind: 'select', binding: { key: 'quality', pluginId: 'common' }, choices: options },
        ] });
        f.presentation = [{ id: 'field-quality', label: 'Quality', controlType: 'button', visible: true, editable: true }];
        f.controls = {
            '[id="field-quality"]': {
                filter() { return this; }, count: async () => 1, isVisible: async () => true, isEnabled: async () => true,
                getAttribute: async name => ({ id: 'field-quality', 'aria-expanded': String(open), 'aria-controls': association })[name],
                innerText: async () => 'Low', click() { clicks++; open = !open; },
            },
            '[id="menu"]': {
                count: async () => 1, getAttribute: async () => 'listbox', isVisible: async () => open,
                waitFor: async ({ state }) => assert.equal(open, state === 'visible'),
                getByRole: () => ({ evaluateAll: async () => {
                    controller.abort();
                    if (mode === 'rebound') association = 'another';
                    if (mode === 'takeover') f.input('change');
                    if (mode === 'busy') f.tasks = [{ id: 'unrelated', state: 'running' }];
                    return options.map(({ label }) => ({ label, enabled: true }));
                } }),
            },
        };
        const report = await f.prepare(undefined, controller.signal);
        assert.equal(clicks, mode === 'clean' ? 2 : 1);
        assert.equal(open, mode !== 'clean');
        if (mode === 'clean') {
            assert.equal(report.status, 'stopped');
            assert.equal(preparationHold(report), undefined);
        } else assert.ok(preparationHold(report), JSON.stringify(report));
    });
}

for (const mode of ['clean', 'takeover', 'busy', 'ambiguous', 'restore-failed']) {
    test('stop after switching secondary platform tabs: ' + mode, async t => {
        const f = await fixture(t, { includeSud: false });
        const controller = new AbortController();
        const clicks = [];
        let active = 0;
        f.controls = { '.home-tabs [role="tab"]': {
            filter() { return this; }, allTextContents: async () => ['first', 'second'],
            nth: index => ({
                getAttribute: async () => String(index === active || (mode === 'ambiguous' && controller.signal.aborted)),
                click: async () => {
                    clicks.push(index);
                    if (index === 0 && mode === 'restore-failed') throw new Error('tab blocked');
                    active = index;
                },
            }),
        } };
        f.hooks.cards = () => {
            if (!active) return;
            controller.abort();
            if (mode === 'takeover') f.input('change');
            if (mode === 'busy') f.tasks = [{ id: 'other', state: 'running' }];
        };
        const report = await f.prepare(undefined, controller.signal);
        assert.deepEqual(clicks, ['busy', 'takeover', 'ambiguous'].includes(mode) ? [1] : [1, 0]);
        if (mode === 'clean') {
            assert.equal(active, 0);
            assert.equal(report.status, 'stopped');
            assert.equal(preparationHold(report), undefined);
        } else assert.ok(preparationHold(report), JSON.stringify(report));
    });
}

test('stop inside the platform form is a clean zero-submission stop and permits another read', async t => {
    const f = await fixture(t);
    const controller = new AbortController();
    f.hooks.form = () => controller.abort();
    const report = await f.prepare(undefined, controller.signal);
    assert.equal(report.platforms[0].reason, 'RUN_STOP_REQUESTED');
    assert.equal(report.status, 'stopped');
    assert.equal(preparationHold(report), undefined);
    assert.deepEqual(report.cases, []);
    assert.deepEqual(report.restoration.observed, mobile);
    delete f.hooks.form;
    success(await f.prepare(), mobile);
});

test('a navigation change at the end of card reading is not attributed to the earlier get', async t => {
    const f = await fixture(t);
    f.hooks.cards = () => { f.panel.local.actualPlatform = mobile.platform; };
    const report = await f.prepare();
    assert.equal(report.error, 'OBSERVATION_NAVIGATION_CHANGED');
    assert.equal(observationEvidence(report).navigationChanged, true);
    assert.equal(report.restoration.status, 'failed');
    assert.ok(!f.calls.some(call => call.startsWith('form:')));
});

test('a failed original platform restore cannot produce usable cases', async t => {
    const f = await fixture(t);
    f.hooks.form = id => { if (id === mobile.platform) throw new Error('restore failed'); };
    const report = await f.prepare();
    assert.equal(report.status, 'failed');
    assert.equal(report.restoration.status, 'failed');
    assert.equal(preparationHold(report), 'restore failed');
    assert.deepEqual(report.cases, []);
});

test('a mounted shell without its card model must become ready before it can be used', async t => {
    const f = await fixture(t);
    const complete = f.panel;
    f.panel = { local: complete.local };
    f.hooks.probe = state => { if (state === 'loading') f.panel = complete; };
    success(await f.prepare(), mobile);
    assert.ok(!f.calls.includes('open'));
});

test('a switch away and back to SUD does not establish ownership', async t => {
    const f = await fixture(t, { linked: true });
    f.hooks.get = () => {
        f.panel.local.actualPlatform = 'web-desktop';
        f.panel.local.actualPlatform = 'openpaas';
    };
    const report = await f.prepare();
    assert.equal(report.status, 'failed');
    assert.equal(report.restoration.status, 'failed');
    assert.equal(report.preserveWindow, true);
    assert.equal(f.linked, true);
    assert.deepEqual(f.calls, ['get:openpaas', 'dispose']);
});

test('an edit in an embedded form also stops a preference update', async t => {
    const f = await fixture(t, { linked: true, initial: { ...mobile, route: 'form', rebuild: false } });
    f.frames = [f.child];
    f.hooks.get = () => f.childInput();
    const report = await f.prepare();
    assert.equal(report.status, 'failed');
    assert.equal(report.preserveWindow, true);
    assert.equal(report.holdReason, 'OBSERVATION_USER_INPUT');
    assert.deepEqual(f.calls, ['get:openpaas', 'dispose']);
});

test('an edit after mounting prevents returning to the initial page over the user', async t => {
    const f = await fixture(t);
    f.hooks.form = () => f.input('input');
    const report = await f.prepare();
    assert.equal(report.status, 'failed');
    assert.equal(report.preserveWindow, true);
    assert.equal(f.panel.route, 'form');
    assert.equal(f.panel.local.actualPlatform, 'web-desktop');
    assert.equal(f.calls.at(-1), 'form:web-desktop');
});

test('an interrupted read never becomes an unconfirmed preference write', async t => {
    const f = await fixture(t, { linked: true });
    f.hooks.get = () => { throw new Error('read interrupted'); };
    const report = await f.prepare();
    assert.equal(report.status, 'failed');
    assert.equal(report.configurationPending, undefined);
    assert.equal(report.sudLinkage.stage, 'read');
    assert.deepEqual(report.sudLinkage.unexpected, { ...mobile, platform: 'openpaas' });
    assert.equal(report.navigationChanged, true);
    assert.equal(report.holdReason, 'read interrupted');
    assert.equal(report.restoration.status, 'failed');
    assert.equal(f.linked, true);
    assert.deepEqual(f.calls, ['get:openpaas', 'dispose']);
});

test('a disappearing loading panel is not reopened across a transient gap', async t => {
    const f = await fixture(t, { ready: false });
    f.hooks.probe = state => {
        if (state === 'loading') f.ready = 'absent';
        else if (state === 'absent') f.ready = true;
    };
    success(await f.prepare(), mobile);
    assert.ok(!f.calls.includes('open'));
});

test('an unreadable detached page cannot authorize an extra open', async t => {
    const f = await fixture(t, { ready: 'absent' });
    let attempts = 0;
    f.pages.push({
        async evaluate() {
            if (++attempts === 1) throw new Error('renderer loading');
            f.ready = true;
            return 'ready';
        },
        mainFrame: f.session.page.mainFrame,
    });
    success(await f.prepare(), mobile);
    assert.equal(attempts, 2);
    assert.ok(!f.calls.includes('open'));
});

test('an unavailable original platform is not displaced by a SUD read', async t => {
    const f = await fixture(t, { initial: { ...mobile, platform: 'stale-platform' } });
    const report = await f.prepare();
    assert.equal(report.status, 'failed');
    assert.equal(report.error, 'OBSERVATION_ORIGINAL_PLATFORM_UNAVAILABLE');
    assert.deepEqual(f.calls, []);
});

test('a closed panel during get keeps the original failure and page evidence', async t => {
    const f = await fixture(t, { linked: true });
    f.session.page.isClosed = () => f.ready === 'absent';
    f.hooks.get = () => { f.ready = 'absent'; };
    const report = await f.prepare();
    assert.equal(report.holdReason, 'OBSERVATION_PANEL_CHANGED');
    assert.equal(observationEvidence(report).pageClosed, true);
    assert.equal(report.configurationPending, undefined);
    assert.deepEqual(f.calls, ['get:openpaas', 'dispose']);
});

test('user takeover while returning home prevents the remaining restore actions', async t => {
    const f = await fixture(t);
    f.hooks.invoke = action => {
        if (action === 'home' && f.panel.local.actualPlatform === 'web-desktop')
            f.input('click', [{ matches: s => s.includes('.home-footer-history') }]);
    };
    const report = await f.prepare();
    assert.equal(report.restoration.status, 'failed');
    assert.equal(report.preserveWindow, true);
    assert.equal(report.status, 'failed');
    assert.equal(f.calls.at(-1), 'home');
    assert.equal(f.panel.local.actualPlatform, 'web-desktop');
});

test('a verified preference stays off when subsequent navigation cannot be restored', async t => {
    const f = await fixture(t, { linked: true });
    f.hooks.form = id => { if (id === mobile.platform) throw new Error('closed'); };
    const report = await f.prepare();
    assert.equal(report.restoration.status, 'failed');
    assert.equal(report.sudLinkage.write, 'confirmed');
    assert.equal(report.configurationPending, undefined);
    assert.equal(f.linked, false);
    assert.equal(f.calls.filter(call => call.startsWith('update')).length, 1);
});

test('a detached renderer appearing during the absence probe prevents an open', async t => {
    const f = await fixture(t, { ready: 'absent' });
    f.hooks.probe = state => {
        if (state === 'absent' && f.pages.length === 1) f.pages.push({
            async evaluate() { f.ready = true; return 'ready'; },
            mainFrame: f.session.page.mainFrame,
        });
    };
    success(await f.prepare(), mobile);
    assert.ok(!f.calls.includes('open'));
});

test('a non-mounting read keeps the current usable form and does not navigate', async t => {
    const initial = { ...mobile, route: 'form', platform: 'web-desktop', rebuild: false };
    const f = await fixture(t, { initial });
    f.noMount = true;
    success(await f.prepare(), initial);
    assert.deepEqual(f.calls, ['get:openpaas', 'dispose']);
});

test('an unknown initial linkage cannot silently pass as off', async t => {
    const f = await fixture(t, { linked: null });
    const report = await f.prepare();
    assert.equal(report.error, 'SUD_LINKAGE_UNVERIFIED');
    assert.equal(report.configurationPending, undefined);
    assert.equal(report.status, 'failed');
    assert.deepEqual(f.calls, ['get:openpaas', 'dispose']);
});

// Real prepareCases, form driver, task history and artifact checks. Only the
// editor's UI and native producer are simulated inside this temporary project.
async function explicitDesktop(t, options = {}) {
    const f = await fixture(t);
    const { session, panel, calls } = f;
    const platform = { categoryId: 'native', platformId: 'web-desktop' };
    const field = 'project.md5Cache';
    const value = options.value ?? false;
    let checked = options.initial ?? true;
    f.saved = { 'local.buildPath': 'build', 'local.buildScriptsOnly': false, [field]: checked };
    panel._sharedUi.controller.getSnapshot = () => ({ fields: [
        { id: 'md5', kind: 'boolean', label: 'MD5', binding: { pluginId: 'common', key: field } },
    ] });
    panel._sharedUi.flush = async () => { calls.push('flush'); f.saved[field] = checked; };
    f.presentation = [{ id: 'field-md5', label: 'MD5', controlType: 'checkbox', visible: true, editable: true }];
    const common = { filter() { return this; }, count: async () => 1, isVisible: async () => true, isEnabled: async () => true };
    f.controls = { '[id="field-md5"]': { ...common, isChecked: async () => checked,
        async setChecked(next) { calls.push('write'); checked = next; } } };
    const file = join(session.project, 'build', 'web-desktop', 'index.html');
    const profile = join(session.project, 'local', 'builder.json');
    mkdirSync(join(session.project, 'build', 'web-desktop'), { recursive: true });
    mkdirSync(join(session.project, 'local'));
    if (options.oldFile) writeFileSync(file, 'old');
    const buildHistory = [];
    let primary;
    function publish() {
        writeFileSync(profile, JSON.stringify({ buildHistory, buildRunNextId: buildHistory.length + 1 }));
        f.tasks = buildHistory.flatMap(group => group.targets.map(row => ({ id: row.taskId, state: row.status, platform: row.platform })));
    }
    session.page.frames = () => [{ evaluate: async () => ({ invalid: options.invalid || [] }) }];
    let validated = false;
    session.page.mainFrame().getByRole = () => ({ ...common, ...options.buildButton, isEnabled() {
        validated = !!f.intent;
        return true;
    }, async click() {
        calls.push('click');
        const id = buildHistory.length + 1;
        primary = { taskId: 'web-' + id, status: 'success', platform: 'web-desktop',
            distPath: 'build/web-desktop', config: { project: { md5Cache: value } } };
        const group = { id, targets: [primary] };
        buildHistory.unshift(group);
        if (!options.oldFile) writeFileSync(file, id === 1 ? 'current' : 'current-' + id);
        options.submit?.(primary, group);
        publish();
        options.afterClick?.(f, profile, publish);
    } });
    if (options.plugin) return f;
    const preparation = await f.prepare();
    assert.equal(preparation.cases[0].editableFields[0].id, 'md5');
    const { openBuilder2 } = await import('../executor/adapters/creator2/session.mjs');
    const { observeBuilder } = require('../executor/core/execution/builder-observation');
    const { createBuildSession } = require('../executor/adapters/creator2/frozen-build');
    const binding = await openBuilder2(session);
    if (options.atFinalQueue) {
        const read = binding.readQueue;
        binding.readQueue = async () => {
            if (validated) { validated = false; options.atFinalQueue(f); }
            return read();
        };
    }
    const run = { id: 'explicit-web', signal: options.signal,
        async beforeSubmit(intent) {
            calls.push('intent'); f.intent = intent;
            return options.beforeSubmit?.(f, next => { checked = next; });
        },
        async onReceipt(receipt) {
            calls.push('receipt'); f.receipt = receipt;
            return options.onReceipt?.(primary, publish);
        } };
    const report = await observeBuilder({ ...binding, run, signal: run.signal, guardInteraction: options.guardInteraction,
        selections: [{ platform, steps: options.steps ?? [{ purpose: 'md5', target: value }] }],
        build: createBuildSession(session.project, binding.builder) });
    return { ...f, field, report, row: report.execution?.cases[0], file };
}

test('2.4.12 Web Desktop preserves an explicit false through UI, save, admission, terminal and artifact', async t => {
    const { row, field, report, file, calls, intent, receipt } = await explicitDesktop(t);
    assert.equal(report.status, 'passed', report.error || row?.reason);
    assert.equal(row.configuration.controls[field], false);
    assert.equal(row.configuration.saved[field], false);
    assert.equal(row.submission.receipt.parameters[field], false);
    assert.equal(row.task.parameters[field], false);
    assert.equal(row.task.id, 'web-1');
    assert.equal(row.artifactCheck.path, file);
    assert.deepEqual(calls.filter(c => ['write','flush','intent','click','receipt'].includes(c)),
        ['write','flush','intent','click','receipt']);
    assert.match(intent.parametersDigest, /^[a-f0-9]{64}$/);
    assert.deepEqual(intent.baselineTaskIds, []);
    assert.equal(receipt.id, row.task.id);
    assert.equal(receipt.parametersMatch, true);
    assert.deepEqual(report.tasks.newNativeIds, ['web-1']);
});

test('input after admission allows tracking the same native task without another click', async t => {
    let taken = false;
    const { row, report, calls } = await explicitDesktop(t, {
        onReceipt() { taken = true; },
        guardInteraction() { if (taken) throw new Error('input after admission'); },
    });
    assert.equal(taken, true);
    assert.equal(row.task.id, 'web-1');
    assert.equal(report.status, 'passed', report.error || row.reason);
    assert.deepEqual(calls.filter(c => ['intent','click','receipt'].includes(c)), ['intent','click','receipt']);
});

test('no click if the durable intent cannot be recorded', async t => {
    const { row, calls, report } = await explicitDesktop(t, { beforeSubmit: async () => { throw new Error('intent rejected'); } });
    assert.equal(calls.includes('click'), false);
    assert.equal(row.submission.status, 'not-submitted');
    assert.equal(report.buildSubmitted, false);
});

test('an old Web entry cannot prove that the new task generated its output', async t => {
    const { row } = await explicitDesktop(t, { oldFile: true });
    assert.equal(row.task.state, 'success');
    assert.notEqual(row.artifactCheck.status, 'passed');
    assert.notEqual(row.outcome, 'passed');
});

test('a saved explicit false requires no control write but still has matching native evidence', async t => {
    const { field, calls, row, file } = await explicitDesktop(t, { initial: false });
    assert.equal(row.outcome, 'passed');
    assert.ok(!calls.includes('write'));
    assert.equal(row.configuration.controls[field], false);
    assert.equal(row.configuration.saved[field], false);
    assert.equal(row.task.parameters[field], false);
    assert.equal(row.artifactCheck.nativeTaskId, row.task.id);
    assert.equal(row.artifactCheck.path, file);
    assert.equal(row.artifactCheck.sha256, require('node:crypto').createHash('sha256').update('current').digest('hex'));
});

for (const action of ['search', 'search-stop', 'edit-undo', 'manual-build']) {
    test('input during submission intent: ' + action, async t => {
        const { assertInteractive } = await import('../executor/lifecycle.mjs');
        const controller = new AbortController();
        let history = false, builderEdits = 0;
        const session = { inspectWindow: () => ({ automationOwned: true, humanEditing: history, loginPending: false,
            reasons: history ? ['input-observed'] : [], safeToClose: !history, builderEdits }) };
        const { report, row, calls } = await explicitDesktop(t, {
            signal: controller.signal, guardInteraction: () => assertInteractive(session),
            beforeSubmit(f, setChecked) {
                history = true;
                if (action === 'search-stop') controller.abort();
                if (action === 'edit-undo') { setChecked(true); setChecked(false); builderEdits += 2; }
                if (action === 'manual-build') f.tasks = [{ id: 'outside', state: 'building', platform: 'web-desktop' }];
            },
        });
        assert.equal(calls.filter(c => c === 'click').length, Number(action === 'search'));
        if (action === 'search') assert.equal(row.outcome, 'passed', row.reason);
        else {
            assert.equal(report.buildSubmitted, false);
            if (action === 'search-stop') assert.equal(row.configurationRestoration.status, 'passed');
            else assert.equal(calls.slice(calls.indexOf('intent')).includes('write'), false);
            if (action === 'edit-undo') assert.match(report.interactionBlocked, /Builder/);
            if (action === 'manual-build') assert.ok(require('../executor/core/execution/dispatch-order').executionHold(report));
        }
    });
}

for (const action of ['search', 'edit-undo', 'modal', 'stop', 'manual-build']) {
    test('interference at final queue read: ' + action, async t => {
        const { assertInteractive } = await import('../executor/lifecycle.mjs');
        const controller = new AbortController();
        let reached = false;
        const session = { inspectWindow: () => ({ automationOwned: true, loginPending: false,
            humanEditing: reached, reasons: !reached ? [] : action === 'modal' ? ['modal-visible'] : ['input-observed'],
            builderEdits: reached && action === 'edit-undo' ? 2 : 0 }) };
        const { calls, report } = await explicitDesktop(t, { signal: controller.signal,
            guardInteraction: () => assertInteractive(session), atFinalQueue(f) {
                reached = true;
                if (action === 'stop') controller.abort();
                if (action === 'manual-build') f.tasks = [{ id: 'outside', state: 'building', platform: 'web-desktop' }];
            } });
        assert.equal(reached, true);
        assert.equal(calls.filter(c => c === 'click').length, Number(action === 'search'));
        assert.equal(report.buildSubmitted, action === 'search');
        if (action === 'edit-undo' || action === 'modal') assert.ok(report.interactionBlocked);
    });
}

for (const lost of [false, true]) {
    test('final renderer ' + (lost ? 'reply lost preserves submission' : 'refusal releases only the unissued click'), async t => {
        const { controlOwners } = await import('../connectors/launcher/observed-controls.mjs');
        const context = {};
        controlOwners.set(context, { key: 'fixture', isEditorWindow: () => true, buildRevision: () => 0 });
        const handle = { isVisible: () => true, isEnabled: () => true, boundingBox: () => ({}),
            scrollIntoViewIfNeeded() {}, waitForElementState() {}, ownerFrame: () => ({ parentFrame: () => null }),
            async dispose() {}, async evaluate(_, args) {
                if (typeof args === 'string') return 0;
                if (lost) throw new Error('lost click reply');
                return false;
            } };
        const { report, row, calls } = await explicitDesktop(t, { buildButton: {
            page: () => ({ context: () => context, url: () => 'fixture' }), elementHandle: () => handle,
        } });
        assert.equal(calls.filter(c => c === 'intent').length, 1);
        assert.equal(calls.includes('click'), false);
        assert.equal(row.submission.status, lost ? 'unknown' : 'not-submitted');
        assert.equal(report.buildSubmitted, lost ? null : false);
        assert.equal(report.preparedBuilds.length, Number(lost));
        assert.equal(Boolean(require('../executor/core/execution/dispatch-order').executionHold(report)), lost);
    });
}

test('R7: takeover while writing the intent prevents the click and every cleanup write', async t => {
    let taken = false;
    const { report, row, calls } = await explicitDesktop(t, {
        beforeSubmit() { taken = true; },
        guardInteraction() { if (taken) throw new Error('manual edit'); },
    });
    assert.equal(report.interactionBlocked, 'manual edit');
    assert.equal(report.buildSubmitted, false);
    assert.equal(row.submission.status, 'not-submitted');
    assert.equal(report.configurationPending, undefined);
    assert.deepEqual(calls.slice(calls.indexOf('intent')), ['intent']);
    assert.equal(report.detachOnly, true);
});

test('R11: stop while the intent is being persisted restores only owned values and sends nothing', async t => {
    const controller = new AbortController();
    const { report, calls, row } = await explicitDesktop(t, { signal: controller.signal,
        async beforeSubmit() { await Promise.resolve(); controller.abort(); } });
    assert.equal(row.submission.status, 'not-submitted');
    assert.equal(report.buildSubmitted, false);
    assert.equal(calls.includes('click'), false);
    assert.equal(calls.includes('receipt'), false);
    assert.equal(row.configurationRestoration.status, 'passed');
    assert.deepEqual(calls.filter(call => ['write', 'flush', 'intent'].includes(call)), ['write','flush','intent','write','flush']);
    assert.equal(report.configurationPending, undefined);
    assert.equal(require('../executor/core/execution/dispatch-order').executionHold(report), undefined);
});

for (const mode of ['unchanged', 'takeover', 'manual-change', 'lost-restore']) {
    test('R11: cancellation at intent with ' + mode, async t => {
        const controller = new AbortController();
        const { report, calls, row, saved, field } = await explicitDesktop(t, {
            signal: controller.signal, initial: mode !== 'unchanged',
            beforeSubmit(f, edit) {
                controller.abort();
                if (mode === 'manual-change') edit(true);
                if (mode === 'lost-restore') f.panel._sharedUi.flush = async () => { throw new Error('lost restore'); };
            },
            guardInteraction() {
                if (controller.signal.aborted && mode === 'takeover') throw new Error('taken');
            },
        });
        assert.equal(row.submission.status, 'not-submitted');
        assert.equal(report.buildSubmitted, false);
        assert.ok(!calls.includes('click'));
        const { executionHold } = require('../executor/core/execution/dispatch-order');
        const { executionEvidence } = await import('../executor/recovery.mjs');
        if (mode === 'lost-restore') {
            assert.ok(executionHold(report));
            assert.equal(executionEvidence(report).stage, 'configuration');
            assert.equal(report.pendingWrite.kind, 'restore');
        } else {
            assert.equal(calls.filter(call => call === 'write').length, mode === 'unchanged' ? 0 : 1);
            assert.equal(saved[field], false);
            assert.equal(report.configurationPending, undefined);
            if (mode === 'manual-change') assert.equal(row.configurationRestoration.status, 'failed');
            else assert.equal(executionHold(report), undefined);
            if (mode === 'takeover') assert.equal(report.interactionBlocked, 'taken');
        }
    });
}

for (const source of ['saved', 'control']) {
    test('2.x changed ' + source + ' value after intent is attributed to the field before any click', async t => {
        const { row, calls, field, report } = await explicitDesktop(t, { beforeSubmit(f, setChecked) {
            if (source === 'control') setChecked(true);
            else f.saved['project.md5Cache'] = true;
        } });
        assert.equal(calls.includes('click'), false);
        assert.equal(row.submission.status, 'not-submitted');
        assert.equal(row.configuration.fieldIssues[0].stage, 'before-submit');
        assert.equal(row.configuration.fieldIssues[0].field, field);
        assert.equal(row.configuration.fieldIssues[0].actual, true);
        assert.ok(report.diagnostics.some(d => d.fieldId === 'md5' && d.platformId === 'web-desktop'));
    });
}

test('failed receipt persistence retains the primary ID and does not issue another click', async t => {
    const { calls, row, report } = await explicitDesktop(t, { onReceipt: async () => { throw new Error('disk full'); } });
    assert.equal(row.outcome, 'unknown');
    assert.equal(report.buildSubmitted, true);
    assert.equal(row.submission.receipt.id, 'web-1');
    assert.equal(row.reason, 'disk full');
    assert.equal(calls.filter(c => c === 'click').length, 1);
    assert.equal(calls.filter(c => c === 'receipt').length, 1);
});

for (const stage of ['native-admission', 'native-parameter']) {
    test('2.x native mismatch at ' + stage + ' preserves the native result and field evidence', async t => {
        const { row, field, report } = await explicitDesktop(t, {
            submit(primary) { primary.config.project.md5Cache = stage === 'native-admission'; },
            async onReceipt(primary, publish) {
                await Promise.resolve();
                primary.config.project.md5Cache = stage === 'native-parameter';
                publish();
            },
        });
        assert.equal(row.outcome, 'failed');
        assert.equal(row.task.state, 'success');
        assert.equal(row.configuration.fieldIssues[0].stage, stage);
        assert.equal(row.configuration.fieldIssues[0].field, field);
        assert.equal(report.diagnostics[0].fieldId, 'md5');
        assert.equal(row.artifactCheck.status, 'passed');
    });
}

for (const missing of ['native-admission', 'native-parameters', 'both']) {
    test('2.x missing ' + missing + ' is unverified, never a changed value or an unsettled build', async t => {
        const { row, field, report, calls } = await explicitDesktop(t, {
            submit(task) { if (missing !== 'native-parameters') delete task.config.project.md5Cache; },
            onReceipt(task, publish) {
                if (missing === 'native-admission') task.config.project.md5Cache = false;
                else delete task.config.project.md5Cache;
                publish();
            },
        });
        assert.equal(row.outcome, 'unknown');
        assert.equal(row.reason, 'BUILD_TASK_PARAMETERS_UNVERIFIED');
        assert.equal(row.task.state, 'success');
        assert.equal(row.configuration.saved[field], false);
        for (const [id, receipt] of [['native-admission', row.submission.receipt], ['native-parameters', row.task]]) {
            const absent = missing === 'both' || missing === id;
            assert.equal(receipt.parametersMatch, absent ? undefined : true);
            const check = row.checks.find(check => check.id === id);
            assert.equal(check.status, absent ? 'unknown' : 'passed');
            assert.equal(check.actual[field], absent ? undefined : false);
        }
        assert.equal(report.execution.status, 'finished');
        assert.equal(executionHold(report), undefined);
        assert.equal(calls.filter(c => c === 'click').length, 1);
        const evidence = { ...report.execution, status: 'running' };
        const plan = { digest: evidence.planDigest, mode: 'build', cases: [{ id: row.caseId }, { id: 'next' }] };
        const next = () => assessDispatch(plan, { caseId: 'next', runId: evidence.runId, evidence, environmentSafe: true });
        assert.equal(next().status, 'ready');
        row.submission.status = 'unknown';
        assert.equal(next().reason, 'RUN_SUBMISSION_UNKNOWN');
        assert.ok(executionHold(report));
        row.submission.status = 'submitted';
        row.task.state = 'running';
        assert.equal(next().status, 'halted');
        assert.ok(executionHold(report));
        row.task.state = 'success';
        report.tasks.newNativeIds.push('different');
        assert.ok(executionHold(report));
        report.tasks.newNativeIds.pop();
        row.submission.receipt.id = 'wrong';
        assert.equal(next().status, 'halted');
        assert.ok(executionHold(report));
    });
}

test('stop after admission with missing parameters ends this batch but releases a settled native task', async t => {
    const controller = new AbortController();
    const { row, report, calls } = await explicitDesktop(t, {
        signal: controller.signal, submit(task) { task.config = {}; }, onReceipt() { controller.abort(); },
    });
    assert.equal(row.reason, 'BUILD_TASK_PARAMETERS_UNVERIFIED');
    assert.equal(report.execution.status, 'halted');
    assert.equal(report.execution.reason, 'RUN_STOP_REQUESTED');
    assert.equal(calls.filter(c => c === 'click').length, 1);
    assert.equal(executionHold(report), undefined);
    const plan = { digest: report.execution.planDigest, mode: 'build', cases: [{ id: row.caseId }, { id: 'next' }] };
    assert.equal(assessDispatch(plan, { caseId: 'next', runId: report.execution.runId, evidence: report.execution,
        environmentSafe: true }).reason, 'RUN_HALTED');
    const { after } = report.tasks;
    delete report.tasks.after;
    assert.ok(executionHold(report));
    report.tasks.after = after;
    report.tasks.idle = false;
    assert.ok(executionHold(report));
    report.tasks.idle = true;
    report.execution.reason = 'RUN_TASK_STATE_UNVERIFIED';
    assert.ok(executionHold(report));
});

for (const failed of [true, false]) {
    test('2.x missing admission never masks ' + (failed ? 'native failure' : 'a terminal mismatch'), async t => {
        const { row } = await explicitDesktop(t, {
            submit(task) { delete task.config.project.md5Cache; },
            onReceipt(task, publish) {
                if (failed) task.status = 'failed';
                else task.config.project.md5Cache = true;
                publish();
            },
        });
        assert.equal(row.outcome, 'failed');
        assert.equal(row.reason, failed ? 'BUILD_TASK_FAILED' : 'BUILD_TASK_PARAMETERS_CHANGED');
    });
}

test('the same native group can contain a linked failure, never a second primary click', async t => {
    const { calls, row, receipt, report } = await explicitDesktop(t, { submit(_, group) {
        group.targets.push({ taskId: 'linked', platform: 'openpaas', status: 'failed', error: 'link failure' });
    } });
    assert.deepEqual(receipt.linkedTaskIds, ['linked']);
    assert.deepEqual(report.tasks.newNativeIds, ['web-1', 'linked']);
    assert.equal(row.outcome, 'failed');
    assert.equal(row.reason, 'BUILD_LINKED_TASK_FAILED');
    assert.equal(row.task.state, 'success');
    assert.equal(row.linkedTasks[0].state, 'failed');
    assert.equal(calls.filter(c => c === 'click').length, 1);
});

test('a different platform with the same API task ID cannot be claimed', async t => {
    const { calls, row } = await explicitDesktop(t, { afterClick(f) { f.tasks[0].platform = 'web-mobile'; } });
    assert.equal(row.outcome, 'unknown');
    assert.equal(row.reason, 'BUILD_TASK_SCOPE_MISMATCH');
    assert.ok(!calls.includes('receipt'));
});

test('a temporary incomplete history is re-read without replaying submission', async t => {
    const { row, calls, report } = await explicitDesktop(t, { afterClick(_, profile, publish) {
        writeFileSync(profile, '{');
        setTimeout(publish, 10);
    } });
    assert.equal(row.outcome, 'passed');
    assert.equal(report.tasks.readRetries[0].stage, 'receipt');
    assert.equal(calls.filter(c => c === 'click').length, 1);
});

test('persistent invalid JSON fails closed without a second click or raw profile text', async t => {
    const { row, calls, report } = await explicitDesktop(t, { afterClick(_, profile) { writeFileSync(profile, 'fixture-secret'); } });
    assert.equal(row.outcome, 'unknown');
    assert.equal(row.reason, 'BUILD_NATIVE_JSON_UNREADABLE');
    assert.doesNotMatch(JSON.stringify(report), /fixture-secret/);
    assert.equal(calls.filter(c => c === 'click').length, 1);
});

test('current-configuration validation on Web Desktop never inherits an explicit override', async t => {
    const { calls, row, report } = await explicitDesktop(t, { steps: [],
        invalid: [{ controlId: 'field-md5', label: 'MD5', messages: ['required'] }] });
    assert.equal(row.outcome, 'blocked');
    assert.deepEqual(row.configuration.operations, []);
    assert.ok(!calls.some(c => ['write', 'click', 'intent'].includes(c)));
    assert.ok(report.diagnostics.some(d => d.fieldId === 'md5' && d.code === 'BUILDER_FIELD_VALIDATION'));
});

async function archivedDesktop(t, options = {}) {
    const { createPlugin } = await import('../plugin/index.mjs');
    const { EventEmitter } = require('node:events');
    const events = new EventEmitter();
    const f = await explicitDesktop(t, { ...options, plugin: true, afterClick() {
        options.afterClick?.(f);
        events.emit('console', { type: () => 'error', text: () => 'fixture error token=fixture-secret' });
    } });
    const { session } = f;
    session.page.on = events.on.bind(events);
    session.page.off = events.off.bind(events);
    session.status = () => ({ state: 'connected', actualVersion: version, projectPath: session.project, processState: 'running' });
    const outputDirectory = join(session.project, 'runs');
    const plugin = createPlugin({ outputDirectory, dataDirectory: join(session.project, 'data') },
        { sessions: { async acquire() { return session; }, async release() {}, async shutdown() {} } });
    const target = { launchMode: 'direct', creatorPath: session.project, version, projectPath: session.project,
        platformIds: ['web-desktop'] };
    const { definitions, status } = await plugin.prepareCases({ chainId: 'build', target });
    assert.equal(status, 'ready');
    const member = { instanceId: 'm1', caseId: definitions[0].id, caseRevision: definitions[0].revision, parameters: { md5: false } };
    const groups = [{ groupId: 'g1', title: 'MD5', scopeId: 'web-desktop', members: [member] }];
    if (options.repeat) groups.push({ ...groups[0], groupId: 'g2', members: [{ ...member, instanceId: 'm2' }] });
    const preview = await plugin.preview({ requestId: 'web-direct', title: 'Web', chainId: 'build', target, definitions,
        collection: { id: 'manual', title: 'Manual', pluginId: 'creator-build', chainId: 'build', revision: '1', cases: [],
            groups } });
    assert.equal(preview.canStart, true, preview.reason);
    assert.equal(preview.plannedSubmissions, groups.length);
    const { id } = await plugin.start(preview.id);
    let record;
    for (let i = 0; i < 150 && !record; i++) {
        await new Promise(resolve => setTimeout(resolve, 10));
        record = (await plugin.detail(id)).record;
    }
    await plugin.shutdown();
    assert.ok(record);
    return { f, record, outputDirectory, id };
}

test('a search after the first click preserves the receipt and next independent group on the same editor', async t => {
    const { f, record } = await archivedDesktop(t, { repeat: true, afterClick({ session }) {
        session.inspectWindow = () => ({ automationOwned: true, humanEditing: true, loginPending: false,
            reasons: ['input-observed'], safeToClose: false, builderEdits: 0 });
    } });
    assert.deepEqual(record.task.groups.map(g => g.status), ['passed', 'passed']);
    assert.deepEqual(record.task.groups.map(g => g.nativeTasks[0].id), ['web-1', 'web-2']);
    assert.equal(f.calls.filter(c => c === 'click').length, 2);
});

test('a settled native task with missing parameters has a final report, no dispatch hold and no false pass', async t => {
    const { record, f } = await archivedDesktop(t, { repeat: true, submit(task) {
        if (task.taskId === 'web-1') task.config = {};
    } });
    const { task } = record;
    assert.equal(record.reportState, 'final');
    assert.equal(task.lifecycle, 'finished');
    assert.equal(task.outcome, 'unknown');
    assert.equal(task.actualTarget.dispatchHold, undefined);
    assert.deepEqual(task.groups.map(g => g.status), ['unknown', 'passed']);
    assert.deepEqual(task.groups.map(g => g.nativeTasks[0].id), ['web-1', 'web-2']);
    assert.equal(task.groups[0].nativeTasks[0].state, 'success');
    assert.ok(task.diagnostics.some(d => d.code === 'BUILD_TASK_PARAMETERS_UNVERIFIED' && /证据不足/.test(d.reason)));
    assert.doesNotMatch(JSON.stringify(record), /BUILD_TASK_PARAMETERS_CHANGED|原生任务参数与本组输入不一致/);
    assert.deepEqual(task.items[0].checks.map(c => c.status), ['passed', 'passed', 'unknown', 'unknown']);
    assert.equal(f.calls.filter(action => action === 'click').length, 2);
});

test('2.4.12 plugin integration: one actual execution group owns intent, receipt, field checks and Web snapshot', async t => {
    const { contentDigest } = require('../executor/core/content-digest');
    const { f, record, outputDirectory, id } = await archivedDesktop(t);
    assert.equal(record.task.outcome, 'passed', JSON.stringify(record.task.errors));
    assert.equal(f.calls.filter(action => action === 'click').length, 1);
    assert.equal(record.task.groups[0].nativeTasks[0].id, 'web-1');
    for (const stage of ['control', 'saved', 'native-admission', 'native-parameter']) {
        const item = record.task.items[0].checks.find(c => c.id === 'md5.' + stage);
        assert.equal(item.status, 'passed');
        assert.equal(item.actual, false);
    }
    const read = suffix => {
        const file = record.artifacts.find(a => a.path?.endsWith('/' + suffix));
        assert.ok(file, suffix);
        return JSON.parse(readFileSync(join(outputDirectory, id, file.path), 'utf8'));
    };
    const intent = read('intent.json'), receipt = read('receipt.json'), raw = read('builder-result.json');
    assert.equal(receipt.intentDigest, contentDigest(intent));
    assert.equal(receipt.id, 'web-1');
    assert.equal(intent.groupId, 'g1');
    assert.equal(intent.parametersDigest, contentDigest({ 'project.md5Cache': false }));
    assert.equal(raw.entrySnapshot.sha256, raw.report.execution.cases[0].artifactCheck.sha256);
    assert.equal(readFileSync(join(outputDirectory, id, raw.entrySnapshot.path), 'utf8'), 'current');
    assert.equal(raw.report.consoleEvidence.total, 1);
    assert.equal(raw.report.consoleEvidence.entries[0].stage, 'submission');
    assert.doesNotMatch(JSON.stringify([record, raw]), /fixture-secret/);
});

test('a form that loses readiness while awaiting the journal is never submitted', async t => {
    const invalid = [];
    const { row, calls } = await explicitDesktop(t, { invalid, beforeSubmit() {
        invalid.push({ controlId: 'field-md5', label: 'MD5', messages: ['changed'] });
    } });
    assert.equal(row.submission.status, 'not-submitted');
    assert.equal(row.reason, 'BUILD_FORM_BLOCKED');
    assert.ok(!calls.includes('click'));
});

test('an acknowledged Web task cannot redirect the terminal check to another output', async t => {
    const { row, calls } = await explicitDesktop(t, { onReceipt(primary, publish) {
        primary.distPath = 'build/web-mobile';
        publish();
    } });
    assert.equal(row.outcome, 'unknown');
    assert.equal(row.reason, 'BUILD_TASK_SCOPE_MISMATCH');
    assert.equal(row.artifactCheck, undefined);
    assert.equal(calls.filter(c => c === 'click').length, 1);
});


test('2.4.12 confirms the uncatalogued Android Instant route through the panel and restores the original platform', async t => {
    const f = await fixture(t, { includeSud: false });
    const cards = f.panel._cardPlatforms;
    f.panel._cardPlatforms = () => [...cards(), { platform: 'android-instant', displayName: 'Android Instant' }];
    f.hooks.configs = () => assert.fail('must not query every platform build button');
    f.hooks.platformTypes = { 'android-instant': { isNative: true } };
    const report = await f.prepare(['android-instant']);
    assert.deepEqual(report.cases.map(item => item.platform), [{ categoryId: 'native', platformId: 'android-instant' }]);
    assert.equal(f.calls.filter(call => call === 'form:android-instant').length, 1);
    assert.deepEqual(report.restoration, { status: 'passed', observed: mobile });
    assert.equal(report.tasks.unchanged, true);
});
