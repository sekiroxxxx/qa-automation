import { realpath } from 'node:fs/promises';
import { relative, posix, win32 } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import { LaunchError, checkStop, deadline, ownWebSocket, remaining, waitFor, withDeadline } from './common.mjs';
import { projectIdentity } from './project.mjs';
import { confirmedExitText, windowObservation, windowReasonText } from './window-observation.mjs';
import { loginInstructions, visibleLoginPrompt } from './observed-controls.mjs';

export function pagePath(url, appPath, windows = process.platform === 'win32') {
  try {
    const paths = windows ? win32 : posix;
    const file = fileURLToPath(url, { windows });
    const entry = paths.relative(appPath, file);
    if (!entry || entry === '..' || entry.startsWith('..' + paths.sep) || paths.isAbsolute(entry)) return '';
    return file.split(paths.sep).join('/');
  } catch { return ''; }
}

function creatorPage(url, app, windows = process.platform === 'win32') {
  const file = pagePath(url, app.appPath, windows);
  return app.version.startsWith('2.')
    ? file.endsWith('/editor/index.html')
    : file.endsWith('/static/windows/main.html');
}

function panelPath(app, windows) {
  const paths = windows ? win32 : posix;
  const resources = app.resourcesPath ?? paths.join(app.appPath, windows ? 'resources' : 'Contents/Resources');
  return paths.join(resources, 'static', 'window.html');
}

// Only the editor and detached Builder renderer paths are eligible.
export function observedCreatorPage(url, app, windows = process.platform === 'win32') {
  const file = pagePath(url, app.appPath, windows);
  if (!file) return false;
  if (creatorPage(url, app, windows)) return true;
  if (app.version.startsWith('2.')) {
    const paths = windows ? win32 : posix;
    return paths.relative(panelPath(app, windows), file) === '';
  }
  if (windows) return file.endsWith('/static/windows/sub.html');
  return file === posix.join(app.appPath, 'Contents/Resources/app.asar/node_modules/@editor/creator/static/windows/sub.html');
}

function creatorIdentity() {
  const E = globalThis.Editor;
  if (!E || document.readyState !== 'complete' || typeof E.Panel?.open !== 'function') return null;
  let version, project;
  for (const read of [() => E.App?.version, () => E.versions?.CocosCreator, () => E.remote?.versions?.CocosCreator]) {
    try { version = read(); if (version) break; } catch {}
  }
  for (const read of [() => E.Project?.path, () => E.projectInfo?.path]) {
    try { project = read(); if (project) break; } catch {}
  }
  return typeof version === 'string' && typeof project === 'string' ? { version, project } : null;
}

// Creator 3 hosts the scene in a separate webview, outside page.frames().
// Only query a live panel advertising the public read. Never open a scene.
async function readSceneDirty(until) {
  const { Package, Panel, Message } = globalThis.Editor;
  const scenes = Package.getPackages({ name: 'scene', enable: true });
  if (scenes.length !== 1 || scenes[0].invalid) return;
  const query = scenes[0].info?.contributions?.messages?.['query-dirty'];
  if (query?.public !== true || query.methods?.length !== 1 || query.methods[0] !== 'default.query-dirty') return;
  if (await Panel.has('scene') !== true || Date.now() >= until) return;
  return Message.request('scene', 'query-dirty');
}

export async function inspectCreatorWindow(active, version, observation, until) {
  let dirty = false;
  if (version.startsWith('3.')) {
    const limit = Math.min(until, deadline(1800));
    try {
      dirty = await withDeadline(() => active.page.evaluate(readSceneDirty, limit), limit, 'scene-observation');
    } catch { dirty = undefined; }
  }
  // Inspect the local targets after IPC to include any input during the query.
  const evidence = await observation.inspect(active);
  if (dirty === true) return { ...evidence, humanEditing: true, safeToClose: false,
    reasons: [...new Set([...evidence.reasons, 'modified'])] };
  return evidence;
}

async function verifyIdentity(identity, app, project) {
  if (identity.version !== app.version || relative(project, await realpath(identity.project)) !== '')
    throw new LaunchError('creator-identity', '实际 Creator 版本或工程与所选目标不一致');
}

async function readRenderer(url, expression, until, signal) {
  let socket;
  try {
    return await withDeadline(() => {
      socket = new WebSocket(url);
      return new Promise((resolve, reject) => {
        socket.addEventListener('error', () => reject(new Error('页面 CDP 不可用')), { once: true });
        socket.addEventListener('close', () => reject(new Error('页面 CDP 已关闭')), { once: true });
        socket.addEventListener('message', event => {
          try {
            const data = JSON.parse(event.data);
            if (data.id === 1) resolve(data.result?.result?.value || null);
          } catch { resolve(null); }
        });
        socket.addEventListener('open', () => {
          try {
            socket.send(JSON.stringify({
              id: 1, method: 'Runtime.evaluate',
              params: { expression, returnByValue: true },
            }));
          } catch (error) { reject(error); }
        }, { once: true });
      });
    }, Math.min(until, Date.now() + 1800), 'editor-ready', signal);
  } catch (error) {
    if (error.outcome === 'stopped') throw error;
    return null;
  } finally { socket?.close(); }
}

async function waitForEditor(endpoint, app, project, until, signal) {
  return waitFor(async () => {
    const pages = await fetch(endpoint + '/json/list', {
      redirect: 'error', signal: AbortSignal.timeout(Math.min(900, remaining(until, 'editor-ready'))),
    }).then(response => response.ok ? response.json() : []).catch(() => []);
    const targets = Array.isArray(pages) ? pages.filter(t => t.type === 'page' && creatorPage(t.url, app)) : [];
    if (targets.length > 1) throw new LaunchError('editor-ready', '编辑器页面目标不唯一');
    const url = targets[0]?.webSocketDebuggerUrl;
    if (!ownWebSocket(url, endpoint)) return false;
    const identity = await readRenderer(url,
      '(' + creatorIdentity.toString() + ')() || (document.querySelectorAll && (' + visibleLoginPrompt.toString() + ')())',
      until, signal);
    if (identity === true) throw new LaunchError('editor-ready', loginInstructions);
    if (!identity) return false;
    await verifyIdentity(identity, app, project);
    return true;
  }, until, 'editor-ready', signal);
}

export function pages(browser) {
  return browser.contexts().flatMap(context => context.pages());
}

// Playwright auto-answers JavaScript dialogs before connectOverCDP returns
// and when closing contexts. Leave these events with the native application
// for the entire connection, including newly attached pages.
function browserTransport(socket) {
  const transport = {
    send(message) {
      if (message.method === 'Page.handleJavaScriptDialog')
        throw new LaunchError('playwright', '工作台不能代为处理应用对话框');
      socket.send(JSON.stringify(message));
    },
    close() { socket.close(); },
  };
  socket.addEventListener('message', event => {
    let message;
    try { message = JSON.parse(event.data); }
    catch { socket.close(); return; }
    if (message.method !== 'Page.javascriptDialogOpening') transport.onmessage?.(message);
  });
  socket.addEventListener('close', () => transport.onclose?.(), { once: true });
  return transport;
}

export async function connectBrowser(endpoint, until, signal) {
  let socket;
  try {
    const timeout = AbortSignal.timeout(remaining(until, 'cdp-endpoint'));
    const version = await fetch(endpoint + '/json/version', {
      redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const url = version.ok && (await version.json()).webSocketDebuggerUrl;
    if (!ownWebSocket(url, endpoint)) throw new LaunchError('cdp-endpoint', '无法核对应用调试连接');
    await withDeadline(() => new Promise((resolve, reject) => {
      socket = new WebSocket(url);
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', () => reject(new Error('应用调试连接失败')), { once: true });
      socket.addEventListener('close', () => reject(new Error('应用调试连接已断开')), { once: true });
    }), until, 'playwright', signal);
    return await withDeadline(() => chromium.connectOverCDP(browserTransport(socket),
      { noDefaults: true, timeout: remaining(until, 'playwright') }), until, 'playwright', signal);
  } catch (error) {
    socket?.close();
    checkStop(signal, 'playwright');
    throw error instanceof LaunchError ? error : new LaunchError('playwright', error.message);
  }
}

async function connectCreator(host, owner, app, project, until, signal) {
  const endpoint = await host.waitForOwnedCdp(owner.pid, until, signal);
  await waitForEditor(endpoint, app, project, until, signal);
  if (!await withDeadline(() => host.ownedProcess(owner), until, 'creator-identity', signal))
    throw new LaunchError('creator-identity', '接入前原 Creator 进程已退出');
  return { endpoint, browser: await connectBrowser(endpoint, until, signal) };
}

export function reportStatus(observer, status) {
  // An observer cannot interrupt a native operation or invalidate ownership.
  try { Promise.resolve(observer?.(Object.freeze({ ...status }))).catch(() => {}); } catch {}
}

// Both APIs request a normal application quit. The renderer checks its own
// marker again in the turn that dispatches the request, including new input.
// A native save/quit confirmation is left entirely to Creator and the QA user.
function requestNativeQuit({ key, major, until }) {
  const marker = window[Symbol.for(key)]?.read();
  if (Date.now() >= until) return 'expired';
  if (!marker?.tracked || !marker.ready) return 'document-loading';
  if (marker.inputObserved) return 'input-observed';
  if (marker.modified) return 'modified';
  if (marker.modalVisible) return 'modal-visible';
  if (major === '3' && typeof Editor.App?.quit === 'function') {
    Editor.App.quit();
    return true;
  }
  if (major === '2') {
    let app;
    try { app = require('electron').remote?.app; } catch { return 'api-unavailable'; }
    if (typeof app?.quit === 'function') {
      app.quit();
      return true;
    }
  }
  return 'api-unavailable';
}

const refusalCodes = new Set(['expired', 'document-loading', 'input-observed', 'modified', 'modal-visible', 'api-unavailable']);
const closeStages = {
  identity: '原进程和工程身份核验', window: '工具接入后的窗口核验',
  dispatch: '原生关闭请求', exit: '原进程退出核验', pending: '上次关闭核对',
};

function closeMessage({ phase, request, exit, reasons }) {
  if (exit === 'closed') return closeStages[phase] + '期间，' + confirmedExitText(request);
  const why = reasons.length ? windowReasonText(reasons) : '未通过';
  const result = request === 'not-sent' ? '未发出关闭请求，保留窗口'
    : (request === 'sent' ? '已发出关闭请求' : '关闭请求是否发出未确认') + '，请核对原进程是否退出，勿重复关闭';
  return closeStages[phase] + '，' + why + '。' + result;
}

export function creatorSession(host, owner, app, project, target, observer, template, directoryIdentity) {
  let connection, detaching, terminal, identity;
  // Both an acknowledged request and a lost reply forbid a second quit.
  let quitPending;
  let processState = 'running';
  let detail = {};
  let queue = Promise.resolve();
  let connectionGeneration = 0;
  const major = app.version.split('.')[0];
  const observation = windowObservation(url => observedCreatorPage(url, app), {
    childFrames: major === '2',
    entries: page => [page.url().split(/[?#]/)[0], major === '2'
      ? pathToFileURL(panelPath(app, process.platform === 'win32')).href
      : new URL('sub.html', page.url()).href],
  });
  const connected = () => connection?.verified && connection.browser.isConnected?.() !== false && !connection.page?.isClosed?.();
  const state = () => terminal ?? (connected() ? 'connected' : 'disconnected');
  const snapshot = () => ({
    ...target, projectPath: project, pid: owner.pid, actualVersion: identity?.version,
    state: state(), processState, connectionGeneration, ...detail,
  });
  function publish(fields = {}, progress) {
    detail = fields;
    const status = snapshot();
    reportStatus(observer, progress ? { ...status, state: progress } : status);
    return status;
  }
  function exclusive(action) {
    const result = queue.then(action);
    queue = result.catch(() => {});
    return result;
  }
  async function refreshProcess(until, stage) {
    processState = 'unknown';
    try {
      processState = await withDeadline(() => host.ownedProcess(owner), until, stage) ? 'running' : 'closed';
      if (processState === 'closed' && connection) connection.verified = false;
      return processState;
    } catch (error) {
      if (error.stage === 'creator-identity' && connection) connection.verified = false;
      throw error;
    }
  }
  function detachUntil(until) {
    if (!connection && !detaching) return;
    return withDeadline(() => {
      if (detaching) return detaching;
      const previous = connection;
      if (!previous) return;
      detaching = Promise.resolve().then(() => previous.browser.close()).then(() => {
        if (connection === previous) connection = undefined;
      }).catch(error => {
        if (connection === previous && previous.browser.isConnected?.() === false) connection = undefined;
        throw error;
      }).finally(() => { detaching = undefined; });
      return detaching;
    }, until, 'session-detach');
  }
  function assertCanControl() {
    if (terminal === 'handed-off') throw new LaunchError('session', '会话已交给 QA');
    if (terminal === 'closed') throw new LaunchError('session', 'Creator 已退出，请重新启动该工程');
    if (terminal) throw new LaunchError('session', '会话已解除，请重新接入');
  }
  function failure(error, outcome = 'unknown') {
    publish({ stage: error.stage || 'session', reason: error.message, outcome,
      ...(error.closeReport && { closeReport: error.closeReport }) });
    return Object.assign(error, { session, outcome });
  }
  async function verifyPage(active, until, signal) {
    if (directoryIdentity && await projectIdentity(project) !== directoryIdentity)
      throw new LaunchError('creator-identity', '原工程目录已被替换');
    if (!active || active !== connection || active.browser.isConnected?.() === false)
      throw new LaunchError('playwright', 'Creator 连接已断开');
    const candidates = pages(active.browser).filter(p => !p.isClosed?.() && creatorPage(p.url(), app));
    if (candidates.length !== 1 || candidates[0] !== active.page)
      throw new LaunchError('creator-identity', '未找到唯一的目标编辑器页面');
    const actual = await withDeadline(() => active.page.evaluate(creatorIdentity), until, 'creator-identity', signal);
    if (!actual) throw new LaunchError('creator-identity', '会话未读到版本与工程');
    await verifyIdentity(actual, app, project);
    if (active !== connection || active.browser.isConnected?.() === false || active.page.isClosed?.())
      throw new LaunchError('playwright', '核对期间 Creator 连接已断开');
    return actual;
  }
  async function attach(until, signal) {
    if (await refreshProcess(until, 'startup') !== 'running') {
      terminal = 'closed';
      throw new LaunchError('startup', '本轮 Creator 进程已退出');
    }
    if (detaching) await detachUntil(until);
    if (!connected()) {
      await detachUntil(until);
      const active = await connectCreator(host, owner, app, project, until, signal);
      connection = active;
      connectionGeneration++;
      active.browser.on?.('disconnected', () => {
        if (connection !== active) return;
        connection = undefined;
        if (terminal === 'closed' || detaching) return;
        processState = 'unknown';
        publish({ reason: 'Playwright 连接已断开' });
      });
      const candidates = pages(active.browser).filter(p => creatorPage(p.url(), app));
      if (candidates.length !== 1) throw new LaunchError('creator-identity', 'Playwright 未找到唯一的目标编辑器页面');
      active.page = candidates[0];
      active.page.on?.('close', () => {
        if (connection !== active) return;
        active.verified = false;
        if (terminal === 'closed' || detaching) return;
        processState = 'unknown';
        publish({ reason: 'Creator 编辑器页面已关闭' });
      });
    }
    const active = connection;
    identity = await verifyPage(active, until, signal);
    if (await refreshProcess(until, 'creator-identity') !== 'running') {
      terminal = 'closed';
      throw new LaunchError('creator-identity', '原 Creator 进程已退出');
    }
    await observation.begin(active);
    if (active !== connection || active.browser.isConnected?.() === false || active.page.isClosed?.())
      throw new LaunchError('playwright', '接入时 Creator 页面已失效');
    active.verified = true;
    return active;
  }
  async function inspect(active, until, signal) {
    if (!connected() || !active || await refreshProcess(until, 'session-inspect') !== 'running')
      throw new LaunchError('session-inspect', '原编辑器现场已失效');
    await verifyPage(active, until, signal);
    const evidence = await inspectCreatorWindow(active, app.version, observation, until);
    await verifyPage(active, until, signal);
    return evidence;
  }
  async function confirmExit(until, request) {
    if (processState !== 'closed') {
      processState = 'unknown';
      await waitFor(() => withDeadline(async () =>
        !host.originalProcess(owner, await host.processes()), until, 'session-close'), until, 'session-close');
    }
    terminal = 'closed';
    // The process is gone. No later detach failure can turn this into an
    // unconfirmed quit or trigger a second shutdown request.
    try { await detachUntil(until); } catch {}
    processState = 'closed';
    return publish(request ? { closeReport: { phase: 'exit', request, exit: 'closed', reasons: [] } } : {});
  }
  const session = {
    pid: owner.pid, project, template, startedAt: owner.startedAt, directoryIdentity,
    get version() { return identity?.version; },
    get endpoint() { return state() === 'connected' ? connection.endpoint : undefined; },
    get browser() { return state() === 'connected' ? connection.browser : undefined; },
    get page() { return state() === 'connected' ? connection.page : undefined; },
    loginPending(detail) {
      assertCanControl();
      return session.page.evaluate(visibleLoginPrompt, detail);
    },
    status: snapshot,
    connect({ timeoutMs, until = deadline(timeoutMs), signal } = {}) {
      return exclusive(async () => {
        assertCanControl();
        publish({}, 'connecting');
        try {
          await attach(until, signal);
          publish();
          return session;
        } catch (error) {
          if (connection) connection.verified = false;
          // The read may have consumed its whole deadline. Detaching never
          // reuses that deadline or the cancelled signal.
          try { await detachUntil(deadline(1800)); } catch (closeError) { throw failure(closeError); }
          const result = error instanceof LaunchError ? error : new LaunchError('playwright', error.message);
          if (result.stage === 'creator-identity' && result.code === 'LAUNCH_TIMEOUT' && processState === 'running')
            result.beforeObservation = true;
          throw failure(result, processState === 'unknown' ? 'unknown' : result.outcome ?? 'blocked');
        }
      });
    },
    checkProcess({ timeoutMs = 8000 } = {}) {
      return exclusive(async () => {
        const result = await refreshProcess(deadline(timeoutMs), 'creator-identity');
        if (result === 'closed' && !terminal) {
          terminal = 'closed';
          publish();
        }
        return result;
      });
    },
    inspectWindow({ timeoutMs = 8000, signal } = {}) {
      return exclusive(async () => {
        assertCanControl();
        return inspect(connection, deadline(timeoutMs), signal);
      });
    },
    disconnect({ timeoutMs = 10000, endObservation = false } = {}) {
      return exclusive(async () => {
        if (terminal) return snapshot();
        const until = deadline(timeoutMs);
        try {
          if (endObservation && connection?.page) await observation.remove(connection);
          await detachUntil(until);
          if (await refreshProcess(until, 'session-detach') === 'closed') terminal = 'closed';
          return publish();
        } catch (error) { throw failure(error); }
      });
    },
    unbind({ timeoutMs = 10000 } = {}) {
      return exclusive(async () => {
        if (terminal) return snapshot();
        const until = deadline(timeoutMs);
        try {
          if (connection?.page) await observation.remove(connection);
          await detachUntil(until);
          terminal = 'unbound';
          return publish();
        } catch (error) { throw failure(error); }
      });
    },
    close({ timeoutMs = process.platform === 'win32' ? 20000 : 10000, requireSafe = false } = {}) {
      return exclusive(async () => {
        if (terminal === 'closed') return snapshot();
        assertCanControl();
        const until = deadline(timeoutMs);
        let closeIssued = false;
        let phase = 'identity', reasons = [];
        let windowControl = 'unverified';
        try {
          if (await refreshProcess(until, 'session-close') === 'closed')
            return await confirmExit(until, requireSafe ? quitPending || 'not-sent' : undefined);
          if (!requireSafe) {
            // Independent CLI and connection queues retain their explicit
            // process-disposition contract.
            publish({}, 'closing');
            await detachUntil(until);
            closeIssued = true;
            await host.stopOwnedProcess(owner, until);
            processState = 'closed';
            return await confirmExit(until);
          }
          if (quitPending) {
            phase = 'pending';
            closeIssued = true;
            throw new LaunchError('session-close', '原关闭请求尚未确认，保留窗口');
          }
          const active = await attach(until);
          phase = 'window';
          const evidence = await inspect(active, until);
          const changed = active !== connection || !connected();
          if (!changed && evidence.automationOwned === true) windowControl = 'executor';
          if (!evidence.safeToClose || changed) {
            reasons = [...evidence.reasons];
            if (evidence.loginPending) reasons.push('login');
            if (changed) reasons.push('connection-changed');
            throw new LaunchError('session-close', '关闭前窗口检查未通过');
          }
          phase = 'identity';
          if (await refreshProcess(until, 'session-close') === 'closed') return await confirmExit(until, 'not-sent');
          phase = 'dispatch';
          publish({}, 'closing');
          remaining(until, 'session-close');
          closeIssued = true;
          quitPending = 'unknown';
          let accepted;
          try {
            accepted = await withDeadline(() => active.page.evaluate(requestNativeQuit,
              { key: observation.key, major, until }), until, 'session-close');
          } catch (error) {
            // A normal quit can destroy the requesting page before its reply.
            // Only the disappearance of the original PID confirms exit.
            if (Date.now() >= until) throw error;
          }
          if (refusalCodes.has(accepted)) {
            closeIssued = false;
            quitPending = undefined;
            reasons = [accepted];
            throw new LaunchError('session-close', '原生关闭请求未发出，保留窗口');
          }
          if (accepted === true) quitPending = 'sent';
          phase = 'exit';
          active.verified = false;
          return await confirmExit(until, quitPending);
        } catch (error) {
          if (requireSafe) {
            if (error.code === 'LAUNCH_TIMEOUT') reasons.push('expired');
            else if (error.message === loginInstructions) reasons.push('login');
            else if (error.stage === 'creator-identity') reasons.push('identity-unverified');
            else if (error.stage === 'playwright') reasons.push('connection-changed');
            const closeReport = { phase, windowControl, request: quitPending || 'not-sent',
              exit: processState === 'closed' ? 'closed' : 'unconfirmed', reasons };
            error = Object.assign(new LaunchError(error.stage || 'session-close', closeMessage(closeReport)),
              { closeReport, code: error.code });
          }
          throw failure(Object.assign(error, { closeIssued }), closeIssued || !requireSafe ? 'unknown' : 'blocked');
        }
      });
    },
    handoff({ timeoutMs = 10000 } = {}) {
      return exclusive(async () => {
        if (terminal === 'handed-off') return snapshot();
        assertCanControl();
        const until = deadline(timeoutMs);
        try {
          if (detaching) await detachUntil(until);
          const active = connection?.page ? connection : await attach(until);
          if (await refreshProcess(until, 'session-handoff') !== 'running') {
            terminal = 'closed';
            throw new LaunchError('session', 'Creator 已退出，无法交给 QA');
          }
          await verifyPage(active, until);
          await observation.remove(active);
          await verifyPage(active, until);
          await detachUntil(until);
          if (await refreshProcess(until, 'session-handoff') === 'closed') {
            terminal = 'closed';
            publish();
            throw new LaunchError('session', 'Creator 已退出，无法交给 QA');
          }
          terminal = 'handed-off';
          return publish();
        } catch (error) {
          try { await detachUntil(until); } catch (detachError) { throw failure(detachError); }
          throw failure(error);
        }
      });
    },
  };
  return session;
}
