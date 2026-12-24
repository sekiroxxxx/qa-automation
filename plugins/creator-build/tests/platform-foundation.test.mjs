import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import {
  canonicalAppPath,
  fileUrlToPathKey,
  isAbsolutePath,
  normalizePathKey,
  pathsSeparate,
  sameFileUrl,
  sameInstallation,
  samePath,
  sortRelativePaths,
  stripWindowsExtendedPrefix,
  toPosixRelativePath,
} from '../shared/platform-paths.mjs';
import {
  commitDirectory,
  readJsonFile,
  safeRemove,
  writeJson,
} from '../shared/json.mjs';
import { inspectControllerProcess, waitForOwnedCdp } from '../connectors/launcher/host.mjs';
import { classifyProductProcesses } from '../connectors/launcher/windows.mjs';
import { projectIdentity } from '../connectors/launcher/project.mjs';
import { checkHistorical } from '../executor/recovery.mjs';
import { acquireDashboardLock } from '../connectors/launcher/dashboard-ownership.mjs';

const normalizeNewlines = text => text.replace(/\r\n/g, '\n');

test('generated platform-paths.mjs mirror matches repo source of truth when available', async () => {
  const sourcePath = resolve(import.meta.dirname, '../../../shared/platform/paths.mjs');
  const mirrorPath = resolve(import.meta.dirname, '../shared/platform-paths.mjs');
  const source = await readFile(sourcePath, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (source === null) return;
  const header = [
    '// GENERATED FROM shared/platform/paths.mjs — DO NOT EDIT DIRECTLY.',
    '// Run: node scripts/sync-platform-shared.mjs',
    '',
  ].join('\n');
  const mirror = normalizeNewlines(await readFile(mirrorPath, 'utf8'));
  assert.equal(mirror, header + normalizeNewlines(source));
});

test('cross-platform path, installation, URL and sort rules hold on both win32 and darwin matrices', () => {
  assert.equal(stripWindowsExtendedPrefix('\\\\?\\C:\\Projects\\Demo'), 'C:\\Projects\\Demo');
  assert.equal(stripWindowsExtendedPrefix('\\\\?\\UNC\\server\\share\\dir'), '\\\\server\\share\\dir');
  assert.equal(stripWindowsExtendedPrefix('//?/D:/Games'), 'D:/Games');

  assert.equal(isAbsolutePath('C:\\Projects\\Demo', 'win32'), true);
  assert.equal(isAbsolutePath('c:/Projects/Demo', 'win32'), true);
  assert.equal(isAbsolutePath('\\\\server\\share\\dir', 'win32'), true);
  assert.equal(isAbsolutePath('\\\\?\\C:\\Projects\\Demo', 'win32'), true);
  assert.equal(isAbsolutePath('/foo', 'win32'), false);
  assert.equal(isAbsolutePath('\\foo', 'win32'), false);
  assert.equal(isAbsolutePath('/Applications/Cocos.app', 'darwin'), true);
  assert.equal(isAbsolutePath('relative/path', 'darwin'), false);

  assert.equal(samePath('C:/Projects/Demo/', 'c:\\projects\\demo', 'win32'), true);
  assert.equal(samePath('\\\\?\\C:\\Projects\\Demo', 'C:/projects/demo/', 'win32'), true);
  assert.equal(samePath('\\\\server\\Share\\a\\', '//SERVER/share/a', 'win32'), true);
  assert.equal(normalizePathKey('C:\\a\\..\\b\\', 'win32'), 'c:\\b');
  assert.equal(normalizePathKey('C:\\\\', 'win32'), 'c:\\');
  assert.equal(samePath('/tmp/demo/', '/tmp/demo', 'darwin'), true);
  assert.equal(samePath('/tmp/Demo', '/tmp/demo', 'darwin'), false);

  assert.equal(pathsSeparate('C:\\', 'C:\\foo', 'win32'), false);
  assert.equal(pathsSeparate('C:\\a', 'C:\\ab', 'win32'), true);
  assert.equal(pathsSeparate('C:\\a', 'C:\\a\\b', 'win32'), false);
  assert.equal(pathsSeparate('/foo', 'C:\\foo', 'win32'), false);
  assert.equal(pathsSeparate('/', '/tmp', 'darwin'), false);
  assert.equal(pathsSeparate('/tmp/a', '/tmp/ab', 'darwin'), true);

  assert.equal(canonicalAppPath('C:\\Cocos\\Creator\\CocosCreator.exe', 'win32'), 'C:\\Cocos\\Creator');
  assert.equal(sameInstallation('C:\\Cocos\\Creator\\CocosCreator.exe', 'c:/cocos/creator/', 'win32'), true);
  assert.equal(
    canonicalAppPath('/Applications/Cocos/Creator.app/Contents/MacOS/CocosCreator', 'darwin'),
    '/Applications/Cocos/Creator.app',
  );
  assert.equal(
    sameInstallation(
      '/Applications/Cocos/Creator.app/Contents/MacOS/CocosCreator',
      '/Applications/Cocos/Creator.app/',
      'darwin',
    ),
    true,
  );

  assert.equal(
    sameFileUrl(
      'file:///C:/Program%20Files/Cocos/sub.html',
      'file:///c:/program%20files/cocos/sub.html',
      'win32',
    ),
    true,
  );
  const malformedKey = fileUrlToPathKey('file:///C:/foo/100%/agconnect-services.json', 'win32');
  assert.equal(malformedKey, 'c:\\foo\\100%\\agconnect-services.json');
  assert.equal(malformedKey.startsWith('/'), false);
  assert.equal(fileUrlToPathKey('file://server/share/a.json', 'win32'), '\\\\server\\share\\a.json');
  assert.equal(
    sameFileUrl('file:///Applications/Creator.app/sub.html', 'file:///Applications/Creator.app/sub.html?x=1#y', 'darwin'),
    true,
  );
  assert.equal(
    sameFileUrl('file:///fixture/sub.html', 'file:///fixture/sub.html?x=1#y', 'win32'),
    true,
  );
  assert.equal(
    sameFileUrl('file:///C:/fixture/sub.html', 'file:///fixture/sub.html', 'win32'),
    false,
  );

  const winPaths = ['a\\b.js', 'a2\\c.js', 'a/a.js'];
  const posixPaths = winPaths.map(toPosixRelativePath);
  assert.deepEqual(sortRelativePaths(winPaths).map(toPosixRelativePath), sortRelativePaths(posixPaths));
});

test('shared json storage primitives strip UTF-8 BOM, publish immutably, commit directories, and remove safely', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'creator-storage-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  const bomFile = join(root, 'bom.json');
  await writeFile(bomFile, '\uFEFF{"version":"3.8.8"}\n', 'utf8');
  assert.deepEqual(await readJsonFile(bomFile), { version: '3.8.8' });
  assert.equal(await readJsonFile(join(root, 'missing.json'), { allowMissing: true }), undefined);

  await writeJson(root, 'decision.json', { ok: true }, { immutable: true });
  await assert.rejects(
    writeJson(root, 'decision.json', { ok: false }, { immutable: true }),
    error => error.code === 'EEXIST',
  );
  assert.deepEqual(await readJsonFile(join(root, 'decision.json')), { ok: true });

  const staging = join(root, 'staging');
  const committed = join(root, 'committed');
  await mkdir(staging);
  await writeJson(staging, 'task.json', { id: 't1' });
  await commitDirectory(staging, committed);
  assert.deepEqual(await readJsonFile(join(committed, 'task.json')), { id: 't1' });

  await safeRemove(committed, { recursive: true });
  assert.equal(await readJsonFile(join(committed, 'task.json'), { allowMissing: true }), undefined);
  await safeRemove(join(root, 'does-not-exist'));
});

test('inspectControllerProcess distinguishes alive current PID from exited PID and waitForOwnedCdp honors AbortSignal', async () => {
  const alive = await inspectControllerProcess(process.pid);
  assert.equal(alive.state, 'alive');
  assert.equal(alive.pid, process.pid);

  const missing = await inspectControllerProcess(2_147_483_000);
  assert.equal(missing.state, 'exited');

  const invalid = await inspectControllerProcess(-1);
  assert.equal(invalid.state, 'unknown');

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    waitForOwnedCdp(process.pid, Date.now() + 5000, controller.signal),
    error => error.outcome === 'stopped',
  );
});

test('acquireDashboardLock enforces exclusive lock and releases immediately on abrupt process termination on Windows', async t => {
  const hash = createHash('sha256').update(`lock-test-${process.pid}-${Date.now()}`).digest('hex');
  const release = await acquireDashboardLock(hash);
  t.after(() => release());
  await assert.rejects(acquireDashboardLock(hash), error => error.code === 'EADDRINUSE');
  await release();
  const reacquired = await acquireDashboardLock(hash);
  await reacquired();

  if (process.platform === 'win32') {
    const childHash = createHash('sha256').update(`pipe-kill-${process.pid}-${Date.now()}`).digest('hex');
    const moduleUrl = new URL('../connectors/launcher/dashboard-ownership.mjs', import.meta.url).href;
    const child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { acquireDashboardLock } from ${JSON.stringify(moduleUrl)}; await acquireDashboardLock(${JSON.stringify(childHash)}, { platform: 'win32' }); console.log('LOCKED'); setInterval(() => {}, 1000);`,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    await new Promise((resolveReady, rejectReady) => {
      child.once('error', rejectReady);
      child.stdout.once('data', () => resolveReady());
    });
    await assert.rejects(
      acquireDashboardLock(childHash, { platform: 'win32' }),
      error => error.code === 'EADDRINUSE',
    );
    child.kill('SIGKILL');
    await new Promise(resolveExit => child.once('exit', resolveExit));
    const afterKill = await acquireDashboardLock(childHash, { platform: 'win32' });
    await afterKill();
  }
});

test('inaccessible Windows Creator PIDs stay visible so historical recovery remains unknown until exit', async t => {
  const projectPath = await realpath(await mkdtemp(join(tmpdir(), 'creator-inaccessible-pid-')));
  t.after(() => rm(projectPath, { recursive: true, force: true }));
  const directoryIdentity = await projectIdentity(projectPath);
  const classified = classifyProductProcesses([
    {
      pid: 4321,
      parent: 1,
      name: 'CocosCreator.exe',
      startedAt: '2026-12-23T10:00:00.000Z',
      executablePath: '',
      command: '',
    },
    {
      pid: 4322,
      parent: 4321,
      name: 'CocosCreator.exe',
      startedAt: '2026-12-23T10:00:01.000Z',
      executablePath: 'C:\\Cocos\\CocosCreator.exe',
      command: '"C:\\Cocos\\CocosCreator.exe" --type=renderer',
    },
  ]);
  assert.deepEqual(classified.inaccessible, ['CocosCreator.exe']);
  assert.deepEqual(classified.processes.map(p => p.pid), [4321]);

  for (const stage of ['handoff', 'close', 'builder-opening']) {
    const operation = {
      operationId: `op-${stage}`,
      started: 1,
      controller: 99999,
      stage,
      status: 'unknown',
    };
    const row = {
      operation,
      source: {
        pid: 4321,
        startedAt: '2026-12-23T10:00:00.000Z',
        stage,
        projectPath,
        version: '3.8.8',
        directoryIdentity,
      },
    };
    assert.equal(await checkHistorical(row, operation, undefined, async () => classified.processes), 'unknown');
    assert.equal(await checkHistorical(row, operation, undefined, async () => []), 'safe');
  }
});
