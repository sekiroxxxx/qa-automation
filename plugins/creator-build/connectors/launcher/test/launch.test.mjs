import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import * as nodePath from 'node:path';
import { test } from 'node:test';
import { dashboardRequest } from '../dashboard.mjs';
import { cdpArgs, deadline, findCdpEndpoint } from '../common.mjs';
import { observedCreatorPage, pagePath } from '../creator-session.mjs';
import {
  canonicalAppPath as canonicalWindowsAppPath,
  hasProjectArgument as hasWindowsProjectArgument,
  isExecutable as isWindowsExecutable,
  originalProcess as originalWindowsProcess,
  readApp as readWindowsApp,
  samePath as sameWindowsPath,
  waitForOwnedCdp as waitForOwnedWindowsCdp,
} from '../windows.mjs';
import { ownedProcess, processes, stopOwnedProcess, waitForOwnedCdp } from '../macos.mjs';

const appPath = '/test-install/3.8.7/CocosCreator.app';
const project = '/test-project';
const editor = { file: appPath, version: '3.8.7', progress: 'finish', state: 'success' };

function withDashboard(t, { editors = [editor], registered = true, open, pathModule = nodePath } = {}) {
  const trace = [];
  let launchOptions = '--enable-logging';
  const profile = {
    get: () => launchOptions,
    set: (_, value) => { launchOptions = value; },
    remove: () => { launchOptions = undefined; },
  };
  const ipc = {
    send(channel, ...args) {
      trace.push([channel, ...args]);
      return { callback(fn) {
        if (channel === 'lib-editor:query') fn(null, { creator: editors });
        else if (channel === 'lib-editor:add') { editors.push({ ...editor, file: args[0] }); fn(null, undefined); }
        else if (channel === 'lib-project:queryAll')
          fn(null, registered ? [{ path: '/test-project', version: '3.8.7' }] : []);
        else if (channel === 'lib-project:add') { registered = true; fn(null, []); }
        else throw new Error('Unexpected IPC ' + channel);
      } };
    },
  };
  const previousRequire = globalThis.require;
  const previousDashboard = globalThis.Dashboard;
  globalThis.require = name => ({
    '@base/electron-base-ipc': ipc, '@base/electron-profile': { load: () => profile },
    'fs': { realpathSync: x => x }, 'path': pathModule,
  })[name];
  globalThis.Dashboard = { Project: { open: (...args) => open?.(launchOptions, ...args) } };
  t.after(() => {
    if (previousRequire === undefined) delete globalThis.require;
    else globalThis.require = previousRequire;
    if (previousDashboard === undefined) delete globalThis.Dashboard;
    else globalThis.Dashboard = previousDashboard;
  });
  return { trace, getLaunchOptions: () => launchOptions };
}

test('Dashboard selects the exact install without repeating an existing registration', async t => {
  const d = withDashboard(t);
  const selected = await dashboardRequest({ action: 'register', appPath, version: '3.8.7' });
  assert.deepEqual(selected, { appPath, version: '3.8.7', ready: true });
  assert.deepEqual(d.trace, [['lib-editor:query']]);
});

test('registers a missing install and confirms it by reading the Dashboard list again', async t => {
  const d = withDashboard(t, { editors: [] });
  assert.deepEqual(await dashboardRequest({ action: 'register', appPath, version: '3.8.7' }), {
    appPath, version: '3.8.7', ready: true,
  });
  assert.deepEqual(d.trace, [['lib-editor:query'], ['lib-editor:add', appPath, true], ['lib-editor:query']]);
});

test('Dashboard rejects registering a different install for the same version', async t => {
  const d = withDashboard(t, { editors: [{ ...editor, file: '/other/CocosCreator.app' }] });
  await assert.rejects(dashboardRequest({ action: 'register', appPath, version: '3.8.7' }), /另一份安装/);
  assert.deepEqual(d.trace, [['lib-editor:query']]);
});

test('opening a missing project registers it, scopes the flags, then restores launch options', async t => {
  const d = withDashboard(t, { registered: false, open(options, openedProject, selected) {
    assert.equal(options, ['--enable-logging', ...cdpArgs].join(' '));
    assert.equal(openedProject, project);
    assert.deepEqual(selected, editor);
    return true;
  } });
  const result = await dashboardRequest({ action: 'open', appPath, version: '3.8.7', project, portArgs: cdpArgs });
  assert.equal(result.accepted, true);
  assert.deepEqual(d.trace.filter(x => x[0] === 'lib-project:add'), [
    ['lib-project:add', project, { version: '3.8.7', slient: true }],
  ]);
  assert.equal(d.getLaunchOptions(), '--enable-logging');
});

test('Dashboard restores launch options when opening throws', async t => {
  const d = withDashboard(t, { open() { throw new Error('open failed'); } });
  await assert.rejects(dashboardRequest({ action: 'open', appPath, version: '3.8.7', project, portArgs: cdpArgs }), /open failed/);
  assert.equal(d.getLaunchOptions(), '--enable-logging');
  assert.equal(d.trace.some(x => x[0] === 'lib-project:add'), false);
});

test('file target paths are inside the selected installation on macOS and Windows', () => {
  const mac = '/Applications/Cocos Creator.app';
  assert.equal(pagePath('file:///Applications/Cocos%20Creator.app/Contents/editor/index.html', mac, false),
    mac + '/Contents/editor/index.html');
  assert.equal(pagePath('file:///Applications/Cocos%20Creator.app-backup/Contents/editor/index.html', mac, false), '');
  const windows = 'C:\\Program Files\\Cocos Creator';
  assert.equal(pagePath('file:///c:/Program%20Files/cocos%20creator/resources/editor/index.html#main', windows, true),
    'c:/Program Files/cocos creator/resources/editor/index.html');
  assert.equal(pagePath('file:///C:/Program%20Files/Cocos%20Creator%20Backup/resources/editor/index.html', windows, true), '');
  assert.equal(pagePath('file:///D:/Program%20Files/Cocos%20Creator/resources/editor/index.html', windows, true), '');
  assert.equal(pagePath('https://example.test/editor/index.html', windows, true), '');
});

test('CDP discovery requires a matching WebSocket and rejects ambiguous listeners', async t => {
  const first = 'http://127.0.0.1:31001';
  const second = 'http://127.0.0.1:31002';
  let secondIsCdp = false;
  t.mock.method(globalThis, 'fetch', async resource => {
    const host = new URL(resource).host;
    return { ok: true, json: async () => ({
      'Protocol-Version': '1.3',
      webSocketDebuggerUrl: 'ws://' + (secondIsCdp ? host : new URL(first).host) + '/devtools/browser/test',
    }) };
  });
  assert.equal(await findCdpEndpoint([first, second]), first);
  secondIsCdp = true;
  await assert.rejects(findCdpEndpoint([first, second]), { stage: 'cdp-endpoint' });
});

test('finds a dynamic loopback endpoint by owner PID and protocol response', { skip: process.platform !== 'darwin' }, async t => {
  const code = [
    "const http = require('node:http');",
    "const server = http.createServer((req,res) => {",
    "  if (req.url !== '/json/version') { res.writeHead(404).end(); return; }",
    "  res.end(JSON.stringify({'Protocol-Version':'1.3',",
    "    webSocketDebuggerUrl:'ws://127.0.0.1:'+server.address().port+'/devtools/browser/test'}));",
    "});",
    "server.listen(0,'127.0.0.1',()=>console.log(server.address().port));",
  ].join('\n');
  const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const [data] = await once(child.stdout, 'data');
  const port = Number(data.toString().trim());
  assert.equal(await waitForOwnedCdp(child.pid, deadline(5500)), 'http://127.0.0.1:' + port);
});

test('verifies process identity before requesting exit', { skip: process.platform !== 'darwin' }, async t => {
  const child = spawn(process.execPath, ['-e', "console.log('ready'); setInterval(() => {}, 1000)"], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  await once(child.stdout, 'data');
  const owner = (await processes()).find(process => process.pid === child.pid);
  assert.ok(owner?.startedAt);
  await assert.rejects(stopOwnedProcess({ ...owner, startedAt: 'different identity' }, deadline(4000)), /身份已变化/);
  assert.ok(await ownedProcess(owner));
  await stopOwnedProcess(owner, deadline(4000));
  assert.equal(await ownedProcess(owner), null);
});

test('Windows executable and project argument matching handles spaces, Chinese and case differences', () => {
  const executable = 'C:\\Program Files\\Cocos Creator\\CocosCreator.exe';
  const project = 'D:\\qa-automation\\Windows QA 路径\\3.8.1';
  const process = {
    executablePath: executable.toUpperCase(),
    command: '"C:\\Program Files\\Cocos Creator\\CocosCreator.exe" --project "D:\\qa-automation\\Windows QA 路径\\3.8.1"',
  };
  assert.equal(isWindowsExecutable(process, executable), true);
  assert.equal(hasWindowsProjectArgument(process, '--project', project), true);
  assert.equal(hasWindowsProjectArgument(process, '--project', 'D:\\qa-automation\\Windows QA 路径\\3.8.10'), false);
  assert.equal(hasWindowsProjectArgument(process, '--path', project), false);
  assert.equal(sameWindowsPath(canonicalWindowsAppPath(executable), 'c:/program files/cocos creator/'), true);
});

const windowsCreatorExe = process.env.QA_AUTOMATION_WINDOWS_CREATOR_EXE || process.env.PINK_TEST_WINDOWS_CREATOR_EXE;
const windowsDashboardExe = process.env.QA_AUTOMATION_WINDOWS_DASHBOARD_EXE || process.env.PINK_TEST_WINDOWS_DASHBOARD_EXE;

test('Windows installation metadata is read from executable VersionInfo when paths are supplied', {
  skip: process.platform !== 'win32' || !windowsCreatorExe,
}, async () => {
  const app = await readWindowsApp(windowsCreatorExe, 'creator');
  assert.match(app.version, /^[23]\.\d+\.\d+/);
  assert.equal(nodePath.basename(app.executable).toLowerCase(), 'cocoscreator.exe');
  assert.equal(nodePath.basename(app.resourcesPath).toLowerCase(), 'resources');
});

test('Windows Dashboard metadata is read from executable VersionInfo when a path is supplied', {
  skip: process.platform !== 'win32' || !windowsDashboardExe,
}, async () => {
  const app = await readWindowsApp(windowsDashboardExe, 'dashboard');
  assert.equal(app.version, '2.2.2');
  assert.equal(nodePath.basename(app.executable).toLowerCase(), 'cocosdashboard.exe');
});

test('Dashboard matches a Windows Creator registered by executable path', async t => {
  const appPath = 'C:\\Program Files\\Cocos Creator 3.8.8';
  const executable = appPath + '\\CocosCreator.exe';
  const d = withDashboard(t, {
    editors: [{ ...editor, file: executable, version: '3.8.8' }],
    pathModule: nodePath.win32,
  });
  assert.deepEqual(await dashboardRequest({
    action: 'register', appPath, executable, version: '3.8.8',
  }), { appPath, version: '3.8.8', ready: true });
  assert.deepEqual(d.trace, [['lib-editor:query']]);
});

test('Windows finds a dynamic loopback endpoint by owner PID and protocol response', {
  skip: process.platform !== 'win32',
}, async t => {
  const code = [
    "const http = require('node:http');",
    "const server = http.createServer((req,res) => {",
    "  if (req.url !== '/json/version') { res.writeHead(404).end(); return; }",
    "  res.end(JSON.stringify({'Protocol-Version':'1.3',",
    "    webSocketDebuggerUrl:'ws://127.0.0.1:'+server.address().port+'/devtools/browser/test'}));",
    "});",
    "server.listen(0,'127.0.0.1',()=>console.log(server.address().port));",
  ].join('\n');
  const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const [data] = await once(child.stdout, 'data');
  const port = Number(data.toString().trim());
  assert.equal(await waitForOwnedWindowsCdp(child.pid, deadline(5500)), 'http://127.0.0.1:' + port);
});


test('Windows 2.x observation only includes the Builder panel in the selected installation', () => {
  const app = { appPath: 'C:\\Editor', resourcesPath: 'C:\\Editor\\resources', version: '2.4.14' };
  const accepts = path => observedCreatorPage('file:///c:/editor/' + path, app, true);
  assert.ok(accepts('resources/static/window.html#builder'));
  assert.equal(accepts('resources/other/static/window.html'), false);
  assert.equal(accepts('../other/resources/static/window.html'), false);
});

test('Windows ownership keeps a replacement PID distinct from a confirmed exit', () => {
  const owner = { pid: 9, startedAt: 'first', executablePath: 'C:/Editor/CocosCreator.exe', command: 'creator' };
  assert.equal(originalWindowsProcess(owner, [owner]), owner);
  assert.equal(originalWindowsProcess(owner, []), null);
  assert.throws(() => originalWindowsProcess(owner, [{ ...owner, startedAt: 'later' }]), /身份已变化/);
});
