'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { pathToFileURL } = require('node:url');

// V1 exercise only: this mapping has not been verified on real Alipay builds.
// Reproduce a maintainer adding a check for an existing file, without a
// runtime registration API or any changes to dispatch, preview or reporting.
const platform = { categoryId: 'game', platformId: 'alipay-mini-game' };
const field = 'packages.alipay-mini-game.deviceOrientation';
const checkId = 'artifact.exercise-orientation';
const rulesPath = 'executor/core/evidence/artifact-verification.js';

function exerciseCopy(t) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'creator-content-rule-')));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    for (const dir of ['executor', 'plugin', 'shared', 'connectors'])
        cpSync(join(__dirname, '..', dir), join(root, dir), { recursive: true });
    mkdirSync(join(root, 'node_modules'));
    symlinkSync(dirname(require.resolve('playwright-core/package.json')), join(root, 'node_modules', 'playwright-core'), 'junction');

    const path = join(root, rulesPath);
    let source = readFileSync(path, 'utf8');
    function extend(anchor, replacement) {
        assert.equal(source.split(anchor).length, 2, 'Update the exercise insertion point: ' + anchor);
        source = source.replace(anchor, replacement);
    }
    extend("} else uncovered.push('", `} else if (version === '3.8.4' && platformId === '${platform.platformId}') {
        compare('${field}', '${checkId}', 'game.json deviceOrientation');
    $&`);
    extend('const readers = {', `$&
        '${checkId}': () => {
            const value = JSON.parse(text).deviceOrientation;
            if (!['portrait', 'landscape'].includes(value)) throw new Error('方向缺失或无效');
            return value;
        },`);
    writeFileSync(path, source);
    return root;
}

test('V1: extend an existing Creator entry with an isolated content check', async t => {
    const root = exerciseCopy(t);
    const rules = require(join(root, rulesPath));
    const { captureArtifacts, checkBuildArtifact } = require(join(root, 'executor/core/evidence/build-output-path.js'));
    const version = '3.8.4';
    const selection = { platform, steps: [{ purpose: field, target: 'landscape' }] };
    const plan = rules.verificationFor(version, selection);
    const check = result => result.checks.find(c => c.id === checkId);
    assert.equal(check(require('../' + rulesPath).verificationFor(version, selection)), undefined);
    assert.equal(check(rules.verificationFor(version, { ...selection, platform: { platformId: 'another-game' } })), undefined);
    assert.deepEqual(check(plan), { id: checkId, title: 'game.json deviceOrientation', required: true, expected: 'landscape' });
    for (const other of [rules.verificationFor('3.8.8', selection),
        rules.verificationFor(version, { platform, steps: [], useCurrentConfiguration: true })]) {
        assert.equal(check(other), undefined);
        assert.ok(other.uncovered.length);
        assert.ok(other.checks.some(c => c.id === 'artifact.entry' && c.required && c.expected === 'game.json'));
    }

    const projectPath = join(root, 'project');
    const outputPath = join(projectPath, 'build', platform.platformId);
    const task = { id: 'native-1', state: 'success', builderPlatform: platform.platformId, outputPath: outputPath + '-001',
        parameters: { [field]: 'landscape' } };
    const evidence = { configuration: { saved: { [field]: 'landscape' } },
        submission: { status: 'submitted', receipt: { id: task.id, parameters: { [field]: 'landscape' } } } };
    const file = join(task.outputPath, 'game.json');
    mkdirSync(outputPath, { recursive: true });
    mkdirSync(task.outputPath);
    writeFileSync(file, '{"deviceOrientation":"landscape","old":true}');
    const before = captureArtifacts(projectPath, { outputPath, platformId: platform.platformId }, version);
    const read = () => checkBuildArtifact(projectPath, task, before, plan);
    const evaluate = entry => rules.evaluateChecks(plan, task, entry, evidence);
    const failure = entry => rules.requiredFailure(plan, evaluate(entry));
    assert.equal(failure(read()).status, 'unknown');
    rmSync(file);
    assert.equal(failure(read()).id, 'artifact.entry');
    for (const invalid of ['{', '{}', '{"deviceOrientation":false}']) {
        writeFileSync(file, invalid);
        assert.equal(failure(read()).id, checkId);
    }
    writeFileSync(file, '{"deviceOrientation":"landscape"}');
    const valid = read();
    assert.equal(failure(valid), undefined);
    assert.equal(failure({ ...valid, nativeTaskId: 'other' }).id, 'artifact.entry');
    for (const readings of [[], [...valid.readings, ...valid.readings]])
        assert.equal(failure({ ...valid, readings }).status, 'unknown');

    // The prepared directory is correct, but this task's actual sibling is wrong.
    writeFileSync(join(outputPath, 'game.json'), '{"deviceOrientation":"landscape"}');
    const wrong = '{"deviceOrientation":"portrait"}';
    writeFileSync(file, wrong);
    const artifactCheck = read();
    const checks = evaluate(artifactCheck);
    for (const id of ['native-build', 'saved-parameters', 'native-admission', 'native-parameters', 'artifact.entry'])
        assert.equal(checks.find(c => c.id === id)?.status, 'passed', id);
    assert.equal(rules.requiredFailure(plan, checks).id, checkId);

    const plugin = name => import(pathToFileURL(join(root, 'plugin', name + '.mjs')));
    const { definitionFor, preparePreview } = await plugin('cases');
    const { applyReport, newTask } = await plugin('results');
    const { executeGroups } = await plugin('group-execution');
    const identity = { creatorVersion: version, projectPath };
    const target = { version, projectPath, platformIds: [platform.platformId] };
    const definition = definitionFor({ platform, title: 'Exercise', steps: [], editableFields: [
        { id: field, label: '方向', control: 'menu', choices: [
            { label: '横屏', value: 'landscape' }, { label: '竖屏', value: 'portrait' }] }] }, identity);
    const member = { instanceId: 'i', caseId: definition.id, caseRevision: definition.revision, parameters: { [field]: 'landscape' } };
    const request = { requestId: 'exercise', title: '验证', chainId: 'build', definitions: [definition],
        collection: { id: 'c', pluginId: 'creator-build', chainId: 'build', cases: [],
            groups: [{ groupId: 'g', title: 'Exercise', members: [member] }] } };
    const row = { platform, outcome: 'passed', task, ...evidence, artifactCheck };
    const report = { status: 'passed', identity, tasks: { idle: true }, buildSubmitted: true, execution: { cases: [row] } };
    const grouped = preparePreview(request, target, () => async () => report);
    assert.deepEqual(grouped.preview.groups[0].verification, plan);
    const result = newTask(grouped, 'test');
    await executeGroups({ task: result, directory: root, abort: new AbortController() }, grouped, {}, [], () => {});
    assert.equal(result.outcome, 'failed');
    const group = result.groups[0];
    assert.deepEqual(group.checks, checks);
    assert.deepEqual(check(group), { id: checkId, title: 'game.json deviceOrientation',
        expected: 'landscape', actual: 'portrait', status: 'failed' });
    const archive = JSON.parse(readFileSync(join(root, 'groups/g/builder-result.json'), 'utf8'));
    assert.equal(archive.entrySnapshot.originalPath, file);
    assert.equal(archive.report.execution.cases[0].artifactCheck.nativeTaskId, task.id);
    assert.equal(archive.report.execution.cases[0].artifactCheck.sha256, archive.entrySnapshot.sha256);
    assert.equal(readFileSync(join(root, archive.entrySnapshot.path), 'utf8'), wrong);
    delete request.collection.groups;
    request.collection.cases = [member];
    const single = preparePreview(request, target, () => async () => report);
    assert.deepEqual(single.preview.items[0].verification, plan);
    const singleResult = newTask(single, 'test');
    applyReport(singleResult, single, report);
    assert.equal(singleResult.outcome, 'failed');
    assert.deepEqual(check(singleResult.items[0]), check(group));
});
