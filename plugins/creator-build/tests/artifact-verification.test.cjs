'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { tmpdir } = require('node:os');
const { join, dirname } = require('node:path');
const { chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync, readFileSync } = require('node:fs');
const { captureArtifacts, checkBuildArtifact } = require('../executor/core/evidence/build-output-path');
const { verificationFor, evaluateChecks, requiredFailure } = require('../executor/core/evidence/artifact-verification');

function fixture(t, version, platformId, parameters = {}) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'creator-output-')));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const platform = { platformId, categoryId: 'native' };
    const steps = Object.entries(parameters).map(([purpose, target]) => ({ purpose, target }));
    const selection = { platform, steps };
    const verification = verificationFor(version, selection);
    const outputPath = join(root, 'build', platformId);
    const task = { id: 'task-1', state: 'success', builderPlatform: platformId, parameters,
        outputPath: outputPath + '-001' };
    const evidence = { configuration: { saved: { ...parameters } },
        submission: { status: 'submitted', receipt: { id: task.id, parameters: { ...parameters } } } };
    const capture = () => captureArtifacts(root, { platformId, outputPath }, version);
    const write = (file, contents, directory = task.outputPath) => {
        mkdirSync(dirname(join(directory, file)), { recursive: true });
        writeFileSync(join(directory, file), contents);
    };
    function verify(baseline) {
        const artifactCheck = checkBuildArtifact(root, task, baseline, verification);
        const checks = evaluateChecks(verification, task, artifactCheck, evidence);
        return { artifactCheck, checks, failure: requiredFailure(verification, checks) };
    }
    return { root, version, selection, verification, task, capture, write, verify, evidence };
}

test('Web compares the unique decoded title in the task sibling, not another correct output or the receipt', t => {
    const f = fixture(t, '3.8.4', 'web-desktop', { name: 'A & B' });
    const title = '<title>Cocos Creator | A &amp; B</title>';
    const before = f.capture();
    f.write('index.html', title, before.outputPath);
    f.write('index.html', '<title>Cocos Creator | old</title>');
    const wrong = f.verify(before);
    assert.equal(wrong.checks.find(c => c.id === 'native-parameters').status, 'passed');
    assert.equal(wrong.failure.id, 'artifact.title');
    assert.equal(wrong.failure.actual, 'Cocos Creator | old');
    f.write('index.html', title + title);
    assert.match(f.verify(before).failure.reason, /数量/);
    f.write('index.html', '<!--<title>ignored</title>-->' + title);
    assert.equal(f.verify(before).failure, undefined);
    const previous = f.capture();
    chmodSync(join(f.task.outputPath, 'index.html'), 0o600);
    assert.equal(f.verify(previous).failure.reason, 'BUILD_ARTIFACT_UNCHANGED');
    utimesSync(join(f.task.outputPath, 'index.html'), 1, 1);
    assert.equal(f.verify(previous).failure.reason, 'BUILD_ARTIFACT_UNCHANGED');
    assert.equal(f.verify(previous).failure.status, 'unknown');
    const sameText = f.capture();
    f.write('replacement', '<!--<title>ignored</title>-->' + title);
    renameSync(join(f.task.outputPath, 'replacement'), join(f.task.outputPath, 'index.html'));
    assert.equal(f.verify(sameText).failure, undefined);
    assert.equal(f.verify(sameText).artifactCheck.nativeTaskId, f.task.id);
});

test('Android compares application ID and target (not compile) SDK and does not retain unrelated settings', t => {
    const f = fixture(t, '3.8.8', 'android', { 'packages.android.packageName': 'com.qa.demo', 'packages.android.apiLevel': 26 });
    const before = f.capture();
    const file = 'proj/gradle.properties';
    const write = (name, sdk) => f.write(file, 'OTHER=private-value\r\nAPPLICATION_ID=' + name +
        '\r\nPROP_COMPILE_SDK_VERSION=26\r\nPROP_TARGET_SDK_VERSION=' + sdk);
    write('com.qa.demo', 28);
    assert.equal(f.verify(before).failure.id, 'artifact.sdk');
    write('com.qa.other', 26);
    assert.equal(f.verify(before).failure.id, 'artifact.package');
    write('com.qa.demo', 26);
    const result = f.verify(before);
    assert.equal(result.failure, undefined);
    assert.doesNotMatch(JSON.stringify(result), /private-value/);
    assert.equal(f.verify(f.capture()).failure.reason, 'BUILD_ARTIFACT_UNCHANGED');
    assert.equal(f.verify({ ...before, platformId: 'web-desktop' }).failure.reason, 'BUILD_TASK_SCOPE_MISMATCH');
    const entry = result.artifactCheck;
    assert.equal(requiredFailure(f.verification, evaluateChecks(f.verification, f.task,
        { ...entry, nativeTaskId: 'other' }, f.evidence)).id, 'artifact.entry');
    assert.equal(requiredFailure(f.verification, evaluateChecks(f.verification, f.task,
        { ...entry, path: join(before.outputPath, file) }, f.evidence)).id, 'artifact.entry');
    for (const readings of [[], [...entry.readings, ...entry.readings]]) {
        assert.equal(requiredFailure(f.verification, evaluateChecks(f.verification, f.task, { ...entry, readings }, f.evidence)).status, 'unknown');
    }
});

test('OpenPaaS requires both gameId and a fresh package in this task directory', t => {
    const f = fixture(t, '3.8.4', 'openpaas', { 'packages.openpaas.appid': '123' });
    f.write('dist/old.sp', 'old');
    const before = f.capture();
    f.write('manifest.json', '{"gameId":123}');
    f.write('dist/fresh.sp', 'another platform', before.outputPath);
    utimesSync(join(f.task.outputPath, 'dist/old.sp'), 1, 1);
    assert.equal(f.verify(before).failure.id, 'artifact.sp');
    assert.equal(f.verify(before).failure.status, 'unknown');
    f.write('dist/current.sp', 'new');
    const right = f.verify(before);
    assert.equal(right.failure, undefined);
    assert.equal(right.artifactCheck.package.nativeTaskId, f.task.id);
    assert.equal(right.artifactCheck.package.sha256.length, 64);
    f.write('dist/other.sp', 'second');
    assert.equal(f.verify(before).failure, undefined);
    f.write('manifest.json', '{"gameId":"456"}');
    assert.equal(f.verify(before).failure.id, 'artifact.game');
    f.write('manifest.json', '{');
    assert.match(f.verify(before).failure.reason, /无法解析/);
});

test('unfamiliar platforms can prove fresh output without declaring content coverage', t => {
    const f = fixture(t, '3.9.1', 'next');
    f.write('bin/old', 'old');
    const old = join(f.task.outputPath, 'bin/old');
    utimesSync(old, 2000000000, 2000000000);
    const before = f.capture();
    utimesSync(old, 2100000000, 2100000000);
    f.write('unrelated', 'new', before.outputPath);
    assert.equal(f.verify(before).failure.id, 'artifact.output');
    f.write('bin/entry', 'new');
    utimesSync(join(f.task.outputPath, 'bin/entry'), 1, 1);
    const result = f.verify(before);
    assert.equal(result.failure, undefined, result.failure?.reason);
    assert.ok(f.verification.uncovered.length);
    assert.equal(result.artifactCheck.generic, true);
    assert.equal(result.artifactCheck.path, join(f.task.outputPath, 'bin/entry'));
});

test('supplemental entries remain optional and symlinks cannot redirect artifact reads', t => {
    const old = fixture(t, '2.4.12', 'android');
    const supplemental = old.verify(old.capture());
    assert.equal(supplemental.failure.id, 'artifact.output');
    assert.equal(supplemental.failure.status, 'unknown');
    assert.equal(supplemental.artifactCheck.status, 'unknown');
    const f = fixture(t, '3.8.8', 'android');
    const before = f.capture();
    f.write('gradle.properties', 'old', before.outputPath);
    mkdirSync(f.task.outputPath);
    symlinkSync(before.outputPath, join(f.task.outputPath, 'proj'));
    assert.equal(f.verify(before).failure.reason, 'BUILD_OUTPUT_UNSAFE');
});

test('preview, grouped and single reports agree on required checks even when the producer claims success', async t => {
    const { definitionFor, preparePreview } = await import('../plugin/cases.mjs');
    const { applyReport, newTask } = await import('../plugin/results.mjs');
    const { executeGroups } = await import('../plugin/group-execution.mjs');
    const f = fixture(t, '3.8.4', 'web-desktop', { name: 'demo' });
    const identity = { creatorVersion: f.version, projectPath: f.root };
    const target = { version: f.version, projectPath: f.root, platformIds: ['web-desktop'] };
    const { platform } = f.selection;
    const definition = definitionFor({ platform, title: 'Web', steps: [], editableFields: [
        { id: 'name', label: '名称', control: 'text' }] }, identity);
    const member = { instanceId: 'i', caseId: definition.id, caseRevision: definition.revision, parameters: { name: 'demo' } };
    const request = { requestId: 'test', title: '验证', chainId: 'build', definitions: [definition],
        collection: { id: 'c', pluginId: 'creator-build', chainId: 'build', cases: [],
            groups: [{ groupId: 'g', title: 'Web', members: [member] }] } };
    const before = f.capture();
    f.write('index.html', '<title>wrong</title>');
    const row = { platform, outcome: 'passed', task: f.task, ...f.evidence,
        artifactCheck: f.verify(before).artifactCheck };
    const report = { status: 'passed', identity, tasks: { idle: true }, buildSubmitted: true, execution: { cases: [row] } };
    const plan = preparePreview(request, target, () => async () => report);
    assert.deepEqual(plan.preview.groups[0].verification, f.verification);
    const task = newTask(plan, 'test');
    await executeGroups({ task, directory: f.root, abort: new AbortController() }, plan, {}, [], () => {});
    assert.equal(task.outcome, 'failed');
    assert.deepEqual(task.groups[0].checks.map(c => c.id), f.verification.checks.map(c => c.id));
    const snapshot = task.groups[0].evidence.find(e => e.path?.endsWith('index.html'));
    assert.equal(readFileSync(join(f.root, snapshot.path), 'utf8'), '<title>wrong</title>');
    delete request.collection.groups;
    request.collection.cases = [member];
    const single = preparePreview(request, target, () => async () => report);
    const result = newTask(single, 'test');
    applyReport(result, single, report);
    assert.equal(result.outcome, 'failed');
    assert.equal(result.items[0].checks.find(c => c.id === 'artifact.title').actual, 'wrong');
    delete row.artifactCheck;
    const incomplete = newTask(single, 'test');
    applyReport(incomplete, single, report);
    assert.notEqual(incomplete.outcome, 'passed');
});

test('automatic discovery persists requirements before dispatch without inventing field expectations', async t => {
    const { registerAutomaticDiscovery } = await import('../plugin/automatic-build.mjs');
    const f = fixture(t, '3.8.4', 'openpaas');
    const targetItemId = 'automatic';
    const state = { directory: f.root, task: { id: 'id', requestId: 'req', counts: {}, groups: [], items: [],
        discoveries: [{ targetItemId, status: 'pending' }] } };
    const item = { targetItemId, target: { version: f.version, projectPath: f.root } };
    const { platformId } = f.selection.platform;
    const prepared = { targetItemId, identity: { creatorVersion: f.version, projectPath: f.root },
        discovery: { status: 'complete', platforms: [{ platformId, title: 'OpenPaaS', readiness: 'ready' }] },
        groups: [{ platformId, selection: { ...f.selection, useCurrentConfiguration: true } }] };
    const { groups } = await registerAutomaticDiscovery(state, item, prepared, () => {});
    const manifest = JSON.parse(readFileSync(join(f.root, 'discovery', targetItemId + '.json'), 'utf8'));
    const verification = manifest.platforms[0].groups[0].verification;
    assert.deepEqual(verification, groups[0].verification);
    assert.deepEqual(verification.checks.map(check => check.id), ['native-build', 'artifact.entry', 'artifact.sp']);
    assert.match(verification.uncovered.join(), /gameId/);
});

test('Creator 2 supplemental scripts do not exempt the platform from proving fresh output', t => {
    for (const platform of ['android', 'ios', 'mac', 'wechatgame-subcontext', 'bytedance-subcontext']) {
        const f = fixture(t, '2.4.12', platform);
        const script = platform.endsWith('subcontext') ? 'index.js' : 'main.js';
        const entry = f.verification.checks.find(c => c.id === 'artifact.entry');
        assert.equal(entry.required, false);
        assert.equal(f.verification.checks.find(c => c.id === 'artifact.output').required, true);
        const first = f.capture();
        assert.equal(f.verify(first).failure.status, 'unknown');
        mkdirSync(f.task.outputPath, { recursive: true });
        assert.equal(f.verify(first).failure.status, 'unknown');
        f.write(script, 'current');
        assert.equal(f.verify(first).failure, undefined);
        const second = f.capture();
        assert.equal(f.verify(second).failure.status, 'unknown');
        utimesSync(join(f.task.outputPath, script), 2100000000, 2100000000);
        assert.equal(f.verify(second).failure.status, 'unknown');
        f.write('assets/new-file', 'asset');
        const result = f.verify(second);
        assert.equal(result.failure, undefined);
        assert.equal(result.checks.find(c => c.id === 'artifact.entry').status, 'unknown');
        assert.match(result.checks.find(c => c.id === 'artifact.output').actual, /new-file/);
    }
});

test('a claimed passing file must have both task identities, the task output and the frozen file path', t => {
    const f = fixture(t, '3.8.8', 'android');
    const before = f.capture();
    f.write('proj/gradle.properties', 'APPLICATION_ID=demo');
    const { artifactCheck } = f.verify(before);
    for (const [task, entry] of [
        [{ outputPath: undefined }, {}], [{ id: undefined }, {}], [{}, { nativeTaskId: undefined }],
        [{}, { path: undefined }], [{}, { file: 'proj/other.properties' }],
        [{}, { path: join(f.task.outputPath, 'proj/other.properties'), file: 'proj/other.properties' }],
    ]) {
        const checks = evaluateChecks(f.verification, { ...f.task, ...task }, { ...artifactCheck, ...entry });
        assert.equal(requiredFailure(f.verification, checks).id, 'artifact.entry');
    }
});

test('saved, admission and terminal values must separately satisfy frozen compression and linked remote', async t => {
    const { applyFieldChecks, applyVerification } = await import('../plugin/results.mjs');
    const { caseTemplate } = require('../executor/core/configuration/case-templates');
    const aliases = caseTemplate({ creatorVersion: '3.8.4', adapter: 'creator3' });
    for (const [mode, required] of [['zip', true], ['subpackage', false]]) {
        const f = fixture(t, '3.8.4', 'web-desktop', { compression: mode });
        const before = f.capture();
        f.write('index.html', 'entry');
        const { artifactCheck } = f.verify(before);
        const target = { mainBundleCompressionType: mode, mainBundleIsRemote: required };
        const stages = ['saved-parameters', 'native-admission', 'native-parameters'];
        for (const id of stages) {
            const check = f.verification.checks.find(check => check.id === id);
            assert.deepEqual(check.expected, target);
            assert.equal(check.required, true);
        }
        const makeRow = () => ({
            task: { ...f.task, parameters: { ...target } }, artifactCheck, outcome: 'passed',
            configuration: { saved: { ...target }, controls: { mainBundleCompressionType: mode },
                requirements: [{ key: 'mainBundleIsRemote', value: required }] },
            submission: { status: 'submitted', receipt: { id: f.task.id, parameters: { ...target } } },
        });
        const project = row => {
            const group = { checks: [], status: 'passed' };
            applyVerification(group, row, f.verification);
            return group;
        };
        assert.equal(project(makeRow()).status, 'passed');
        for (const [index, stage] of stages.entries()) {
            const row = makeRow();
            const source = [row.configuration.saved, row.submission.receipt.parameters, row.task.parameters][index];
            delete source.mainBundleIsRemote;
            assert.equal(project(row).checks.find(c => c.id === stage).status, 'unknown');
            assert.notEqual(project(row).status, 'passed');
            source.mainBundleIsRemote = !required;
            row.configuration.requirements[0].value = !required;
            const failed = project(row);
            assert.equal(failed.status, 'failed');
            assert.equal(failed.checks.find(c => c.id === stage).actual.mainBundleIsRemote, !required);
            const item = { checks: [], status: 'passed' };
            applyFieldChecks(item, row, { selection: f.selection,
                definition: { parameters: { properties: { compression: { title: '压缩模式' } } } } }, aliases);
            assert.equal(item.status, 'failed');
            assert.equal(item.checks.find(c => c.id.startsWith('remote.') && c.status === 'failed').expected, required);
        }
        const missing = makeRow();
        delete missing.submission;
        assert.equal(project(missing).status, 'unknown');
        const wrong = makeRow();
        wrong.submission.receipt.id = 'another-task';
        assert.equal(project(wrong).status, 'unknown');
    }
});

test('2.4.15 macOS: neither a saved package name nor a new main.js proves the native package name', t => {
    const { createBuildSession } = require('../executor/adapters/creator2/frozen-build');
    const expected = { packageName: 'com.cocos.mac' };
    const f = fixture(t, '2.4.15', 'mac', expected);
    const prepared = { platformId: 'mac', outputPath: f.task.outputPath, expected };
    const build = createBuildSession(f.root, {});
    const read = config => build.receipt({ id: 'mac-1', state: 'success', platform: 'mac', distPath: prepared.outputPath, config },
        { state: 'success' }, prepared);
    const before = f.capture();
    f.write('main.js', 'startup');
    f.evidence.submission.receipt = read({});
    Object.assign(f.task, read({}));
    const { checks, failure } = f.verify(before);
    assert.equal(f.task.parametersMatch, undefined);
    assert.equal(failure.status, 'unknown');
    assert.deepEqual(checks.map(c => [c.id, c.status]), [
        ['native-build', 'passed'], ['saved-parameters', 'passed'], ['native-admission', 'unknown'],
        ['native-parameters', 'unknown'], ['artifact.entry', 'passed'], ['artifact.output', 'passed'],
    ]);
    assert.equal(read({ packageName: 'other' }).parametersMatch, false);
    assert.equal(read(expected).parametersMatch, true);
    prepared.expected = { ...expected, debug: false };
    assert.equal(read({ debug: true }).parametersMatch, false, 'a missing package cannot hide a known difference');
});

test('unconfirmed generic output preserves the verdict without inventing an active native task', t => {
    const { executionHold, assessDispatch } = require('../executor/core/execution/dispatch-order');
    const f = fixture(t, '2.4.12', 'ios');
    const { checks } = f.verify(f.capture());
    const row = { ...f.evidence, task: { ...f.task, parametersMatch: true }, platform: f.selection.platform,
        verification: f.verification, checks, outcome: 'unknown', caseId: 'a' };
    const plan = { digest: 'plan', mode: 'build', cases: [{ id: 'a' }, { id: 'b' }] };
    const execution = { formatVersion: 1, cases: [row], planDigest: plan.digest, runId: 'run', status: 'running' };
    const next = () => assessDispatch(plan, { runId: 'run', caseId: 'b', evidence: execution, environmentSafe: true });
    assert.equal(next().status, 'ready');
    row.task.state = 'running';
    assert.equal(next().status, 'halted');
    row.task.state = 'success';
    execution.status = 'finished';
    const report = { execution, buildSubmitted: true, tasks: { idle: true, newNativeIds: [row.task.id] } };
    assert.equal(executionHold(report), undefined);
    assert.equal(row.outcome, 'unknown');
    for (const ids of [[], [row.task.id, 'unrelated']]) {
        report.tasks.newNativeIds = ids;
        assert.ok(executionHold(report));
    }
    report.tasks.newNativeIds = [row.task.id];
    row.submission.receipt.id = 'other';
    assert.ok(executionHold(report));
});

test('generic output compares object identity and bytes even with identical timestamps and size', t => {
    const f = fixture(t, '3.9.1', 'next');
    const file = join(f.task.outputPath, 'main');
    f.write('main', 'old');
    utimesSync(file, 1, 1);
    const before = f.capture();
    f.write('main', 'new');
    utimesSync(file, 1, 1);
    const changed = f.verify(before);
    assert.equal(changed.failure, undefined);
    assert.notEqual(changed.artifactCheck.previousSha256, changed.artifactCheck.sha256);
    const same = f.capture();
    assert.equal(f.verify(same).failure.status, 'unknown');
    f.write('replacement', 'new');
    renameSync(join(f.task.outputPath, 'replacement'), file);
    utimesSync(file, 1, 1);
    assert.equal(f.verify(same).failure, undefined);
});

test('generic output never treats an unscanned old sibling or a symlink as freshly generated', t => {
    const f = fixture(t, '3.9.1', 'next');
    const build = dirname(f.task.outputPath);
    const other = join(build, 'other');
    f.write('old', 'unrelated', other);
    const before = f.capture();
    mkdirSync(f.task.outputPath);
    symlinkSync(other, join(f.task.outputPath, 'linked'));
    assert.equal(f.verify(before).failure.status, 'unknown');
    f.task.outputPath = other;
    assert.equal(f.verify(before).failure.status, 'unknown');
    f.task.outputPath = join(build, 'next-002');
    f.write('assets/entry', 'new');
    assert.equal(f.verify(before).failure, undefined);
});
