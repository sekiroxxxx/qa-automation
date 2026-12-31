'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');
const { createBuildSession } = require('../executor/adapters/creator3/frozen-build');
const { captureArtifacts, checkBuildArtifact } = require('../executor/core/evidence/build-output-path');
const { evaluateChecks, requiredFailure, verificationFor, webDesktopMd5Id } = require('../executor/core/evidence/artifact-verification');

const platform = { categoryId: 'web', platformId: 'web-desktop' };
const choice = target => ({ platform, steps: [{ purpose: 'md5', target }] });
const scriptBody = 'hello';
const hashedEntry = 'index.5d414.js'; // First five digits of MD5("hello").
const html = entry => `<!doctype html>
<html>
<head><title>Creator Web Desktop</title></head>
<body>
<script src="src/system.bundle.js"> </script>
<script src="src/import-map.json" type="systemjs-importmap"> </script>
<script>
    System.import('./${entry}').catch(function(err) { console.error(err); })
</script>
</body>
</html>`;
const inertHtml = tag => html(hashedEntry)
    .replace('<script>\n', '<' + tag + '>\n<script>\n')
    .replace('</body>', '</' + tag + '>\n</body>');
const check = row => row.checks.find(({ id }) => id === webDesktopMd5Id);

async function sample(t, spec) {
    const { version = '3.8.8', md5 = true, file = hashedEntry, debug = false } = spec;
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'creator-web-md5-')));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const projectPath = join(root, 'project'), outputName = 'web-desktop-001';
    const outputPath = join(projectPath, 'build', outputName);
    const webTemplate = join(projectPath, 'build-templates', 'web-desktop');
    mkdirSync(outputPath, { recursive: true });
    if (spec.emptyTemplate || spec.templateFile) mkdirSync(webTemplate, { recursive: true });
    if (spec.templateFile) writeFileSync(join(webTemplate, spec.templateFile), 'Project template file');
    const entryPath = join(outputPath, 'index.html');
    const script = join(outputPath, file);
    const upperAlias = join(outputPath, file.toUpperCase());
    if (spec.stale) writeFileSync(script, scriptBody);
    if (spec.staleCaseAlias) writeFileSync(upperAlias, scriptBody);
    if (spec.staleHtml) writeFileSync(entryPath, html(file));
    const key = spec.name ? 'name' : 'md5Cache', target = spec.name ?? md5;
    const options = { platform: platform.platformId, buildPath: 'project://build', outputName: 'web-desktop',
        [key]: target, buildMode: 'normal', debug };
    const builder = createBuildSession(projectPath, { preferences: { get: async () => options } }, version);
    const prepared = await builder.prepare({ platform, operations: [{ binding: { key }, target }] }, [platform.platformId]);
    const baseline = captureArtifacts(projectPath, prepared, version);
    if (spec.templateChanged) {
        mkdirSync(webTemplate, { recursive: true });
        writeFileSync(join(webTemplate, 'index.ejs'), 'New project entry template');
    }
    if (!spec.staleHtml && !spec.entryMissing) writeFileSync(entryPath, spec.html ?? html(file));
    if (spec.staleCaseAlias) {
        // On a case-sensitive test volume reuse the original file identity
        // via a hard link to the name the built-in template references.
        if (!existsSync(script)) linkSync(upperAlias, script);
    } else if (!spec.stale && !spec.scriptMissing) writeFileSync(script, spec.body ?? scriptBody);
    const native = { id: 'task-1', type: 'build', stage: 'build',
        options: { ...options, outputName }, state: 'running' };
    if (spec.noAdmissionDebug) delete native.options.debug;
    const admission = builder.receipt(native, undefined, prepared);
    if (spec.wrongTask) admission.id = 'other-task';
    const task = builder.receipt({ ...native, state: 'success',
        options: { ...options, outputName, debug: spec.noTerminalDebug ? undefined : spec.changedDebug ?? debug } },
    { builderPlatform: platform.platformId, state: 'success' }, prepared);
    const submission = { status: 'submitted', receipt: admission };
    const configuration = { saved: { [key]: target } };
    const selection = spec.name ? { platform, steps: [{ purpose: 'name', target }] } : choice(md5);
    const verification = verificationFor(version, selection);
    const artifactCheck = checkBuildArtifact(projectPath, task, baseline, verification, admission);
    if (spec.wrongScriptTask) artifactCheck.webDesktopMd5.script.nativeTaskId = 'other-task';
    const row = { platform, verification, artifactCheck, configuration, submission, task };
    row.checks = evaluateChecks(verification, task, artifactCheck, row);
    row.outcome = requiredFailure(verification, row.checks)?.status ?? 'passed';
    const identity = { creatorVersion: version, projectPath };
    const report = { status: row.outcome === 'passed' ? 'passed' : 'partial', identity, buildSubmitted: true,
        tasks: { idle: true, newNativeIds: [task.id] }, execution: { status: 'finished', cases: [row] } };
    return { root, version, md5, projectPath, outputPath, selection, identity, row, report };
}

test('Web Desktop MD5 derives the expectation from the confirmed field for exactly 3.8.7 and 3.8.8', async t => {
    for (const version of ['3.8.7', '3.8.8']) {
        for (const md5 of [false, true]) {
            const { row } = await sample(t, { version, md5, file: md5 ? hashedEntry : 'index.js' });
            assert.equal(row.outcome, 'passed');
            assert.equal(check(row.verification).required, true);
            assert.match(row.verification.uncovered.join(' '), /非默认模板.*调试构建.*缓存行为/);
            assert.deepEqual({ actual: check(row).actual, expected: check(row).expected }, { actual: md5, expected: md5 });
            if (md5) assert.equal(row.artifactCheck.webDesktopMd5.script.md5Prefix, '5d414');
        }
    }
    for (const [version, selection] of [
        ['3.8.6', choice(true)],
        ['3.8.8-beta', choice(true)],
        ['3.8.8', { ...choice(true), platform: { platformId: 'web-mobile' } }],
        ['3.8.8', { platform, steps: [], useCurrentConfiguration: true }],
    ]) {
        const verification = verificationFor(version, selection);
        assert.equal(check(verification), undefined);
        assert.ok(verification.uncovered?.length);
        assert.ok(verification.checks.some(({ id, required }) => id === 'artifact.index-html' && required));
    }
    const unknown = verificationFor('3.8.8', { ...choice(true), platform: { platformId: 'future-platform' } });
    assert.equal(check(unknown), undefined);
    assert.ok(unknown.checks.some(({ id, required }) => id === 'artifact.output' && required));
    const older = await sample(t, { version: '3.8.4', debug: true });
    assert.equal(older.row.task.artifactDebug, undefined);
    assert.equal(older.row.submission.receipt.artifactDebug, undefined);
    for (const spec of [{ emptyTemplate: true }, { templateFile: 'favicon.ico' }]) {
        const { row } = await sample(t, spec);
        assert.equal(check(row).actual, true);
        assert.equal(row.outcome, 'passed');
    }
});

test('Web Desktop MD5 distinguishes inapplicable conditions, missing scope evidence and wrong output', async t => {
    const samples = [
        [{ templateFile: 'index.ejs', file: 'index.js' }, 'passed', /web-desktop\/index\.ejs/],
        [{ templateFile: 'index.html', file: 'index.js' }, 'passed', /web-desktop\/index\.html/],
        [{ debug: true, file: 'index.js' }, 'passed', /调试构建/],
        [{ debug: true, templateChanged: true, file: 'index.js' }, 'passed', /调试构建/],
        [{ noAdmissionDebug: true }, 'failed', /调试模式证据/],
        [{ changedDebug: true }, 'failed', /调试模式证据/],
        [{ templateChanged: true }, 'failed', /无法确认.*模板/],
        [{ file: 'index.js' }, 'failed', /文件名.*预期不符/],
        [{ md5: false }, 'failed', /文件名.*预期不符/],
        [{ body: 'wrong output' }, 'failed', /指纹.*内容不符/],
        [{ scriptMissing: true }, 'failed', /BUILD_ARTIFACT_MISSING/],
        [{ stale: true }, 'failed', /BUILD_ARTIFACT_UNCHANGED/],
        [{ md5: false, file: 'index.js', staleCaseAlias: true }, 'failed', /BUILD_ARTIFACT_UNCHANGED/],
        [{ wrongTask: true }, 'failed', /缺少.*原生回执/],
        [{ wrongScriptTask: true }, 'failed', /不属于本组原生任务/],
        [{ entryMissing: true }, 'unknown', /未确认.*index.html/],
        [{ staleHtml: true }, 'unknown', /未确认.*index.html/],
        [{ html: html(hashedEntry) + html(hashedEntry) }, 'failed', /唯一/],
        [{ html: html('../' + hashedEntry) }, 'failed', /唯一/],
        [{ html: inertHtml('template') }, 'failed', /唯一/],
        [{ html: inertHtml('textarea') }, 'failed', /唯一/],
    ];
    for (const [spec, status, reason] of samples) {
        const { row } = await sample(t, spec);
        assert.equal(check(row).status, status, JSON.stringify(spec));
        assert.match(check(row).reason, reason);
        assert.equal(row.outcome === 'passed', status === 'passed');
        if (status === 'passed') {
            assert.match(check(row).actual, /不适用.*未核对/);
            assert.ok(row.artifactCheck.webDesktopMd5.scope);
        }
    }
    const { row } = await sample(t, {});
    const artifact = { ...row.artifactCheck, webDesktopMd5: { status: 'skipped' } };
    assert.equal(check({ checks: evaluateChecks(row.verification, row.task, artifact, row) }).status, 'failed');
});

function runCli({ root, version, selection, projectPath, report }) {
    const cases = join(root, 'cases.json'), preload = join(root, 'synthetic.mjs');
    const executor = pathToFileURL(resolve(__dirname, '../executor') + '/').href;
    writeFileSync(cases, JSON.stringify({ cases: [selection] }));
    writeFileSync(preload, `
        import assert from 'node:assert/strict';
        import { mock } from 'node:test';
        import { Lifecycle } from '${executor}lifecycle.mjs';
        const report = (${JSON.stringify(report)});
        class CreatorSessions {
            lifecycle = new Lifecycle();
            acquire(target) {
                assert.equal(target.version, report.identity.creatorVersion);
                assert.equal(target.projectPath, report.identity.projectPath);
                this.session = { status: () => ({ state: 'connected', actualVersion: target.version,
                    projectPath: target.projectPath, processState: 'running' }) };
                return this.session;
            }
            release(hold, evidence) {
                assert.equal(report.execution.cases[0].outcome, 'unknown');
                assert.equal(evidence.stage, 'submission');
                assert.ok(hold);
                return { state: 'disconnected', hold };
            }
            handoff() { return { ...this.session.status(), state: 'handed-off' }; }
        }
        mock.module('${executor}session.mjs', { exports: { CreatorSessions } });
        mock.module('${executor}index.mjs', { exports: {
            prepareCases: () => { throw new Error('No live Builder'); },
            readSessionQueue: () => { throw new Error('No live session queue'); },
            createCaseExecution: (input, { expectedTarget }) => async (session, hooks) => {
                const [row] = report.execution.cases;
                const platformId = row.platform.platformId;
                assert.equal(input.cases[0].platform.platformId, platformId);
                assert.equal(session.status().actualVersion, expectedTarget.version);
                assert.equal(session.status().projectPath, expectedTarget.projectPath);
                const scope = { caseId: 'case-1', platformId };
                await hooks.beforeSubmit({ ...scope, outputPath: row.task.outputPath,
                    baselineTaskIds: [], parametersDigest: 'fixture' });
                await hooks.onReceipt({ ...scope, id: row.submission.receipt.id, parametersMatch: true });
                return report;
            },
        } });
    `);
    return spawnSync(process.execPath, ['--experimental-test-module-mocks', '--import', pathToFileURL(preload).href,
        resolve(__dirname, '../cli/index.mjs'), 'execute', '--cases', cases, '--version', version,
        '--project', projectPath, '--creator', join(root, 'unused')], {
        cwd: root, encoding: 'utf8', timeout: 8000, env: { ...process.env, HOME: root, USERPROFILE: root },
    });
}

test('Workbench reporting and the CLI agree on both switches and the same negative evidence', async t => {
    const { definitionFor, preparePreview } = await import('../plugin/cases.mjs');
    const { newTask } = await import('../plugin/results.mjs');
    const { executeGroups } = await import('../plugin/group-execution.mjs');
    for (const spec of [{}, { md5: false, file: 'index.js' }, { file: 'index.js' }, { scriptMissing: true },
        { stale: true }, { md5: false, file: 'index.js', staleCaseAlias: true }, { templateFile: 'index.ejs' },
        { emptyTemplate: true }, { templateFile: 'favicon.ico' }, { debug: true }, { wrongScriptTask: true },
        { html: inertHtml('template') }, { html: inertHtml('textarea') }, { entryMissing: true }, { staleHtml: true },
        { lostResult: true }, { lostEvidence: true }, { duplicateResult: true }]) {
        const sampleResult = await sample(t, spec);
        const { root, version, md5, projectPath, identity, row, report } = sampleResult;
        // Both consumers must verify a claimed success, even after some
        // report data is lost or duplicated independently of other evidence.
        row.outcome = report.status = 'passed';
        if (spec.lostResult) row.checks = row.checks.filter(({ id }) => id !== webDesktopMd5Id);
        if (spec.lostEvidence) delete row.artifactCheck.webDesktopMd5;
        if (spec.duplicateResult) row.checks.push({ ...check(row) });
        const title = '入口脚本 MD5 核验';
        const definition = definitionFor({ platform, title, steps: [],
            editableFields: [{ id: 'md5', label: 'MD5 缓存', control: 'toggle' }] }, identity);
        const member = { instanceId: 'i', caseId: definition.id, caseRevision: definition.revision, parameters: { md5 } };
        const request = { requestId: 'evidence', title, chainId: 'build', definitions: [definition],
            collection: { id: 'c', pluginId: 'creator-build', chainId: 'build', cases: [],
                groups: [{ groupId: 'g', title, members: [member] }] } };
        const plan = preparePreview(request, { version, projectPath, platformIds: [platform.platformId] }, () => async () => report);
        assert.deepEqual(plan.preview.groups[0].verification, row.verification);
        const workbench = newTask(plan, 'test');
        await executeGroups({ task: workbench, directory: root, abort: new AbortController() }, plan, {}, [], () => {});
        const workbenchCheck = check(workbench.groups[0]);
        if (spec.lostResult) assert.match(workbenchCheck.reason, /未回报必需/);
        else if (spec.lostEvidence) assert.match(workbenchCheck.reason, /缺少本任务.*范围/);
        else if (spec.duplicateResult) assert.match(workbenchCheck.reason, /结果重复/);
        else assert.deepEqual(workbenchCheck, check(row));
        const expectedPass = !spec.lostResult && !spec.lostEvidence && !spec.duplicateResult && check(row)?.status === 'passed';
        assert.equal(workbench.outcome, expectedPass ? 'passed' : spec.staleHtml ? 'unknown' : 'failed');
        const archive = JSON.parse(readFileSync(join(root, 'groups/g/builder-result.json'), 'utf8'));
        assert.deepEqual(check(archive.report.execution.cases[0]), check(row));
        if (spec.entryMissing || spec.staleHtml) assert.equal(archive.entrySnapshot, undefined);
        else assert.equal(archive.entrySnapshot.sha256, row.artifactCheck.sha256);

        const cli = runCli(sampleResult);
        assert.equal(cli.status, expectedPass ? 0 : 2, cli.stderr);
        const output = JSON.parse(cli.stdout);
        assert.equal(output.status, expectedPass ? 'passed' : 'partial');
        assert.equal(output.session.state, 'handed-off');
        const [cliRow] = output.execution.cases;
        assert.equal(cliRow.outcome, workbench.groups[0].status, JSON.stringify(spec));
        assert.equal(cliRow.reason, workbench.groups[0].reason);
        assert.equal(cliRow.task.state, 'success');
        assert.equal(cliRow.task.id, row.task.id);
        assert.equal(cliRow.submission.receipt.id, row.submission.receipt.id);
        assert.deepEqual(cliRow.checks.find(c => c.id === 'native-build'), row.checks.find(c => c.id === 'native-build'));
        assert.deepEqual(cliRow.checks.filter(({ id }) => id === webDesktopMd5Id), [workbenchCheck]);
        assert.deepEqual(cliRow.artifactCheck, row.artifactCheck);
    }
});

test('CLI preserves the original non-passing outcome and pending ownership on MD5 disagreement', async t => {
    for (const outcome of ['failed', 'unknown']) {
        const input = await sample(t, { scriptMissing: true });
        const { row, report } = input;
        row.outcome = outcome;
        row.reason = outcome === 'unknown' ? 'BUILD_TASK_SCOPE_MISMATCH' : 'BUILD_TASK_PARAMETERS_CHANGED';
        if (outcome === 'unknown') report.execution.status = 'halted';
        const cli = runCli(input);
        assert.equal(cli.status, 2, cli.stderr);
        const output = JSON.parse(cli.stdout);
        const [projected] = output.execution.cases;
        assert.equal(projected.outcome, outcome);
        assert.equal(projected.reason, row.reason);
        assert.equal(check(projected).status, 'failed');
        if (outcome === 'unknown') assert.equal(output.session.hold, row.reason);
        else assert.equal(output.session.state, 'handed-off');
    }
});

async function compareWebResult(input, id, expectedStatus) {
    const { applyVerification } = await import('../plugin/results.mjs');
    const { row } = input;
    assert.equal(row.task.state, 'success');
    assert.equal(row.task.parametersMatch, true);
    assert.equal(row.submission.receipt.parametersMatch, true);
    const group = { status: 'passed', checks: [] };
    applyVerification(group, row, row.verification);
    const result = group.checks.find(check => check.id === id);
    assert.equal(result.status, expectedStatus);
    assert.equal(group.status, expectedStatus);
    const cli = runCli(input);
    assert.equal(cli.status, expectedStatus === 'passed' ? 0 : 2, cli.stderr);
    const output = JSON.parse(cli.stdout);
    const [projected] = output.execution.cases;
    assert.equal(output.session.state, 'handed-off');
    assert.equal(projected.outcome, group.status);
    assert.deepEqual(projected.checks.filter(check => check.id === id), [result]);
    assert.equal(projected.task.state, 'success');
    return result;
}

for (const version of ['3.8.7', '3.8.8']) {
    test('Web evidence: ' + version + ' requires both debug readings even for a project entry', async t => {
        for (const spec of [
            { templateFile: 'index.ejs', noAdmissionDebug: true },
            { templateFile: 'index.html', noTerminalDebug: true },
            { templateFile: 'index.ejs', noAdmissionDebug: true, noTerminalDebug: true },
            { templateFile: 'index.html', changedDebug: true },
            { templateFile: 'index.ejs', debug: true, changedDebug: false },
        ]) {
            const input = await sample(t, { version, ...spec });
            // Even an incorrect claim of success cannot hide a missing prerequisite.
            input.row.outcome = input.report.status = 'passed';
            const result = await compareWebResult(input, webDesktopMd5Id, 'failed');
            assert.match(result.reason, /调试模式证据/);
            assert.equal(result.actual, undefined);
        }
        for (const spec of [{ templateFile: 'index.ejs' }, { templateFile: 'index.html' }, { debug: true }]) {
            const result = await compareWebResult(await sample(t, { version, ...spec }), webDesktopMd5Id, 'passed');
            assert.match(result.actual, /不适用.*未核对/);
            assert.match(result.reason, /项目替换入口|调试构建/);
        }
    });
}

test('Web evidence: 3.8.4 compares the document title and ignores inert markup', async t => {
    const title = '<title>Cocos Creator | A &amp; B</title>';
    const inactive = ['template', 'textarea', 'script', 'style', 'noscript', 'svg', 'iframe', 'xmp']
        .map(tag => '<' + tag + '>' + title + '</' + tag + '>');
    inactive.push('<template><template></template>' + title + '</template>', '<!--' + title + '-->',
        '<div data-sample="' + title + '"></div>', '<svg data-source=asset/>' + title + '</svg>');
    const verify = async (html, status) => compareWebResult(
        await sample(t, { version: '3.8.4', name: 'A & B', html }), 'artifact.title', status);
    for (const fragment of inactive) assert.match((await verify(fragment, 'failed')).reason, /数量为 0/);
    const page = value => '<!DOCTYPE html><html><head><meta charset="utf-8">' + value +
        '</head><body>' + inactive.join('') + '</body></html>';
    assert.equal((await verify(page(title), 'passed')).actual, 'Cocos Creator | A & B');
    assert.equal((await verify('<svg data-source="asset"/>' + title, 'passed')).actual, 'Cocos Creator | A & B');
    assert.equal((await verify(page('<title>Wrong</title>'), 'failed')).actual, 'Wrong');
    assert.match((await verify(page(title + title), 'failed')).reason, /数量为 2/);
});

test('Web title correction: 3.8.4 uses active titles and decodes the project name only once', async t => {
    const title = '<title>Cocos Creator | Apple</title>';
    const script = '<script><!--<script></script>' + title + '--></script>';
    for (const [name, head, status, actual] of [
        ['Apple', title, 'passed', 'Apple'],
        ['Apple', script, 'failed', undefined],
        ['Apple', script + title, 'passed', 'Apple'],
        ['A&copy;B', '<title>Cocos Creator | A&copy;B</title>', 'failed', 'A©B'],
        ['A©B', '<title>Cocos Creator | A&copy;B</title>', 'passed', 'A©B'],
        ['A&copy;B', '<title>Cocos Creator | A&amp;copy;B</title>', 'passed', 'A&copy;B'],
        ['A&trade;B', '<title>Cocos Creator | A&trade;B</title>', 'failed', undefined],
    ]) {
        const input = await sample(t, { version: '3.8.4', name,
            html: '<!doctype html><html><head>' + head + '</head><body></body></html>' });
        const result = await compareWebResult(input, 'artifact.title', status);
        assert.equal(result.actual, actual === undefined ? undefined : 'Cocos Creator | ' + actual);
        if (actual === undefined) assert.match(result.reason, /数量为 0|无法核实/);
    }
});

for (const fault of ['wrong owner', 'lost reading']) {
    test('Web title correction: 3.8.4 rejects a stale success with ' + fault, async t => {
        const { applyVerification } = await import('../plugin/results.mjs');
        const input = await sample(t, { version: '3.8.4', name: 'Apple',
            html: '<!doctype html><html><head><title>Cocos Creator | Apple</title></head><body></body></html>' });
        const { row } = input;
        assert.equal(input.report.status, 'passed');
        if (fault === 'wrong owner') row.artifactCheck.nativeTaskId = 'other-task';
        else delete row.artifactCheck.readings;
        const group = { status: 'passed', checks: [] };
        applyVerification(group, row, row.verification);
        assert.equal(group.status, fault === 'wrong owner' ? 'failed' : 'unknown');
        const cli = runCli(input);
        assert.equal(cli.status, 2, cli.stderr);
        const output = JSON.parse(cli.stdout);
        const [shown] = output.execution.cases;
        assert.equal(output.status, 'partial');
        assert.equal(shown.outcome, group.status);
        assert.equal(shown.reason, group.reason);
        assert.deepEqual(shown.checks, group.checks);
        assert.equal(shown.task.state, 'success');
        assert.deepEqual(shown.artifactCheck, row.artifactCheck);
        assert.equal(output.session.state, 'handed-off');
    });
}
