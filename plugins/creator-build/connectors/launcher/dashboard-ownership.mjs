import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { readJsonFile, writeJson } from '../../shared/json.mjs';
import { normalizePathKey, samePath } from '../../shared/platform-paths.mjs';
import { LaunchError } from './common.mjs';

function refuse(reason) { throw new LaunchError('dashboard-identity', reason); }

export async function acquireDashboardLock(hash, { platform = process.platform, project = false } = {}) {
  const server = createServer(socket => socket.destroy());
  const options = platform === 'win32'
    ? { path: `\\\\.\\pipe\\qa-automation-${project ? 'project' : 'dashboard'}-${hash.slice(0, 32)}`, exclusive: true }
    : { host: '127.0.0.1', port: (project ? 13000 : 30000) + parseInt(hash.slice(0, 8), 16) % 16000, exclusive: true };
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options, resolve);
  });
  server.unref();
  return () => new Promise(resolve => server.close(resolve));
}

// Kernel-owned exclusion disappears even on SIGKILL. No protocol or requests
// on this socket. A collision only denies admission, never grants it.
async function lock(hash) {
  return acquireDashboardLock(hash).catch(() =>
    refuse('Dashboard 控制锁不可用，可能由其他工作台持有'));
}

const digest = text => createHash('sha256').update(text).digest('hex');
const installation = app => digest(
  process.platform === 'win32'
    ? normalizePathKey(app.executable.normalize())
    : app.executable.normalize().toLowerCase(),
);
const journal = app => join(homedir(), '.creator-build', 'dashboard-operations', installation(app));
const receiptName = id => digest(id) + '.receipt.json';

async function read(path) {
  return readJsonFile(path, { allowMissing: true });
}

// A receipt is evidence for one operation only. It cannot grant a handle,
// authorize another dispatch or confer permission to close the Dashboard.
export async function dashboardReceipt(app, id) {
  const record = await read(join(journal(app), receiptName(id)));
  if (record === undefined) return;
  if (!samePath(record?.appPath, app.appPath) || record.version !== app.version || record.last?.id !== id ||
      !record.last.receipt || !record.last.target) refuse('Dashboard 原回执身份不符');
  return record.last;
}

export async function dashboardOwnership(app, dataDirectory, host) {
  const hash = installation(app);
  const directory = journal(app);
  const filename = 'current.json';
  const unlock = await lock(hash);
  let active = true, owner, record;
  const release = async () => {
    if (!active) return;
    active = false;
    await unlock();
  };
  async function verify() {
    if (!active || !owner) refuse('Dashboard 连接已失效');
    if (!await host.ownedProcess(owner)) refuse('原 Dashboard 已退出');
  }
  async function save(value) {
    await verify();
    await writeJson(directory, filename, value);
    record = value;
  }
  try {
    const running = (await host.processes()).filter(p => host.isExecutable(p, app.executable));
    if (running.length > 1 || running.some(p => !p.startedAt || !Number.isSafeInteger(p.pid) || p.pid < 1))
      refuse('无法确定唯一的 Dashboard 进程');
    owner = running[0];
    await mkdir(directory, { recursive: true, mode: 0o700 });
    record = await read(join(directory, filename));
    if (record !== undefined) {
      if (!samePath(record?.appPath, app.appPath) || (!record.pending && !record.last))
        refuse('Dashboard 共享记录身份不符');
      if (record.version !== app.version) {
        // An in-place upgrade shares the installation lock, never the old session.
        if (typeof record.version !== 'string' || !record.version || record.pending || !record.last?.receipt)
          refuse('Dashboard 共享记录身份不符，请核对更新前的操作');
        record = undefined;
      }
    }
    // Older workbenches wrote one file per data directory. Import only
    // evidence found in this caller's directory, never the former lease.
    const legacy = dataDirectory && await read(join(dataDirectory, 'dashboard-ownership', hash + '.json'));
    if (legacy?.pending) {
      if (!samePath(legacy.appPath, app.appPath) || legacy.version !== app.version) refuse('旧 Dashboard 请求身份不符');
      const proof = await dashboardReceipt(app, legacy.pending.id);
      if (proof) {
        if (!isDeepStrictEqual(legacy.pending.target, proof.target) || legacy.pending.stage !== proof.stage)
          refuse('旧 Dashboard 请求与共享回执不一致');
      } else if (!record?.pending) {
        record = { appPath: app.appPath, version: app.version, owner: legacy.owner, pending: legacy.pending };
        await writeJson(directory, filename, record);
      } else if (!isDeepStrictEqual(record.pending, legacy.pending) || !isDeepStrictEqual(record.owner, legacy.owner))
        refuse('Dashboard 有多条未核实的原请求');
    }
    if (record?.pending) {
      const proof = await dashboardReceipt(app, record.pending.id);
      if (proof) {
        if (proof.stage !== record.pending.stage || !isDeepStrictEqual(record.pending.target, proof.target))
          refuse('Dashboard 回执与原请求不一致');
        record = { ...record, last: proof, pending: undefined };
      }
    }
    if (record?.pending) {
      const original = record.owner;
      if (!owner && record.pending.stage === 'close') record = undefined;
      else if (!owner || !original?.startedAt || !original.pid || !record.pending.target ||
          !['dashboard', 'register', 'project-create'].includes(record.pending.stage))
        refuse('原 Dashboard 请求身份待核对，切勿重发 ' + record.pending.id);
    }
    return {
      owner, borrowed: !!owner, token: randomUUID(), release, verify,
      get pending() { return record?.pending; },
      get last() { return record?.last; },
      get originalProcess() {
        return record?.owner?.pid === owner?.pid && record?.owner?.startedAt === owner?.startedAt;
      },
      async proof(id) {
        const saved = await dashboardReceipt(app, id);
        if (saved) return saved;
        if (samePath(legacy?.appPath, app.appPath) && legacy.version === app.version && legacy.last?.id === id)
          return legacy.last;
      },
      async bind(process) {
        if (owner && owner !== process) refuse('Dashboard 进程已变化');
        owner = process;
        await verify();
      },
      async intent(stage, id = randomUUID(), target) {
        if (record?.pending) refuse('Dashboard 上一条操作待核对');
        if (await dashboardReceipt(app, id) || legacy?.last?.id === id) refuse('Dashboard 原请求已有回执，切勿重发');
        const { pid, startedAt } = owner;
        await save({ appPath: app.appPath, version: app.version, owner: { pid, startedAt },
          pending: { stage, id, target } });
      },
      async complete(receipt) {
        if (!record?.pending) refuse('缺少 Dashboard 原始请求');
        await verify();
        if (!this.originalProcess) refuse('Dashboard 原请求进程已变化');
        // Publish the proof first. A crash between these writes can only
        // recover this same receipt, never make another request eligible.
        const { prepared, ...evidence } = receipt;
        const next = { ...record, last: { ...record.pending, receipt: evidence }, pending: undefined };
        try { await writeJson(directory, receiptName(next.last.id), next, { immutable: true }); }
        catch (error) {
          if (error.code !== 'EEXIST' || !isDeepStrictEqual(await dashboardReceipt(app, next.last.id),
              JSON.parse(JSON.stringify(next.last)))) throw error;
        }
        await save(next);
      },
    };
  } catch (error) { await release(); throw error; }
}

// Each new connection must establish its own observation. Rebinding a
// document cannot clear user input. Focus alone is never a takeover.
export function dashboardWitness({ token, install, action }) {
  // The original hook is non-configurable and cannot distinguish actions.
  // Leave it in place. A previous owner never grants permission to quit.
  const key = '__qaDashboardWitnessV2';
  if (install && !Object.hasOwn(globalThis, key)) {
    let taken = Object.hasOwn(globalThis, '__qaDashboardWitness'), current = token;
    for (const event of ['pointerdown', 'keydown', 'input', 'paste', 'drop'])
      addEventListener(event, e => { if (e.isTrusted) taken = true; }, true);
    Object.defineProperty(globalThis, key, { value(id, bind, operation) {
      if (bind) current = id;
      if (id !== current || (taken && operation !== 'open' && operation !== 'register')) return false;
      if (Array.from(document.querySelectorAll('input[type=password], [aria-modal=true], dialog[open], [role=dialog]'))
        .some(element => element.getClientRects().length)) return 'modal';
      return true;
    } });
  }
  return globalThis[key]?.(token, install, action) === true;
}
