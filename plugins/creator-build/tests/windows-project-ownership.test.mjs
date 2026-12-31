import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { win32 } from 'node:path';
import { normalizePathKey } from '../shared/platform-paths.mjs';

// Use the production lease, pipe naming and pointer code with a case-insensitive
// filesystem and a pipe table. Nothing binds to a real user profile or socket.
test('Windows project claims: workbench and CLI aliases share leases and recover the original claim', async t => {
    const profile = 'C:/Users/Quality Analyst';
    let home = profile;
    const files = new Map(), pipes = new Set();
    const key = path => normalizePathKey(path, 'win32')
        .replace(/^c:\\users\\qualit~1(?=\\|$)/, 'c:\\users\\quality analyst')
        .replace(/^d:\\qa-link(?=\\|$)/, 'c:\\users\\quality analyst');
    t.mock.module('node:os', { exports: { homedir: () => home } });
    t.mock.module('node:path', { exports: { ...win32 } });
    t.mock.module('node:fs', { exports: {
        realpathSync: key,
        mkdirSync() {},
        readdirSync(dir) {
            const prefix = key(dir) + '\\';
            return [...files.keys()].filter(file => file.startsWith(prefix)).map(file => file.slice(prefix.length));
        },
        readFileSync: path => files.get(key(path)),
        writeFileSync(path, body) { files.set(key(path), body); },
        renameSync(src, dst) { files.set(key(dst), files.get(key(src))); files.delete(key(src)); },
        rmSync(path) { files.delete(key(path)); },
        unlinkSync(path) { files.delete(key(path)); },
    } });
    t.mock.module('node:net', { exports: { createServer() {
        let pipe, fail;
        return {
            once(event, listener) { fail = listener; },
            listen(options, ready) {
                pipe = options.path;
                assert.ok(pipe.includes('qa-automation-project-'));
                if (pipes.has(pipe)) return fail(Error('in use'));
                pipes.add(pipe);
                ready();
            },
            unref() {},
            close(done) { pipes.delete(pipe); done(); },
        };
    } } });
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    t.after(() => Object.defineProperty(process, 'platform', platform));
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const { ProjectOwnership } = await import('../executor/project-ownership.mjs');
    const { pathKey } = await import('../executor/lifecycle.mjs');
    const project = 'C:/Work/MyGame', alias = 'c:/work/MYGAME/';
    const workbench = win32.join(profile, 'QA Data', 'creator-lifecycle');
    const cli = win32.join(profile, '.creator-build', 'cli', 'creator-lifecycle');
    const op = () => ({ operationId: 'op', requestId: 'original', projectPath: project });
    for (const [ownerDir, peerDir] of [[workbench, cli], [cli, workbench]]) {
        for (const alternative of [profile.toUpperCase(), win32.join(profile), win32.toNamespacedPath(profile),
            'C:/Users/QUALIT~1', 'D:/QA-Link']) {
            home = profile;
            const owner = new ProjectOwnership(ownerDir, pathKey), original = op();
            await owner.enter(original, project);
            home = alternative;
            const peer = new ProjectOwnership(peerDir, pathKey), other = op();
            await assert.rejects(peer.enter(other, alias), /另一入口/);
            await peer.enter(other, 'C:/Work/Independent');
            await peer.leave(other);
            home = profile;
            owner.record(original);
            owner.pin(original);
            await owner.leave(original);
            home = alternative;
            const alternateDir = win32.join(alternative, win32.relative(profile, ownerDir));
            assert.equal(pathKey(alternateDir), pathKey(ownerDir));
            const recovered = new ProjectOwnership(alternateDir, pathKey);
            const saved = JSON.parse(JSON.stringify(original));
            recovered.clear(saved, [{ projectPath: alias }]);
            await assert.rejects(peer.enter(other, alias), /original/);
            recovered.clear({ ...saved, projectClaims: { [owner.key(project)]: 'stale' } }, []);
            await assert.rejects(peer.enter(other, alias), /original/);
            recovered.clear(saved, []);
            await peer.enter(other, alias);
            await peer.leave(other);
            assert.equal(pipes.size + files.size, 0);
            assert.equal(original.projectPath, project);
        }
    }
    home = profile;
    const hash = value => createHash('sha256').update(value).digest('hex');
    const old = op(), owner = new ProjectOwnership(workbench, pathKey);
    const projectKey = owner.key(project);
    const legacyHash = hash(win32.join(home, '.creator-build', 'project-operations', projectKey));
    const legacyPipe = '\\\\.\\pipe\\qa-automation-project-' + legacyHash.slice(0, 32);
    pipes.add(legacyPipe);
    await assert.rejects(owner.enter(op(), project), /另一入口/);
    assert.deepEqual([...pipes], [legacyPipe]);
    pipes.delete(legacyPipe);
    const oldName = hash(JSON.stringify([workbench, old.operationId, 'old-claim'])) + '.json';
    old.projectClaims = { [projectKey]: 'old-claim' };
    files.set(key(win32.join(home, '.creator-build', 'project-operations', projectKey, oldName)), JSON.stringify(old));
    await assert.rejects(owner.enter(op(), project), /original/);
    owner.clear(old, []);
    assert.equal(files.size, 0);
    assert.notEqual(normalizePathKey('/Case', 'darwin'), normalizePathKey('/case', 'darwin'));
});
