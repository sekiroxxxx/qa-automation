import { randomUUID } from 'node:crypto';
import { deadline, withDeadline } from './common.mjs';
import { controlOwners, observeDocument, visibleLoginPrompt } from './observed-controls.mjs';

// Only fixed observations can go into a close receipt. An input event alone
// identifies neither the operator nor a change to project data.
export const windowReasons = new Map([
  ['frame-changed', '核验期间页面发生变化'], ['frame-unreadable', '部分页面无法读取'],
  ['observation-missing', '部分页面缺少连续观测'], ['document-loading', '页面仍在加载'],
  ['modified', '检测到未保存的修改标记'], ['input-observed', '检测到输入事件，无法确认由谁触发'],
  ['modal-visible', '请检查窗口遮挡或对话框'], ['editing', '存在编辑迹象'],
  ['login', '登录待处理'], ['unverified', '缺少安全关闭依据'],
]);

const closeReasons = new Map([...windowReasons,
  ['expired', '等待超时'], ['api-unavailable', '原生退出接口不可用'],
  ['connection-changed', '请核对原窗口和连接'], ['identity-unverified', '无法确认原进程或工程身份'],
]);

export function windowReasonText(reasons) {
  const codes = reasons.filter(code => closeReasons.has(code));
  return codes.filter(code => code !== 'editing' || !codes.some(c => c === 'input-observed' || c === 'modified'))
    .map(code => closeReasons.get(code)).join('，') || windowReasons.get('unverified');
}

export function confirmedExitText(request) {
  if (request === 'sent') return '已发出关闭请求，原进程已退出';
  if (request === 'not-sent') return '未发出关闭请求，原进程已退出';
  return '关闭请求回执不明，原进程已退出';
}

// Observe the main editor and the possible local Builder window. An Editor 2
// Builder can place its form in a child frame of that window.
export function windowObservation(isEditorWindow, { childFrames = false, entries = () => [] } = {}) {
  const key = '__creator_' + randomUUID().replaceAll('-', '');
  const hooks = new WeakMap();
  let humanEditing = false;
  let started = false;
  // Binding notifications and passive reads can arrive in either order.
  // Never forget an edit when a frame goes away or a connection is replaced.
  let builderEdits = 0, buildActions = 0;
  const revisions = new Map();
  function observeInput(documentId, revision, actions = 0) {
    humanEditing = true;
    if (typeof documentId !== 'string' || !Number.isSafeInteger(revision) || !Number.isSafeInteger(actions)) return;
    const previous = revisions.get(documentId) ?? { revision: 0, actions: 0 };
    if (revision <= previous.revision && actions <= previous.actions) return;
    builderEdits += Math.max(0, revision - previous.revision);
    buildActions += Math.max(0, actions - previous.actions);
    revisions.set(documentId, { revision: Math.max(revision, previous.revision), actions: Math.max(actions, previous.actions) });
  }

  function selected({ browser, page }) {
    const candidates = browser.contexts().flatMap(context => context.pages()).filter(candidate =>
      candidate === page || (!candidate.isClosed?.() && isEditorWindow(candidate.url())));
    return candidates.map(candidate => ({ page: candidate, main: candidate === page,
      root: candidate.mainFrame(), frames: childFrames ? candidate.frames().slice(1) : [] }));
  }
  async function read(frame, action = 'read') {
    if (!frame || frame.isDetached?.()) return;
    const until = deadline(1800);
    const state = await withDeadline(() => frame.evaluate(observeDocument, { key, action }), until, 'window-observation')
      .catch(() => undefined);
    if (action !== 'read' || !state?.modalVisible) return state;
    // Classification can improve the hint, never invalidate an observed dialog.
    try {
      const loginPending = await withDeadline(() => frame.evaluate(visibleLoginPrompt), until, 'window-observation');
      return { ...state, loginPending: loginPending === true };
    } catch { return state; }
  }
  async function inspectLocal(active, installing = false) {
    const windows = selected(active);
    const rows = await Promise.all(windows.map(async window => {
      const root = await read(window.root, installing ? 'install' : 'read');
      const children = await Promise.all(window.frames.map(frame => read(frame, installing ? 'install' : 'read')));
      return [{ frame: window.root, state: root, required: window.main || root?.builder === true },
        ...window.frames.map((frame, index) => ({ frame, state: children[index],
          required: children[index]?.builder === true }))];
    }));
    const local = rows.flat();
    for (const row of local) {
      if (!installing && row.state?.tracked === false && row.state.ready) {
        // Establish a guard for the current local document. The native quit
        // flow remains responsible for its own save/confirmation handling.
        const installed = await read(row.frame, 'install');
        if (!installed) continue;
        row.required ||= installed.builder === true;
        row.state = { ...installed, loginPending: row.state.loginPending,
          modalVisible: row.state.modalVisible || installed.modalVisible,
          modified: row.state.modified || installed.modified,
          inputObserved: row.state.inputObserved || installed.inputObserved };
      }
    }
    return local;
  }
  async function registerContexts(active) {
    const { browser, page } = active;
    const owner = { key, protect() { humanEditing = true; builderEdits++; },
      buildRevision: () => builderEdits + buildActions,
      isEditorWindow: url => url === page.url() || isEditorWindow(url) };
    for (const context of browser.contexts()) {
      if (hooks.has(context)) continue;
      const registrations = [];
      hooks.set(context, registrations);
      try {
        // The script immediately returns on unrelated renderer documents.
        // The binding reports only observed human input, without DOM history.
        await withDeadline(async () => {
          registrations.push(await context.exposeBinding(key, (_, id, revision, actions) => observeInput(id, revision, actions)));
          registrations.push(await context.addInitScript(observeDocument,
            { key, action: 'init', entries: entries(page), childFrames }));
        }, deadline(1800), 'window-observation');
      } catch { /* The local live guard below still verifies the selected documents. */ }
      controlOwners.set(context, owner);
    }
  }
  return {
    key,
    async begin(active) {
      await registerContexts(active);
      if (!started) {
        started = true;
        await inspectLocal(active, true);
      }
    },
    async inspect(active) {
      await registerContexts(active);
      const rows = await inspectLocal(active);
      const reasons = [];
      if (!rows.some(row => row.required) || rows.some(row => row.required && !row.state)) reasons.push('frame-unreadable');
      if (rows.some(row => row.required && row.state && (!row.state.tracked || !row.state.ready))) reasons.push('document-loading');
      if (rows.some(row => row.required && row.frame.isDetached?.())) reasons.push('frame-changed');
      for (const { state } of rows) if (state?.inputObserved) observeInput(state.documentId, state.builderEdits, state.buildActions);
      if (humanEditing) reasons.push('input-observed');
      const modified = rows.some(row => row.state?.modified);
      if (modified) reasons.push('modified');
      const loginPending = rows.some(row => row.state?.loginPending);
      if (rows.some(row => row.state?.modalVisible)) reasons.push('modal-visible');
      const safeToClose = reasons.length === 0;
      return { automationOwned: true, safeToClose, reasons, humanEditing: humanEditing || modified, loginPending, builderEdits };
    },
    async remove(active) {
      for (const context of active.browser.contexts()) {
        controlOwners.delete(context);
        for (const hook of (hooks.get(context) || []).reverse()) await hook?.dispose().catch(() => {});
        hooks.delete(context);
      }
      await Promise.all(selected(active).flatMap(window => [window.root, ...window.frames]).map(frame => read(frame, 'remove')));
    },
  };
}
