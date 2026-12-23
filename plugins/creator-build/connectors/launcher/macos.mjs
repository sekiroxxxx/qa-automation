import { execFile, spawn } from 'node:child_process';
import { access, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, posix } from 'node:path';
import { promisify } from 'node:util';
import { cdpArgs, findCdpEndpoint, LaunchError, remaining, waitFor, withDeadline } from './common.mjs';

const exec = promisify(execFile);

export function normalizePath(value) {
  if (typeof value !== 'string' || !value) return '';
  return posix.normalize(value).replace(/\/+$/, '') || '/';
}

export function samePath(left, right) {
  return Boolean(left && right && normalizePath(left) === normalizePath(right));
}

export function canonicalAppPath(input) {
  if (typeof input !== 'string' || !input) return '';
  if (posix.extname(input) !== '.app' && posix.basename(posix.dirname(input)) === 'MacOS' && posix.basename(posix.dirname(posix.dirname(input))) === 'Contents') {
    return posix.dirname(posix.dirname(posix.dirname(input)));
  }
  return input;
}

export async function resolveInstallationPath(input, label = '安装') {
  if (typeof input !== 'string' || !isAbsolute(input)) throw new LaunchError('installation', '请选择' + label + '的完整路径');
  const resolved = await realpath(input);
  const info = await stat(resolved);
  if (info.isDirectory()) return resolved;
  if (info.isFile() && basename(dirname(resolved)) === 'MacOS' && basename(dirname(dirname(resolved))) === 'Contents') {
    return resolved;
  }
  throw new LaunchError('installation', label + '需要是 .app 目录或其 Contents/MacOS 可执行文件');
}

export async function readApp(input, kind) {
  if (process.platform !== 'darwin') throw new LaunchError('installation', '当前接入模块支持 macOS');
  if (typeof input !== 'string' || !isAbsolute(input)) throw new LaunchError('installation', '请选择绝对安装路径');
  const file = await realpath(input);
  let appPath = file;
  if (extname(file) !== '.app') {
    if (basename(dirname(file)) !== 'MacOS' || basename(dirname(dirname(file))) !== 'Contents')
      throw new LaunchError('installation', '需要 .app 或其 Contents/MacOS 可执行文件');
    appPath = dirname(dirname(dirname(file)));
  }
  const plist = join(appPath, 'Contents', 'Info.plist');
  const field = async key => (await exec('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', plist], { timeout: 3500 })).stdout.trim();
  const [identifier, version, executableName] = await Promise.all([
    field('CFBundleIdentifier'), field('CFBundleShortVersionString'), field('CFBundleExecutable'),
  ]);
  const expected = kind === 'dashboard' ? /^com\.cocos\.dashboard$/i : /^com\.cocos\.creator(?:3d)?$/i;
  if (!expected.test(identifier) || !version || !executableName || basename(executableName) !== executableName)
    throw new LaunchError('installation', '安装包类型或元数据不匹配');
  const executable = await realpath(join(appPath, 'Contents', 'MacOS', executableName));
  if (file !== appPath && file !== executable) throw new LaunchError('installation', '路径不是该安装包的主程序');
  await access(executable, constants.X_OK);
  return { appPath, resourcesPath: join(appPath, 'Contents', 'Resources'), executable, version };
}

export async function processes() {
  const { stdout } = await exec('/bin/ps', ['-axww', '-o', 'pid=,ppid=,lstart=,command='], {
    timeout: 4000, maxBuffer: 12 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' },
  });
  return stdout.split('\n').flatMap(line => {
    const row = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/);
    return row ? [{ pid: Number(row[1]), parent: Number(row[2]), startedAt: row[3], command: row[4] }] : [];
  });
}

// During native exit ps may lose argv before the process disappears. The
// original PID and start time suffice for observation, never for control.
export function originalProcess(owner, table) {
  if (!owner?.startedAt) throw new LaunchError('creator-identity', '缺少进程启动身份');
  const current = table.find(entry => entry.pid === owner.pid);
  if (!current) return null;
  if (current.startedAt !== owner.startedAt)
    throw new LaunchError('creator-identity', '进程身份已变化');
  return /<defunct>$/.test(current.command) ? null : current;
}

export async function ownedProcess(owner) {
  const current = originalProcess(owner, await processes());
  if (current && current.command !== owner.command)
    throw new LaunchError('creator-identity', '进程身份已变化');
  return current;
}

export async function stopOwnedProcess(owner, until, stage = 'creator-close') {
  if (!await withDeadline(() => ownedProcess(owner), until, stage)) return;
  remaining(until, stage);
  try { process.kill(owner.pid, 'SIGTERM'); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
  await waitFor(() => withDeadline(async () => {
    const current = (await processes()).find(entry => entry.pid === owner.pid);
    return !current || current.startedAt !== owner.startedAt || /<defunct>$/.test(current.command);
  }, until, stage), until, stage);
}

export function isExecutable(process, executable) {
  return process.command === executable || process.command.startsWith(executable + ' ');
}

export function hasProjectArgument(process, flag, project) {
  return [flag + ' ' + project, flag + '=' + project].some(argument =>
    process.command.endsWith(' ' + argument) || process.command.includes(' ' + argument + ' '));
}

export async function spawnWithCdp(executable, args, cwd) {
  const child = spawn(executable, [...args, ...cdpArgs], { cwd, detached: true, stdio: 'ignore' });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  child.unref();
  return child.pid;
}

export function parseLoopbackListeners(output) {
  return [...new Set(output.split('\n').flatMap(line => {
    const match = line.match(/^n(127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})$/);
    return match && Number(match[2]) <= 65535 ? ['http://' + match[1] + ':' + match[2]] : [];
  }))];
}

export async function waitForOwnedCdp(pid, until, signal) {
  if (!Number.isInteger(pid) || pid < 1) throw new LaunchError('cdp-endpoint', '启动进程身份无效');
  return waitFor(async () => {
    try { process.kill(pid, 0); }
    catch (error) { if (error.code === 'ESRCH') throw new LaunchError('startup', '应用在接入前退出'); throw error; }
    const { stdout } = await exec('/usr/sbin/lsof', ['-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN', '-Fn'], {
      timeout: 3300,
    }).catch(error => {
      if (error.code === 1 && !error.stderr?.trim()) return { stdout: '' };
      throw error;
    });
    return findCdpEndpoint(parseLoopbackListeners(stdout));
  }, until, 'cdp-endpoint', signal);
}

