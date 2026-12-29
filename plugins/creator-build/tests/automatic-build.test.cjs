const assert = require('node:assert/strict');
const { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { prepareAutomaticVersion } = require('../executor/core/planning/automatic-version');

const readJson = async path => JSON.parse(await readFile(path, 'utf8'));

async function automation(t, options = {}) {
    const { automaticBuildFixture } = await import('../../../contracts/automation/tests/fixtures/automatic-build.mjs');
    const { createPlugin } = await import('../plugin/index.mjs');
    const { WorkbenchSession } = await import('../plugin/session.mjs');
    const { request } = automaticBuildFixture();
    request.collection.pluginId = 'creator-build';
    const root = await realpath(await mkdtemp(join(tmpdir(), 'creator-automatic-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const context = { dataDirectory: join(root, 'data'), outputDirectory: join(root, 'runs') };
    request.target.projectRoot = root;
    for (const row of request.target.versionItems) {
        row.creatorPath = join(root, row.version + '.app');
        row.dashboardPath = join(root, 'Dashboard.app');
        await mkdir(row.creatorPath);
        await mkdir(row.dashboardPath, { recursive: true });
    }
    const steps = [], tasks = new Map();
    let active = false, stopOpen = options.launchBlocked, stopClose = options.cleanupUnknown;
    const dashboard = {
        pid: 9,
        async createProjectFromTemplate(target) {
            assert.equal(active, false);
            steps.push('create:' + target.version + ':' + target.template);
            if (options.creationUnknown && target.version === '2.4.12')
                throw Object.assign(new Error('建项回报丢失'), { outcome: 'unknown' });
            if (options.templateUnavailable && target.version === '2.4.12')
                throw Object.assign(new Error('当前版本模板不可用'), { reasonCode: 'template_unavailable' });
            await mkdir(target.projectPath);
            if (options.stopDuringCreation) await plugin.stop((await plugin.list())[0].id);
            return target;
        },
        async openCreatedProject(target, receipt) {
            const { taskId, versionItemId } = target;
            assert.equal(receipt.projectPath, target.projectPath);
            assert.equal(active, false);
            assert.equal((await readJson(join(context.outputDirectory, taskId, 'task.json')))
                .actualTarget.versionItems.find(row => row.versionItemId === versionItemId).creationReceiptId, target.creationReceiptId);
            steps.push('open:' + versionItemId);
            if (options.closedBeforeConnect && versionItemId === 'A') {
                const session = {
                    status: () => ({ state: 'closed', processState: 'closed', pid: 101 }),
                    disconnect() { return this.status(); },
                };
                throw Object.assign(new Error('Creator 在接入前已确认退出'), { outcome: 'blocked', session });
            }
            if (stopOpen) {
                stopOpen = false;
                throw Object.assign(new Error('Creator 明确拒绝启动'), { outcome: 'blocked' });
            }
            let state = 'connected';
            active = true;
            tasks.set(versionItemId, { taskId, target });
            return { version: target.version, project: target.projectPath,
                ...(options.readTimeout && versionItemId === 'A' && {
                    page: { async evaluate() { throw Object.assign(new Error('read timeout'), { code: 'LAUNCH_TIMEOUT' }); } },
                    browser: {},
                }),
                status: () => ({ state, actualVersion: target.version, projectPath: target.projectPath }),
                connect() { state = 'connected'; return this; },
                close() {
                    steps.push('close:' + versionItemId);
                    if (stopClose) {
                        stopClose = false;
                        throw new Error('未确认窗口回收');
                    }
                    active = false;
                    state = 'closed';
                    return this.status();
                },
                disconnect() { active = false; state = 'disconnected'; steps.push('retain:' + versionItemId); return this.status(); },
                handoff() {
                    active = false;
                    state = 'handed-off';
                    steps.push('handoff:' + versionItemId);
                    return this.status();
                },
            };
        },
        close() { steps.push('close-dashboard'); },
        disconnect() { steps.push('retain-dashboard'); },
    };
    const sessions = new WorkbenchSession({
        dashboard: () => { steps.push('open-dashboard'); return dashboard; },
        assertIdle() {},
        async projectReceipt(id, target) {
            const { receipt, status } = await readJson(join(context.dataDirectory, 'project-creations', id + '.json'));
            assert.equal(status, 'created');
            for (const key of ['dashboardPath', 'creatorPath', 'version', 'projectPath']) assert.equal(receipt[key], target[key]);
            return receipt;
        },
    });
    const plugin = createPlugin(context, { sessions, async prepareVersion(session, { targetItemId, expectedTarget }) {
        options.onPrepare?.(targetItemId, expectedTarget);
        steps.push('discover:' + targetItemId);
        if (options.discoveryAlreadyPresent) {
            const path = join(context.outputDirectory, tasks.get(targetItemId).taskId, 'discovery');
            await mkdir(path);
            await writeFile(join(path, targetItemId + '.json'), 'existing manifest');
        }
        const identity = { creatorVersion: session.version, projectPath: session.project };
        if (options.readTimeout && targetItemId === 'A') {
            const { prepareVersionBuild } = await import('../executor/index.mjs');
            // Exercise the actual 3.x readiness gate.
            return prepareVersionBuild(session, { targetItemId, expectedTarget });
        }
        if (options.historyOpen && targetItemId === 'A') {
            return prepareAutomaticVersion({
                identity, status: 'partial', buildSubmitted: false, preserveWindow: true,
                tasks: { idle: true, unchanged: true }, restoration: { status: 'not-needed' },
                registeredPlatformIds: ['web'],
                platforms: [{ id: 'web', status: 'failed', reason: '正在编辑历史构建' }], cases: [],
            }, { targetItemId });
        }
        const platforms = targetItemId === 'A' ? ['web', 'mobile'] : ['web'];
        const prepared = { targetItemId, identity,
            discovery: { status: 'complete', platforms: [...platforms.map(platformId => ({ platformId, title: platformId, readiness: 'ready' })),
                { platformId: 'unavailable', title: 'Unavailable', readiness: 'not-applicable', reason: '此版本未开放' }] },
            groups: platforms.map(platformId => {
                const platform = { categoryId: 'release', platformId };
                return { platformId, title: platformId, selection: { platform, steps: [], useCurrentConfiguration: true },
                    async execute() {
                        const { taskId } = tasks.get(targetItemId);
                        const manifest = await readJson(join(context.outputDirectory, taskId, 'discovery', targetItemId + '.json'));
                        const group = manifest.platforms.find(row => row.platformId === platformId).groups[0];
                        assert.ok(group.expectedItems[0].id);
                        assert.equal(manifest.taskId, taskId);
                        assert.equal((await readJson(join(context.outputDirectory, taskId, 'task.json')))
                            .discoveries.find(row => row.targetItemId === targetItemId).status, 'complete');
                        if (options.firstRead && targetItemId === 'A') {
                            const { observeBuilder } = require('../executor/core/execution/builder-observation');
                            const fail = () => { throw new Error('read failed: ' + options.firstRead); };
                            return observeBuilder({
                                host: { version: session.version, projectPath: session.project },
                                readQueue: options.firstRead === 'queue' ? fail : () => ({ free: true, tasks: [] }),
                                readNative: options.firstRead === 'native' ? fail :
                                    () => ({ idle: true, count: 0, records: {}, taskRecords: {} }),
                                builder: { getSupportedPlatforms: () => [platformId] }, readCatalog: fail,
                                build: {}, selections: [{ platform, steps: [] }], run: { id: 'first-read' },
                            });
                        }
                        steps.push('build:' + targetItemId + ':' + platformId);
                        if (options.hold && targetItemId === 'A')
                            return { identity, buildSubmitted: null, tasks: { error: '原生任务归属待核验' } };
                        const failed = !options.allPass && targetItemId === 'A' && platformId === 'web';
                        const outputPath = join(session.project, 'build', platformId);
                        const path = join(outputPath, 'index.html');
                        await mkdir(outputPath, { recursive: true });
                        await writeFile(path, 'build');
                        return { identity, buildSubmitted: true, tasks: { idle: true }, execution: { cases: [{
                            platform, outcome: failed ? 'failed' : 'passed',
                            task: { id: platformId === 'mobile' ? '43' : '42', state: failed ? 'failed' : 'success', outputPath },
                            ...(!failed && { artifactCheck: { path, nativeTaskId: platformId === 'mobile' ? '43' : '42', status: 'passed', size: 5 } }),
                        }] } };
                    },
                };
            }),
        };
        if (options.unresolvedPlatform && targetItemId === 'A') {
            return prepareAutomaticVersion({
                identity, status: 'partial', buildSubmitted: false,
                tasks: { idle: true, unchanged: true }, restoration: { status: 'passed' },
                registeredPlatformIds: [...platforms, 'unavailable'],
                platforms: [
                    ...platforms.map(id => ({ id, status: 'read' })),
                    { id: 'unavailable', status: 'unavailable', reason: 'ambiguous-card' },
                ],
                cases: prepared.groups.map(group => ({ platform: group.selection.platform, title: group.title })),
            }, { targetItemId, makeExecution: ({ cases: [selection] }) =>
                prepared.groups.find(group => group.platformId === selection.platform.platformId).execute });
        }
        return prepared;
    } });
    async function run(input, beforeStart = () => {}) {
        const preview = await plugin.preview(input);
        assert.equal(preview.canStart, true, preview.reason);
        beforeStart(preview);
        const task = await plugin.start(preview.id);
        const file = join(context.outputDirectory, task.id, 'record.json');
        for (let attempt = 0; attempt < 100; attempt++) {
            try { return await readJson(file); }
            catch (error) { if (error.code !== 'ENOENT') throw error; }
            await delay(10);
        }
        assert.fail(JSON.stringify(await plugin.detail(task.id)));
    }
    return { context, steps, request, run, plugin, sessions };
}

test('a hold between preview and start expires the permit without registering a skipped round', async t => {
    const { plugin, request, steps, sessions } = await automation(t);
    const preview = await plugin.preview(request);
    assert.equal(preview.canStart, true);
    sessions.uncertain = '建项回执缺失';
    await assert.rejects(plugin.start(preview.id), /建项回执缺失/);
    await assert.rejects(plugin.start(preview.id), /预览/);
    const blocked = await plugin.preview(request);
    assert.equal(blocked.canStart, false);
    assert.match(blocked.reason, /建项回执缺失/);
    await assert.rejects(plugin.start(blocked.id), /预览/);
    assert.deepEqual(await plugin.list(), []);
    assert.deepEqual(steps, []);
});

test('an unresolved click is not replayed by a fresh preview or an unused older permit', async t => {
    const { plugin, request, run, steps } = await automation(t, { hold: true });
    const old = await plugin.preview(request);
    const { task } = await run(request);
    const original = [...steps];
    assert.equal(task.outcome, 'unknown');
    await assert.rejects(plugin.start(old.id), /预览/);
    assert.equal((await plugin.preview(request)).canStart, false);
    assert.deepEqual(steps, original);
    assert.equal((await plugin.list()).length, 1);
});

test('a receipt that changed after preview cannot open the wrong project or register a new round', async t => {
    const { context, plugin, request, run, steps } = await automation(t, { launchBlocked: true });
    request.target.versionItems = request.target.versionItems.slice(0, 1);
    const { task } = await run(request);
    const { projectPath, creationReceiptId } = task.actualTarget.versionItems[0];
    Object.assign(request.target.versionItems[0], { projectPath, creationReceiptId });
    request.requestId = 'retry';
    const preview = await plugin.preview(request);
    assert.ok(preview.canStart, preview.reason);
    const path = join(context.dataDirectory, 'project-creations', creationReceiptId + '.json');
    const entry = await readJson(path);
    entry.receipt.projectPath = context.outputDirectory;
    await writeFile(path, JSON.stringify(entry));
    const before = [...steps];
    await assert.rejects(plugin.start(preview.id), /回执/);
    assert.deepEqual(steps, before);
    assert.equal((await plugin.list()).length, 1);
});

for (const allPass of [true, false]) test('an intentional rerun reuses the project after a settled ' + (allPass ? 'pass' : 'failure'), async t => {
    const { request, run, steps } = await automation(t, { allPass });
    request.target.versionItems = request.target.versionItems.slice(0, 1);
    const { task: original } = await run(request);
    const { creationReceiptId, projectPath } = original.actualTarget.versionItems[0];
    request.requestId = 'second';
    Object.assign(request.target.versionItems[0], { creationReceiptId, projectPath });
    const { task: next } = await run(request);
    assert.notEqual(next.id, original.id);
    assert.equal(next.outcome, allPass ? 'passed' : 'failed');
    assert.equal(steps.filter(s => s.startsWith('create:')).length, 1);
    assert.equal(steps.filter(s => s === 'build:A:web').length, 2);
});

test('automatic builds freeze version order and discover before submitting, then continue after a known failure', async t => {
    const { request, steps, run, context, plugin } = await automation(t);
    assert.equal((await plugin.describe()).chains[0].supportsAutomaticBuild, true);
    const record = await run(request, preview => {
        assert.deepEqual(steps, []);
        assert.equal(preview.resolvedCount, null);
        assert.equal(preview.plannedSubmissions, null);
        assert.deepEqual(preview.automaticPlan.targets.map(row => [row.targetItemId, row.project.template]), [['A', 'hello-world'], ['B', 'gi']]);
        assert.notEqual(...preview.automaticPlan.targets.map(row => row.project.expectedProjectPath));
    });
    assert.deepEqual(steps, ['open-dashboard', 'create:2.4.12:hello-world', 'open:A', 'discover:A', 'build:A:web', 'build:A:mobile',
        'close:A', 'create:3.8.7:gi', 'open:B', 'discover:B', 'build:B:web', 'close:B', 'retain-dashboard']);
    const { task } = record;
    assert.equal(task.outcome, 'failed');
    assert.deepEqual(task.counts, { total: 3, completed: 3 });
    assert.deepEqual(task.groups.map(group => [group.targetItemId, group.platformId, group.status, group.nativeTasks[0].id]),
        [['A', 'web', 'failed', '42'], ['A', 'mobile', 'passed', '43'], ['B', 'web', 'passed', '42']]);
    assert.deepEqual(task.actualTarget.versionItems.map(row => row.status), ['failed', 'passed']);
    for (const discovery of task.discoveries) {
        assert.equal(discovery.platforms.at(-1).status, 'not-applicable');
        const { taskId, requestId, ...saved } = await readJson(join(context.outputDirectory, task.id, 'discovery', discovery.targetItemId + '.json'));
        assert.equal(requestId, task.requestId);
        assert.equal(taskId, task.id);
        assert.deepEqual(saved, discovery);
    }
    const entries = record.artifacts.filter(artifact => artifact.kind === 'evidence');
    assert.equal(entries.length, 2);
    for (const artifact of entries) await access(join(context.outputDirectory, task.id, artifact.path));
});

test('a platform that cannot be identified keeps the automatic version blocked while ready platforms still build', async t => {
    const { request, steps, run } = await automation(t, { unresolvedPlatform: true, allPass: true });
    const { task } = await run(request);
    assert.equal(task.outcome, 'blocked');
    assert.deepEqual(task.actualTarget.versionItems.map(row => row.status), ['blocked', 'passed']);
    assert.deepEqual(steps.filter(step => step.startsWith('build:')), ['build:A:web', 'build:A:mobile', 'build:B:web']);
    assert.ok(task.groups.every(group => group.status === 'passed'));
    assert.deepEqual(task.discoveries[0].platforms.at(-1), {
        platformId: 'unavailable', title: 'unavailable', groups: [], status: 'blocked', reason: 'ambiguous-card',
    });
});

test('automatic builds freeze the default and per-item AGC files and keep replacement approval scoped to the file', async t => {
    const prepared = [];
    const { request, run } = await automation(t, { allPass: true, onPrepare: (id, target) => {
        prepared.push([id, target.agcServiceConfigPath, target.replaceAgcServiceConfig]);
    } });
    const dir = request.target.projectRoot;
    const common = join(dir, 'default.json'), custom = join(dir, 'override.json');
    await writeFile(common, '{}');
    await writeFile(custom, '{}');
    Object.assign(request.target, { agcServiceConfigPath: common, replaceAgcServiceConfig: true });
    request.target.versionItems[1].agcServiceConfigPath = custom;
    const { task } = await run(request, preview => {
        assert.match(preview.items[0].reason, /默认补充文件/);
        assert.match(preview.items[1].reason, /本版本补充文件/);
        request.target.agcServiceConfigPath = '/changed-after-preview.json';
    });
    assert.deepEqual(prepared, [['A', common, true], ['B', custom, false]]);
    assert.equal(task.requestedTarget.agcServiceConfigPath, common);
    assert.equal(task.outcome, 'passed');
});

test('automatic existing projects respect explicit false and leave unavailable material to Builder', async t => {
    const { previewAutomaticBuild } = await import('../plugin/automatic-build.mjs');
    const { request } = await automation(t);
    const dir = request.target.projectRoot;
    const missing = join(dir, 'missing.json');
    Object.assign(request.target, { agcServiceConfigPath: missing, replaceAgcServiceConfig: true });
    request.target.versionItems = [{ ...request.target.versionItems[0], projectPath: dir, replaceAgcServiceConfig: false }];
    const { preview, targets } = await previewAutomaticBuild(request, {});
    assert.equal(preview.canStart, true, preview.reason);
    assert.match(preview.items[0].reason, /工程现有配置/);
    assert.equal(targets[0].target.agcServiceConfigPath, missing);
    assert.equal(targets[0].target.replaceAgcServiceConfig, false);
});

test('an automatic version with an open history edit is handed off and the next version still runs', async t => {
    const { request, steps, run } = await automation(t, { historyOpen: true, allPass: true });
    const { task } = await run(request);
    assert.equal(task.outcome, 'blocked');
    assert.deepEqual(task.actualTarget.versionItems.map(row => [row.status, row.cleanupState]),
        [['blocked', 'handed-off'], ['passed', 'closed']]);
    assert.ok(steps.includes('handoff:A'));
    assert.ok(!steps.includes('close:A'));
    assert.deepEqual(steps.filter(step => step.startsWith('build:')), ['build:B:web']);
});

test('R1: same automatic round continues after a read timeout without closing an unverified editor', async t => {
    const { request, steps, run } = await automation(t, { readTimeout: true, allPass: true });
    request.target.versionItems[0].version = '3.8.4';
    const { task } = await run(request);
    assert.deepEqual(task.actualTarget.versionItems.map(row => row.status), ['blocked', 'passed']);
    assert.deepEqual(steps.filter(step => step.startsWith('build:')), ['build:B:web']);
    assert.ok(!steps.includes('close:A'));
    assert.equal(task.outcome, 'blocked');
    assert.equal(task.discoveries[0].status, 'interrupted');
    assert.equal(task.discoveries[1].status, 'complete');
    assert.ok(task.targetUses.every(row => row.state === 'released'));
});

for (const firstRead of ['queue', 'native', 'catalog']) {
    test('R5: failed ' + firstRead + ' read after discovery releases this use and allows B and a new preview', async t => {
        const { request, steps, run, sessions, plugin } = await automation(t, { firstRead, allPass: true });
        const { task } = await run(request);
        assert.deepEqual(task.actualTarget.versionItems.map(row => row.status), ['blocked', 'passed']);
        assert.deepEqual(task.groups.map(group => group.status), ['blocked', 'skipped', 'passed']);
        assert.equal(task.groups[1].reason, 'read failed: ' + firstRead);
        assert.deepEqual(steps.filter(step => step.startsWith('build:')), ['build:B:web']);
        assert.ok(!steps.includes('close:A'));
        assert.ok(task.targetUses.every(row => row.state === 'released'));
        assert.equal(sessions.pending, undefined);
        const next = await plugin.preview({ ...request, requestId: 'next-preview' });
        assert.equal(next.canStart, true, next.reason);
    });
}

test('unconfirmed native submission retains the session and prevents the next platform and version', async t => {
    const { request, steps, run, context } = await automation(t, { hold: true });
    const { task } = await run(request);
    assert.deepEqual(steps, ['open-dashboard', 'create:2.4.12:hello-world', 'open:A', 'discover:A', 'build:A:web', 'retain:A', 'retain-dashboard']);
    assert.equal(task.outcome, 'unknown');
    assert.deepEqual(task.groups.map(group => group.status), ['unknown', 'skipped']);
    assert.deepEqual(task.actualTarget.versionItems.map(row => row.status), ['unknown', 'skipped']);
    assert.deepEqual(task.discoveries[1], { targetItemId: 'B', status: 'pending', platforms: [], reason: '原生任务归属待核验' });
    await assert.rejects(access(join(context.outputDirectory, task.id, 'discovery', 'B.json')), { code: 'ENOENT' });
});

test('an explicit template rejection is reported and lets the next version create and build', async t => {
    const { request, steps, run } = await automation(t, { templateUnavailable: true, allPass: true });
    const { task } = await run(request);
    assert.equal(task.outcome, 'blocked');
    assert.deepEqual(task.actualTarget.versionItems.map(row => row.status), ['blocked', 'passed']);
    assert.match(task.discoveries[0].reason, /模板不可用/);
    assert.ok(steps.includes('build:B:web'));
    assert.ok(!steps.includes('open:A'));
});

test('unconfirmed shared creation stops dispatch, but a lost close protects only its own project', async t => {
    for (const options of [{ creationUnknown: true }, { cleanupUnknown: true, allPass: true }]) {
        const { request, steps, run } = await automation(t, options);
        const { task } = await run(request);
        assert.equal(task.outcome, 'unknown');
        assert.equal(task.actualTarget.versionItems[1].status, options.cleanupUnknown ? 'passed' : 'skipped');
        assert.equal(steps.at(-1), 'retain-dashboard');
        assert.equal(steps.includes('create:3.8.7:gi'), !!options.cleanupUnknown);
        if (options.cleanupUnknown) {
            assert.ok(steps.includes('retain:A'));
            assert.equal(steps.filter(s => s === 'build:B:web').length, 1);
        }
    }
});

test('a known first-launch failure retains the created project and a new run reuses its exact receipt', async t => {
    const { request, steps, run } = await automation(t, { launchBlocked: true, allPass: true });
    request.target.versionItems = request.target.versionItems.slice(1);
    const { task: first } = await run(request);
    const [saved] = first.actualTarget.versionItems;
    assert.equal(saved.status, 'blocked');
    assert.ok(saved.creationReceiptId);
    const retry = structuredClone(request);
    retry.requestId += '-retry';
    delete retry.target.versionItems[0].template;
    Object.assign(retry.target.versionItems[0], { creationReceiptId: saved.creationReceiptId, projectPath: saved.projectPath });
    delete retry.target.projectRoot;
    const { task: second } = await run(retry);
    assert.equal(second.outcome, 'passed');
    assert.equal(second.actualTarget.versionItems[0].creationReceiptId, saved.creationReceiptId);
    assert.equal(second.actualTarget.versionItems[0].projectPath, saved.projectPath);
    assert.equal(steps.filter(step => step === 'create:3.8.7:gi').length, 1);
    assert.equal(steps.filter(step => step === 'open:B').length, 2);
});

test('a Creator confirmed closed before connecting does not hold subsequent versions', async t => {
    const { request, steps, run } = await automation(t, { closedBeforeConnect: true, allPass: true });
    const { task } = await run(request);
    assert.deepEqual(task.actualTarget.versionItems.map(row => row.status), ['blocked', 'passed']);
    assert.equal(task.actualTarget.versionItems[0].cleanupState, 'closed');
    assert.ok(task.actualTarget.versionItems[0].creationReceiptId);
    assert.ok(steps.includes('build:B:web'));
});

test('stop during checkpoint persistence prevents the native project creation request', async () => {
    const { resolveAutomaticTarget } = await import('../plugin/automatic-build.mjs');
    const abort = new AbortController();
    const item = { targetItemId: 'A', creationRequestId: 'create-a', target: { projectPath: '/fixture/project' },
        project: { source: 'template', template: 'hello-world', expectedProjectPath: '/fixture/project' } };
    const row = {};
    await assert.rejects(resolveAutomaticTarget(item, row, {
        create: () => assert.fail('Dashboard must not receive a new project creation request'),
    }, async required => {
        assert.equal(required, true);
        assert.equal(row.creationStatus, 'creating');
        abort.abort();
    }, abort.signal), { outcome: 'stopped' });
    assert.equal(row.creationStatus, 'stopped');
    assert.equal(row.creationReceiptId, undefined);
});

test('stop while acquiring Dashboard saves a definite stopped journal without a native call', async t => {
    const { projectCreationActions } = await import('../plugin/project-creation.mjs');
    const root = await mkdtemp(join(tmpdir(), 'creator-stop-before-dispatch-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const abort = new AbortController();
    const actions = projectCreationActions({ dataDirectory: root, sessions: { async dashboardFor() {
        abort.abort();
        return { createProjectFromTemplate: () => assert.fail('Should not start the native call') };
    } } });
    const input = { requestId: 'create-a', targetItemId: 'A', dashboardPath: root, creatorPath: root, version: '3.8.7',
        template: 'hello-world', parentDirectory: root, projectName: 'NotCreated' };
    const result = await actions.create(input, { alreadyExclusive: true, signal: abort.signal });
    assert.equal(result.items[0].values.status, 'stopped');
    assert.deepEqual(await actions.status({ requestId: input.requestId }), result);
});

test('stopping during creation saves the receipt and keeps Dashboard without opening Creator', async t => {
    const { request, steps, run } = await automation(t, { stopDuringCreation: true });
    const { task } = await run(request);
    assert.equal(task.outcome, 'stopped');
    assert.deepEqual(task.actualTarget.versionItems.map(row => row.status), ['stopped', 'skipped']);
    assert.ok(task.actualTarget.versionItems[0].creationReceiptId);
    assert.deepEqual(steps, ['open-dashboard', 'create:2.4.12:hello-world', 'retain-dashboard']);
});

test('a discovery checkpoint cannot be replaced and a failed registration submits no builds', async t => {
    const { request, steps, run, context } = await automation(t, { discoveryAlreadyPresent: true });
    const { task } = await run(request);
    assert.equal(task.outcome, 'unknown');
    assert.equal(await readFile(join(context.outputDirectory, task.id, 'discovery', 'A.json'), 'utf8'), 'existing manifest');
    assert.ok(!steps.some(step => step.startsWith('build:')));
    assert.ok(!steps.includes('open:B'));
});
