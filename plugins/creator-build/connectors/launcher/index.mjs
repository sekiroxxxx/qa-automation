import { dashboardOwnership, dashboardWitness } from './dashboard-ownership.mjs';
import { dashboardDriver } from './dashboard.mjs';
import { connectBrowser, creatorSession, pagePath, pages, reportStatus } from './creator-session.mjs';
import { assertProjectAvailable, assertProjectCreationAllowed, creationDestination, lookupGiTemplate, projectIdentity, readProject } from './project.mjs';
import { LaunchError, checkStop, deadline, remaining, waitFor, withDeadline } from './common.mjs';
import * as host from './host.mjs';

function spawnedProcess(result) {
  return typeof result === 'object' && result !== null
    ? { pid: result.pid, parent: result.parent ?? process.pid }
    : { pid: result, parent: process.pid };
}

async function launchDirect(app, { project, projectFlag }, until, { signal, onDirectLaunch }) {
  assertProjectAvailable(host, await host.processes(), app, project);
  remaining(until, 'startup');
  checkStop(signal, 'startup');
  // All earlier steps are reads. Journal immediately before the OS call;
  // a returned PID still does not establish ownership of an editor.
  onDirectLaunch?.();
  let pid;
  try {
    ({ pid } = spawnedProcess(await host.spawnWithCdp(app.executable, [projectFlag, project], project, { directCreator: true })));
    onDirectLaunch?.(pid);
    return await waitFor(async () => {
      const current = (await host.processes()).find(entry => entry.pid === pid);
      if (!current) return null;
      if (!current.startedAt || !host.isExecutable(current, app.executable) || !host.hasProjectArgument(current, projectFlag, project))
        throw new LaunchError('creator-identity', '直启进程与目标安装或工程不匹配');
      return current;
    }, until, 'startup');
  } catch (error) {
    if (!pid && (error.syscall?.startsWith('spawn ') || error.code === 'CREATOR_START_REJECTED')) throw error;
    throw Object.assign(error, { pid, outcome: 'unknown' });
  }
}

async function readCreator(creatorPath, version) {
  const app = await host.readApp(creatorPath, 'creator');
  if (version !== undefined && version !== app.version)
    throw new LaunchError('installation', 'Creator 安装版本与本轮计划不一致');
  return app;
}

async function createProject(dashboard, app, { projectPath, template, signal, requestId }, until, onCreating) {
  assertProjectCreationAllowed(signal);
  if (!dashboard || !['hello-world', 'gi'].includes(template))
    throw new LaunchError('project-template', '请选择 Dashboard 支持的 Hello World 或 GI 模板');
  const destination = await creationDestination(projectPath);
  const onlineTemplate = template === 'gi' ? await lookupGiTemplate(app.version, until) : undefined;
  onCreating?.(destination.project);
  return dashboard.create(app, destination, onlineTemplate, until, signal, requestId);
}

async function openVersion(options, dashboard, receipt) {
  const { creatorPath, projectPath, version, taskId, versionItemId, onStatus, template, timeoutMs } = options;
  if (receipt && template !== undefined) throw new LaunchError('project', '按回执打开工程时不能指定新模板');
  if (onStatus !== undefined && typeof onStatus !== 'function') throw new TypeError('onStatus 必须是函数');
  if (taskId !== undefined || versionItemId !== undefined) {
    if (typeof taskId !== 'string' || !taskId || typeof versionItemId !== 'string' || !versionItemId)
      throw new LaunchError('target', '任务 ID 和版本项 ID 必须同时提供');
  }
  const target = { taskId, versionItemId, requestedVersion: version, projectPath };
  const run = async () => {
    const until = deadline(timeoutMs);
    reportStatus(onStatus, { ...target, state: 'preparing' });
    const app = await readCreator(creatorPath, version);
    target.requestedVersion = app.version;

    const created = template !== undefined ? await createProject(dashboard, app, options, until, path => {
      target.projectPath = path;
      reportStatus(onStatus, { ...target, state: 'creating', template });
    }) : undefined;
    const justCreated = Boolean(created || (receipt?.firstOpen === true && receipt.directoryIdentity));
    const prepared = created?.prepared ?? await readProject(projectPath, app.version, { justCreated });
    const directoryIdentity = await projectIdentity(prepared.project);
    if (receipt?.directoryIdentity && receipt.directoryIdentity !== directoryIdentity)
      throw new LaunchError('project', '建项回执对应的原工程已被替换');
    if (receipt && (!host.samePath(receipt.projectPath, prepared.project) || !host.sameInstallation(receipt.creatorPath, app.appPath) || receipt.version !== app.version))
      throw new LaunchError('project', '工程创建回执与所选安装版本或工程路径不一致');
    target.projectPath = prepared.project;
    reportStatus(onStatus, { ...target, state: 'starting' });
    checkStop(options.signal, 'startup');
    const owner = dashboard
      ? await dashboard.launch(app, prepared, { justCreated: Boolean(created || receipt), until, signal: options.signal, taskId, versionItemId, operationId: options.launchId })
      : await launchDirect(app, prepared, until, options);
    const session = creatorSession(host, owner, app, prepared.project, target, onStatus, created?.template ?? receipt?.templateId,
      directoryIdentity);
    // Binding is local to the owner of this launch. Editor readiness and
    // permission to run a task are established separately.
    options.onOwned?.(session);
    try { return await session.connect({ until, signal: options.signal }); }
    catch (error) { throw Object.assign(error, { session, beforeObservation: true }); }
  };

  try {
    return await (dashboard ? dashboard.serial(run) : run());
  } catch (error) {
    if (!error.session) {
      const outcome = error.outcome || 'blocked';
      reportStatus(onStatus, {
        ...target, state: outcome === 'unknown' ? 'uncertain' : 'blocked',
        stage: error.stage || 'preparing', reason: error.message, outcome, pid: error.pid,
      });
      error.outcome = outcome;
    }
    throw error;
  }
}

export async function startCreator(options) {
  return openVersion(options);
}

async function readDashboardOwner(host, pid, parent, app, until) {
  const current = (await withDeadline(host.processes, until, 'dashboard-identity')).find(entry => entry.pid === pid);
  if (!current) return null;
  if (!current.startedAt || current.parent !== parent || !host.isExecutable(current, app.executable))
    throw new LaunchError('dashboard-identity', 'Dashboard 进程归属无法确认');
  return current;
}

async function assertDashboardStopped(host, app) {
  if ((await host.processes()).some(p => host.isExecutable(p, app.executable)))
    throw new LaunchError('startup', '该 Dashboard 正在运行，无法确认控制权。请保存工作并退出该实例，再从工作台开启 Dashboard');
}

export function startDashboard(options) {
  return connectDashboard(options, host, connectBrowser);
}

export async function connectDashboard({ dashboardPath, timeoutMs, dataDirectory, inspectOnly = false, signal },
  host, connect) {
  const app = await host.readApp(dashboardPath, 'dashboard');
  const until = deadline(timeoutMs);
  const control = await dashboardOwnership(app, dataDirectory, host);
  const { borrowed, token } = control;
  let owner = control.owner, pid = owner?.pid, browser;
  try {
    if (!borrowed) {
      if (inspectOnly) throw new LaunchError('dashboard-identity', '只读核对未找到可信的原 Dashboard');
      await assertDashboardStopped(host, app);
      checkStop(signal, 'startup');
      const launched = spawnedProcess(await host.spawnWithCdp(app.executable, []));
      pid = launched.pid;
      owner = await waitFor(
        () => readDashboardOwner(host, pid, launched.parent, app, until),
        Math.min(until, deadline(5000)),
        'startup',
        signal,
      ).catch(error => {
        if (error.code === 'LAUNCH_TIMEOUT') return null;
        throw error;
      });
    }
    if (!owner) throw new LaunchError('startup', 'Dashboard 在接入前退出');
    await control.bind(owner);
    let endpoint, page;
    // Keep the original serial queue and its pending-operation guard across CDP reconnects.
    const driver = dashboardDriver(host, { evaluate: (...args) => page.evaluate(...args) }, app, pid, control, action => witness(deadline(5000), action));
    let detaching;
    const detach = until => withDeadline(() => {
      if (!browser) return;
      detaching ??= Promise.resolve().then(() => browser.close())
        .then(() => { browser = page = undefined; })
        .finally(() => { detaching = undefined; });
      return detaching;
    }, until, 'dashboard-detach');
    function mainPage() {
      if (!browser || browser.isConnected?.() === false) return;
      const candidates = pages(browser).filter(p => !p.isClosed?.() &&
        pagePath(p.url(), app.appPath).endsWith('/dashboard-render/static/html/main.html'));
      if (candidates.length > 1) throw new LaunchError('dashboard', 'Dashboard 页面目标不唯一');
      return candidates[0];
    }
    let connected = false;
    async function witness(until, action = 'close') {
      await control.verify();
      if (!page || mainPage() !== page ||
          !await withDeadline(() => page.evaluate(dashboardWitness, { token, action }), until, 'dashboard-identity'))
        throw new LaunchError('dashboard-identity', action === 'open'
          ? '无法核实当前 Dashboard 页面，请检查原窗口并处理弹窗后重试'
          : '请检查原 Dashboard 页面是否已变化、存在待处理的弹窗或已由 QA 接手');
    }
    async function inspect(until, initialSignal) {
      // The driver verifies the lease before reading the Dashboard version.
      const identity = await driver.request({ action: 'inspect' }, until, 'dashboard', initialSignal);
      if (identity.version !== app.version || !identity.canOpen || mainPage() !== page ||
          !await withDeadline(() => host.ownedProcess(owner), until, 'dashboard-identity', initialSignal))
        throw new LaunchError('dashboard-identity', 'Dashboard 进程、页面或版本无法核实');
    }
    async function attach(until, install = false) {
      // Existing manual launches may have no debugging endpoint. Never
      // restart or terminate them to gain access.
      if (borrowed) until = Math.min(until, deadline(10000));
      const initialSignal = connected ? undefined : signal;
      endpoint = await host.waitForOwnedCdp(pid, until, initialSignal);
      browser = await connect(endpoint, until, initialSignal);
      page = await waitFor(async () => {
        const p = mainPage();
        if (p && await withDeadline(() => p.evaluate(() => typeof globalThis.Dashboard?.Project?.open === 'function'), until, 'dashboard', initialSignal))
          return p;
        return null;
      }, until, 'dashboard', initialSignal);
      await inspect(until, initialSignal);
      checkStop(initialSignal, 'dashboard-identity');
      if (install) await withDeadline(() => page.evaluate(dashboardWitness, { token, install: true }),
        until, 'dashboard-identity');
    }
    await attach(until, true);
    connected = true;
    if (control.pending && control.originalProcess) {
      // A missing receipt limits writes only. Queries and explicit reconciliation
      // remain available, and no prior command is ever replayed here.
      const proof = await driver.reconcile(until).catch(() => undefined);
      if (proof) await control.complete(proof.receipt);
    }
    return {
      pid, borrowed, get endpoint() { return endpoint; }, version: app.version,
      get pendingId() { return control.pending?.id; },
      get pendingOperation() { return driver.pendingOperation || control.pending?.stage; },
      async reconcileOperation(requestId) {
        return driver.serial(async () => {
          const limit = deadline(12000);
          await inspect(limit);
          if (control.pending?.id === requestId) {
            if (!control.originalProcess) throw new LaunchError('dashboard-identity', 'Dashboard 已更换，请核对原请求 ' + requestId);
            const proof = await driver.reconcile(limit);
            await control.complete(proof.receipt);
            driver.acknowledge();
          }
          return control.proof(requestId);
        }, { closing: true });
      },
      retire: () => driver.serial(async () => {
        try { await detach(deadline(5000)); } finally { await control.release(); }
      }, { closing: true }),
      ensureConnected() {
        return driver.serial(async () => {
          const until = deadline(10000);
          let present;
          if (typeof host.inspectOwnedProcess === 'function') {
            const inspected = await withDeadline(() => host.inspectOwnedProcess(owner), until, 'dashboard-identity');
            if (inspected.state === 'alive') present = inspected.process;
            else if (inspected.state === 'exited') present = null;
            else if (inspected.state === 'changed') {
              // Only a different, verifiable start time proves PID reuse.
              if (inspected.replacement?.startedAt && inspected.replacement.startedAt !== owner.startedAt) present = null;
              else throw new LaunchError('dashboard-identity', inspected.reason, { cause: inspected.error });
            } else {
              throw new LaunchError('dashboard-identity', inspected.reason, { cause: inspected.error });
            }
          } else {
            try { present = await withDeadline(() => host.ownedProcess(owner), until, 'dashboard-identity'); }
            catch (error) {
              // Only a different, verifiable start time proves PID reuse.
              const replacement = (await withDeadline(host.processes, until, 'dashboard-identity')).find(p => p.pid === pid);
              if (!replacement?.startedAt || replacement.startedAt === owner.startedAt) throw error;
            }
          }
          if (!present) {
            await detach(until);
            // The next acquisition checks for a unique live installation.
            // A replacement process has no relation to this lease.
            return 'closed';
          }
          if (!detaching && page && mainPage() === page) {
            try { await inspect(until); return 'connected'; }
            catch (error) { if (error.stage === 'dashboard-identity') throw error; }
          }
          // A failed read may be retried, never an open/create request.
          await detach(until);
          try {
            await attach(until);
            return 'reconnected';
          } catch (error) {
            await detach(deadline(3000));
            throw new LaunchError('dashboard-reconnect', '无法重新核验原 Dashboard，请确认窗口状态后重试', { cause: error });
          }
        }, { closing: true });
      },
      listCreators: () => driver.serial(() => driver.request({ action: 'list' }, deadline(timeoutMs)), { closing: true }),
      addCreator(creatorPath) {
        return driver.serial(async () => {
          const selected = await host.readApp(creatorPath, 'creator');
          return driver.register(selected, deadline(timeoutMs));
        });
      },
      openCreator(options) {
        return openVersion({ ...options, timeoutMs: options.timeoutMs ?? timeoutMs }, driver);
      },
      async listProjectTemplates({ creatorPath, version, timeoutMs: requestTimeout }) {
        const selected = await readCreator(creatorPath, version);
        await control.verify();
        const until = deadline(requestTimeout ?? timeoutMs);
        const [local, gi] = await Promise.allSettled([
          driver.request({
            action: 'hello-world-template', appPath: selected.appPath, executable: selected.executable, resourcesPath: selected.resourcesPath,
            version: selected.version,
          }, until, 'project-template'),
          lookupGiTemplate(selected.version, until),
        ]);
        function unavailable(template, reason) { return { template, status: 'unavailable', reason }; }
        function unknown(template, failure) { return { template, status: 'unknown', reason: failure.message }; }
        return [
          local.status === 'rejected' ? unknown('hello-world', local.reason)
            : local.value.available ? { template: 'hello-world', status: 'available' }
              : unavailable('hello-world', '所选 Creator 安装缺少可用的本地 Hello World 模板'),
          gi.status === 'fulfilled' ? { template: 'gi', status: 'available' }
            : gi.reason.reasonCode === 'template_unavailable' ? unavailable('gi', gi.reason.message)
              : unknown('gi', gi.reason),
        ];
      },
      createProjectFromTemplate(options) {
        return driver.serial(async () => {
          let selected, created;
          try {
            selected = await readCreator(options.creatorPath, options.version);
            created = await createProject(driver, selected, options, deadline(options.timeoutMs ?? timeoutMs));
          } catch (error) {
            // The driver's dispatch boundary marks every ambiguous native
            // request unknown. All remaining failures precede it or are a
            // definite negative reply with no destination.
            error.outcome ??= 'blocked';
            throw error;
          }
          let directoryIdentity;
          try { directoryIdentity = await projectIdentity(created.prepared.project); }
          catch (error) { throw Object.assign(error, { outcome: 'unknown' }); }
          return {
            dashboardPath: app.appPath, creatorPath: selected.appPath, version: selected.version,
            projectPath: created.prepared.project, template: options.template, templateId: created.template,
            directoryIdentity, firstOpen: true,
          };
        });
      },
      async openCreatedProject(options, receipt) {
        if (!receipt || !host.sameInstallation(receipt.dashboardPath, app.appPath))
          throw new LaunchError('project', '工程创建回执与所选 Dashboard 不一致');
        return openVersion({ ...options, timeoutMs: options.timeoutMs ?? timeoutMs }, driver, receipt);
      },
      openCreatorFromTemplate(options) {
        return openVersion({
          ...options, timeoutMs: options.timeoutMs ?? timeoutMs, template: options.template ?? 'hello-world',
        }, driver);
      },
      disconnect: () => driver.serial(() => detach(deadline(10000)), { closing: true }),
      close({ timeoutMs = process.platform === 'win32' ? 20000 : 10000 } = {}) {
        return driver.serial(async () => {
          if (borrowed) throw new LaunchError('dashboard-close', '重新接入的 Dashboard 仅供使用，保留原窗口');
          const until = deadline(timeoutMs);
          // Losing permission before dispatch is a normal detach, never an
          // instruction to kill or retry. Errors *after* dispatch still surface.
          try {
            try {
              if (!await host.ownedProcess(owner)) return { pid, state: 'closed' };
              await witness(until);
            } catch {
              // A replaced PID or an unreadable page revokes disposal rights.
              return { pid, state: 'disconnected' };
            }
            await detach(until);
            await host.stopOwnedProcess(owner, until, 'dashboard-close');
            return { pid, state: 'closed' };
          } finally {
            try { await detach(deadline(5000)); } finally { await control.release(); }
          }
        });
      },
    };
  } catch (error) {
    // Attaching, including after a crash, never implies permission to close.
    if (browser) await withDeadline(() => browser.close(), deadline(5000), 'dashboard-cleanup').catch(() => {});
    await control.release();
    throw Object.assign(error, { pid, processState: 'unknown', outcome: error.outcome ?? 'blocked' });
  }
}
