const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtemp, readFile, readdir, realpath, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { test } = require('node:test');

// Use a separate process for the real argument parser, signals and stdout.
// Neither the launcher nor the Builder implementation is imported.
test('CLI 2.4.12 preserves explicit false, records both proofs and hands off only after a known result', async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'creator-cli-admission-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const file = join(root, 'cases.json');
    const preload = join(root, 'synthetic.mjs');
    const executor = pathToFileURL(resolve(__dirname, '../executor') + '/').href;
    await writeFile(file, JSON.stringify({ cases: [{ platform: { categoryId: 'native', platformId: 'web-desktop' },
        steps: [{ purpose: 'md5', target: false }] }] }));
    await writeFile(preload, `
        import { mock } from 'node:test';
        import assert from 'node:assert/strict';
        import { Lifecycle } from '${executor}lifecycle.mjs';
        class CreatorSessions {
            lifecycle = new Lifecycle();
            acquire(target) {
                assert.equal(target.version, '2.4.12');
                return { status: () => ({ state: 'connected', actualVersion: target.version, projectPath: target.projectPath }) };
            }
            release() { return { state: 'disconnected' }; }
            handoff() { return { state: 'handed-off' }; }
        }
        mock.module('${executor}session.mjs', { exports: { CreatorSessions } });
        mock.module('${executor}index.mjs', { exports: {
            readSessionQueue: () => assert.fail('unexpected recheck'),
            prepareCases: () => assert.fail('unexpected preparation'),
            createCaseExecution: input => async (session, hooks) => {
                assert.equal(input.cases[0].steps[0].target, false);
                if (process.env.CREATOR_TEST_TAKEOVER) return { status: 'failed', buildSubmitted: false,
                    tasks: { before: {}, idle: true, unchanged: true }, execution: { cases: [] },
                    interactionBlocked: 'manual input', detachOnly: true, preserveWindow: true };
                const scope = { caseId: 'one', platformId: 'web-desktop' };
                await hooks.beforeSubmit({ ...scope, outputPath: session.status().projectPath, baselineTaskIds: [], parametersDigest: 'abc' });
                await hooks.onReceipt({ ...scope, id: 'cli-task', linkedTaskIds: [], parametersMatch: true });
                return { status: 'passed', tasks: { idle: true }, execution: { cases: [] } };
            }
        } });
    `);
    const run = takeover => spawnSync(process.execPath, ['--experimental-test-module-mocks', '--import', preload,
        resolve(__dirname, '../cli/index.mjs'), 'execute', '--cases', file, '--version', '2.4.12', '--project', root,
        '--creator', join(root, 'unused')], { cwd: root, encoding: 'utf8', timeout: 8000, env: { ...process.env, CREATOR_TEST_TAKEOVER: takeover } });
    const child = run('');
    assert.equal(child.status, 0, child.stderr);
    const report = JSON.parse(child.stdout);
    assert.equal(report.session.state, 'handed-off');
    const read = async path => JSON.parse(await readFile(join(report.evidenceDirectory, path), 'utf8'));
    const admission = await read('admission.json');
    const [key] = await readdir(join(report.evidenceDirectory, 'submissions'));
    const intent = await read(join('submissions', key, 'intent.json'));
    const receipt = await read(join('submissions', key, 'receipt.json'));
    assert.equal(intent.taskId, admission.taskId);
    assert.equal(receipt.requestId, admission.requestId);
    assert.equal(receipt.id, 'cli-task');
    const taken = run('yes');
    assert.equal(taken.status, 1, taken.stderr);
    assert.equal(JSON.parse(taken.stdout).session.state, 'disconnected');
});
