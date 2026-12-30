import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { lstatSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { mock, test } from 'node:test';
import * as playwright from 'playwright-core';
import { cdpArgs, LaunchError } from '../common.mjs';
import * as hostModule from '../host.mjs';

let machine;
mock.module(new URL('../host.mjs', import.meta.url), {
  namedExports: {
    ...hostModule,
    readApp: (file, kind) => machine.readApp(file, kind),
    processes: async () => machine.processTable,
    spawnWithCdp: (executable, args) => machine.spawn(executable, args),
    waitForOwnedCdp: async pid => machine.waitForCdp(pid),
    ownedProcess: async owner => machine.ownedProcess(owner),
    inspectOwnedProcess: async owner => machine.inspectOwnedProcess(owner),
    inspectControllerProcess: async pid => machine.inspectControllerProcess(pid),
    stopOwnedProcess: async owner => machine.stopOwnedProcess(owner),
  },
});
mock.module('playwright-core', {
  namedExports: { ...playwright, chromium: { connectOverCDP: (endpoint, options) => machine.connect(endpoint, options) } },
});
const { startCreator, startDashboard } = await import('../index.mjs');
const { createPlugin } = await import('../../../plugin/index.mjs');
const { CreatorSessions } = await import('../../../executor/session.mjs');

async function fixture(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'creator-cdp-scenario-'));
  const app = (label, name, version) => {
    const appPath = join(root, label, name + '.app');
    return { appPath, resourcesPath: join(appPath, 'fixture-resources'), executable: join(appPath, 'Contents', 'MacOS', name), version };
  };
  const dash = app('dash', 'CocosDashboard', '2.2.2');
  const two = app('2.4.12', 'CocosCreator', '2.4.12');
  const three = app('3.8.7', 'CocosCreator', '3.8.7');
  await Promise.all([dash, two, three].map(install => mkdir(install.appPath, { recursive: true })));
  async function project(major, p = join(root, 'fixture-' + major), declared) {
    await mkdir(join(p, 'assets'), { recursive: true });
    const file = major === 2 ? 'project.json' : 'package.json';
    const meta = major === 2 ? { version: declared || two.version } : { creator: { version: declared || three.version } };
    await writeFile(join(p, file), JSON.stringify(meta));
    return p;
  }
  const project2 = await project(2), project3 = await project(3);

  const events = [], processTable = [], sessions = new Map(), probes = new Map();
  const registeredEditors = new Set([three.appPath]);
  const registeredProjects = new Map([[project3, three.version]]);
  const generated = new Set();
  const browsers = new Map();
  let nextPid = 100, dashboardPid = null, options = '--enable-logging', openInFlight = false;
  const state = { reportWrongProject: false, skipSpawnFor: null, missingGiFor: null, uncertainCreate: false };
  const oldFetch = globalThis.fetch, oldWebSocket = globalThis.WebSocket;

  const readApp = async (input, kind) => {
    const found = [dash, two, three].find(x => input === x.appPath || input === x.executable);
    assert.ok(found, 'Fixture install should exist');
    assert.equal(kind, found === dash ? 'dashboard' : 'creator');
    return found;
  };
  const install = value => [dash, two, three].find(x => x.executable === value);
  const endpoint = pid => 'http://127.0.0.1:' + (31000 + pid);
  const target = p => p === dash ? pathToFileURL(join(p.appPath, 'dashboard-render/static/html/main.html')).href + '#window'
    : pathToFileURL(join(p.appPath, p === two ? 'editor/index.html' : 'static/windows/main.html')).href;

  async function addProcess(p, parent, args, projectPath) {
    const pid = ++nextPid;
    processTable.push({ pid, parent, startedAt: String(pid), command: [p.executable, ...args].join(' ') });
    sessions.set(endpoint(pid), { p, pid, projectPath });
    if (!projectPath) dashboardPid = pid;
    else if (parent) {
      if (p === three && generated.has(projectPath)) {
        await writeFile(join(projectPath, 'package.json'), JSON.stringify({ creator: { version: p.version } }));
      }
      const file = join(projectPath, 'temp', 'startup.json');
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify({ pid }));
    }
    return pid;
  }
  const spawn = async (executable, args) => {
    const p = install(executable);
    events.push(['start', p === dash ? 'Dashboard' : p.version, args]);
    const projectPath = p === dash ? null : args[1];
    return addProcess(p, p === dash ? process.pid : 0, [...args, ...cdpArgs], projectPath);
  };
  const waitForCdp = pid => {
    if (pid === dashboardPid && state.dashboardCdpFailure) {
      state.dashboardCdpFailure();
      throw new LaunchError('cdp-endpoint', 'simulated startup timeout');
    }
    return endpoint(pid);
  };
  const ownedProcess = owner => {
    const current = processTable.find(process => process.pid === owner.pid);
    if (!current) return null;
    if (current.startedAt !== owner.startedAt || current.command !== owner.command)
      throw new LaunchError('creator-identity', '进程身份已变化');
    return current;
  };
  const inspectOwnedProcess = owner => {
    const current = processTable.find(process => process.pid === owner.pid);
    if (!current) return { state: 'exited' };
    if (current.startedAt !== owner.startedAt || current.command !== owner.command) {
      return { state: 'changed', reason: '进程身份已变化', replacement: current };
    }
    return { state: 'alive', process: current };
  };
  const inspectControllerProcess = pid => {
    const current = processTable.find(process => process.pid === pid);
    return current
      ? { state: 'alive', pid, startedAt: current.startedAt }
      : { state: 'exited', pid };
  };
  const stopOwnedProcess = owner => {
    const current = ownedProcess(owner);
    if (!current) return;
    events.push(['stop-owned', current.pid]);
    processTable.splice(processTable.indexOf(current), 1);
  };
  const snapshot = (s, ready = true) => {
    const p = state.reportWrongProject ? project3 : s.projectPath;
    const shared = { Panel: { open() {} } };
    const Editor = s.p === two ? { ...shared, versions: { CocosCreator: s.p.version }, projectInfo: { path: p } }
      : { ...shared, App: { version: s.p.version }, Project: { path: p } };
    const login = { getClientRects: () => [1], querySelectorAll: () => [
      { getClientRects: () => [1], innerText: '请先登录' },
    ] };
    return { Editor, document: { readyState: ready ? 'complete' : 'loading',
      querySelectorAll: () => state.loginRequired ? [login] : [] } };
  };

  let browserSocket;
  class PageSocket extends EventTarget {
    constructor(url) {
      super();
      const id = new URL(url);
      this.base = 'http://' + id.host;
      if (id.pathname.startsWith('/devtools/browser/')) browserSocket = this;
      if (state.expireCdpProbe) {
        state.expireCdpProbe();
        return;
      }
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    send(raw) {
      const command = JSON.parse(raw);
      assert.equal(command.method, 'Runtime.evaluate');
      const current = sessions.get(this.base);
      const attempts = (probes.get(this.base) || 0) + 1;
      probes.set(this.base, attempts);
      const value = vm.runInNewContext(command.params.expression, snapshot(current, attempts > 1 && !state.reloading));
      events.push(['readiness', current.p.version, Boolean(value)]);
      queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({ id: command.id, result: { result: { value } } }),
      })));
    }
    close() {
      events.push(['probe-close', this.base]);
      this.dispatchEvent(new Event('close'));
    }
  }
  globalThis.WebSocket = PageSocket;
  globalThis.fetch = async url => {
    const location = new URL(url);
    if (location.hostname === 'creator-api.cocos.com') {
      const version = location.searchParams.get('creator_version');
      if (state.giLookupFails) throw new Error('catalogue offline');
      const item = {
        name: 'GI 游戏模板', uuid: 'template-' + version, project_uuid: 'project-' + version,
        supported_editor: version, download_url: 'https://download-cn.cocos.com/' + version + '.zip',
      };
      return Response.json({ status: 0, data: version === state.missingGiFor ? [] : [item] });
    }
    const current = sessions.get(location.origin);
    assert.ok(current);
    if (location.pathname === '/json/version')
      return Response.json({ webSocketDebuggerUrl: 'ws://' + location.host + '/devtools/browser/' + current.pid });
    assert.equal(location.pathname, '/json/list');
    return Response.json([{ type: 'page', url: target(current.p),
      webSocketDebuggerUrl: 'ws://' + location.host + '/devtools/page/' + current.pid }]);
  };
  t.after(async () => {
    globalThis.fetch = oldFetch;
    globalThis.WebSocket = oldWebSocket;
    await rm(root, { recursive: true, force: true });
  });

  const records = () => [two, three].filter(p => registeredEditors.has(p.appPath))
    .map(p => ({ file: p.appPath, version: p.version, progress: 'finish', state: 'success' }));
  // Each simulated Dashboard renderer owns its own input witness and receipts.
  const dashboards = new Map();
  async function dashboardEval(fn, argument) {
    if (!dashboards.has(dashboardPid)) dashboards.set(dashboardPid, vm.createContext({
      setTimeout, clearTimeout, addEventListener() {}, document: { querySelectorAll: () => [] },
    }));
    const scope = dashboards.get(dashboardPid);
    const ipc = {
      sendSync: channel => { assert.equal(channel, 'lib-config:getAppVersion'); return dash.version; },
      send(channel, ...args) {
        events.push(['ipc', channel, ...args]);
        return { callback(cb) {
          if (channel === 'lib-editor:query') cb(null, { installed: records() });
          else if (channel === 'lib-editor:add') {
            const selected = [two, three, dash].find(p => args[0] === p.appPath || args[0] === p.executable);
            registeredEditors.add(selected?.appPath || args[0]);
            cb(null);
          }
          else if (channel === 'lib-project:queryAll')
            cb(null, [...registeredProjects].map(([path, version]) => ({ path, version })));
          else if (channel === 'lib-project:add') { registeredProjects.set(args[0], args[1].version); cb(null, []); }
          else if (channel === 'lib-template:queryEditorTemplate') {
            const app = args[0] === two.version ? two : three;
            const name = app === two ? 'hello-world' : 'hello-3d-world';
            cb(null, [{ path: join(app.resourcesPath, 'templates', name) }]);
          }
          else if (channel === 'lib-project:generate') {
            const [, base, name, version] = args;
            const path = join(base, name);
            project(version === two.version ? 2 : 3, path).then(() => {
              registeredProjects.set(path, version);
              cb(null, true);
            }, cb);
          }
          else if (channel === 'lib-project:generateFromProduct') {
            const [type, product, repository, options] = args;
            assert.equal(type, 'complete project');
            assert.equal(repository, 'creator-api');
            assert.equal(product.uuid, 'template-' + options.version);
            assert.equal(options.immediatelyOpen, false);
            if (state.uncertainCreate) return cb(new Error('native reply lost'));
            const p = join(options.path, options.name);
            const is3 = options.version === three.version;
            Promise.resolve().then(() => state.beforeNativeCreation?.()).then(() =>
              project(is3 ? 3 : 2, p, is3 ? '3.5.2' : two.version)).then(() => {
              registeredProjects.set(p, options.version);
              generated.add(p);
              cb(null, { flag: 'success' });
            }, cb);
          }
          else throw Error(channel);
        } };
      },
    };
    const profile = { get: () => options, set: (_, v) => { options = v; }, remove: () => { options = undefined; } };
    const dashboardRender = join(dash.resourcesPath, 'cocos.asar/dashboard-render/dist');
    scope.require = name => ({
      '@base/electron-base-ipc': ipc, '@base/electron-profile': { load: () => profile },
      fs: { realpathSync: p => p, lstatSync, statSync }, path: { basename, dirname, isAbsolute, join, relative, sep },
      [join(dashboardRender, 'vue-component/license/license')]: { default: () => true },
      [join(dashboardRender, 'editor-plugins/config')]: { IProducts: { Creator: 'creator' } },
    })[name];
    scope.Dashboard = { Project: { async open(p, editor) {
      assert.equal(openInFlight, false, 'Dashboard launch requests must be serialized');
      openInFlight = true;
      try {
        const app = editor.version === two.version ? two : three;
        const flag = app === two ? '--path' : '--project';
        assert.equal(editor.file, app.appPath);
        assert.equal(options, ['--enable-logging', ...cdpArgs].join(' '));
        events.push(['dashboard-open', app.version, p]);
        if (state.skipSpawnFor !== p) await addProcess(app, dashboardPid, [flag, p, ...options.split(' ')], p);
        return true;
      } finally { openInFlight = false; }
    } } };
    return structuredClone(await vm.runInContext('(' + fn + ')', scope)(argument));
  }
  const connect = async (transport, config) => {
    const base = browserSocket.base;
    const s = sessions.get(base);
    assert.ok(s);
    assert.equal(config.noDefaults, true);
    if (s.p !== dash) assert.ok(probes.get(base) > 1, 'Playwright must wait for editor identity');
    events.push(['playwright-connect', s.p.version, s.pid]);
    let closed = false;
    const renderer = s.renderer ??= vm.createContext({ ...snapshot(s), window: { addEventListener() {}, removeEventListener() {} },
      crypto, console });
    renderer.Editor = snapshot(s).Editor;
    const quit = () => {
      events.push(['native-quit', s.pid]);
      if (state.onNativeQuit) return state.onNativeQuit(s.pid);
      if (state.nativeQuitPending) return;
      const current = processTable.find(p => p.pid === s.pid);
      if (current) processTable.splice(processTable.indexOf(current), 1);
      if (state.loseQuitReply) throw new Error('Application exited before reply');
    };
    renderer.Editor.App ??= {};
    if (!state.missingQuit) renderer.Editor.App.quit = quit;
    renderer.Editor.Package = { getPackages: () => [{ info: { contributions: { messages: {
      'query-dirty': { public: true, methods: ['default.query-dirty'] },
    } } } }] };
    renderer.Editor.Panel.has = () => true;
    renderer.Editor.Message = { request() { return state.sceneUnavailable ? undefined : state.sceneDirty === true; } };
    renderer.require = () => ({ remote: { app: state.missingQuit ? {} : { quit } } });
    renderer.document.querySelectorAll = selector => state.modalVisible && selector.includes('dialog') ? [{ getClientRects: () => [1] }] : [];
    const page = {
      url: () => target(s.p),
      mainFrame: () => page, frames: () => [page],
      evaluate(fn, argument) {
        if (closed) throw new Error('Session closed');
        if (fn.name === 'creatorIdentity' && state.identityRead) return state.identityRead();
        if (fn.name === 'requestNativeQuit' && state.beforeNativeQuit) state.beforeNativeQuit();
        return s.p === dash ? dashboardEval(fn, argument) : vm.runInContext('(' + fn.toString() + ')', renderer)(argument);
      },
    };
    const context = { pages: () => [page], exposeBinding() {}, addInitScript() {} };
    page.context = () => context;
    const browser = Object.assign(new EventEmitter(), {
      contexts: () => [context],
      isConnected: () => !closed,
      async close() {
        if (state.beforeBrowserClose) await state.beforeBrowserClose(s);
        closed = true;
        transport.close();
        events.push(['disconnect', s.pid]);
        this.emit('disconnected');
      },
    });
    browsers.set(s.pid, browser);
    return browser;
  };

  machine = {
    readApp,
    spawn,
    processTable,
    waitForCdp,
    connect,
    ownedProcess,
    inspectOwnedProcess,
    inspectControllerProcess,
    stopOwnedProcess,
  };
  return { root, dash, two, three, project2, project3, events, processTable, state, browsers, getOptions: () => options };
}

test('QA supplies one Creator executable and receives its project session', async t => {
  const f = await fixture(t);
  let owned;
  const session = await startCreator({ creatorPath: f.two.executable, projectPath: f.project2, onOwned(handle) {
    owned = handle;
    assert.equal(handle.status().state, 'disconnected');
    assert.equal(f.events.some(e => e[0] === 'readiness'), false);
  } });
  assert.equal(owned, session);
  assert.deepEqual(f.events.find(e => e[0] === 'start'), ['start', f.two.version, ['--path', f.project2]]);
  assert.equal(f.events.some(e => e[0] === 'ipc'), false);
  assert.deepEqual(f.events.filter(e => e[0] === 'readiness').map(e => e[2]), [false, true]);
  assert.equal(session.project, f.project2);
  assert.equal(session.version, f.two.version);
  await session.disconnect();
  assert.ok(f.processTable.some(p => p.pid === session.pid));
});

test('a confirmed login before editor readiness preserves the same process for another preparation', async t => {
  const f = await fixture(t);
  f.state.loginRequired = true;
  const sessions = new CreatorSessions();
  const target = { launchMode: 'direct', creatorPath: f.three.appPath, version: f.three.version, projectPath: f.project3 };
  await assert.rejects(sessions.acquire(target, 'read', { targetItemId: 'A', requestId: 'read' }),
    error => error.outcome === 'blocked' && error.preserve && /原窗口完成登录.*重新获取用例/.test(error.message));
  assert.equal(sessions.pending, undefined);
  f.state.loginRequired = false;
  const original = await sessions.acquire(target, 'resume', { targetItemId: 'A', requestId: 'resume' });
  assert.equal(original.pid, f.processTable[0].pid);
  assert.equal(f.events.filter(e => e[0] === 'start').length, 1);
  await sessions.shutdown();
});

test('stopping a stalled identity read releases the executor and preserves the original instance', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const sessions = new CreatorSessions();
  const targets = [
    { launchMode: 'direct', creatorPath: f.three.appPath, version: f.three.version, projectPath: f.project3 },
    { launchMode: 'direct', creatorPath: f.two.appPath, version: f.two.version, projectPath: f.project2 },
  ];
  const prepared = [];
  const plugin = createPlugin({ dataDirectory: join(f.root, 'data'), outputDirectory: join(f.root, 'tasks') }, {
    sessions, prepare: async session => {
      prepared.push(session.pid);
      return { status: 'passed', buildSubmitted: false, tasks: { idle: true, unchanged: true },
        restoration: { status: 'passed' }, identity: { creatorVersion: session.version, projectPath: session.project },
        cases: [{ platform: { categoryId: 'native', platformId: 'web-desktop' }, title: 'Web', editableFields: [], steps: [] }] };
    },
  });
  const take = (index, requestId) => plugin.prepareCases({ chainId: 'build', target: targets[index],
    targetItemId: 'item' + index, requestId }, { chainId: 'build', draftId: 'draft', bindingRev: 1, inputRev: 1 });
  const setup = (actionId, input = {}) => plugin.setupAction({ chainId: 'build', actionId, input });
  const entered = Promise.withResolvers(), reply = Promise.withResolvers();
  f.state.identityRead = () => { entered.resolve(); return reply.promise; };
  const pending = take(0, 'first');
  await entered.promise;
  const [live] = (await setup('queryLifecycle')).lifecycle;
  await setup('stopPreparation', { operationId: live.operationId });
  const stopped = await pending;
  assert.equal(stopped.diagnostics[0].code, 'CREATOR_PREPARATION_STOPPED');
  assert.ok(stopped.instanceRef);
  assert.equal(stopped.dispatchHold, undefined);
  assert.equal(stopped.actualTarget.state, 'disconnected');
  assert.deepEqual(prepared, []);
  reply.resolve({ version: f.three.version, project: f.project3 });
  const again = Promise.withResolvers();
  f.state.identityRead = () => { again.resolve(); return new Promise(() => {}); };
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const retry = take(0, 'retry');
  await again.promise;
  t.mock.timers.tick(120000);
  const timeout = await retry;
  assert.equal(timeout.dispatchHold, undefined);
  assert.equal(timeout.actualTarget.pid, stopped.actualTarget.pid);
  assert.ok(timeout.instanceRef);
  assert.deepEqual((await setup('queryLifecycle')).lifecycle, []);
  t.mock.timers.reset();

  // The same identity is read a second time before allowing interaction on reuse.
  const inspecting = Promise.withResolvers();
  let reads = 0;
  f.state.identityRead = () => {
    if (++reads === 1) return { version: f.three.version, project: f.project3 };
    inspecting.resolve();
    return new Promise(() => {});
  };
  const reuse = take(0, 'reuse');
  await inspecting.promise;
  const [next] = (await setup('queryLifecycle')).lifecycle;
  await setup('stopPreparation', { operationId: next.operationId });
  const interrupted = await reuse;
  assert.equal(interrupted.diagnostics[0].code, 'CREATOR_PREPARATION_STOPPED');
  assert.equal(interrupted.dispatchHold, undefined);
  assert.deepEqual(prepared, []);

  f.state.identityRead = undefined;
  assert.equal((await take(1, 'independent')).status, 'ready');
  assert.equal(prepared.length, 1);
  assert.notEqual(prepared[0], stopped.actualTarget.pid);
  assert.equal((await take(0, 'resume')).status, 'ready');
  assert.equal(prepared[1], stopped.actualTarget.pid);
  assert.equal(f.events.filter(e => e[0] === 'start').length, 2);
  assert.equal(f.events.filter(e => e[0] === 'native-quit' || e[0] === 'stop-owned').length, 0);
});

test('the same workbench reconnects its Dashboard after CDP loss, detach and an operator exit', async t => {
  const f = await fixture(t);
  const sessions = new CreatorSessions();
  const acquire = () => sessions.dashboardFor(f.dash.appPath, 'query');
  const first = await acquire();
  await f.browsers.get(first.pid).close();
  assert.equal(await acquire(), first);
  assert.equal((await first.listCreators())[0].version, f.three.version);
  await sessions.finishDashboard(false);
  assert.equal(await acquire(), first);
  await sessions.finishDashboard(false);
  assert.equal(f.events.filter(e => e[0] === 'start').length, 1);
  assert.equal(f.events.filter(e => e[0] === 'stop-owned').length, 0);
  f.processTable.splice(0, 1);
  const next = await acquire();
  assert.notEqual(next.pid, first.pid);
  assert.equal(f.events.filter(e => e[0] === 'start').length, 2);
  await sessions.shutdown();
  assert.deepEqual(f.events.filter(e => e[0] === 'stop-owned'), []);
});

test('a replacement Dashboard is freshly verified, exclusive and never inherits disposal rights', async t => {
  const f = await fixture(t);
  const sessions = new CreatorSessions();
  const first = await sessions.dashboardFor(f.dash.appPath);
  f.processTable[0] = { ...f.processTable[0], startedAt: 'other' };
  const replacement = await sessions.dashboardFor(f.dash.appPath);
  assert.notEqual(replacement, first);
  assert.equal(replacement.borrowed, true);
  assert.equal(replacement.pid, first.pid);
  await assert.rejects(new CreatorSessions().dashboardFor(f.dash.appPath), /控制锁|其他工作台/);
  await assert.rejects(replacement.close(), /保留原窗口/);
  await sessions.shutdown();
  assert.deepEqual(f.events.filter(e => e[0] === 'stop-owned'), []);
  assert.equal(f.events.filter(e => e[0] === 'start').length, 1);
});

test('CDP reattachment never clears an unknown native creation or replays it', async t => {
  const f = await fixture(t);
  const controller = await startDashboard({ dashboardPath: f.dash.appPath });
  f.state.uncertainCreate = true;
  const input = { creatorPath: f.three.appPath, template: 'gi', projectPath: join(f.root, 'new') };
  await assert.rejects(controller.createProjectFromTemplate(input), { outcome: 'unknown' });
  await controller.disconnect();
  assert.equal(await controller.ensureConnected(), 'reconnected');
  assert.equal((await controller.listCreators())[0].version, f.three.version);
  await assert.rejects(controller.createProjectFromTemplate(input), /工程创建请求状态不明/);
  await assert.rejects(controller.close(), { outcome: 'unknown' });
  assert.equal(f.events.filter(e => e[1] === 'lib-project:generateFromProduct').length, 1);
  await controller.disconnect();
});

test('handoff requires the original editor page even if its process survived', async t => {
  const f = await fixture(t);
  const editor = await startCreator({ creatorPath: f.three.appPath, projectPath: f.project3 });
  editor.page.isClosed = () => true;
  await assert.rejects(editor.handoff(), { outcome: 'unknown', stage: 'creator-identity' });
  assert.equal(editor.status().state, 'disconnected');
  assert.equal(f.browsers.get(editor.pid).isConnected(), false);
  assert.equal(f.events.filter(e => e[0] === 'stop-owned').length, 0);
});

test('the workbench plugin creates once without opening Creator and saves a receipt for first launch', async t => {
  const f = await fixture(t);
  const context = { dataDirectory: join(f.root, 'data'), outputDirectory: join(f.root, 'output') };
  let opened;
  const plugin = createPlugin(context, { prepare: async session => {
    opened = session;
    return { identity: { creatorVersion: session.version }, cases: [], platforms: [], status: 'passed' };
  } });
  t.after(async () => {
    await opened?.close();
    await plugin.shutdown();
  });
  const target = { launchMode: 'dashboard', dashboardPath: f.dash.appPath, creatorPath: f.three.appPath, version: f.three.version };
  const request = {
    requestId: 'create-a', targetItemId: 'creator-a', ...target, template: 'gi', parentDirectory: f.root, projectName: 'QA_GI_387',
  };
  const act = (actionId, input) => plugin.setupAction({ chainId: 'build', actionId, input });
  f.state.missingGiFor = f.three.version;
  assert.equal((await act('listProjectTemplates', target)).items[1].values.status, 'unavailable');
  f.state.giLookupFails = true;
  assert.equal((await act('listProjectTemplates', target)).items[1].values.status, 'unknown');
  f.state.giLookupFails = false;
  f.state.missingGiFor = null;
  assert.equal((await act('listProjectTemplates', target)).items[1].values.status, 'available');

  const nativeStarted = Promise.withResolvers(), releaseCreation = Promise.withResolvers();
  f.state.beforeNativeCreation = () => {
    nativeStarted.resolve();
    return releaseCreation.promise;
  };
  const creating = act('createProject', request);
  await nativeStarted.promise;
  try {
    const pending = await act('getProjectCreationStatus', { requestId: request.requestId });
    assert.equal(pending.items[0].values.status, 'creating');
    assert.deepEqual(await act('createProject', request), pending);
  } finally { releaseCreation.resolve(); }
  const response = await creating;
  const created = response.items[0].values;
  const projectPath = join(f.root, 'QA_GI_387');
  assert.deepEqual(created, { requestId: 'create-a', targetItemId: 'creator-a', status: 'created',
    expectedProjectPath: projectPath, projectPath, version: '3.8.7', creationReceiptId: 'create-a' });
  assert.equal(JSON.parse(await readFile(join(projectPath, 'package.json'), 'utf8')).creator.version, '3.5.2');
  assert.equal(f.events.filter(e => e[0] === 'dashboard-open').length, 0);
  assert.deepEqual(await act('createProject', request), response);
  const [conflict] = (await act('createProject', { ...request, projectName: 'Other' })).items;
  assert.equal(conflict.values.reasonCode, 'request_conflict');
  const reopened = createPlugin(context);
  assert.deepEqual(await reopened.setupAction({ chainId: 'build', actionId: 'getProjectCreationStatus',
    input: { requestId: request.requestId } }), response);
  const collision = (await act('createProject', { ...request, requestId: 'collision' })).items[0].values;
  assert.equal(collision.reasonCode, 'destination_exists');
  assert.equal(Object.hasOwn(collision, 'projectPath'), false);
  const mismatch = await plugin.prepareCases({ chainId: 'build',
    target: { ...target, projectPath: f.project3, creationReceiptId: created.creationReceiptId } });
  assert.match(mismatch.diagnostics[0].reason, /建项回执/);
  assert.equal(f.events.filter(e => e[0] === 'dashboard-open').length, 0);

  await plugin.prepareCases({ chainId: 'build', target: { ...target, projectPath, creationReceiptId: created.creationReceiptId } });
  assert.equal(opened.project, projectPath);
  assert.equal(opened.version, target.version);
  assert.equal(f.events.filter(e => e[0] === 'dashboard-open').length, 1);
  assert.equal(f.events.filter(e => e[1] === 'lib-project:generateFromProduct').length, 1);
});

test('an uncertain native creation is recoverable by request ID without another dispatch', async t => {
  const f = await fixture(t);
  const context = { dataDirectory: join(f.root, 'data'), outputDirectory: join(f.root, 'output') };
  const plugin = createPlugin(context);
  t.after(() => plugin.shutdown());
  const request = { requestId: 'lost-reply', template: 'gi', parentDirectory: f.root, projectName: 'QA_GI',
    dashboardPath: f.dash.appPath, creatorPath: f.three.appPath, version: f.three.version };
  f.state.uncertainCreate = true;
  const first = await plugin.setupAction({ chainId: 'build', actionId: 'createProject', input: request });
  assert.equal(first.items[0].values.status, 'unknown');
  assert.equal(Object.hasOwn(first.items[0].values, 'projectPath'), false);
  assert.deepEqual(await plugin.setupAction({ chainId: 'build', actionId: 'createProject', input: request }), first);
  const reopened = createPlugin(context);
  assert.deepEqual(await reopened.setupAction({ chainId: 'build', actionId: 'getProjectCreationStatus',
    input: { requestId: request.requestId } }), first);
  assert.equal(f.events.filter(e => e[1] === 'lib-project:generateFromProduct').length, 1);
  assert.equal(f.events.filter(e => e[0] === 'dashboard-open').length, 0);
});

test('QA lists registrations, adds a path, and gets two independent Dashboard sessions', async t => {
  const f = await fixture(t);
  const dash = await startDashboard({ dashboardPath: f.dash.appPath });
  assert.deepEqual((await dash.listCreators()).map(r => r.version), [f.three.version]);
  await dash.addCreator(f.two.appPath);
  assert.deepEqual((await dash.listCreators()).map(r => r.version), [f.two.version, f.three.version]);
  const [a, b] = await Promise.all([
    dash.openCreator({ creatorPath: f.two.appPath, projectPath: f.project2 }),
    dash.openCreator({ creatorPath: f.three.appPath, projectPath: f.project3 }),
  ]);
  assert.deepEqual(f.events.filter(e => e[0] === 'dashboard-open').map(e => e[1]), [f.two.version, f.three.version]);
  assert.notEqual(a.pid, b.pid);
  assert.notEqual(a.endpoint, b.endpoint);
  assert.deepEqual([a.project,b.project], [f.project2,f.project3]);
  assert.equal(f.getOptions(), '--enable-logging');
  await a.disconnect();
  assert.equal(await b.page.evaluate(() => Editor.Project.path), f.project3);
  assert.ok(f.processTable.some(p => p.pid === a.pid));
  await b.disconnect();
  await dash.disconnect();
});

test('Dashboard uses the resource directories supplied by the selected installs', async t => {
  const f = await fixture(t);
  const template = join(f.two.resourcesPath, 'templates', 'hello-world');
  await mkdir(join(template, 'assets'), { recursive: true });
  await writeFile(join(template, 'project.json'), JSON.stringify({ version: f.two.version }));
  const dashboard = await startDashboard({ dashboardPath: f.dash.appPath });
  await dashboard.addCreator(f.two.appPath);
  const projectPath = join(f.root, 'QA_Hello');
  const session = await dashboard.openCreatorFromTemplate({ creatorPath: f.two.appPath, projectPath });
  assert.equal(session.status().projectPath, projectPath);
  assert.equal(session.template, template);
  assert.ok(f.events.some(([type, action, source]) => type === 'ipc' && action === 'lib-project:generate' && source === template));
  await session.close();
  await dashboard.close();
});

test('a known rejection before Creator launch leaves the next Dashboard selection runnable', async t => {
  const f = await fixture(t);
  const dash = await startDashboard({ dashboardPath: f.dash.appPath });
  await assert.rejects(dash.openCreator({ creatorPath: f.two.appPath, projectPath: f.project2 }), /未登记/);
  const next = await dash.openCreator({ creatorPath: f.three.appPath, projectPath: f.project3 });
  assert.equal(next.version, f.three.version);
  assert.deepEqual(f.events.filter(e => e[0] === 'dashboard-open').map(e => e[1]), [f.three.version]);
  await next.disconnect();
  await dash.disconnect();
});

test('does not attach Playwright when the ready renderer reports another project', async t => {
  const f = await fixture(t);
  f.state.reportWrongProject = true;
  let owned;
  await assert.rejects(startCreator({ creatorPath: f.two.appPath, projectPath: f.project2 }), error => {
    owned = error.session;
    return error.stage === 'creator-identity' && error.outcome === 'blocked';
  });
  assert.equal(f.events.some(e => e[0] === 'playwright-connect'), false);
  assert.equal((await owned.close()).state, 'closed');
  assert.ok(!f.processTable.some(p => p.pid === owned.pid));
});

test('creates GI at the confirmed path, reopens it, and hands off the next version', async t => {
  const f = await fixture(t);
  const dashboard = await startDashboard({ dashboardPath: f.dash.appPath });
  await dashboard.addCreator(f.two.appPath);
  const projectPath = join(f.root, 'QA_GI_387');
  const states = [];
  const target = {
    taskId: 'test-task', versionItemId: 'first-version', version: f.three.version,
    creatorPath: f.three.appPath, projectPath, onStatus: event => states.push(event),
  };
  const prepared = await dashboard.openCreatorFromTemplate({ ...target, template: 'gi' });
  assert.equal(prepared.project, projectPath);
  assert.equal(prepared.template, 'template-3.8.7');
  await assert.rejects(dashboard.openCreatorFromTemplate({ ...target, template: 'gi' }), /工程目标路径已存在/);
  assert.equal((await prepared.disconnect()).processState, 'running');
  assert.equal(await prepared.connect(), prepared);
  assert.equal((await prepared.close()).state, 'closed');

  const execution = await dashboard.openCreator(target);
  assert.notEqual(execution.pid, prepared.pid);
  assert.equal(execution.project, projectPath);
  assert.equal((await execution.close()).state, 'closed');
  assert.ok(states.every(event => event.versionItemId === target.versionItemId && event.projectPath === projectPath));
  assert.ok(states.some(event => event.state === 'connected' && event.actualVersion === target.version));
  assert.equal(f.events.filter(e => e[1] === 'lib-project:generateFromProduct').length, 1);

  await writeFile(join(f.project3, 'package.json'), JSON.stringify({ creator: { version: '3.5.2' } }));
  await assert.rejects(dashboard.openCreator({ creatorPath: f.three.appPath, projectPath: f.project3 }),
    error => error.stage === 'project' && /工程声明版本/.test(error.message));

  const nextPath = join(f.root, 'QA_GI_2412');
  const next = await dashboard.openCreatorFromTemplate({
    template: 'gi', creatorPath: f.two.appPath, projectPath: nextPath,
  });
  assert.equal(next.project, nextPath);
  assert.equal((await next.handoff()).state, 'handed-off');
  assert.ok(f.processTable.some(p => p.pid === next.pid));
  await assert.rejects(next.close(), /已交给 QA/);
  await dashboard.disconnect();
});

test('reports an unexpected disconnect and never closes a reused PID', async t => {
  const f = await fixture(t);
  const session = await startCreator({ creatorPath: f.two.appPath, projectPath: f.project2 });
  await f.browsers.get(session.pid).close();
  assert.equal(session.status().state, 'disconnected');
  assert.equal(session.status().processState, 'unknown');
  assert.equal(await session.connect(), session);
  const index = f.processTable.findIndex(p => p.pid === session.pid);
  f.processTable[index] = { ...f.processTable[index], startedAt: 'reused-pid' };
  await assert.rejects(session.close(), /身份已变化/);
  assert.equal(session.status().state, 'disconnected');
  assert.equal(f.events.filter(e => e[0] === 'stop-owned').length, 0);
});

test('missing GI allows the next item; unconfirmed generation pauses later dispatch', async t => {
  const f = await fixture(t);
  const dashboard = await startDashboard({ dashboardPath: f.dash.appPath });
  const request = { creatorPath: f.three.appPath, projectPath: join(f.root, 'QA_GI'), template: 'gi' };
  f.state.missingGiFor = f.three.version;
  const [missing, next] = await Promise.allSettled([
    dashboard.openCreatorFromTemplate(request),
    dashboard.openCreator({ creatorPath: f.three.appPath, projectPath: f.project3 }),
  ]);
  assert.equal(missing.status, 'rejected');
  assert.equal(missing.reason.outcome, 'blocked');
  assert.match(missing.reason.message, /没有可用的 GI 模板/);
  assert.equal(next.status, 'fulfilled');
  await next.value.close();

  f.state.missingGiFor = null;
  f.state.uncertainCreate = true;
  const [unknown, skipped] = await Promise.allSettled([
    dashboard.openCreatorFromTemplate(request),
    dashboard.openCreator({ creatorPath: f.three.appPath, projectPath: f.project3 }),
  ]);
  assert.equal(unknown.status, 'rejected');
  assert.equal(unknown.reason.outcome, 'unknown');
  assert.equal(skipped.status, 'rejected');
  assert.match(skipped.reason.message, /上一条工程创建请求状态不明/);
  assert.equal(f.events.filter(e => e[0] === 'dashboard-open').length, 1);
  await dashboard.disconnect();
});

test('a launch acknowledgement without a provable child blocks subsequent requests', async t => {
  const f = await fixture(t);
  const dash = await startDashboard({ dashboardPath: f.dash.appPath });
  f.state.skipSpawnFor = f.project3;
  await assert.rejects(dash.openCreator({ creatorPath: f.three.appPath, projectPath: f.project3, timeoutMs: 350 }), e => e.stage === 'startup');
  await assert.rejects(dash.openCreator({ creatorPath: f.three.appPath, projectPath: f.project3 }), /上一条启动请求状态不明/);
  await assert.rejects(dash.close(), /上一条启动请求状态不明/);
  assert.ok(f.processTable.some(p => p.pid === dash.pid));
  assert.equal(f.events.filter(e => e[0] === 'dashboard-open').length, 1);
  await dash.disconnect();
});

test('closing an owned Dashboard after Creator exits allows the next command to launch cleanly', async t => {
  const f = await fixture(t);
  const dashboard = await startDashboard({ dashboardPath: f.dash.appPath });
  const session = await dashboard.openCreator({ creatorPath: f.three.appPath, projectPath: f.project3 });
  await session.close();
  assert.deepEqual(await dashboard.close(), { pid: dashboard.pid, state: 'closed' });
  const next = await startDashboard({ dashboardPath: f.dash.appPath });
  assert.notEqual(next.pid, dashboard.pid);
  await next.close();
});

test('a Dashboard startup failure leaves the process for a fresh connection without duplicate launch', async t => {
  const f = await fixture(t);
  f.state.dashboardCdpFailure = () => {};
  await assert.rejects(startDashboard({ dashboardPath: f.dash.appPath }), error => {
    assert.equal(error.stage, 'cdp-endpoint');
    assert.equal(error.processState, 'unknown');
    assert.equal(error.outcome, 'blocked');
    assert.deepEqual(f.events.filter(e => e[0] === 'stop-owned'), []);
    return true;
  });
  assert.equal(f.processTable.length, 1);
  f.state.dashboardCdpFailure = undefined;
  const dashboard = await startDashboard({ dashboardPath: f.dash.appPath });
  assert.equal(dashboard.version, '2.2.2');
  assert.equal(dashboard.borrowed, true);
  assert.equal(dashboard.pid, f.processTable[0].pid);
  assert.equal(f.events.filter(event => event[0] === 'start').length, 1);
  await dashboard.retire();
});

test('Dashboard startup reports an uncertain result when the process identity changes', async t => {
  const f = await fixture(t);
  f.state.dashboardCdpFailure = () => {
    f.processTable[0] = { ...f.processTable[0], startedAt: 'reused' };
  };
  await assert.rejects(startDashboard({ dashboardPath: f.dash.appPath }), error => {
    assert.equal(error.pid, f.processTable[0].pid);
    assert.equal(error.processState, 'unknown');
    assert.equal(error.stage, 'cdp-endpoint');
    assert.equal(error.outcome, 'blocked');
    assert.equal(f.processTable[0].startedAt, 'reused');
    return true;
  });
  assert.equal(f.events.filter(e => e[0] === 'stop-owned').length, 0);
});

test('editor probe expires at socket creation without an unhandled rejection', async t => {
  const f = await fixture(t);
  const now = Date.now;
  let offset = 0;
  t.mock.method(Date, 'now', () => now() + offset);
  f.state.expireCdpProbe = () => { offset = 60000; };
  let owned;
  await assert.rejects(startCreator({
    creatorPath: f.two.appPath, projectPath: f.project2, timeoutMs: 80,
  }), error => {
    owned = error.session;
    return error.stage === 'editor-ready' && error.outcome === 'blocked';
  });
  offset = 0;
  await new Promise(setImmediate);
  assert.equal(f.events.filter(e => e[0] === 'probe-close').length, 1);
  assert.equal((await owned.close()).state, 'closed');
});

test('close includes the transport deadline and does not stop the process later on its own', async t => {
  const f = await fixture(t);
  const session = await startCreator({ creatorPath: f.two.appPath, projectPath: f.project2 });
  const transport = Promise.withResolvers();
  let disconnects = 0;
  f.state.beforeBrowserClose = () => {
    disconnects++;
    return transport.promise;
  };
  const isUnknownDetach = error => error.stage === 'session-detach' && error.outcome === 'unknown';
  await assert.rejects(session.close({ timeoutMs: 30 }), isUnknownDetach);
  assert.equal(session.status().state, 'connected');
  await assert.rejects(session.handoff({ timeoutMs: 30 }), isUnknownDetach);
  assert.equal(disconnects, 1);
  assert.ok(f.processTable.some(p => p.pid === session.pid));

  transport.resolve();
  await new Promise(setImmediate);
  assert.equal(f.events.filter(e => e[0] === 'stop-owned').length, 0);
  assert.equal((await session.close()).state, 'closed');
  assert.equal(disconnects, 1);
});


test('safe close reconnects the original Creator and confirms native exit without terminating it', async t => {
  const f = await fixture(t);
  for (const [install, project] of [[f.two, f.project2], [f.three, f.project3]]) {
    const session = await startCreator({ creatorPath: install.appPath, projectPath: project });
    assert.equal(await session.checkProcess(), 'running');
    await session.disconnect();
    f.state.loseQuitReply = install === f.three;
    assert.equal((await session.close({ requireSafe: true })).state, 'closed');
    assert.equal(await session.checkProcess(), 'closed');
    assert.equal(f.events.filter(event => event[0] === 'native-quit' && event[1] === session.pid).length, 1);
  }
  assert.deepEqual(f.events.filter(event => event[0] === 'stop-owned'), []);
});

test('native quit waits for disappearance when ps loses the command during exit', async t => {
  const f = await fixture(t);
  const session = await startCreator({ creatorPath: f.three.appPath, projectPath: f.project3 });
  f.state.onNativeQuit = pid => {
    const row = f.processTable.findIndex(p => p.pid === pid);
    f.processTable[row] = { ...f.processTable[row], command: '(CocosCreator)' };
    setTimeout(() => f.processTable.splice(row, 1), 30);
  };
  assert.equal((await session.close({ requireSafe: true })).state, 'closed');
  assert.equal(f.processTable.length, 0);
  assert.equal(f.events.filter(e => e[0] === 'native-quit').length, 1);
  assert.equal(f.events.some(e => e[0] === 'stop-owned'), false);
});

test('native quit does not confirm a reused PID', async t => {
  const f = await fixture(t);
  const session = await startCreator({ creatorPath: f.two.appPath, projectPath: f.project2 });
  f.state.onNativeQuit = () => {
    f.processTable[0] = { ...f.processTable[0], startedAt: 'replacement' };
  };
  await assert.rejects(session.close({ requireSafe: true }), { closeIssued: true, outcome: 'unknown' });
  assert.equal(session.status().processState, 'unknown');
  assert.equal(session.status().state, 'disconnected');
  assert.equal(f.events.some(e => e[0] === 'stop-owned'), false);
});

test('close receipt distinguishes observation, last-turn refusal, delivery and actual exit', async t => {
  const f = await fixture(t);
  const session = await startCreator({ creatorPath: f.three.appPath, projectPath: f.project3 });
  f.state.sceneDirty = true;
  await assert.rejects(session.close({ requireSafe: true }), { closeIssued: false, outcome: 'blocked' });
  assert.deepEqual(session.status().closeReport, {
    phase: 'window', windowControl: 'executor', request: 'not-sent', exit: 'unconfirmed', reasons: ['modified'],
  });
  assert.match(session.status().reason, /未保存.*未发出/);
  f.state.sceneDirty = false;
  f.state.beforeNativeQuit = () => { f.state.modalVisible = true; };
  await assert.rejects(session.close({ requireSafe: true }), { closeIssued: false });
  assert.equal(session.status().closeReport.phase, 'dispatch');
  assert.deepEqual(session.status().closeReport.reasons, ['modal-visible']);
  assert.equal(f.events.some(e => e[0] === 'native-quit'), false);
  f.state.modalVisible = false;
  f.state.beforeNativeQuit = undefined;
  f.state.nativeQuitPending = true;
  await assert.rejects(session.close({ requireSafe: true, timeoutMs: 500 }), { closeIssued: true, outcome: 'unknown' });
  assert.equal(session.status().closeReport.request, 'sent');
  assert.equal(session.status().closeReport.exit, 'unconfirmed');
  await assert.rejects(session.close({ requireSafe: true }), { closeIssued: true });
  assert.equal(session.status().closeReport.phase, 'pending');
  assert.equal(f.events.filter(e => e[0] === 'native-quit').length, 1);
});

test('close receipt reflects spontaneous exit during identity verification without claiming a retained window', async t => {
  const f = await fixture(t);
  const session = await startCreator({ creatorPath: f.three.appPath, projectPath: f.project3 });
  const owned = machine.ownedProcess;
  machine.ownedProcess = owner => {
    const current = owned(owner);
    f.processTable.splice(f.processTable.indexOf(current), 1);
    machine.ownedProcess = owned;
    return current;
  };
  await assert.rejects(session.close({ requireSafe: true }), { closeIssued: false, outcome: 'blocked' });
  assert.equal(session.status().closeReport.exit, 'closed');
  assert.match(session.status().reason, /未发出关闭请求.*已退出/);
  assert.doesNotMatch(session.status().reason, /保留窗口/);
  assert.equal(f.events.some(e => e[0] === 'native-quit'), false);
});

test('close receipt recognizes login while reconnecting and leaves the original process alone', async t => {
  const f = await fixture(t);
  const session = await startCreator({ creatorPath: f.three.appPath, projectPath: f.project3 });
  await session.disconnect();
  f.state.reloading = true;
  f.state.loginRequired = true;
  await assert.rejects(session.close({ requireSafe: true, timeoutMs: 1500 }), { closeIssued: false });
  assert.deepEqual(session.status().closeReport.reasons, ['login']);
  assert.equal(session.status().closeReport.request, 'not-sent');
  assert.equal(await session.checkProcess(), 'running');
  assert.equal(f.events.some(e => e[0] === 'native-quit'), false);
});

test('close receipt separates missing API, lost reply and confirmed process exit', async t => {
  const f = await fixture(t);
  f.state.missingQuit = true;
  const session = await startCreator({ creatorPath: f.two.appPath, projectPath: f.project2 });
  await assert.rejects(session.close({ requireSafe: true }), { closeIssued: false });
  assert.deepEqual(session.status().closeReport.reasons, ['api-unavailable']);
  await session.disconnect();
  f.state.missingQuit = false;
  f.state.loseQuitReply = true;
  const result = await session.close({ requireSafe: true });
  assert.deepEqual(result.closeReport, { phase: 'exit', request: 'unknown', exit: 'closed', reasons: [] });
  assert.equal(result.state, 'closed');
  assert.equal(f.events.filter(e => e[0] === 'native-quit').length, 1);
});

test('close receipt does not expose page errors or resend an uncertain request', async t => {
  const f = await fixture(t);
  const session = await startCreator({ creatorPath: f.three.appPath, projectPath: f.project3 });
  f.state.onNativeQuit = () => { throw new Error('private page contents'); };
  await assert.rejects(session.close({ requireSafe: true, timeoutMs: 500 }), { closeIssued: true, outcome: 'unknown' });
  assert.equal(session.status().closeReport.request, 'unknown');
  assert.match(session.status().reason, /是否发出未确认/);
  assert.doesNotMatch(JSON.stringify(session.status()), /private page contents/);
  await assert.rejects(session.close({ requireSafe: true }), { closeIssued: true });
  assert.equal(f.events.filter(e => e[0] === 'native-quit').length, 1);
});

test('safe close preserves dirty scene, login and a last-moment refusal', async t => {
  const f = await fixture(t);
  const session = await startCreator({ creatorPath: f.three.appPath, projectPath: f.project3 });
  for (const reason of ['sceneDirty', 'modalVisible', 'beforeNativeQuit']) {
    f.state[reason] = reason === 'beforeNativeQuit' ? () => { f.state.modalVisible = true; } : true;
    await assert.rejects(session.close({ requireSafe: true }), { closeIssued: false });
    assert.equal(await session.checkProcess(), 'running');
    delete f.state[reason];
  }
  f.state.modalVisible = false;
  // This failure preserves the connected session and never falls back to SIGTERM.
  f.state.nativeQuitPending = true;
  f.state.sceneUnavailable = true;
  await assert.rejects(session.close({ requireSafe: true, timeoutMs: 500 }), { closeIssued: true, outcome: 'unknown' });
  assert.equal(await session.checkProcess(), 'running');
  await assert.rejects(session.close({ requireSafe: true }), { closeIssued: true, outcome: 'unknown' });
  assert.equal(f.events.filter(event => event[0] === 'native-quit').length, 1);
  assert.deepEqual(f.events.filter(event => event[0] === 'stop-owned'), []);
});

test('safe close with an unavailable native quit API does not terminate the process', async t => {
  const f = await fixture(t);
  f.state.missingQuit = true;
  const session = await startCreator({ creatorPath: f.three.appPath, projectPath: f.project3 });
  await assert.rejects(session.close({ requireSafe: true }), { closeIssued: false });
  assert.equal(await session.checkProcess(), 'running');
  assert.deepEqual(f.events.filter(event => ['native-quit', 'stop-owned'].includes(event[0])), []);
});

test('unbind releases the detached Creator without reconnecting or closing it', async t => {
  const f = await fixture(t);
  const session = await startCreator({ creatorPath: f.two.appPath, projectPath: f.project2 });
  await session.disconnect();
  const count = f.events.length;
  assert.equal((await session.unbind()).state, 'unbound');
  assert.equal(session.status().state, 'unbound');
  assert.equal(await session.checkProcess(), 'running');
  await assert.rejects(session.connect(), /已解除/);
  assert.equal(f.events.length, count);
  await assert.rejects(startCreator({ creatorPath: f.two.appPath, projectPath: f.project2 }), /已有运行实例/);
  assert.equal(f.events.filter(e => e[0] === 'start').length, 1);
  const index = f.processTable.findIndex(p => p.pid === session.pid);
  f.processTable[index] = { ...f.processTable[index], startedAt: 'reused-pid' };
  await assert.rejects(session.checkProcess(), /身份已变化/);
});
