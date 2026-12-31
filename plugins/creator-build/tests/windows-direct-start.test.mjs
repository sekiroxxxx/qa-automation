import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Exercise the actual Windows response decoder, direct launcher and journal;
// no PowerShell, named pipe or editor is started.
test('Windows direct Creator: only explicit native rejection settles a failed launch', async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'creator-direct-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const launcher = file => new URL('../connectors/launcher/' + file + '.mjs', import.meta.url);
    const locks = launcher('dashboard-ownership');
    t.mock.module(locks, { exports: { ...await import(locks), acquireDashboardLock: async () => async () => {} } });
    const { CreatorSessions } = await import('../executor/session.mjs');
    let reply, script, calls;
    t.mock.module('node:child_process', { exports: { execFile(_bin, args, _opts, done) {
        script = args.at(-1);
        calls++;
        if (reply instanceof Error) done(reply);
        else done(null, { stdout: JSON.stringify(reply) });
    } } });
    const windows = await import(launcher('windows').href + '?offline');
    t.mock.module(launcher('host'), { exports: {
        readApp: () => ({ version: '3.8.8', executable: 'Creator.exe' }),
        processes: async () => [],
        spawnWithCdp: windows.spawnWithCdp,
    } });
    const { startCreator } = await import(launcher('index').href + '?offline');
    // The OS transport is synthetic. Exercise the real journal under a temporary profile.
    const old = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.HOME = process.env.USERPROFILE = root;
    t.after(() => {
        for (const [name, value] of Object.entries(old)) {
            if (value === undefined) delete process.env[name]; else process.env[name] = value;
        }
    });
    for (const [name, result, retry] of [
        ['missing', { creatorStartRejected: 2 }, true],
        ['format', { creatorStartRejected: 193 }, true],
        ['permission', { creatorStartRejected: 5 }, false],
        ['ambiguous', { creatorStartRejected: 2, pid: null }, false],
        ['empty', {}, false],
        ['timeout', Object.assign(Error('timeout'), { killed: true }), false],
        ['exit', Object.assign(Error('启动目标进程失败'), { code: 1 }), false],
    ]) {
        reply = result;
        calls = 0;
        const projectPath = join(root, name);
        await mkdir(join(projectPath, 'assets'), { recursive: true });
        await writeFile(join(projectPath, 'package.json'), '{}');
        const target = { version: '3.8.8', projectPath, creatorPath: root, launchMode: 'direct' };
        const options = { dataDirectory: join(root, name + '-data'), direct: startCreator, processList: async () => [] };
        const sessions = new CreatorSessions(options);
        const id = 'attempt-' + name;
        await assert.rejects(sessions.lifecycle.run(id, () => sessions.acquire(target, id),
            { kind: 'execute', requestId: id, taskId: id }), { outcome: retry ? 'blocked' : 'unknown' });
        assert.match(script, /creatorStartRejected/);
        const restarted = new CreatorSessions(options);
        for (const owner of [sessions, restarted]) {
            if (retry) await owner.checkAdmission('execute', [target]);
            else {
                await assert.rejects(owner.checkAdmission('execute', [target]), /现场待确认/);
                assert.equal(owner.lifecycle.snapshot()[0].requestId, id);
            }
        }
        assert.equal(calls, 1);
    }
    reply = { pid: 77, parent: 8 };
    assert.deepEqual(await windows.spawnWithCdp('Creator.exe', [], root, { directCreator: true }), reply);
    await windows.spawnWithCdp('Dashboard.exe', []);
    assert.doesNotMatch(script, /creatorStartRejected/);
});
