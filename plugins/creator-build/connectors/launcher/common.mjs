export const cdpArgs = ['--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1'];

export class LaunchError extends Error {
  constructor(stage, message, options) {
    super(message, options);
    this.name = 'LaunchError';
    this.stage = stage;
  }
}

export function deadline(timeoutMs = 45000) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError('timeoutMs 必须大于零');
  return Date.now() + timeoutMs;
}

function launchTimeout(stage) {
  const message = {
    'cdp-endpoint': '等待本轮进程的调试连接超时，请核对原进程和窗口',
    'editor-ready': '等待 Creator 编辑器就绪超时，未能核实版本和工程。请检查原窗口是否有待处理的对话框',
    'creator-identity': '核验 Creator 页面身份超时，请检查原窗口',
    'dashboard': '等待 Dashboard 回报超时，请核对原请求',
  }[stage];
  return Object.assign(new LaunchError(stage, message || '等待超时'), { code: 'LAUNCH_TIMEOUT' });
}

export function remaining(until, stage) {
  const ms = until - Date.now();
  if (ms <= 0) throw launchTimeout(stage);
  return ms;
}

// Pass a signal only for reads that can safely be abandoned without a receipt.
export function withDeadline(action, until, stage, signal) {
  checkStop(signal, stage);
  const ms = remaining(until, stage);
  let timer, abort;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(launchTimeout(stage)), ms);
    if (signal) {
      abort = () => reject(stopError(stage));
      signal.addEventListener('abort', abort, { once: true });
    }
  });
  return Promise.race([Promise.resolve().then(() => {
    checkStop(signal, stage);
    return action();
  }), timeout]).finally(() => {
    clearTimeout(timer);
    if (abort) signal.removeEventListener('abort', abort);
  });
}

function stopError(stage) {
  return Object.assign(new LaunchError(stage, '已停止后续启动操作'), { outcome: 'stopped' });
}

export function checkStop(signal, stage) {
  if (signal?.aborted) throw stopError(stage);
}

export async function waitFor(check, until, stage, signal) {
  while (true) {
    checkStop(signal, stage);
    remaining(until, stage);
    const result = await check();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, Math.min(200, remaining(until, stage))));
  }
}

export function ownWebSocket(url, endpoint) {
  try {
    const socket = new URL(url);
    return socket.protocol === 'ws:' && socket.host === new URL(endpoint).host && !socket.username && !socket.password;
  } catch {
    return false;
  }
}

export async function findCdpEndpoint(endpoints) {
  const candidates = await Promise.all(endpoints.map(async endpoint => {
    try {
      const response = await fetch(endpoint + '/json/version', { redirect: 'error', signal: AbortSignal.timeout(700) });
      if (!response.ok) return null;
      const meta = await response.json();
      return meta['Protocol-Version'] && ownWebSocket(meta.webSocketDebuggerUrl, endpoint) ? endpoint : null;
    } catch { return null; }
  }));
  const found = candidates.filter(Boolean);
  if (found.length > 1) throw new LaunchError('cdp-endpoint', '该进程存在多个可连接的 CDP 端口');
  return found[0];
}
