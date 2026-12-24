const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtemp, readFile, readdir, realpath, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { test } = require('node:test');
const nativeEvidence = require('./cli-native-evidence.json');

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
        import { join } from 'node:path';
        import { writeFile } from 'node:fs/promises';
        import { Lifecycle } from '${executor}lifecycle.mjs';
        import rules from '${executor}core/evidence/artifact-verification.js';
        class CreatorSessions {
            lifecycle = new Lifecycle();
            acquire(target) {
                assert.equal(target.version, '2.4.12');
                return { status: () => ({ state: 'connected', actualVersion: target.version, projectPath: target.projectPath,
                    processState: process.env.CREATOR_TEST_CASE === 'exited' ? 'closed' : 'running' }) };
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
                const mode = process.env.CREATOR_TEST_CASE;
                const evidence = ${JSON.stringify(nativeEvidence)}.find(sample => sample.name === mode);
                if (mode === 'takeover') return { status: 'failed', buildSubmitted: false,
                    tasks: { before: {}, idle: true, unchanged: true }, execution: { cases: [] },
                    interactionBlocked: 'manual input', detachOnly: true, preserveWindow: true };
                const scope = { caseId: 'one', platformId: 'web-desktop' };
                await hooks.beforeSubmit({ ...scope, outputPath: session.status().projectPath, baselineTaskIds: [], parametersDigest: 'abc' });
                const linkedTaskIds = evidence?.linkedTasks ? ['linked'] : [];
                await hooks.onReceipt({ ...scope, id: 'cli-task', linkedTaskIds, parametersMatch: true });
                const verification = rules.verificationFor('2.4.12', input.cases[0]);
                const task = { id: 'cli-task', state: 'success', parameters: { 'project.md5Cache': false },
                    outputPath: session.status().projectPath };
                const path = join(task.outputPath, 'index.html');
                await writeFile(path, 'entry');
                const submission = { status: 'submitted', receipt: { id: 'cli-task', parameters: task.parameters } };
                const configuration = { saved: task.parameters };
                const checks = rules.evaluateChecks(verification, task,
                    { status: 'passed', nativeTaskId: task.id, path, size: 5 }, { submission, configuration });
                if (mode === 'missing-check') checks.pop();
                if (mode === 'duplicate') checks.push(checks[0]);
                if (mode === 'changed') checks[0].expected = 'other';
                if (mode === 'failed') checks[0].status = 'failed';
                if (mode === 'no-actual') delete checks[0].actual;
                const row = { caseId: scope.caseId, outcome: 'passed', platform: input.cases[0].platform,
                    task, verification, checks, submission, configuration };
                // Corrupt only the final projection, after capturing a real-shaped receipt and checks.
                if (evidence) {
                    if (evidence.task) {
                        Object.assign(task, evidence.task);
                        submission.receipt.id = task.id;
                    } else {
                        delete row.task;
                        delete row.submission;
                    }
                    if (evidence.linkedTasks) row.linkedTasks = evidence.linkedTasks;
                    if ('actual' in evidence) checks.find(check => check.id === 'native-build').actual = evidence.actual;
                }
                if (mode === 'wrong') submission.receipt.id = 'other';
                if (mode === 'parameter') row.configuration = { fieldIssues: [{ field: 'md5', stage: 'native-parameter' }] };
                return { status: 'passed', buildSubmitted: true, tasks: { idle: true, newNativeIds: ['cli-task', ...linkedTaskIds] },
                    execution: { status: 'finished', cases: mode === 'missing' ? [] : [row] } };
            }
        } });
    `);
    const run = mode => spawnSync(process.execPath, ['--experimental-test-module-mocks', '--import', pathToFileURL(preload).href,
        resolve(__dirname, '../cli/index.mjs'), 'execute', '--cases', file, '--version', '2.4.12', '--project', root,
        '--creator', join(root, 'unused')], { cwd: root, encoding: 'utf8', timeout: 8000, env: { ...process.env, CREATOR_TEST_CASE: mode } });
    const child = run('primary');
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
    for (const { name, passes } of nativeEvidence) {
        const result = name === 'primary' ? child : run(name);
        assert.equal(result.status, passes ? 0 : 2, name + ' ' + result.stderr);
        assert.equal(JSON.parse(result.stdout).status, passes ? 'passed' : 'partial', name);
    }
    const taken = run('takeover');
    assert.equal(taken.status, 1, taken.stderr);
    assert.equal(JSON.parse(taken.stdout).session.state, 'disconnected');
    const exited = run('exited');
    assert.equal(exited.status, 1, exited.stderr);
    const refused = JSON.parse(exited.stdout);
    assert.match(refused.error, /提交前 Creator/);
    assert.deepEqual(await readdir(refused.evidenceDirectory), ['admission.json']);
    for (const mode of ['missing', 'wrong']) {
        const child = run(mode);
        assert.equal(child.status, 1, child.stderr);
        const incomplete = JSON.parse(child.stdout);
        assert.equal(incomplete.session.state, 'disconnected');
        assert.match(incomplete.holdReason, /平台|回执|原生任务记录/);
    }
    for (const mode of ['parameter', 'missing-check', 'duplicate', 'changed', 'failed', 'no-actual']) {
        const partial = run(mode);
        assert.equal(partial.status, 2, partial.stderr);
        assert.equal(JSON.parse(partial.stdout).status, 'partial');
    }
});
