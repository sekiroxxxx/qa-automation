import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import vm from 'node:vm';
import { connectBrowser, inspectCreatorWindow, observedCreatorPage } from '../connectors/launcher/creator-session.mjs';
import { windowObservation } from '../connectors/launcher/window-observation.mjs';
import { clickObservedBuild, clickObservedOption, loginInstructions, setObservedCheckbox, visibleLoginPrompt } from '../connectors/launcher/observed-controls.mjs';
import { remaining, withDeadline } from '../connectors/launcher/common.mjs';
import { assertInteractive } from '../executor/lifecycle.mjs';
import choiceMenu from '../executor/core/configuration/choice-menu.js';

test('the installed Playwright never answers application dialogs during attach, use or detach', async t => {
    const endpoint = 'http://127.0.0.1:31200';
    const url = 'ws://127.0.0.1:31200/devtools/browser/fixture';
    const targetInfo = { targetId: 'editor', type: 'page', url: 'file:///editor.html', attached: true, browserContextId: 'main' };
    const frame = { id: targetInfo.targetId, url: targetInfo.url, loaderId: 'load' };
    const commands = [];
    let socket;
    t.mock.method(globalThis, 'fetch', async () => Response.json({ webSocketDebuggerUrl: url }));
    const original = globalThis.WebSocket;
    t.after(() => { globalThis.WebSocket = original; });
    // Run the actual Chromium adapter against an in-memory editor.
    globalThis.WebSocket = class extends EventTarget {
        constructor(address) {
            super();
            assert.equal(address, url);
            socket = this;
            queueMicrotask(() => this.dispatchEvent(new Event('open')));
        }
        emit(message) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) })); }
        dialog(type) {
            this.emit({ sessionId: 'main', method: 'Page.javascriptDialogOpening',
                params: { type, url: frame.url, message: 'fixture', hasBrowserHandler: true } });
        }
        send(raw) {
            const { id, sessionId, method } = JSON.parse(raw);
            commands.push(method);
            const result = {
                'Browser.getVersion': { product: 'Chrome/130.0.0.0', userAgent: 'Chrome/130.0.0.0' },
                'Target.getTargetInfo': { targetInfo },
                'Page.getFrameTree': { frameTree: { frame } },
                'Page.createIsolatedWorld': { executionContextId: 2 },
            }[method] ?? {};
            setImmediate(() => {
                if (method === 'Target.setAutoAttach' && !sessionId)
                    this.emit({ method: 'Target.attachedToTarget', params: { sessionId: 'main', targetInfo } });
                if (method === 'Page.createIsolatedWorld') this.dialog('confirm');
                this.emit({ id, sessionId, result });
            });
        }
        close() {
            this.dialog('beforeunload');
            setImmediate(() => this.dispatchEvent(new Event('close')));
        }
    };
    const browser = await connectBrowser(endpoint, Date.now() + 3000);
    assert.equal(browser.contexts()[0].pages()[0].url(), frame.url);
    socket.dialog('beforeunload');
    socket.dialog('confirm');
    await new Promise(resolve => setImmediate(resolve));
    await browser.close();
    assert.ok(commands.includes('Page.createIsolatedWorld'));
    assert.ok(!commands.includes('Page.handleJavaScriptDialog'));
    assert.ok(!commands.includes('Browser.close'));
});

test('readiness and CDP timeouts identify the phase without assuming an expired login', async () => {
    assert.throws(() => remaining(Date.now() - 1, 'editor-ready'), error =>
        error.code === 'LAUNCH_TIMEOUT' && error.stage === 'editor-ready' && /编辑器就绪/.test(error.message) &&
        !/登录|过期/.test(error.message));
    await assert.rejects(withDeadline(() => new Promise(() => {}), Date.now() + 30, 'cdp-endpoint'),
        error => error.code === 'LAUNCH_TIMEOUT' && /调试连接/.test(error.message));
});

function renderer() {
    const events = new Map(), modal = { visible: false };
    const context = vm.createContext({
        crypto, setTimeout, MutationObserver: class {
            constructor(callback) { this.callback = callback; }
            observe(node) { this.node = node; node.notify = this.callback; }
            disconnect() { delete this.node.notify; }
        },
        document: { readyState: 'complete', querySelectorAll(selector) {
            return modal.visible && selector.includes('dialog') ? [{ getClientRects: () => [1] }] : [];
        } },
        window: {
            addEventListener(name, callback) { events.set(name, callback); },
            removeEventListener(name, callback) { if (events.get(name) === callback) events.delete(name); },
        },
    });
    const frame = {
        isDetached: () => false,
        evaluate(fn, input) { return vm.runInContext('(' + fn.toString() + ')', context)(input); },
    };
    return { frame, events, modal, window: context.window, context };
}

function fixture() {
    const frames = [renderer(), renderer()];
    const page = { url: () => 'controlled', mainFrame: () => frames[0].frame, frames: () => frames.map(item => item.frame) };
    const context = Object.assign(new EventEmitter(), {
        pages: () => [page],
        exposeBinding(key, fn) {
            for (const item of frames) item.window[key] = async (...args) => fn({}, ...args);
        },
        addInitScript() {},
    });
    const browser = { contexts: () => [context] };
    page.context = () => context;
    const monitor = windowObservation(url => url === 'controlled', { childFrames: true });
    return { frames, browser, page, active: { browser, page }, monitor };
}

test('focus, caret movement and outside search permit reuse, a Builder edit and undo still revoke writes', async () => {
    const { frames, active, monitor } = fixture();
    const session = { inspectWindow: () => monitor.inspect(active) };
    const prep = {};
    const read = () => assertInteractive(session, undefined, prep);
    const form = { matches: selector => selector.includes('.builder-form-page') };
    const field = { matches: selector => selector.includes('input'), closest: () => form };
    const fire = (...path) => frames[0].events.get('input')({ isTrusted: true, type: 'input', composedPath: () => path });
    await monitor.begin(active);
    frames[0].context.document.activeElement = field;
    await read();
    await assertInteractive(session);
    assert.equal((await session.inspectWindow()).safeToClose, true);
    frames[0].events.get('keydown')({ isTrusted: true, type: 'keydown', key: 'ArrowRight', composedPath: () => [field, form] });
    await read();
    assert.equal((await session.inspectWindow()).builderEdits, 0);
    assert.equal((await session.inspectWindow()).safeToClose, false);
    await assertInteractive(session);
    fire({ matches: () => false }); // search outside the form
    await read();
    assert.equal((await session.inspectWindow()).safeToClose, false);
    await assertInteractive(session);
    frames[0].modal.visible = true;
    await assert.rejects(read(), /对话框/);
    frames[0].modal.visible = false;
    await read();
    fire(field, form);
    fire(field, form); // undo
    assert.equal((await session.inspectWindow()).builderEdits, 2);
    await assert.rejects(read(), /本次取例/);
    await assertInteractive(session, undefined, {});
    await assert.rejects(assertInteractive(session), /Builder/);
    assert.equal((await session.inspectWindow()).safeToClose, false);
    await monitor.remove(active);
});

test('scene and bundle filters do not hide edits to a real field or numeric steps without input events', async () => {
    const { frames, active, monitor } = fixture();
    const { events } = frames[0];
    await monitor.begin(active);
    const form = { matches: selector => selector.includes('.builder-form-page') };
    const filter = { matches: selector => selector.includes('input[type=search]') };
    const input = { value: '1056' };
    const box = { matches: selector => selector === '.builder-input.is-number',
        closest: () => form, querySelector: () => input };
    const fire = (type, path, key) => events.get(type)({ type, key, isTrusted: true, composedPath: () => [...path, form] });
    const edits = async () => (await monitor.inspect(active)).builderEdits;
    for (const type of ['input', 'change']) fire(type, [filter,
        { matches: s => s === '.builder-search' }, { matches: s => s === '.builder-scene-box' }]);
    fire('keydown', [input, box], 'ArrowRight');
    fire('keydown', [input, box], 'ArrowDown'); // already at minimum
    assert.equal(await edits(), 0);
    fire('keydown', [input, box], 'ArrowUp');
    input.value = '1057';
    fire('keydown', [input, box], 'ArrowDown');
    input.value = '1056';
    assert.equal(await edits(), 2);
    fire('input', [filter]); // same input type, outside a verified query
    fire('input', [{ type: 'text' }]);
    assert.equal(await edits(), 4);
    await monitor.remove(active);
});

test('only changed business values count as edits after clear or link commands without native change events', async () => {
    const { frames, active, monitor } = fixture();
    const { events } = frames[0];
    await monitor.begin(active);
    const send = (...path) => events.get('click')({ type: 'click', isTrusted: true, composedPath: () => path });
    const edits = async () => (await monitor.inspect(active)).builderEdits;
    const inForm = s => s.includes('.builder-form-page');
    const field = { value: 'query', type: 'search', closest: inForm,
        matches: s => field.type === 'search' && s.includes('input[type=search]') };
    const box = { isConnected: true, querySelector: () => field };
    const clear = { matches: s => s.includes('.builder-input-clear') || (s.includes(':disabled') && clear.disabled),
        closest: () => box };
    const revision = () => frames[0].window[Symbol.for(monitor.key)].buildRevision();
    send(clear, { matches: s => s === '.builder-search' }, { matches: s => s === '.builder-scene-box' });
    field.value = '';
    assert.equal(await edits(), 0);
    field.type = 'text';
    send(clear);
    clear.disabled = true;
    field.value = 'original';
    send(clear);
    assert.equal(revision(), 0);
    assert.equal(await edits(), 0);
    clear.disabled = false;
    send(clear);
    assert.equal(revision(), 1);
    assert.equal(await edits(), 0);
    field.value = '';
    box.notify();
    field.value = 'original';
    assert.equal(await edits(), 1);
    let linked = false;
    const action = { dataset: { buildAction: 'compile' }, closest: () => group };
    const bar = { isConnected: true, querySelectorAll: () => [action] };
    const group = { querySelector: s => s === '.build-button-link' ? link : action };
    const link = { matches: s => s.includes('.build-button-link'), classList: { contains: () => linked },
        closest: s => s === '.builder-build-buttons' ? bar : s === '.build-button-action' ? group : inForm(s) };
    send(link);
    bar.notify(); // unrelated re-render
    assert.equal(await edits(), 1);
    linked = true;
    send(link);
    linked = false;
    assert.equal(await edits(), 3);
    await monitor.remove(active);
});

test('Build uses the pinned node once, rejecting local and sibling actions even after a passive read', async () => {
    const { frames, active, monitor, page, browser } = fixture();
    const { context, events, modal } = frames[0];
    const { document } = context;
    page.frames = () => [frames[0].frame];
    browser.contexts()[0].pages = () => [page, { ...page, mainFrame: () => frames[1].frame, frames: () => [frames[1].frame] }];
    await monitor.begin(active);
    let clicks = 0, interrupt, lost = false;
    context.HTMLElement = class { click() { clicks++; } };
    const node = Object.assign(new context.HTMLElement(), {
        isConnected: true, ownerDocument: document, getRootNode: () => document,
        closest: s => s === '.configuration-build-buttons' ? {} : null,
        matches: s => s.includes('button[data-build-action'), getAttribute: k => k === 'data-build-action' ? 'build' : null,
        getBoundingClientRect: () => ({ x: 0, y: 0, width: 20, height: 20 }),
    });
    document.elementFromPoint = () => node;
    const handle = { isVisible: () => true, isEnabled: () => true, boundingBox: node.getBoundingClientRect,
        ownerFrame: () => ({ parentFrame: () => null }), scrollIntoViewIfNeeded() {}, waitForElementState() {},
        async dispose() {}, async evaluate(fn, data) {
            if (typeof data === 'object') interrupt?.();
            const result = vm.runInContext('(' + fn + ')', context)(node, data);
            if (lost && result === true) throw new Error('click reply lost');
            return result;
        } };
    const button = { page: () => page, elementHandle: () => handle, click: () => assert.fail('fallback click') };
    const manual = (source, type, key) => source.get(type)({ type, isTrusted: true, key, button: 0, composedPath: () => [node] });
    for (const [type, key] of [['pointerdown'], ['keydown', 'Enter'], ['keydown', ' '], ['click']]) {
        assert.equal(await clickObservedBuild(button, async () => {
            manual(frames[1].events, type, key);
            await monitor.inspect(active);
        }), false);
    }
    interrupt = () => manual(events, 'click');
    assert.equal(await clickObservedBuild(button, () => monitor.inspect(active)), false);
    for (const selector of ['.home-footer-build', '.build-button-link']) {
        const command = { matches: s => s.includes(selector), getAttribute: () => null,
            closest: s => s === '.builder-build-buttons' ? {} : s === '.build-button-action'
                ? { querySelector: () => ({ dataset: { buildAction: 'compile' } }) } : null };
        interrupt = () => events.get('click')({ type: 'click', isTrusted: true, composedPath: () => [command] });
        assert.equal(await clickObservedBuild(button, () => monitor.inspect(active)), false);
        assert.equal((await monitor.inspect(active)).builderEdits, 0);
    }
    interrupt = () => { modal.visible = true; };
    assert.equal(await clickObservedBuild(button, () => monitor.inspect(active)), false);
    modal.visible = false;
    interrupt = undefined;
    assert.equal(clicks, 0);
    assert.equal(await clickObservedBuild(button, async () => {
        manual(events, 'keydown', 'ArrowRight');
        await monitor.inspect(active);
    }), true);
    assert.equal(clicks, 1);
    lost = true;
    await assert.rejects(clickObservedBuild(button, () => monitor.inspect(active)), /click reply lost/);
    assert.equal(clicks, 2);
    assert.equal((await monitor.inspect(active)).safeToClose, false);
    await monitor.remove(active);
});

test('portal choices distinguish navigation and the bound automated click from manual changes and undo', async () => {
    const { frames, page, active, monitor } = fixture();
    const { context, events } = frames[0];
    const trigger = { textContent: 'A', isConnected: true, closest: selector => selector.includes('.builder-form-page'),
        getAttribute: name => ({ 'aria-expanded': 'true', 'aria-controls': 'levels' })[name] };
    const list = { id: 'levels', getAttribute: name => name === 'role' ? 'listbox' : null };
    const option = { isConnected: true, getAttribute: name => name === 'role' ? 'option' : null };
    context.document.querySelectorAll = selector => selector.includes('[aria-controls]') ? [trigger] : [];
    await monitor.begin(active);
    const session = { inspectWindow: () => monitor.inspect(active) };
    const check = () => assertInteractive(session);
    const select = (value, key) => {
        const type = key ? 'keydown' : 'click';
        events.get(type)({ type, key, isTrusted: true, composedPath: () => key ? [trigger] : [option, list] });
        trigger.textContent = value;
    };
    select('A', 'ArrowDown');
    select('A', 'Enter');
    await check();
    const handle = { evaluate: async (fn, args) => vm.runInContext('(' + fn + ')', context)(option, args),
        click: () => select('B'), dispose: async () => {} };
    await clickObservedOption({ page: () => page, elementHandle: () => handle }, check);
    await check();
    const read = {};
    await assertInteractive(session, undefined, read);
    select('A');
    select('B');
    await assert.rejects(assertInteractive(session, undefined, read), /Builder/);
    assert.equal((await session.inspectWindow()).builderEdits, 2);
    select('A', 'Enter');
    select('B', 'Enter');
    assert.equal((await session.inspectWindow()).builderEdits, 4);
    frames[0] = renderer();
    await assert.rejects(check(), /Builder/);
    assert.equal((await session.inspectWindow()).builderEdits, 4);
    await monitor.remove(active);
});

test('a Builder shadow trigger owns its portal across delayed changes without counting focus or highlighting', async () => {
    const { frames, active, monitor } = fixture();
    const { events } = frames[0];
    const host = { closest: selector => selector.includes('.builder-form-page') };
    const menu = { id: 'menu', getAttribute: name => name === 'role' ? 'listbox' : null };
    const trigger = { textContent: 'A', isConnected: true, getRootNode: () => ({ host }),
        getAttribute: name => ({ 'aria-controls': 'menu', 'aria-expanded': 'true' })[name] };
    const option = { textContent: 'B', getAttribute: name => name === 'role' ? 'option' : null };
    const send = (type, path, key) => events.get(type)({ isTrusted: true, type, key, composedPath: () => path });
    const count = async () => (await monitor.inspect(active)).builderEdits;
    await monitor.begin(active);
    send('click', [trigger, host]);
    send('keydown', [option, menu], 'ArrowDown');
    const search = { matches: selector => selector.includes('input[type=search]') };
    send('input', [search, menu, { matches: selector => selector.includes('.builder-form-page') }]);
    assert.equal(await count(), 0);
    send('click', [option, menu]);
    assert.equal(await count(), 1); // the label has not rendered yet
    trigger.textContent = 'B';
    option.textContent = 'A';
    send('keydown', [option, menu], 'Enter');
    trigger.textContent = 'A';
    assert.equal(await count(), 2);
    send('keydown', [trigger, host], 'Enter');
    assert.equal(await count(), 2);
    trigger.textContent = 'C';
    trigger.notify();
    trigger.textContent = 'A';
    assert.equal(await count(), 3);
    await monitor.remove(active);
});

for (const type of ['enum', 'game']) for (const lost of [false, true]) {
    test('choice write boundary: ' + type + (lost ? ' lost click' : ' refused before click'), async () => {
        const { createFormDriver } = await import('../executor/core/configuration/configuration-session.js');
        const { frames, page, active, monitor } = fixture();
        const { context } = frames[0];
        const emitter = new EventEmitter();
        page.on = emitter.on.bind(emitter);
        page.off = emitter.off.bind(emitter);
        await monitor.begin(active);
        let open = false, writes = 0, clicks = 0;
        const node = { isConnected: lost, getAttribute: name => name === 'role' ? 'option' : null };
        const handle = { evaluate: async (fn, args) => vm.runInContext('(' + fn + ')', context)(node, args),
            click: async () => { clicks++; throw new Error('lost reply'); }, dispose: async () => {} };
        const option = { page: () => page, elementHandle: () => handle, count: () => 1, isEnabled: () => true };
        const labels = ['1 (Old)', '2 (New)'];
        const control = { count: () => 1, isEnabled: () => true, isVisible: () => true, innerText: () => labels[0],
            getAttribute: key => ({ id: 'choice', 'aria-expanded': String(open), 'aria-controls': 'choices' })[key],
            click: () => { open = !open; } };
        const list = { count: () => 1, getAttribute: () => 'listbox', isVisible: () => open,
            waitFor: ({ state }) => assert.equal(open, state === 'visible'),
            getByRole: (_, options) => options.includeHidden
                ? { evaluateAll: () => labels.map(label => ({ enabled: true, label })) } : option };
        const frame = { page: () => page, getByRole: () => option,
            locator: selector => selector === '[id="choices"]' ? list : control };
        const driver = createFormDriver({ control: () => control, frame: () => frame,
            metadata: () => ({ enum: ['1', '2'], enumDescriptions: labels }), authorize() {} });
        await assert.rejects(driver.set({ control: type, key: 'choice' }, '2', '1', () => { writes++; }),
            error => error.inputPerformed === lost && (!lost || error.stopObservation === true));
        assert.equal(writes, Number(lost));
        assert.equal(clicks, Number(lost));
        if (type === 'game' && !lost) assert.equal(open, false);
        await monitor.remove(active);
    });
}

test('Creator 3 guards the editor and current Builder without inspecting background targets', async () => {
    const { frames, browser, active, monitor } = fixture();
    const context = browser.contexts()[0];
    const builder = renderer();
    const page = { url: () => 'controlled', mainFrame: () => builder.frame, frames: () => [builder.frame] };
    const original = context.pages;
    context.pages = () => [...original(), page,
        { url: () => 'worker', mainFrame: () => assert.fail('unrelated target was inspected') }];
    await monitor.begin(active);
    assert.deepEqual((await monitor.inspect(active)).reasons, []);
    builder.events.get('keydown')({ isTrusted: true, type: 'keydown', key: 'Tab' });
    assert.deepEqual((await monitor.inspect(active)).reasons, []);
    builder.events.get('input')({ isTrusted: true });
    assert.deepEqual((await monitor.inspect(active)).reasons, ['input-observed']);
    await monitor.remove(active);
    assert.equal(frames[0].events.size, 0);
});

test('an unbound choice menu never sends a cleanup key, escape alone does not revoke interaction', async () => {
    const { frames, active, monitor } = fixture();
    await monitor.begin(active);
    const session = { inspectWindow: () => monitor.inspect(active) };
    for (const remainsOpen of [false, true]) {
        let expanded = false, clicks = 0;
        const keys = [];
        const trigger = {
            count: () => 1, isVisible: () => true, isEnabled: () => true, innerText: () => 'original',
            getAttribute: name => ({ id: 'trigger', 'aria-expanded': String(expanded), 'aria-controls': 'first second' })[name],
            click() { clicks++; expanded = remainsOpen; },
            press(key) { keys.push(key); frames[0].events.get('keydown')({ isTrusted: true, type: 'keydown', key }); },
        };
        await assert.rejects(choiceMenu.withChoiceMenu(trigger, { locator: () => trigger }, 'field',
            () => assert.fail('menu association was not verified'), () => assertInteractive(session)), error => {
            assert.equal(error.code, 'UI_CHOICE_MENU_UNBOUND');
            assert.equal(error.choiceCleanupError?.code, remainsOpen ? 'UI_CHOICE_MENU_RESTORE_FAILED' : undefined);
            return true;
        });
        assert.equal(clicks, 1);
        assert.deepEqual(keys, []);
        assert.equal(expanded, remainsOpen);
        assert.deepEqual((await monitor.inspect(active)).reasons, []);
    }
    frames[0].events.get('keydown')({ isTrusted: true, type: 'keydown', key: 'Escape' });
    await assertInteractive(session);
    assert.equal((await session.inspectWindow()).safeToClose, false);
    await monitor.remove(active);
});

test('login needs a visible sign-in prompt, not an unrelated modal or a password field alone', async () => {
    const { frames, active, monitor } = fixture();
    await monitor.begin(active);
    const visible = { getClientRects: () => [1] };
    const button = { ...visible, innerText: '确认' };
    let password = true;
    const dialog = { ...visible, querySelectorAll: selector => selector.includes('button') ? [button] : password ? [visible] : [] };
    frames[0].context.document.querySelectorAll = selector => selector.includes('dialog') ? [dialog] : [];
    assert.equal((await monitor.inspect(active)).loginPending, false);
    button.innerText = '登录';
    assert.equal((await monitor.inspect(active)).loginPending, true);
    password = false;
    assert.equal((await monitor.inspect(active)).loginPending, false);
    button.innerText = '请先登录';
    const evidence = await monitor.inspect(active);
    assert.equal(evidence.loginPending, true);
    assert.equal(evidence.safeToClose, false);
    button.getClientRects = () => [];
    assert.equal((await monitor.inspect(active)).loginPending, false);
    frames[0].events.get('input')({ isTrusted: true });
    frames[0].context.document.querySelectorAll = () => [];
    const afterLogin = await monitor.inspect(active);
    assert.equal(afterLogin.loginPending, false);
    assert.equal(afterLogin.safeToClose, false);
    assert.deepEqual(afterLogin.reasons, ['input-observed']);
    await assertInteractive({ inspectWindow: () => monitor.inspect(active) }, undefined, {});
    await assertInteractive({ inspectWindow: () => monitor.inspect(active) });
    assert.match(loginInstructions, /登录.*重新获取用例/);
    assert.doesNotMatch(loginInstructions, /关闭原窗口/);
});

for (const stage of ['classify', 'install']) for (const failure of ['error', 'timeout']) {
    test('an optional child modal survives ' + stage + ' ' + failure, async t => {
        const { frames, active, monitor } = fixture();
        await monitor.begin(active);
        if (stage === 'install') frames[1] = renderer();
        const child = frames[1];
        child.modal.visible = true;
        const original = child.frame.evaluate;
        const reached = Promise.withResolvers();
        const late = Promise.withResolvers();
        child.frame.evaluate = (fn, input) => {
            if (stage === 'classify' ? fn === visibleLoginPrompt : input?.action === 'install') {
                reached.resolve();
                if (failure === 'timeout') return late.promise;
                throw new Error('frame changed');
            }
            return original(fn, input);
        };
        t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
        const inspecting = monitor.inspect(active);
        await reached.promise;
        if (failure === 'timeout') t.mock.timers.tick(1800);
        const evidence = await inspecting;
        late.resolve(true);
        assert.deepEqual(evidence.reasons, ['modal-visible']);
        assert.equal(evidence.safeToClose, false);
        assert.equal(evidence.loginPending, false);
    });
}

test('a fresh guard cannot erase a modal seen earlier in the same inspection', async () => {
    const { frames, active, monitor } = fixture();
    await monitor.begin(active);
    const child = frames[1] = renderer();
    child.modal.visible = true;
    const original = child.frame.evaluate;
    child.frame.evaluate = (fn, input) => {
        if (input?.action === 'install') child.modal.visible = false;
        return original(fn, input);
    };
    assert.equal((await monitor.inspect(active)).safeToClose, false);
    assert.ok(child.events.has('input'));
    assert.equal((await monitor.inspect(active)).safeToClose, true);
});

test('local dialog and unavailable editor are protected; a new clean document is verified currently', async () => {
    const { frames, active, monitor } = fixture();
    await monitor.begin(active);
    frames[0].modal.visible = true;
    const modal = await monitor.inspect(active);
    assert.deepEqual(modal.reasons, ['modal-visible']);
    assert.equal(modal.loginPending, false);
    assert.equal(modal.safeToClose, false);
    frames[0].modal.visible = false;
    const original = frames[0].frame.evaluate;
    frames[0].frame.evaluate = () => { throw new Error('unavailable'); };
    assert.deepEqual((await monitor.inspect(active)).reasons, ['frame-unreadable']);
    frames[0].frame.evaluate = original;
    assert.equal((await monitor.inspect(active)).safeToClose, true);
    // Ordinary reattachment to the same renderer leaves both capabilities intact.
    await monitor.begin(active);
    assert.equal((await monitor.inspect(active)).safeToClose, true);
    frames[0] = renderer();
    const changed = await monitor.inspect(active);
    assert.deepEqual(changed.reasons, []);
    assert.equal(changed.safeToClose, true);
    assert.ok(frames[0].events.has('input'));
    assert.equal((await monitor.inspect(active)).safeToClose, true);
});

test('Creator 3 rechecks native scene edits before cleanup without opening panels or weakening input protection', async () => {
    const { frames, active, monitor } = fixture();
    await monitor.begin(active);
    const calls = [];
    let dirty = false, open = true;
    const query = { public: true, methods: ['default.query-dirty'] };
    const Editor = {
        Package: { getPackages: () => [{ info: { contributions: { messages: { 'query-dirty': query } } } }] },
        Panel: { has: async name => open && name === 'scene' },
        Message: { request(...args) { calls.push(args); return dirty; } },
    };
    active.page.evaluate = (fn, arg) => vm.runInNewContext('(' + fn + ')', { Editor })(arg);
    const inspect = (version = '3.8.8', timeout = 1000) =>
        inspectCreatorWindow(active, version, monitor, Date.now() + timeout);
    assert.equal((await inspect('2.4.12')).safeToClose, true);
    assert.equal((await inspect()).safeToClose, true);
    dirty = true;
    assert.deepEqual((await inspect()).reasons, ['modified']);
    assert.deepEqual(calls, [['scene', 'query-dirty'], ['scene', 'query-dirty']]);
    open = false;
    assert.deepEqual((await inspect()).reasons, []);
    assert.equal((await inspect()).safeToClose, true);
    open = true;
    query.public = false;
    assert.deepEqual((await inspect('3.7.2')).reasons, []);
    assert.equal((await inspect('3.7.2')).safeToClose, true);
    assert.equal(calls.length, 2);
    query.public = true;
    dirty = 'false';
    assert.deepEqual((await inspect()).reasons, []);
    assert.equal((await inspect()).safeToClose, true);
    dirty = new Promise(() => {});
    assert.deepEqual((await inspect('3.8.8', 35)).reasons, []);
    dirty = false;
    frames[0].modal.visible = true;
    frames[1].events.get('input')({ isTrusted: true });
    assert.deepEqual((await inspect()).reasons, ['input-observed', 'modal-visible']);
});

test('only renderer entries in the verified application layout qualify for observation', {
    skip: process.platform !== 'darwin',
}, () => {
    const appPath = '/Applications/Creator.app';
    const check = (version, path) => observedCreatorPage('file://' + appPath + '/Contents/Resources/' + path, { appPath, version });
    for (const version of ['2.4.12', '2.4.14']) {
        for (const path of ['app.asar/editor/index.html', 'static/window.html'])
            assert.ok(check(version, path));
        assert.equal(check(version, 'unrelated/static/window.html'), false);
    }
    for (const version of ['3.8.7', '3.8.8']) {
        for (const name of ['main', 'sub'])
            assert.ok(check(version, 'app.asar/node_modules/@editor/creator/static/windows/' + name + '.html#panel'));
        assert.equal(check(version, 'app.asar/node_modules/@base/electron-worker/static/worker.html'), false);
        assert.equal(check(version, 'app.asar/node_modules/@editor/creator/static/windows/blank.html'), false);
        assert.equal(check(version, 'static/general-worker.html'), false);
        assert.equal(check(version, 'other/static/windows/sub.html'), false);
    }
});

test('window activation alone never blocks reuse, an edit in a child frame does', async () => {
    const { frames, browser, monitor, active } = fixture();
    await monitor.begin(active);
    assert.equal((await monitor.inspect(active)).safeToClose, true);
    assert.ok(!frames[0].events.has('focus'));
    frames[1].events.get('input')({ isTrusted: false });
    assert.equal((await monitor.inspect(active)).safeToClose, true);
    const event = { isTrusted: true, get data() { assert.fail('input content must not be read'); } };
    frames[1].events.get('input')(event);
    assert.deepEqual((await monitor.inspect(active)).reasons, ['input-observed']);
    await monitor.begin(active);
    assert.equal((await monitor.inspect(active)).safeToClose, false);
    await monitor.remove(active);
    for (const { events } of frames) assert.equal(events.size, 0);
});

// Model the renderer's native edit synchronously. Actual Chromium event
// ordering and Creator form persistence are checked separately by QA.
for (const mode of ['text', 'number', 'search', 'extra-input', 'manual-before', 'manual-after', 'lost-result',
    'overlay', 'checkbox-overlay', 'lost-write', 'missing-reply']) {
    const lifecycleCase = ['overlay', 'checkbox-overlay', 'lost-write', 'missing-reply'].includes(mode);
    test((lifecycleCase ? 'R12' : 'R6') + ': control-local input attribution: ' + mode, async t => {
        const { applyObservedCase } = await import('../executor/core/configuration/apply-observed-case.js');
        const { assertInteractive } = await import('../executor/lifecycle.mjs');
        const { frames, browser, monitor, active } = fixture();
        const { frame, context, events } = frames[0];
        const page = browser.contexts()[0].pages()[0];
        page.context = () => browser.contexts()[0];
        const number = mode === 'number', before = number ? 1 : 'old', target = number ? 23 : 'new';
        let saved = before, edits = 0;
        const fire = (type, node) => events.get(type)({ type, isTrusted: true, composedPath: () =>
            node === input ? [node, { matches: selector => selector.includes('.builder-form-page') }] : [node] });
        const { document } = context;
        context.HTMLInputElement = class {};
        const input = Object.assign(new context.HTMLInputElement(), {
            ownerDocument: document, getRootNode: () => document, isConnected: true,
            getBoundingClientRect: () => ({ x: 0, y: 0, width: 20, height: 20 }),
            closest: () => null, matches: () => false, type: number ? 'number' : 'text', value: String(before),
            focus() { document.activeElement = this; }, select() {},
            blur() { fire('change', this); saved = number ? Number(this.value) : this.value; },
        });
        const checkbox = mode === 'checkbox-overlay';
        if (checkbox) Object.assign(input, { type: 'checkbox', checked: true });
        document.elementFromPoint = () => mode.endsWith('overlay') ? {} : input;
        document.execCommand = (command, _, value) => {
            assert.equal(command, 'insertText');
            input.value = value;
            edits++;
            fire('input', input);
            if (mode === 'extra-input') fire('input', {});
            return true;
        };
        const handle = {
            ownerFrame: () => ({ parentFrame: () => null }), boundingBox: () => input.getBoundingClientRect(),
            isVisible: () => true, isEnabled: () => true, scrollIntoViewIfNeeded() {}, waitForElementState() {},
            async evaluate(fn, args) {
                const ok = vm.runInContext('(' + fn.toString() + ')', context)(input, args);
                if (mode === 'lost-result' || mode === 'lost-write') throw new Error('lost');
                if (mode === 'missing-reply') return undefined;
                return ok;
            },
            async dispose() {},
        };
        const control = { filter() { return this; }, count: () => 1, isVisible: () => true, isEnabled: () => true,
            page: () => page, elementHandle: () => handle, inputValue: () => input.value,
            fill: () => assert.fail('unexpected fallback') };
        await monitor.begin(active);
        const check = () => assertInteractive({ inspectWindow: () => monitor.inspect(active) });
        if (lifecycleCase) {
            const { Lifecycle } = await import('../executor/lifecycle.mjs');
            const { observeBuilder } = await import('../executor/core/execution/builder-observation.js');
            const { executionHold } = await import('../executor/core/execution/dispatch-order.js');
            const { executionEvidence } = await import('../executor/recovery.mjs');
            const dir = await mkdtemp(join(tmpdir(), 'input-refusal-'));
            t.after(() => rm(dir, { recursive: true, force: true }));
            const life = new Lifecycle(dir), key = checkbox ? 'md5Cache' : 'name';
            const platform = { platformId: 'web-desktop', categoryId: 'native' };
            const fields = [{ id: key, key, visible: true, editable: true, controlType: input.type }];
            const root = { childFrames: () => [], locator: () => ({ ...control,
                evaluateAll: () => ({ fields }), isChecked: () => input.checked,
                setChecked: () => assert.fail('unobserved fallback') }) };
            let report;
            await life.run('op', async () => {
                report = await observeBuilder({
                    host: { version: '3.8.8', projectPath: dir, os: process.platform, builderUiVersion: '1', builderWebVersion: '1' },
                    view: { root }, guardInteraction: check,
                    selections: [{ platform, steps: [checkbox ? { purpose: 'md5', target: false } : { purpose: 'name', target }] }],
                    builder: { getSupportedPlatforms: () => [platform.platformId],
                        getPlatformBuildSchema: () => ({ common: { properties: { [key]: { type: checkbox ? 'boolean' : 'string' } } },
                            platformOptions: { plugins: [] } }), preferences: { get: () => ({ [key]: checkbox ? true : saved }) } },
                    readCatalog: () => ({ catalog: { categories: [{ id: 'native' }],
                        platforms: [{ id: platform.platformId, categoryId: 'native', title: 'Web' }] } }),
                    createNavigationAdapter: () => ({ root, navigation: () => ({ route: 'form', category: 'native' }),
                        platformId: entry => entry.id, isForm: () => true, bindForm: () => ({ status: 'read', fields }) }),
                    readQueue: () => ({ tasks: [], free: true }),
                    readNative: () => ({ idle: true, count: 0, taskRecords: {}, records: {} }),
                    run: { id: 'test' }, build: { preflight() {}, prepare() { assert.fail('unexpected build'); } },
                    onStage(stage, pendingWrite) { life.stage(stage, { pendingWrite }); },
                });
                const reason = executionHold(report);
                if (reason) life.hold(reason, executionEvidence(report));
            });
            const restarted = new Lifecycle(dir);
            assert.equal(report.buildSubmitted, false);
            if (mode.endsWith('overlay')) {
                assert.equal(report.execution.cases[0].inputRefused, true, JSON.stringify(report.execution));
                assert.equal(report.detachOnly, true);
                assert.equal(report.configurationPending, undefined);
                assert.equal(document.activeElement, undefined);
                assert.equal(edits, 0);
                assert.equal(saved, before);
                assert.deepEqual(life.snapshot(), []);
                assert.deepEqual(restarted.snapshot(), []);
            } else {
                assert.equal(edits, 1);
                assert.equal(report.configurationPending, true);
                assert.deepEqual(restarted.snapshot().map(row => row.stage), ['configuration']);
            }
            return monitor.remove(active);
        }
        if (mode === 'search') { fire('keydown', input); fire('input', { matches: () => false }); }
        if (mode === 'manual-before') fire('input', input);
        const run = () => applyObservedCase({ identity: { adapter: 'creator3' }, authorize: check,
            testCase: { platform: { platformId: 'web' }, requirements: [], operations: [{
                purpose: 'name', binding: { controlId: 'name', key: 'name' }, before, target,
            }] }, template: { name: { type: number ? 'number' : 'string', control: 'text' } },
            ownsForm: async () => true, frame: { locator: () => control },
            waitFor: async read => assert.ok(await read()), api: async () => ({ name: saved }) });
        if (['extra-input', 'manual-before', 'lost-result'].includes(mode)) await assert.rejects(run());
        else assert.equal((await run()).saved.name, target);
        if (mode === 'manual-after') fire('change', input);
        if (['text', 'number', 'search'].includes(mode)) await check();
        else await assert.rejects(check());
        assert.equal(edits, mode === 'manual-before' ? 0 : 1);
        await monitor.remove(active);
    });
}

test('late Builder documents, checkbox attribution and input continuity across CDP connections', {
    skip: !process.env.CREATOR_TEST_BROWSER && 'Set CREATOR_TEST_BROWSER for the isolated headless fixture',
}, async t => {
    const root = await mkdtemp(join(tmpdir(), 'creator-monitor-'));
    let browser;
    const peer = await chromium.launchPersistentContext(root, {
        headless: true, executablePath: process.env.CREATOR_TEST_BROWSER, args: ['--remote-debugging-port=0'],
    });
    t.after(async () => {
        await browser?.close();
        await peer.close();
        await rm(root, { recursive: true, force: true });
    });
    const port = (await readFile(join(root, 'DevToolsActivePort'), 'utf8')).split('\n')[0];
    const endpoint = 'http://127.0.0.1:' + port;
    const { webSocketDebuggerUrl: socket } = await (await fetch(endpoint + '/json/version')).json();
    const connect = () => chromium.connectOverCDP(socket, { noDefaults: true });
    const url = pathToFileURL(join(root, 'editor.html')).href;
    await writeFile(join(root, 'editor.html'), '<input type="checkbox"><input type="checkbox">');
    const main = peer.pages()[0];
    await main.goto(url);
    browser = await connect();
    const matches = href => href === url || href === url + '#panel';
    const monitor = windowObservation(matches, { childFrames: true, entries: () => [url] });
    const current = () => ({ browser, page: browser.contexts()[0].pages().find(page => page.url() === url) });
    const attach = async () => {
        await monitor.begin(current());
        return current().page;
    };
    const verify = async count => {
        // Check readiness on the observing CDP client, not the peer that
        // created the document. Their load notifications are independent.
        const frames = browser.contexts()[0].pages().flatMap(page => page.frames());
        await Promise.all(frames.map(frame => frame.locator('input').first().waitFor({ timeout: 2000 })));
        const result = await monitor.inspect(current());
        assert.equal(frames.length, count);
        assert.deepEqual(result.reasons, []);
    };
    const detach = async () => {
        await browser.close();
    };
    let page = await attach();
    await verify(1);
    const addFrame = () => main.evaluate(() => new Promise(resolve => {
        const child = document.createElement('iframe');
        child.onload = () => resolve();
        child.src = location.href;
        document.body.append(child);
    }));
    await addFrame();
    await verify(2);
    await detach();
    browser = await connect();
    page = await attach();
    const panel = await peer.newPage();
    await panel.goto(url + '#panel');
    await addFrame();
    await verify(4);
    await panel.reload();
    await verify(4);
    const checkbox = page.frameLocator('iframe').first().locator('input').first();
    await main.evaluate(() => {
        const cover = document.body.appendChild(document.createElement('div'));
        cover.style = 'position:fixed;inset:0;background:black;z-index:10';
    });
    assert.equal(await setObservedCheckbox(checkbox, false, true), false);
    assert.equal(await checkbox.isChecked(), false);
    await main.locator('div').evaluate(node => node.remove());
    await checkbox.evaluate(input => {
        window.clicks = 0;
        window.addEventListener('click', () => window.clicks++, true);
    });
    assert.equal(await setObservedCheckbox(checkbox, false, true), true);
    assert.equal(await setObservedCheckbox(checkbox, false, true), false);
    assert.equal(await checkbox.evaluate(() => window.clicks), 1);
    // Creator 2's native checkbox is inside an open DIV shadow root.
    // Its trusted change does not reach the window capture listener.
    await checkbox.evaluate(() => {
        const root = document.body.appendChild(document.createElement('div')).attachShadow({ mode: 'open' });
        root.innerHTML = '<input id="md5" type="checkbox" checked>';
        window.activation = [];
        for (const type of ['click', 'input', 'change'])
            root.addEventListener(type, event => window.activation.push([type, event.isTrusted, event.composed]), true);
        const cover = document.body.appendChild(document.createElement('div'));
        cover.id = 'cover';
        cover.style = 'position:fixed;inset:0;background:black;z-index:10';
    });
    const shadow = page.frameLocator('iframe').first().locator('#md5');
    assert.equal(await setObservedCheckbox(shadow, true, false), false);
    assert.equal(await shadow.isChecked(), true);
    await shadow.evaluate(() => document.querySelector('#cover').remove());
    assert.equal(await setObservedCheckbox(shadow, true, false), true);
    assert.equal(await shadow.isChecked(), false);
    assert.equal(await setObservedCheckbox(shadow, true, false), false);
    assert.deepEqual(await shadow.evaluate(() => window.activation),
        [['click', false, true], ['input', true, true], ['change', true, false]]);
    await verify(4);
    await panel.evaluate(() => {
        const marker = document.body.appendChild(document.createElement('dialog'));
        marker.dataset.dirty = 'true';
        marker.showModal();
    });
    const replaced = await monitor.inspect(current());
    assert.ok(replaced.reasons.includes('modified') && replaced.reasons.includes('modal-visible'));
    await panel.locator('dialog').evaluate(node => node.remove());
    await checkbox.evaluate(input => { input.disabled = true; });
    assert.equal(await setObservedCheckbox(checkbox, true, false), false);
    await checkbox.evaluate(input => { input.disabled = false; });
    await checkbox.evaluate(input => input.addEventListener('click', () => input.nextElementSibling.click()));
    await assert.rejects(setObservedCheckbox(checkbox, true, false), { inputPerformed: true });
    await main.evaluate(() => document.querySelector('iframe').remove());
    assert.ok((await monitor.inspect(current())).reasons.includes('input-observed'));
    await monitor.remove(current());

    const next = windowObservation(matches, { childFrames: true, entries: () => [url] });
    await next.begin(current());
    assert.deepEqual((await next.inspect(current())).reasons, []);
    await browser.close();
    await main.locator('input').first().setChecked(true);
    browser = await connect();
    await next.begin(current());
    assert.ok((await next.inspect(current())).reasons.includes('input-observed'));
    await next.remove(current());
});
