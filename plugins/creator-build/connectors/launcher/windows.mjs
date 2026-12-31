import { execFile } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { promisify } from 'node:util';
import {
  canonicalAppPath as sharedCanonicalAppPath,
  isAbsolutePath,
  normalizePathKey,
  samePath as sharedSamePath,
} from '../../shared/platform-paths.mjs';
import { cdpArgs, findCdpEndpoint, LaunchError, remaining, waitFor, withDeadline } from './common.mjs';

const exec = promisify(execFile);
const powershell = process.env.SystemRoot
  ? join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  : 'powershell.exe';

async function runPowerShell(script, timeout = 15000) {
  const fullScript = `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)\n${script}`;
  const { stdout } = await exec(powershell, ['-NoProfile', '-NonInteractive', '-Command', fullScript], {
    windowsHide: true,
    timeout,
    maxBuffer: 8 * 1024 * 1024,
  });
  return stdout.replace(/^\uFEFF/, '').trim();
}

export function quoteWindowsArg(arg) {
  const value = String(arg);
  if (!value) return '""';
  if (!/[\s"]/.test(value)) return value;
  return '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
}

function powerShellString(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

function parseJson(value) {
  if (!value) return undefined;
  return JSON.parse(value);
}

export function normalizePath(value) {
  return normalizePathKey(value, 'win32');
}

export function samePath(left, right) {
  return sharedSamePath(left, right, 'win32');
}

export function canonicalAppPath(input) {
  return sharedCanonicalAppPath(input, 'win32');
}

export async function resolveInstallationPath(input, label = '安装') {
  if (typeof input !== 'string' || !isAbsolutePath(input, 'win32')) throw new LaunchError('installation', '请选择' + label + '的完整路径');
  const resolved = await realpath(input);
  const info = await stat(resolved);
  if (info.isDirectory() || (info.isFile() && extname(resolved).toLowerCase() === '.exe')) return resolved;
  throw new LaunchError('installation', label + '需要是主程序 .exe 或其安装目录');
}

function processRows(value) {
  const parsed = parseJson(value);
  const rows = parsed === undefined ? [] : Array.isArray(parsed) ? parsed : [parsed];
  return rows.flatMap(row => {
    if (!row || !Number.isInteger(Number(row.pid))) return [];
    return [{
      pid: Number(row.pid),
      parent: Number(row.parent),
      name: typeof row.name === 'string' ? row.name : '',
      startedAt: typeof row.startedAt === 'string' ? row.startedAt : '',
      executablePath: typeof row.executablePath === 'string' ? row.executablePath : '',
      command: typeof row.command === 'string' ? row.command : '',
    }];
  });
}

async function readProcess(pid) {
  const script = `
$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${Number(pid)}" -ErrorAction Stop | Select-Object -First 1
$items = @(if ($p) {
  [pscustomobject]@{
    pid = [int]$p.ProcessId
    parent = [int]$p.ParentProcessId
    name = [string]$p.Name
    startedAt = if ($p.CreationDate) { $p.CreationDate.ToUniversalTime().ToString('o') } else { $null }
    executablePath = [string]$p.ExecutablePath
    command = [string]$p.CommandLine
  }
})
ConvertTo-Json -InputObject $items -Compress -Depth 3
`;
  const rows = processRows(await runPowerShell(script));
  return rows[0];
}

export async function readApp(input, kind) {
  if (process.platform !== 'win32') throw new LaunchError('installation', '当前接入模块支持 Windows 和 macOS');
  if (typeof input !== 'string' || !isAbsolutePath(input, 'win32')) throw new LaunchError('installation', '请选择绝对安装路径');
  const requested = await stat(input).catch(() => null);
  if (!requested) throw new LaunchError('installation', '所选安装路径不存在');
  const expectedName = kind === 'dashboard' ? 'CocosDashboard.exe' : 'CocosCreator.exe';
  const selected = requested.isDirectory() ? join(input, expectedName) : input;
  const file = await realpath(selected);
  const info = await stat(file).catch(() => null);
  if (!info?.isFile() || extname(file).toLowerCase() !== '.exe') throw new LaunchError('installation', '需要主程序 .exe 或其安装目录');
  const versionInfo = parseJson(await runPowerShell(`
$v = (Get-Item -LiteralPath ${powerShellString(file)}).VersionInfo
[pscustomobject]@{
  productName = [string]$v.ProductName
  fileDescription = [string]$v.FileDescription
  originalFilename = [string]$v.OriginalFilename
  fileVersion = [string]$v.FileVersion
  productVersion = [string]$v.ProductVersion
} | ConvertTo-Json -Compress
`));
  const executableName = basename(file).toLowerCase();
  const originalName = typeof versionInfo?.originalFilename === 'string'
    ? basename(versionInfo.originalFilename).toLowerCase()
    : '';
  const productText = `${versionInfo?.productName || ''} ${versionInfo?.fileDescription || ''}`.toLowerCase();
  const matchesKind = kind === 'dashboard'
    ? executableName === 'cocosdashboard.exe' && originalName === 'cocosdashboard.exe' && productText.includes('dashboard')
    : executableName.startsWith('cocoscreator') && originalName.startsWith('cocoscreator') && productText.includes('creator');
  if (!matchesKind) throw new LaunchError('installation', '安装包类型或可执行文件元数据不匹配');
  const version = String(versionInfo?.productVersion || versionInfo?.fileVersion || '').trim();
  if (!/^\d+\.\d+\.\d+/.test(version)) throw new LaunchError('installation', '无法从安装包读取有效版本');
  const appPath = dirname(file);
  const resourcesPath = join(appPath, 'resources');
  const resourceMarker = kind === 'dashboard' ? 'cocos.asar' : 'app.asar';
  const marker = await stat(join(resourcesPath, resourceMarker)).catch(() => null);
  if (!marker) throw new LaunchError('installation', '安装资源布局与所选应用类型不匹配');
  return { appPath, resourcesPath, executable: file, version };
}

export function classifyProductProcesses(rows) {
  const helperPattern = /--type=|--node-ipc|bootstrap-fork|--clientProcessId/i;
  const inaccessibleNames = new Set();
  const matched = [];
  for (const row of rows) {
    if (!row.command && !row.executablePath) {
      if (row.name) inaccessibleNames.add(row.name);
      // Keep the enumerated PID visible so historical recovery never treats an
      // inaccessible live editor/Dashboard as exited.
      matched.push(row);
      continue;
    }
    if (helperPattern.test(row.command)) continue;
    matched.push(row);
  }
  return { processes: matched, inaccessible: [...inaccessibleNames] };
}

export async function inspectProductProcesses() {
  const script = `
$items = @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {
  $_.Name -like 'CocosCreator*.exe' -or $_.Name -ieq 'CocosDashboard.exe'
} | ForEach-Object {
  [pscustomobject]@{
    pid = [int]$_.ProcessId
    parent = [int]$_.ParentProcessId
    name = [string]$_.Name
    startedAt = if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { $null }
    executablePath = [string]$_.ExecutablePath
    command = [string]$_.CommandLine
  }
})
ConvertTo-Json -InputObject $items -Compress -Depth 3
`;
  return classifyProductProcesses(processRows(await runPowerShell(script)));
}

export async function processes() {
  return (await inspectProductProcesses()).processes;
}

export function originalProcess(owner, table) {
  if (!owner?.startedAt) throw new LaunchError('creator-identity', '缺少进程启动身份');
  const current = table.find(entry => entry.pid === owner?.pid);
  if (!current) return null;
  if (
    current.startedAt !== owner.startedAt ||
    (current.executablePath && owner.executablePath && !samePath(current.executablePath, owner.executablePath))
  ) {
    throw new LaunchError('creator-identity', '进程身份已变化');
  }
  return current;
}

export async function inspectOwnedProcess(owner) {
  if (!owner?.startedAt) throw new LaunchError('creator-identity', '缺少进程启动身份');
  let current;
  try {
    current = await readProcess(owner.pid);
  } catch (error) {
    return {
      state: 'unknown',
      reason: '无法查询目标进程状态：' + (error?.message || String(error)),
      error,
    };
  }
  if (!current) return { state: 'exited' };
  if (
    current.startedAt !== owner.startedAt ||
    !samePath(current.executablePath, owner.executablePath) ||
    current.command !== owner.command
  ) {
    return { state: 'changed', reason: '进程身份已变化', replacement: current };
  }
  return { state: 'alive', process: current };
}

export async function ownedProcess(owner) {
  const result = await inspectOwnedProcess(owner);
  if (result.state === 'alive') return result.process;
  if (result.state === 'exited') return null;
  if (result.state === 'changed') throw new LaunchError('creator-identity', result.reason);
  throw new LaunchError('process-query', result.reason, { cause: result.error });
}

export async function inspectControllerProcess(pid) {
  if (!Number.isInteger(pid) || pid < 1) {
    return { state: 'unknown', pid, reason: '控制器进程编号无效' };
  }
  try {
    const row = await readProcess(pid);
    return row
      ? { state: 'alive', pid, startedAt: row.startedAt, executablePath: row.executablePath }
      : { state: 'exited', pid };
  } catch (error) {
    return {
      state: 'unknown',
      pid,
      reason: '无法查询控制器进程状态：' + (error?.message || String(error)),
      error,
    };
  }
}

async function requestClose(pid, until, stage, { allowMissingWindow = false } = {}) {
  const output = await runPowerShell(`
$p = Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue
if (-not $p) { 'EXITED'; exit 0 }
if ($p.MainWindowHandle -eq 0) {
  if (${allowMissingWindow ? '$true' : '$false'}) { 'WINDOW_CLOSED'; exit 0 }
  throw '未找到可安全关闭的主窗口'
}
if (-not $p.CloseMainWindow()) {
  if (-not (Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue)) { 'EXITED'; exit 0 }
  if (${allowMissingWindow ? '$true' : '$false'}) { 'WINDOW_CLOSED'; exit 0 }
  throw '主窗口拒绝正常关闭请求'
}
'CLOSE_REQUESTED'
`, Math.min(5000, remaining(until, stage)));
  if (output.includes('EXITED')) return 'EXITED';
  if (allowMissingWindow && output.includes('WINDOW_CLOSED')) return 'WINDOW_CLOSED';
  if (!output.includes('CLOSE_REQUESTED')) throw new LaunchError(stage, '无法确认窗口关闭请求');
  return 'CLOSE_REQUESTED';
}

export async function stopOwnedProcess(owner, until, stage = 'creator-close') {
  if (!await withDeadline(() => ownedProcess(owner), until, stage)) return;
  if (await requestClose(owner.pid, until, stage) === 'EXITED') return;
  let lastRequest = Date.now();
  await waitFor(async () => {
    const current = await withDeadline(() => readProcess(owner.pid), until, stage);
    if (!current) return true;
    if (current.startedAt !== owner.startedAt) return true;
    if (current.executablePath && !samePath(current.executablePath, owner.executablePath)) return true;
    if (current.command && current.command !== owner.command) throw new LaunchError('creator-identity', '进程身份已变化');
    // First project import can swallow the first WM_CLOSE while the renderer is busy,
    // whereas a closing Electron app drops MainWindowHandle before its teardown finishes.
    if (Date.now() - lastRequest >= 3000) {
      if (await requestClose(owner.pid, until, stage, { allowMissingWindow: true }) === 'EXITED') return true;
      lastRequest = Date.now();
    }
    return false;
  }, until, stage);
}

export function isExecutable(process, executable) {
  if (!process) return false;
  const commandExecutable = /^"([^"]+)"/.exec(process.command || '')?.[1] || (process.command || '').split(/\s+/)[0];
  return samePath(process.executablePath || commandExecutable, executable);
}

export function hasProjectArgument(process, flag, project) {
  if (!process?.command || typeof project !== 'string' || !project) return false;
  const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?:^|\\s)${escaped}(?:\\s*=\\s*|\\s+)(?:"([^"]*)"|'([^']*)'|([^\\s]+))`, 'gi');
  for (const match of process.command.matchAll(pattern))
    if (samePath(match[1] || match[2] || match[3], project)) return true;
  return false;
}

export async function spawnWithCdp(executable, args, cwd, { directCreator = false } = {}) {
  // Use ShellExecute via ProcessStartInfo so the launched GUI app inherits zero
  // stdio/IPC handles from Electron or Node on Windows, allowing QA Workbench to
  // exit cleanly after handing off a live Creator/Dashboard window.
  const commandArgs = [...args, ...cdpArgs].map(quoteWindowsArg).join(' ');
  // Only an explicit refusal at Start is a negative receipt. A null
  // ShellExecute handle, lost reply or later exception proves nothing.
  const start = '$p = [System.Diagnostics.Process]::Start($psi)';
  const startCreator = `
try { ${start} }
catch {
  $cause = $_.Exception.GetBaseException()
  if ($cause -is [System.ComponentModel.Win32Exception] -and $cause.NativeErrorCode -in 2,3,193,216) {
    [pscustomobject]@{ creatorStartRejected = [int]$cause.NativeErrorCode } | ConvertTo-Json -Compress
    return
  }
  throw
}`;
  const script = `
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = ${powerShellString(executable)}
$psi.Arguments = ${powerShellString(commandArgs)}
${cwd ? `$psi.WorkingDirectory = ${powerShellString(cwd)}` : ''}
$psi.UseShellExecute = $true
${directCreator ? startCreator : start}
if (-not $p) { throw '启动目标进程失败' }
[pscustomobject]@{ pid = [int]$p.Id; parent = [int]$PID } | ConvertTo-Json -Compress
`;
  const started = parseJson(await runPowerShell(script));
  if (directCreator && [2, 3, 193, 216].includes(started?.creatorStartRejected) && Object.keys(started).length === 1)
    throw Object.assign(new LaunchError('startup', '未能启动 Creator，请检查安装路径和可执行文件后重试'), {
      code: 'CREATOR_START_REJECTED',
    });
  const pid = Number(started?.pid);
  const parent = Number(started?.parent);
  if (!Number.isInteger(pid) || pid < 1) throw new LaunchError('startup', '无法确认启动进程 PID');
  return { pid, parent: Number.isInteger(parent) && parent > 0 ? parent : process.pid };
}

export async function waitForOwnedCdp(pid, until, signal) {
  if (!Number.isInteger(pid) || pid < 1) throw new LaunchError('cdp-endpoint', '启动进程身份无效');
  return waitFor(async () => {
    const status = await inspectControllerProcess(pid);
    if (status.state === 'exited') throw new LaunchError('startup', '应用在接入前退出');
    if (status.state === 'unknown') throw new LaunchError('process-query', status.reason, { cause: status.error });
    const stdout = await runPowerShell(`
$ports = @(Get-NetTCPConnection -State Listen -OwningProcess ${Number(pid)} -ErrorAction SilentlyContinue |
  Where-Object { $_.LocalAddress -eq '127.0.0.1' } |
  Select-Object -ExpandProperty LocalPort -Unique)
ConvertTo-Json -InputObject $ports -Compress
`, 5000).catch(error => {
      if (error.code === 1 && !error.stdout?.trim()) return '';
      throw error;
    });
    const ports = parseJson(stdout);
    const values = Array.isArray(ports) ? ports : ports === undefined ? [] : [ports];
    return findCdpEndpoint(values.filter(Number.isInteger).map(port => `http://127.0.0.1:${port}`));
  }, until, 'cdp-endpoint', signal);
}

export const windowsHelpers = Object.freeze({ sameWindowsPath: samePath, normalizeWindowsPath: normalizePath, quoteWindowsArg });
