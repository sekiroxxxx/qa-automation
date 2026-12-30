import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Run the actual CLI projection. The simulated session never opens an editor.
test('close receipt keeps CLI preparation success separate from failed cleanup', async t => {
    const root = await mkdtemp(join(tmpdir(), 'creator-close-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const preload = join(root, 'fixture.mjs');
    const executor = new URL('../executor/', import.meta.url).href;
    await writeFile(preload, `
        import { mock } from 'node:test';
        class CreatorSessions {
            lifecycle = { run: (id, action) => action(), snapshot: () => [] };
            acquire() { return { status: () => ({ state: 'connected', reason: 'private transport text', closeReport: {
                phase: 'window', request: 'not-sent', exit: 'unconfirmed', reasons: ['input-observed'],
            } }) }; }
            closeCurrent() { throw new Error('检测到输入事件，未发出关闭请求'); }
        }
        mock.module('${executor}session.mjs', { namedExports: { CreatorSessions } });
        mock.module('${executor}index.mjs', { namedExports: {
            readSessionQueue() {}, createCaseExecution() {},
            prepareCases: () => ({ status: 'passed', buildSubmitted: false,
                tasks: { idle: true, unchanged: true }, restoration: { status: 'passed' } }),
        } });
    `);
    const child = spawnSync(process.execPath, ['--experimental-test-module-mocks', '--import', pathToFileURL(preload).href,
        fileURLToPath(new URL('../cli/index.mjs', import.meta.url)), 'prepare',
        '--version', '3.8.8', '--project', root, '--creator', join(root, 'unused')],
    { cwd: root, encoding: 'utf8', timeout: 8000, env: { ...process.env, HOME: root, USERPROFILE: root } });
    assert.equal(child.status, 1, child.stderr);
    assert.ok(child.stdout, child.stderr);
    const report = JSON.parse(child.stdout);
    assert.doesNotMatch(child.stdout, /private transport text/);
    assert.equal(report.status, 'failed');
    assert.equal(report.operationStatus, 'passed');
    assert.equal(report.buildSubmitted, false);
    assert.equal(report.session.closeReport.request, 'not-sent');
    assert.match(report.sessionError, /未发出关闭请求/);
});
