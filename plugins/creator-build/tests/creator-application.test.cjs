const assert = require('node:assert/strict');
const { test } = require('node:test');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } = require('node:fs/promises');
const { setTimeout: delay } = require('node:timers/promises');

const json = async path => JSON.parse(await readFile(path, 'utf8'));
const scope = (draftId, inputRev = 1) => ({ draftId, inputRev, chainId: 'build' });

async function fixture(t, { pause, makeExecution, automatic, inspectPreparationWindow, observe,
    firstVersion = '2.4.12', inspectWindow } = {}) {
    const { createPlugin } = await import('../plugin/index.mjs');
    const { CreatorSessions } = await import('../executor/session.mjs');
    const root = await realpath(await mkdtemp(join(tmpdir(), 'creator-admission-')));
    const context = { outputDirectory: join(root, 'tasks'), dataDirectory: join(root, 'data') };
    const calls = [], instances = [];
    const versions = [];
    for (const [id, version] of [['A', firstVersion], ['B', '3.8.7']]) {
        const projectPath = join(root, id);
        await mkdir(join(projectPath, 'assets'), { recursive: true });
        await writeFile(join(projectPath, version.startsWith('2.') ? 'project.json' : 'package.json'),
            JSON.stringify(version.startsWith('2.') ? { version } : { creator: { version } }));
        versions.push({ creatorPath: root, dashboardPath: root, launchMode: 'dashboard', versionItemId: id, projectPath, version });
    }
    function request(requestId, items = versions) {
        return { chainId: 'build', requestId, title: '合成输入', target: { buildMode: 'automatic', versionItems: structuredClone(items) },
            collection: { id: 'shared', title: '共享集合', revision: '1', chainId: 'build', pluginId: 'creator-build', cases: [] } };
    }
    function open({ taskId, versionItemId, version, projectPath }) {
        calls.push({ taskId, versionItemId, projectPath });
        let state = 'connected';
        const pid = firstVersion === '3.8.8' && version === '3.8.7' ? 124 : 123;
        return { project: projectPath, version, inspectWindow,
            status: () => ({ state, processState: state === 'closed' ? 'closed' : 'running', pid,
                actualVersion: version, projectPath, taskId, versionItemId }),
            connect() { state = 'connected'; return this; },
            checkProcess() { return this.status().processState; },
            unbind() { state = 'unbound'; return this.status(); },
            close() { state = 'closed'; return this.status(); },
            disconnect() { state = 'disconnected'; return this.status(); },
            handoff() { state = 'handed-off'; return this.status(); } };
    }
    const create = () => {
        const sessions = new CreatorSessions({ direct: open, assertIdle() {}, inspectPreparationWindow,
            dashboard: () => ({ openCreator: open, openCreatedProject: open, close() {}, disconnect() {},
                async createProjectFromTemplate(input) {
                    await mkdir(join(input.projectPath, 'assets'), { recursive: true });
                    await writeFile(join(input.projectPath, 'package.json'), JSON.stringify({ creator: { version: '3.8.0' } }));
                    return input;
                } }) });
        const plugin = createPlugin(context, { sessions, makeExecution,
            prepare(session) {
                if (observe) return observe(session);
                return { status: 'passed', buildSubmitted: false, tasks: { idle: true, unchanged: true },
                    identity: { creatorVersion: session.version, projectPath: session.project },
                    cases: [{ platform: { categoryId: 'native', platformId: 'web-desktop' }, title: '网页', steps: [],
                        editableFields: [{ id: 'name', control: 'text', label: '游戏名称' }] }] };
            },
            async prepareVersion(session, { targetItemId }) {
                if (pause) await pause(targetItemId);
                if (automatic) return automatic(session, targetItemId);
                return { targetItemId, identity: { creatorVersion: session.version, projectPath: session.project },
                    discovery: { status: 'complete', platforms: [
                        { platformId: 'web', title: '网页', readiness: 'not-applicable', reason: '合成环境' },
                    ] }, groups: [] };
            },
        });
        instances.push(plugin);
        return { plugin, sessions };
    };
    t.after(async () => {
        for (const plugin of instances) await plugin.shutdown();
        await rm(root, { recursive: true, force: true });
    });
    async function finished(task) {
        const file = join(context.outputDirectory, task.id, 'task.json');
        for (let i = 0; i < 200; i++) {
            const last = await json(file);
            if (last.finishedAt) {
                const detail = await instances[0].detail(task.id);
                if (detail.reportState === 'final' && ['saved', 'failed'].includes(detail.archive.status)) return last;
            }
            await delay(5);
        }
        assert.fail('未收到任务终态');
    }
    return { ...create(), calls, request, context, create, versions, finished };
}

test('only the build chain promises group verification and freezes it before automatic discovery', async t => {
    const { plugin, request, calls } = await fixture(t);
    const { chains } = await plugin.describe();
    assert.equal(chains.find(chain => chain.id === 'build').supportsGroupVerification, true);
    assert.equal(chains.find(chain => chain.id === 'connect').supportsGroupVerification, undefined);
    const preview = await plugin.preview(request('verification'));
    assert.equal(preview.automaticPlan.requiresGroupVerification, true);
    assert.deepEqual(calls, []);
});

test('same collection, project and item IDs: preparing one draft and starting another preserve unrelated previews', async t => {
    const { plugin, request, versions, finished } = await fixture(t);
    const a = await plugin.preview(request('a'), scope('main'));
    const b = await plugin.preview(request('b'), scope('retry'));
    const c = await plugin.preview(request('c'));
    const result = await plugin.prepareCases({ chainId: 'build', requestId: 'read', targetItemId: 'A', target: versions[0] }, scope('main', 2));
    assert.equal(result.status, 'ready');
    await assert.rejects(plugin.start(a.id), /预览/);
    for (const preview of [b, c]) {
        const task = await finished(await plugin.start(preview.id));
        assert.equal(task.requestId, preview.requestId);
        assert.equal(task.lifecycle, 'finished', task.errors.join());
        assert.deepEqual(task.targetUses.map(row => row.state), ['released', 'released']);
    }
});

test('same draft supersession, rejected replacement, explicit edits and returning to old values cannot revive a permit', async t => {
    const { plugin, request, calls } = await fixture(t);
    const original = await plugin.preview(request('before'), scope('main'));
    const next = await plugin.preview(request('after'), scope('main'));
    await assert.rejects(plugin.start(original.id), /预览/);
    const blocked = await plugin.preview(request('bad', []), scope('main', 2));
    assert.equal(blocked.canStart, false);
    await assert.rejects(plugin.start(next.id), /预览/);
    const back = await plugin.preview(request('back'), scope('main', 3));
    plugin.invalidateDraft(scope('main', 4));
    await assert.rejects(plugin.preview(request('late'), scope('main', 3)), /草稿已更新/);
    await assert.rejects(plugin.start(back.id), /预览/);
    const reused = await plugin.preview(request('same'));
    await plugin.preview(request('same'));
    await assert.rejects(plugin.start(reused.id), /预览/);
    assert.deepEqual(calls, []);
});

test('a newer edit during the preview check wins even when the old reply arrives last', async t => {
    const { plugin, sessions, request } = await fixture(t);
    const entered = Promise.withResolvers(), gate = Promise.withResolvers();
    sessions.checkAdmission = () => { entered.resolve(); return gate.promise; };
    const pending = plugin.preview(request('first'), scope('main'));
    await entered.promise;
    plugin.invalidateDraft(scope('main', 2));
    gate.resolve();
    const stale = await pending;
    assert.equal(stale.canStart, false);
    await assert.rejects(plugin.start(stale.id), /预览/);
});

test('A connects while B is registered, loss of start reply resolves to immutable evidence and stopping releases B', async t => {
    const entered = Promise.withResolvers(), gate = Promise.withResolvers();
    const f = await fixture(t, { pause: id => { entered.resolve(id); return gate.promise; } });
    const { plugin, context, request, calls } = f;
    const input = request('lost');
    const preview = await plugin.preview(input, scope('main'));
    const lookup = p => p.resolveStart('lost', preview.id);
    assert.equal((await lookup(plugin)).status, 'unknown');
    const original = structuredClone(input);
    input.target.versionItems[1].projectPath = f.versions[0].projectPath;
    const first = plugin.start(preview.id);
    await assert.rejects(plugin.start(preview.id), /预览/);
    const task = await first;
    try {
        assert.equal(await entered.promise, 'A');
        assert.deepEqual(task.targetUses.map(row => [row.targetItemId, row.state, row.sessionId]),
            [['A', 'registered', undefined], ['B', 'registered', undefined]]);
        const current = (await plugin.detail(task.id)).task;
        assert.equal(current.targetUses[0].state, 'connected');
        assert.ok(current.targetUses[0].sessionId);
        assert.deepEqual(current.targetUses[1], task.targetUses[1]);
        assert.deepEqual((await json(join(context.outputDirectory, task.id, 'admission.json'))).request, original);
        assert.deepEqual(await lookup(plugin), { pluginId: 'creator-build', chainId: 'build', requestId: 'lost',
            previewId: preview.id, taskId: task.id, status: 'accepted', targetUses: task.targetUses });
        await plugin.stop(task.id);
    } finally { gate.resolve(); }
    const last = await f.finished(task);
    assert.equal(last.outcome, 'stopped');
    assert.equal(last.targetUses[1].state, 'released');
    await plugin.shutdown();
    const reopened = f.create().plugin;
    assert.equal((await lookup(reopened)).taskId, task.id);
    const another = await reopened.preview(input);
    assert.equal(another.canStart, true, another.reason);
    await assert.rejects(reopened.start(another.id), /请求编号已登记/);
    assert.equal((await reopened.resolveStart('lost', another.id)).status, 'unknown');
    assert.equal((await lookup(reopened)).taskId, task.id);
    assert.equal((await reopened.list()).length, 1);
    assert.deepEqual(calls.map(row => row.versionItemId), ['A']);
    await writeFile(join(context.outputDirectory, task.id, 'admission.json'), '{}');
    assert.equal((await lookup(reopened)).status, 'unknown', 'archived records alone cannot prove admission');
});

test('a changed live revision seals refusal before dispatch, including after restart', async t => {
    const { plugin, sessions, request, create, calls } = await fixture(t);
    const p = await plugin.preview(request('live'));
    sessions.revision++;
    await assert.rejects(plugin.start(p.id), /重新预览/);
    const second = create().plugin;
    const result = await second.resolveStart('live', p.id);
    assert.equal(result.status, 'not-accepted');
    assert.equal(result.sealed, true);
    await assert.rejects(second.start((await second.preview(request('live'))).id), /请求编号已登记/);
    assert.deepEqual(await plugin.list(), []);
    assert.deepEqual(calls, []);
});

test('task publication failure rolls back queued uses, creates no visible run and does not retry', async t => {
    const { plugin, sessions, request, context, calls } = await fixture(t);
    await writeFile(context.outputDirectory, 'cannot publish here');
    const preview = await plugin.preview(request('no-output'));
    await assert.rejects(plugin.start(preview.id));
    assert.equal(sessions.queryTaskTarget({ requestId: 'no-output', targetItemId: 'B' }).status, 'released');
    await rm(context.outputDirectory);
    assert.equal((await plugin.resolveStart('no-output', preview.id)).status, 'not-accepted');
    assert.deepEqual(await plugin.list(), []);
    await assert.rejects(plugin.start(preview.id), /预览/);
    assert.deepEqual(calls, []);
});

test('unwritable index stays unknown and does not allow resending the original request', async t => {
    const { plugin, request, context, calls } = await fixture(t);
    const input = request('no-index');
    const preview = await plugin.preview(input);
    await writeFile(context.dataDirectory, 'file');
    await assert.rejects(plugin.start(preview.id), /凭据/);
    await rm(context.dataDirectory);
    assert.equal((await plugin.resolveStart('no-index', preview.id)).status, 'unknown');
    await assert.rejects(plugin.start((await plugin.preview(input)).id), /原请求/);
    assert.deepEqual(calls, []);
});

test('R2: a failed cancellation write cannot be bypassed by previewing the same request again', async t => {
    const { plugin, request, context, calls } = await fixture(t);
    const input = request('cancel-no-index');
    const p = await plugin.preview(input);
    const ref = { requestId: input.requestId, previewId: p.id };
    plugin.beginConfirmation(ref);
    await writeFile(context.dataDirectory, 'cannot write');
    assert.equal((await plugin.cancelConfirmation(ref)).status, 'unknown');
    await rm(context.dataDirectory);
    assert.equal((await plugin.resolveStart(input.requestId, p.id)).status, 'unknown');
    await assert.rejects(plugin.start(p.id), /预览/);
    await assert.rejects(plugin.start((await plugin.preview(input)).id), /原请求/);
    assert.deepEqual(await plugin.list(), []);
    assert.deepEqual(calls, []);
});

test('two executor instances racing the same request cannot dispatch twice or overwrite evidence', async t => {
    const { plugin, create, request, context, calls, finished } = await fixture(t);
    const plugins = [plugin, create().plugin];
    const previews = await Promise.all(plugins.map(p => p.preview(request('once'))));
    const starts = await Promise.allSettled(plugins.map((p, i) => p.start(previews[i].id)));
    const accepted = starts.filter(r => r.status === 'fulfilled');
    assert.equal(accepted.length, 1);
    const task = await finished(accepted[0].value);
    assert.deepEqual(await readdir(context.outputDirectory), [task.id]);
    assert.deepEqual(calls.map(row => row.versionItemId), ['A', 'B']);
    for (const [i, preview] of previews.entries()) {
        const receipt = await plugin.resolveStart('once', preview.id);
        assert.equal(receipt.status, starts[i].status === 'fulfilled' ? 'accepted' : 'unknown');
    }
});

test('two 2.4.12 manual rounds freeze edited parameters and keep separate artifacts for the same project', async t => {
    const submitted = [];
    const f = await fixture(t, { makeExecution: ({ cases: [selection] }) => async session => {
        const name = selection.steps[0].target;
        const outputPath = join(session.project, 'build', 'web-desktop'), path = join(outputPath, 'index.html');
        const id = 'mock-' + (submitted.length + 1);
        submitted.push(name);
        await mkdir(outputPath, { recursive: true });
        await writeFile(path, name);
        const parameters = { 'project.title': name };
        return { status: 'passed', identity: { creatorVersion: session.version, projectPath: session.project },
            buildSubmitted: true, tasks: { idle: true }, execution: { cases: [{
                platform: selection.platform, outcome: 'passed', task: { id, state: 'success', outputPath, parameters },
                submission: { status: 'submitted', receipt: { id, parameters: { ...parameters } } },
                configuration: { saved: parameters }, artifactCheck: { path, nativeTaskId: id, status: 'passed', size: name.length },
            }] } };
    } });
    const { plugin, versions: [target], context, finished } = f;
    const prepared = await plugin.prepareCases({ chainId: 'build', target, targetItemId: 'A', requestId: 'read-a' });
    const [definition] = prepared.definitions;
    const request = f.request('round-one', [target]);
    delete request.target.buildMode;
    request.targetDefinitions = [{ targetItemId: 'A', definitions: prepared.definitions }];
    const member = { instanceId: 'row', caseId: definition.id, caseRevision: definition.revision, parameters: { name: 'first' } };
    request.collection.groups = [{ groupId: 'web', targetItemId: 'A', title: '网页', scopeId: 'web-desktop', members: [member] }];
    const snapshots = [];
    for (const [i, name] of ['first', 'second'].entries()) {
        request.requestId = 'round-' + name;
        member.parameters.name = name;
        const p = await plugin.preview(request, scope('main', i + 1));
        assert.equal(p.canStart, true, p.reason);
        member.parameters.name = 'changed-after-preview';
        const task = await finished(await plugin.start(p.id));
        assert.equal(task.outcome, 'passed', JSON.stringify(task));
        assert.equal(task.targetUses[0].state, 'released');
        const { record } = await plugin.detail(task.id);
        assert.equal(record.task.groups[0].nativeTasks[0].id, 'mock-' + (i + 1));
        const snapshot = record.artifacts.find(row => row.kind === 'evidence');
        snapshots.push(join(context.outputDirectory, task.id, snapshot.path));
    }
    assert.deepEqual(submitted, ['first', 'second']);
    assert.deepEqual(await Promise.all(snapshots.map(path => readFile(path, 'utf8'))), submitted);
});

test('connect-only queue uses the same receipt and never restores command rights from it', async t => {
    const { plugin, versions, finished, request, create } = await fixture(t);
    const input = request('connect');
    input.chainId = input.collection.chainId = 'connect';
    input.target = { versionItems: versions.map(item => ({ ...item, cleanup: 'close' })) };
    const preview = await plugin.preview(input);
    assert.equal(preview.canStart, true, preview.reason);
    const task = await finished(await plugin.start(preview.id));
    assert.equal(task.outcome, 'passed', task.errors.join());
    assert.deepEqual(task.targetUses.map(v => v.state), ['released', 'released']);
    const reopened = create().plugin;
    const receipt = await reopened.resolveStart('connect', preview.id);
    assert.equal(receipt.chainId, 'connect');
    assert.equal(receipt.taskId, task.id);
    await assert.rejects(reopened.taskAction(task.id, { actionId: 'close', targetId: 'A' }), /控制权/);
});

test('shutdown while registering prevents dispatch, waits for rollback and does not strand a task', async t => {
    const { plugin, sessions, request, calls } = await fixture(t);
    const entered = Promise.withResolvers(), gate = Promise.withResolvers();
    const register = sessions.registerTaskTargets.bind(sessions);
    sessions.registerTaskTargets = async input => {
        const rows = register(input);
        entered.resolve();
        await gate.promise;
        return rows;
    };
    const preview = await plugin.preview(request('shutdown'));
    const result = assert.rejects(plugin.start(preview.id), /重新预览/);
    await entered.promise;
    const stopped = plugin.shutdown();
    gate.resolve();
    await Promise.all([result, stopped]);
    assert.equal(sessions.queryTaskTarget({ requestId: 'shutdown', targetItemId: 'A' }).status, 'released');
    assert.deepEqual(await plugin.list(), []);
    assert.deepEqual(calls, []);
});

test('a serial owner refuses a second start without consuming any third draft or duplicating the first', async t => {
    const entered = Promise.withResolvers(), gate = Promise.withResolvers();
    const f = await fixture(t, { pause: () => { entered.resolve(); return gate.promise; } });
    const { plugin, request, versions, finished } = f;
    const previews = [];
    for (const id of ['owner', 'busy', 'other']) previews.push(await plugin.preview(request(id, [versions[0]])));
    const task = await plugin.start(previews[0].id);
    try {
        await entered.promise;
        await assert.rejects(plugin.start(previews[1].id), /正在准备/);
        assert.equal((await plugin.resolveStart('busy', previews[1].id)).status, 'not-accepted');
        assert.equal((await plugin.resolveStart('owner', previews[0].id)).taskId, task.id);
    } finally { gate.resolve(); }
    await finished(task);
    const next = await finished(await plugin.start(previews[2].id));
    assert.equal(next.requestId, 'other');
    assert.equal(f.calls.length, 2);
});

test('an incomplete usage receipt fails the whole admission before the first target opens', async t => {
    const { plugin, request, sessions, calls } = await fixture(t);
    const register = sessions.registerTaskTargets.bind(sessions);
    sessions.registerTaskTargets = input => register(input).slice(0, 1);
    const preview = await plugin.preview(request('incomplete'));
    await assert.rejects(plugin.start(preview.id), /登记不完整/);
    assert.equal((await plugin.resolveStart('incomplete', preview.id)).status, 'not-accepted');
    for (const targetItemId of ['A', 'B'])
        assert.equal(sessions.queryTaskTarget({ requestId: 'incomplete', targetItemId }).state, 'released');
    assert.deepEqual(calls, []);
});

test('an accepted receipt can settle the original B reference even after the draft switches to C', async t => {
    const entered = Promise.withResolvers(), gate = Promise.withResolvers();
    const { sessions, plugin, request, versions, finished } = await fixture(t, {
        pause: id => { entered.resolve(id); return gate.promise; },
    });
    // Simulate the host providing an explicit binding. Current v1 requests
    // alone cannot identify a draft or the version of its project binding.
    const binding = { draftId: 'main', bindingRev: 1, targetItemId: 'B', requestId: 'read-B', target: versions[1] };
    await sessions.beginPreparation(binding);
    const prepared = await sessions.acquire(binding.target, 'preparation', binding);
    const { sessionRef } = sessions.completePreparation(binding, prepared);
    await sessions.release();
    const ref = { targetItemId: 'B', preparationRequestId: 'read-B', sessionId: sessionRef.sessionId,
        referenceId: sessionRef.referenceId };
    const release = { ...ref, requestId: 'release-B' };
    const draft = request('confirm');
    const preview = await plugin.preview(draft, scope('main'));
    sessions.beginConfirmation({ requestId: draft.requestId, previewId: preview.id, references: [ref] });
    const start = plugin.start(preview.id);
    draft.target.versionItems[1].projectPath = join(versions[1].projectPath, 'C');
    plugin.invalidateDraft(scope('main', 2));
    assert.equal(sessions.releaseSessionRef(release).status, 'blocked');
    const task = await start;
    try {
        assert.equal(await entered.promise, 'A');
        const receipt = await plugin.resolveStart('confirm', preview.id);
        assert.equal(sessions.resolveConfirmation(receipt), 'accepted');
        assert.equal(sessions.releaseSessionRef(release).status, 'released');
        const usage = sessions.queryTaskTarget({ requestId: 'confirm', taskId: task.id, targetItemId: 'B' });
        assert.equal(usage.state, 'registered');
        assert.equal(usage.target.projectPath, versions[1].projectPath);
        assert.notEqual(usage.referenceId, sessionRef.referenceId);
        assert.equal(sessions.registry.isInUse(prepared), true);
    } finally { gate.resolve(); }
    const last = await finished(task);
    assert.equal(last.actualTarget.versionItems[1].verified, true, last.errors.join());
    assert.equal(last.targetUses[1].state, 'released');
});

async function action(plugin, actionId, input) {
    const result = await plugin.setupAction({ chainId: 'build', actionId, input });
    assert.equal(result.items.length, 1);
    return result.items[0].values;
}

const binding = (inputRev = 1, bindingRev = 1) => ({ ...scope('main', inputRev), bindingRev });
const origin = (inputRev = 1, bindingRev = 1) => ({ ...scope('main', inputRev),
    origin: { targets: [{ targetItemId: 'B', bindingRev }] } });

for (const cancel of [false, true]) test('S1: plugin holds the exact preparation during host confirmation, cancel=' + cancel, async t => {
    const { plugin, versions, request, finished, calls } = await fixture(t);
    const prepared = await plugin.prepareCases({ chainId: 'build', target: versions[1], requestId: 'prepare-b',
        targetItemId: 'B' }, binding());
    assert.equal(prepared.status, 'ready');
    const { sessionId, referenceId } = prepared.sessionRef;
    const release = { sessionId, referenceId, targetItemId: 'B', requestId: 'release-b', preparationRequestId: 'prepare-b' };
    const p = await plugin.preview(request('pin'), origin());
    const ref = { requestId: 'pin', previewId: p.id };
    assert.equal(p.canStart, true, p.reason);
    await plugin.beginConfirmation(ref);
    plugin.invalidateDraft(scope('main', 2));
    assert.equal((await action(plugin, 'releaseSessionRef', release)).status, 'blocked');
    if (cancel) {
        const resolution = await plugin.cancelConfirmation(ref);
        assert.equal(resolution.status, 'not-accepted');
        assert.equal(resolution.sealed, true);
        await assert.rejects(plugin.start(p.id), /预览/);
        assert.equal(calls.length, 1);
    } else {
        const initial = await plugin.start(p.id);
        assert.notEqual(initial.targetUses[1].referenceId, referenceId);
        const task = await finished(initial);
        assert.equal(task.actualTarget.versionItems[1].verified, true, task.errors.join());
        assert.equal(calls.filter(row => row.versionItemId === 'B').length, 1);
    }
    assert.equal((await action(plugin, 'releaseSessionRef', release)).status, 'released');
    assert.equal((await action(plugin, 'queryOperation', { operationId: release.requestId })).status, 'released');
});

test('S2: a late preparation release through the plugin cannot dispose the new binding', async t => {
    const { plugin, versions } = await fixture(t);
    const prepare = (n, target) => plugin.prepareCases({ chainId: 'build', target, targetItemId: 'B',
        requestId: 'prepare-' + n }, binding(n, n));
    await prepare(1, versions[1]);
    await prepare(2, versions[0]);
    const latest = await prepare(3, versions[1]);
    const old = await action(plugin, 'resolvePreparation', { requestId: 'prepare-1', targetItemId: 'B' });
    assert.equal(old.status, 'found');
    assert.notEqual(latest.sessionRef.referenceId, old.sessionRef.referenceId);
    const release = { sessionId: old.sessionRef.sessionId, referenceId: old.sessionRef.referenceId,
        targetItemId: 'B', requestId: 'release-1', preparationRequestId: 'prepare-1' };
    assert.equal((await action(plugin, 'releaseSessionRef', release)).status, 'released');
    const lookup = await action(plugin, 'queryPreparation', { requestId: 'prepare-3', targetItemId: 'B' });
    assert.deepEqual(lookup.sessionRef, latest.sessionRef);
    assert.equal((await action(plugin, 'querySession', latest.sessionRef)).status, 'available');
    assert.equal((await action(plugin, 'querySession', old.sessionRef)).status, 'unknown');
});

test('R4: per-version cutoff, retained window, verified handoff and idempotent operation receipts', async t => {
    const entered = Promise.withResolvers(), gate = Promise.withResolvers();
    const { plugin, request, finished, create } = await fixture(t, {
        pause: id => { if (id === 'B') { entered.resolve(); return gate.promise; } },
    });
    const input = request('retained');
    input.target.versionItems[0].retainAfterBuild = true;
    const preview = await plugin.preview(input);
    input.target.versionItems[0].retainAfterBuild = false;
    const task = await plugin.start(preview.id);
    try {
        await entered.promise;
        const detail = await plugin.detail(task.id);
        assert.equal(detail.reportState, 'pending');
        assert.ok(detail.actions.some(a => a.targetId === 'B' && a.id === 'retainSession'));
        assert.ok(!detail.actions.some(a => a.targetId === 'A'));
        await assert.rejects(plugin.taskAction(task.id, { requestId: 'late', actionId: 'cancelRetention', targetId: 'A' }), /收尾/);
        const change = { requestId: 'keep-b', actionId: 'retainSession', targetId: 'B' };
        await plugin.taskAction(task.id, change);
        await plugin.taskAction(task.id, change);
        assert.equal((await action(plugin, 'queryOperation', { operationId: 'keep-b' })).status, 'accepted');
    } finally { gate.resolve(); }
    const last = await finished(task);
    assert.deepEqual(last.actualTarget.versionItems.map(row => row.cleanupState), ['retained', 'retained']);
    const { sessionId, referenceId } = last.actualTarget.versionItems[0].sessionRef;
    const ref = { sessionId, referenceId };
    const facts = await action(plugin, 'querySession', ref);
    assert.equal(facts.status, 'available');
    assert.ok(facts.actions.includes('handoffSession'));
    assert.ok(!facts.actions.includes('closeSession'));
    const handoff = { ...ref, requestId: 'handoff-1' };
    const result = await action(plugin, 'handoffSession', handoff);
    assert.equal(result.status, 'handed-off');
    assert.deepEqual(await action(plugin, 'handoffSession', handoff), result);
    await assert.rejects(action(plugin, 'handoffSession', { ...handoff, referenceId: 'different' }), /冲突/);
    assert.deepEqual(await action(plugin, 'queryOperation', { operationId: 'handoff-1' }), result);
    assert.equal((await action(plugin, 'querySession', ref)).status, 'unknown');
    assert.equal((await action(create().plugin, 'querySession', last.actualTarget.versionItems[1].sessionRef)).status, 'unknown');
});

test('S4: final report is readable in memory on archive failure, disk replay keeps the failure distinct', async t => {
    const entered = Promise.withResolvers(), gate = Promise.withResolvers();
    const { plugin, context, request, finished, create } = await fixture(t, { pause: () => { entered.resolve(); return gate.promise; } });
    const preview = await plugin.preview(request('archive'));
    const task = await plugin.start(preview.id);
    try {
        await entered.promise;
        const detail = await plugin.detail(task.id);
        assert.equal(detail.reportState, 'pending');
        assert.equal(detail.archive.status, 'unknown');
        await mkdir(join(context.outputDirectory, task.id, 'record.json'));
    } finally { gate.resolve(); }
    await finished(task);
    const live = await plugin.detail(task.id);
    assert.equal(live.reportState, 'final');
    assert.equal(live.record.reportState, 'final');
    assert.equal(live.archive.status, 'failed');
    assert.match(live.archive.reason, /归档写入失败/);
    const next = create().plugin;
    const later = await next.detail(task.id);
    assert.equal(later.reportState, 'final');
    assert.equal(later.archive.status, 'failed');
    assert.equal(later.record, undefined);
    assert.equal((await next.resolveStart('archive', preview.id)).taskId, task.id);
    await assert.rejects(next.start((await next.preview(request('archive'))).id), /请求编号已登记/);
});

test('GI: only the original receipt permits source metadata on first open; no second creation on retry', async t => {
    const { plugin, request, versions, calls, finished } = await fixture(t);
    const target = versions[1];
    const result = await action(plugin, 'createProject', { creatorPath: target.creatorPath, version: target.version,
        dashboardPath: target.dashboardPath, template: 'gi', parentDirectory: target.creatorPath, projectName: 'GI',
        requestId: 'create-gi', targetItemId: 'B' });
    assert.equal(result.status, 'created', result.reason);
    const draft = request('first-open');
    draft.chainId = draft.collection.chainId = 'connect';
    const item = { ...target, projectPath: result.projectPath, cleanup: 'close' };
    draft.target = { versionItems: [item] };
    assert.equal((await plugin.preview(draft)).canStart, false);
    item.creationReceiptId = 'unrelated';
    assert.equal((await plugin.preview(draft)).canStart, false);
    item.creationReceiptId = result.creationReceiptId;
    const ready = await plugin.preview(draft);
    assert.equal(ready.canStart, true, ready.reason);
    const task = await finished(await plugin.start(ready.id));
    assert.equal(task.outcome, 'passed', task.errors.join());
    assert.equal(task.actualTarget.versionItems[0].creationReceiptId, result.creationReceiptId);
    draft.requestId = 'second-open';
    assert.equal((await plugin.preview(draft)).canStart, false, 'first-open exception was consumed');
    assert.equal(calls.length, 1);
});

test('API Level diagnostics distinguish an empty menu from an unverified selection', async t => {
    const { builderDiagnostics } = require('../executor/core/evidence/builder-diagnostics');
    let reason;
    const { plugin, versions } = await fixture(t, { observe(session) {
        const report = { status: 'partial', buildSubmitted: false, identity: { creatorVersion: session.version,
            projectPath: session.project }, tasks: { idle: true, unchanged: true }, cases: [],
            platforms: [{ id: 'android', status: 'read', fieldDiagnostics: [{ key: 'packages.android.apiLevel', reason }] }] };
        report.diagnostics = builderDiagnostics(report);
        return report;
    } });
    for (reason of ['ANDROID_API_LEVELS_UNAVAILABLE', 'CURRENT_CHOICE_UNVERIFIED']) {
        const result = await plugin.prepareCases({ chainId: 'build', target: versions[1], targetItemId: 'B', requestId: reason });
        const issue = result.diagnostics.find(row => row.code === reason);
        assert.equal(issue.targetItemId, 'B');
        assert.equal(issue.platformId, 'android');
        assert.match(issue.reason, reason === 'CURRENT_CHOICE_UNVERIFIED' ? /候选.*当前/ : /未返回可用/);
    }
});

test('S5: per-version discovery definitions, durable intent and native receipt precede group settlement', async t => {
    const evidence = [];
    const platform = { categoryId: 'native', platformId: 'web-desktop' };
    const { plugin, request, finished, context, calls, create } = await fixture(t, {
        automatic(session, targetItemId) {
            const identity = { creatorVersion: session.version, projectPath: session.project };
            const selection = { platform, steps: [], useCurrentConfiguration: true };
            return { identity, targetItemId, discovery: { status: 'complete', platforms: [
                { ...platform, title: '网页', readiness: 'ready' },
            ] }, groups: [{ ...platform, selection, async execute(_, hooks) {
                const taskId = calls.find(row => row.versionItemId === targetItemId).taskId;
                const directory = join(context.outputDirectory, taskId);
                const saved = await json(join(directory, 'discovery', targetItemId + '.json'));
                const group = saved.platforms[0].groups[0];
                const intent = { caseId: 'builder-case', platformId: platform.platformId, outputPath: join(session.project, 'build'),
                    baselineTaskIds: ['previous'], parametersDigest: 'digest' };
                await hooks.beforeSubmit(intent);
                const files = await readdir(join(directory, 'submissions'));
                const paths = files.map(file => join(directory, 'submissions', file));
                const rows = await Promise.all(paths.map(path => json(join(path, 'intent.json'))));
                const i = rows.findIndex(row => row.targetItemId === targetItemId);
                await hooks.onReceipt({ ...intent, id: '42', linkedTaskIds: [], parametersMatch: true });
                evidence.push({ group, saved, intent: rows[i], receipt: await json(join(paths[i], 'receipt.json')) });
                return { identity, buildSubmitted: true, status: 'failed', tasks: { idle: true },
                    diagnostics: [{ code: 'BUILD_TASK_FAILED', reason: '合成失败', status: 'blocked', platformId: platform.platformId }],
                    consoleEvidence: { status: 'collected', total: 1, entries: [{ message: '模拟错误', count: 1, stage: 'task' }] },
                    execution: { cases: [{ platform, outcome: 'failed', task: { id: '42', state: 'failed' } }] } };
            } }] };
        },
    });
    const confirmed = await plugin.preview(request('discover'));
    const task = await finished(await plugin.start(confirmed.id));
    assert.equal(task.outcome, 'failed', task.errors.join());
    assert.equal(evidence.length, 2);
    const detail = await create().plugin.detail(task.id);
    assert.equal(detail.reportState, 'final');
    assert.equal(detail.archive.status, 'saved');
    assert.deepEqual(detail.record.cases, []);
    assert.match(detail.logs, /模拟错误/);
    const replay = request('replay');
    delete replay.target.buildMode;
    replay.targetDefinitions = [];
    replay.collection.groups = [];
    for (const [index, { group, saved, intent, receipt }] of evidence.entries()) {
        const { targetItemId } = saved;
        const [item] = group.expectedItems;
        const { definition, caseRevision } = item.reuse;
        assert.equal(definition.revision, caseRevision);
        assert.equal(definition.source.context.projectPath, task.actualTarget.versionItems[index].projectPath);
        assert.deepEqual(definition.defaults, {});
        assert.equal(intent.members[0].id, item.id);
        assert.equal(intent.groupId, group.groupId);
        assert.equal(intent.previewId, confirmed.id);
        assert.equal(receipt.id, '42');
        assert.equal(receipt.taskId, task.id);
        assert.equal(receipt.targetItemId, targetItemId);
        assert.deepEqual(detail.record.task.discoveries[index].platforms, saved.platforms);
        assert.equal(task.diagnostics[index].instanceId, item.instanceId);
        replay.targetDefinitions.push({ targetItemId, definitions: [definition] });
        replay.collection.groups.push({ targetItemId, groupId: group.groupId, title: group.title,
            members: [{ caseId: item.caseId, caseRevision, instanceId: item.instanceId,
                parameters: { useCurrentConfiguration: true } }] });
    }
    const reusable = await plugin.preview(replay);
    assert.equal(reusable.canStart, true, reusable.reason);
    assert.equal(reusable.plannedSubmissions, 2);
});

test('restart after the native receipt exposes last evidence, never a new submission or a final report', async t => {
    const gate = Promise.withResolvers(), entered = Promise.withResolvers();
    const platform = { categoryId: 'native', platformId: 'web-desktop' };
    const { plugin, create, request, versions, calls, finished } = await fixture(t, {
        automatic(session, targetItemId) {
            const identity = { creatorVersion: session.version, projectPath: session.project };
            return { targetItemId, identity, discovery: { status: 'complete', platforms: [
                { ...platform, title: '网页', readiness: 'ready' },
            ] }, groups: [{ ...platform, selection: { platform, steps: [], useCurrentConfiguration: true },
                async execute(_, hooks) {
                    const ref = { caseId: 'only', platformId: platform.platformId };
                    await hooks.beforeSubmit({ ...ref, baselineTaskIds: [], parametersDigest: 'abc', outputPath: session.project });
                    await hooks.onReceipt({ ...ref, id: 'native-123', linkedTaskIds: [], parametersMatch: true });
                    entered.resolve();
                    await gate.promise;
                    return { identity, buildSubmitted: null, tasks: { error: '原生任务终态不明' } };
                } }] };
        },
    });
    const input = request('lost-native', [versions[0]]);
    const preview = await plugin.preview(input);
    const task = await plugin.start(preview.id);
    try {
        await entered.promise;
        const other = create().plugin;
        const result = await other.resolveStart(input.requestId, preview.id);
        assert.equal(result.taskId, task.id);
        const snapshot = await other.detail(task.id);
        assert.equal(snapshot.reportState, 'unknown');
        assert.equal(snapshot.task.lifecycle, 'unknown');
        assert.equal(snapshot.task.groups[0].nativeTasks[0].id, 'native-123');
        assert.match(snapshot.logs, /native-123/);
        assert.equal(snapshot.actions, undefined);
        await assert.rejects(other.start((await other.preview(input)).id), /请求编号已登记/);
        assert.equal(calls.length, 1);
    } finally { gate.resolve(); }
    assert.equal((await finished(task)).outcome, 'unknown');
    const final = await plugin.detail(task.id);
    assert.equal(final.reportState, 'final');
    assert.equal(final.archive.status, 'saved');
});

test('submission journal requires durable proof before dispatch and rejects cross-group native reuse', async () => {
    const { submissionJournal } = await import('../executor/storage/submissions.mjs');
    let failure = 'intent.json';
    const attempts = [];
    const journal = submissionJournal({ taskId: 'task', requestId: 'request', previewId: 'preview', directory: '/synthetic',
        async writeJson(_, name, row, options) {
            attempts.push(name);
            assert.equal(options.immutable, true);
            if (failure === name) throw new Error('模拟写盘失败');
        } });
    const create = (groupId, targetItemId = 'A') => journal({ targetItemId, groupId,
        items: [{ target: 'web', id: 'item', instanceId: 'one', caseId: 'web' }] });
    const intent = { caseId: 'case', platformId: 'web', baselineTaskIds: ['old'], parametersDigest: 'abc', outputPath: '/synthetic' };
    const receipt = { caseId: 'case', platformId: 'web', id: 'new', linkedTaskIds: ['linked'] };
    const a = create('one');
    await assert.rejects(a.beforeSubmit(intent), /模拟写盘/);
    await assert.rejects(a.onReceipt(receipt), /没有匹配/);
    failure = 'receipt.json';
    await a.beforeSubmit(intent);
    await assert.rejects(a.onReceipt(receipt), /模拟写盘/);
    failure = undefined;
    const b = create('two');
    await b.beforeSubmit(intent);
    for (const id of ['new', 'old', 'linked']) await assert.rejects(b.onReceipt({ ...receipt, id, linkedTaskIds: [] }), /无法归属/);
    const c = create('three', 'B');
    await c.beforeSubmit(intent);
    await c.onReceipt(receipt);
    assert.deepEqual(attempts, ['intent.json', 'intent.json', 'receipt.json', 'intent.json', 'intent.json', 'receipt.json']);
});

test('retention requires an identifiable version item and working session operations', async t => {
    const { request, sessions, plugin, calls } = await fixture(t);
    const input = request('global');
    input.target.retainAfterBuild = true;
    assert.equal((await plugin.preview(input)).canStart, false);
    delete input.target.retainAfterBuild;
    input.target.versionItems[0].retainAfterBuild = true;
    sessions.sessionAction = undefined;
    const refused = await plugin.preview(input);
    assert.equal(refused.canStart, false);
    assert.match(refused.reason, /保留/);
    assert.deepEqual(calls, []);
});

test('an unwritable intent disables the click and stops the remaining version queue', async t => {
    let clicks = 0;
    const platform = { categoryId: 'native', platformId: 'web-desktop' };
    const { calls, request, plugin, finished, context } = await fixture(t, {
        automatic(session, targetItemId) {
            const identity = { creatorVersion: session.version, projectPath: session.project };
            return { targetItemId, identity, discovery: { status: 'complete', platforms: [
                { ...platform, title: '网页', readiness: 'ready' },
            ] }, groups: [{ ...platform, selection: { platform, steps: [], useCurrentConfiguration: true },
                async execute(_, { beforeSubmit }) {
                    await writeFile(join(context.outputDirectory, calls[0].taskId, 'submissions'), 'occupied');
                    try {
                        await beforeSubmit({ caseId: 'one', platformId: platform.platformId,
                            outputPath: session.project, parametersDigest: 'abc', baselineTaskIds: [] });
                        clicks++;
                    } catch (error) {
                        return { identity, status: 'blocked', buildSubmitted: false, tasks: { idle: true },
                            execution: { cases: [{ outcome: 'blocked', platform, reason: error.message }] } };
                    }
                } }] };
        },
    });
    const task = await finished(await plugin.start((await plugin.preview(request('no-click'))).id));
    assert.match(task.errors.join(), /本次未点击/);
    assert.equal(clicks, 0);
    assert.deepEqual(calls.map(a => a.versionItemId), ['A']);
    assert.equal(task.actualTarget.versionItems[1].state, 'skipped');
});

test('a submitted case cannot settle against a different or missing native task', () => {
    const { executionHold } = require('../executor/core/execution/dispatch-order');
    const report = { buildSubmitted: true, tasks: { idle: true }, execution: { cases: [] } };
    assert.match(executionHold(report), /缺少原生任务/);
    const row = { platform: { platformId: 'web-desktop' }, submission: { status: 'submitted', receipt: { id: 'A' } },
        outcome: 'passed', task: { id: 'B', state: 'success' } };
    report.execution.cases.push(row);
    assert.match(executionHold(report), /不一致/);
    row.task.id = 'A';
    assert.equal(executionHold(report), undefined);
});

test('failed shutdown reopens admission, preserving holds and retiring pinned and unused permits', async t => {
    const { plugin, sessions, request } = await fixture(t);
    const unconfirmed = await plugin.preview(request('unused'));
    const pinned = await plugin.preview(request('pinned'));
    plugin.beginConfirmation({ requestId: pinned.requestId, previewId: pinned.id });
    let attempts = 0;
    sessions.shutdown = async () => {
        if (++attempts === 1) throw new Error('现场未确认退出');
    };
    const first = plugin.shutdown(), concurrent = plugin.shutdown();
    await Promise.all([assert.rejects(first, /未确认退出/), assert.rejects(concurrent, /未确认退出/)]);
    assert.equal(attempts, 1);
    await assert.rejects(plugin.start(unconfirmed.id), /预览/);
    await assert.rejects(plugin.start(pinned.id), /预览/);
    assert.equal((await plugin.resolveStart(pinned.requestId, pinned.id)).status, 'not-accepted');
    const fresh = await plugin.preview(request('fresh'));
    assert.equal(fresh.canStart, true, fresh.reason);
    sessions.uncertain = '未决窗口仍待核对';
    const held = await plugin.preview(request('held'));
    assert.equal(held.canStart, false);
    assert.match(held.reason, /未决窗口/);
    await plugin.shutdown();
    await plugin.shutdown();
    assert.equal(attempts, 2);
});

test('direct execution and the CLI reject explicit steps mixed with current-configuration mode', async () => {
    const { createCaseExecution } = await import('../executor/index.mjs');
    const platform = { categoryId: 'native', platformId: 'web-desktop' };
    assert.throws(() => createCaseExecution({ cases: [{ platform, useCurrentConfiguration: true,
        steps: [{ purpose: 'md5', target: false }] }] }), /BUILD_CONFIGURATION_CONFLICT/);
    assert.doesNotThrow(() => createCaseExecution({ cases: [{ platform, useCurrentConfiguration: true, steps: [] }] }));
});

for (const mode of ['same-size-replacement', 'different-native', 'linked-failed', 'original']) {
    test('entry snapshots validate Builder identity and content before publication: ' + mode, async t => {
        const { createHash } = require('node:crypto');
        const platform = { categoryId: 'native', platformId: 'web-desktop' };
        let submissions = 0;
        const { plugin, versions, request, finished, create } = await fixture(t, {
            automatic(session, targetItemId) {
                const identity = { creatorVersion: session.version, projectPath: session.project };
                return { targetItemId, identity, discovery: { status: 'complete', platforms: [
                    { ...platform, title: '网页', readiness: 'ready' },
                ] }, groups: [{ ...platform, selection: { platform, steps: [], useCurrentConfiguration: true },
                    async execute() {
                        submissions++;
                        const outputPath = join(session.project, 'build', 'web-desktop');
                        const path = join(outputPath, 'index.html');
                        await mkdir(outputPath, { recursive: true });
                        await writeFile(path, mode === 'same-size-replacement' ? 'later' : 'first');
                        return { identity, buildSubmitted: true, tasks: { idle: true }, execution: { cases: [{
                            platform, outcome: 'passed', task: { id: 'native', state: 'success', outputPath },
                            ...(mode === 'linked-failed' && { linkedTasks: [{ id: 'secondary', state: 'failed' }] }),
                            artifactCheck: { status: 'passed', path, size: 5, nativeTaskId: mode === 'different-native' ? 'old' : 'native',
                                sha256: createHash('sha256').update('first').digest('hex') },
                        }] } };
                    } }] };
            },
        });
        const input = request('artifact', [versions[0]]);
        const preview = await plugin.preview(input);
        const task = await finished(await plugin.start(preview.id));
        const { record } = await plugin.detail(task.id);
        const published = record.artifacts.filter(a => a.path?.endsWith('/index.html'));
        assert.equal(published.length, ['original', 'linked-failed'].includes(mode) ? 1 : 0);
        assert.equal(task.outcome, mode === 'original' ? 'passed' : 'failed');
        if (mode === 'linked-failed') assert.deepEqual(task.groups[0].nativeTasks.map(row => row.id), ['native', 'secondary']);
        else if (mode !== 'original') assert.match(task.errors.join(), /原生任务/);
        await assert.rejects(plugin.start(preview.id), /预览/);
        const reopened = create().plugin;
        assert.equal((await reopened.resolveStart(input.requestId, preview.id)).taskId, task.id);
        await assert.rejects(reopened.start((await reopened.preview(input)).id), /请求编号已登记/);
        assert.equal(submissions, 1);
    });
}

async function successfulWebBuild(session, selection) {
    const outputPath = join(session.project, 'build', selection.platform.platformId);
    const path = join(outputPath, 'index.html');
    await mkdir(outputPath, { recursive: true });
    await writeFile(path, 'entry');
    return {
        status: 'passed', identity: { creatorVersion: session.version, projectPath: session.project },
        buildSubmitted: true, tasks: { idle: true }, execution: { cases: [{
            outcome: 'passed', platform: selection.platform, task: { id: 'one', state: 'success', outputPath },
            artifactCheck: { status: 'passed', path, size: 5, nativeTaskId: 'one' },
        }] },
    };
}

test('retained editor: two confirmed Web rounds rotate only the current protected default reference', async t => {
    const safe = { automationOwned: true, humanEditing: false, loginPending: false, safeToClose: true, reasons: [] };
    const input = { ...safe, safeToClose: false, humanEditing: true, reasons: ['input-observed'], builderEdits: 0 };
    let executions = 0;
    const { plugin, versions, request, calls, finished, create } = await fixture(t, {
        firstVersion: '3.8.8',
        inspectWindow() { return this.version === '3.8.7' ? input : safe; },
        makeExecution: ({ cases: [selection] }) => session => {
            executions++;
            return successfulWebBuild(session, selection);
        },
    });
    const plan = request('web-1');
    delete plan.target.buildMode;
    plan.targetDefinitions = [];
    plan.collection.groups = [];
    for (const target of versions) {
        const targetItemId = target.versionItemId;
        const prepared = await plugin.prepareCases({ chainId: 'build', targetItemId, target,
            requestId: 'read-' + targetItemId }, binding());
        assert.equal(prepared.status, 'ready');
        const [def] = prepared.definitions;
        plan.targetDefinitions.push({ targetItemId, definitions: prepared.definitions });
        plan.collection.groups.push({ groupId: 'web-' + targetItemId, targetItemId, title: 'Web', scopeId: 'web-desktop',
            members: [{ instanceId: 'case-' + targetItemId, caseId: def.id, caseRevision: def.revision,
                parameters: { useCurrentConfiguration: true } }] });
    }
    async function run(n) {
        plan.requestId = 'web-' + n;
        const preview = await plugin.preview(plan, { ...scope('main', n),
            origin: { targets: versions.map(v => ({ targetItemId: v.versionItemId, bindingRev: 1 })) } });
        assert.equal(preview.canStart, true, preview.reason);
        assert.equal(preview.plannedSubmissions, 2);
        await plugin.beginConfirmation({ requestId: plan.requestId, previewId: preview.id });
        const task = await finished(await plugin.start(preview.id));
        assert.equal(task.outcome, 'passed', task.errors.join());
        assert.ok(task.targetUses.every(use => use.state === 'released'));
        const [a, b] = task.actualTarget.versionItems;
        assert.deepEqual([a.pid, b.pid], [123, 124]);
        assert.equal(a.retention.windowCheck.safeToClose, true);
        assert.deepEqual(b.retention.windowCheck.reasons, ['input-observed', 'editing']);
        assert.equal(b.cleanupState, 'retained');
        assert.ok(b.sessionRef, 'protected 3.8.7 window missing from round ' + n);
        return { ...b.sessionRef, taskId: task.id, targetItemId: 'B', ownerRequestId: task.requestId };
    }
    const old = await run(1);
    assert.equal((await action(plugin, 'querySession', old)).status, 'available');
    const current = await run(2);
    assert.equal(current.sessionId, old.sessionId);
    assert.notEqual(current.referenceId, old.referenceId);
    assert.equal((await action(plugin, 'querySession', old)).status, 'unknown');
    assert.equal((await action(plugin, 'closeSession', { ...old, requestId: 'old-close' })).status, 'unknown');
    assert.equal((await action(plugin, 'querySession', { ...current, taskId: old.taskId })).status, 'unknown');
    assert.equal((await action(plugin, 'querySession', current)).status, 'available');
    const refused = await action(plugin, 'closeSession', { ...current, requestId: 'new-close' });
    assert.equal(refused.status, 'blocked');
    assert.match(refused.reason, /输入事件.*未发出/);
    assert.equal((await action(plugin, 'queryOperation', { operationId: 'new-close' })).status, 'blocked');
    assert.equal((await action(create().plugin, 'querySession', current)).status, 'unknown');
    assert.equal((await plugin.detail(old.taskId)).record.task.actualTarget.versionItems[1].sessionRef.referenceId, old.referenceId);
    assert.equal(executions, 4);
    assert.equal(calls.length, 2);
});

for (const [grouped, retain] of [[false, true], [true, true], [true, undefined], [true, false]])
test(`single-target definitions keep the original binding during confirmation, grouped=${grouped}, retain=${retain}`, async t => {
    const { plugin, request, versions, finished, calls, context } = await fixture(t, {
        makeExecution: ({ cases: [selection] }) => session => successfulWebBuild(session, selection),
    });
    const { versionItemId: targetItemId, ...target } = versions[1];
    const prepared = await plugin.prepareCases({ chainId: 'build', targetItemId, target, requestId: 'single-read' }, binding());
    const input = request('single-start');
    input.target = { ...target, ...(retain !== undefined && { retainAfterBuild: retain }) };
    input.definitions = prepared.definitions;
    const [definition] = input.definitions;
    const member = { caseId: definition.id, caseRevision: definition.revision, instanceId: 'single',
        parameters: { useCurrentConfiguration: true } };
    if (grouped) input.collection.groups = [{ groupId: 'g', title: '单项', members: [member] }];
    else input.collection.cases = [member];
    const p = await plugin.preview(input, origin());
    assert.equal(p.canStart, true, p.reason);
    const ref = { requestId: input.requestId, previewId: p.id };
    plugin.beginConfirmation(ref);
    plugin.invalidateDraft(scope('main', 2));
    const release = { requestId: 'release-single', preparationRequestId: 'single-read', targetItemId,
        sessionId: prepared.sessionRef.sessionId, referenceId: prepared.sessionRef.referenceId };
    assert.equal((await action(plugin, 'releaseSessionRef', release)).status, 'blocked');
    const task = await plugin.start(p.id);
    const proof = await plugin.resolveStart(input.requestId, p.id);
    assert.equal(proof.taskId, task.id);
    assert.deepEqual(proof.targetUses, task.targetUses);
    assert.equal(proof.targetUses.length, 1);
    assert.equal(proof.targetUses[0].targetItemId, 'B');
    assert.equal(proof.targetUses[0].state, 'registered');
    assert.notEqual(proof.targetUses[0].referenceId, release.referenceId);
    assert.equal((await action(plugin, 'releaseSessionRef', release)).status, 'released');
    const last = await finished(task);
    assert.equal(last.outcome, 'passed', last.errors.join());
    assert.equal(last.targetUses[0].state, 'released');
    if (retain === false) {
        assert.equal(last.actualTarget.cleanupState, 'closed');
        assert.equal(last.actualTarget.sessionRef, undefined);
    } else {
        assert.equal(last.actualTarget.sessionRef.sessionId, prepared.sessionRef.sessionId);
        assert.equal(last.actualTarget.cleanupState, 'retained');
        assert.equal((await action(plugin, 'querySession', last.actualTarget.sessionRef)).status, 'available');
    }
    const record = await json(join(context.outputDirectory, task.id, 'record.json'));
    assert.equal(record.request.target.versionItems, undefined);
    assert.equal(record.request.target.retainAfterBuild, retain);
    if (grouped) {
        assert.deepEqual(record.preview.groups[0].verification, p.groups[0].verification);
        assert.deepEqual(record.task.groups[0].checks.map(check => check.id), ['native-build', 'artifact.index-html']);
    } else {
        assert.deepEqual(record.preview.items[0].verification, p.items[0].verification);
        assert.deepEqual(p.items[0].verification.checks.map(check => check.id), ['native-build', 'artifact.index-html']);
    }
    assert.equal(record.task.caseTargets, undefined);
    assert.equal(record.request.targetDefinitions, undefined);
    assert.deepEqual(record.request.definitions, input.definitions);
    assert.equal(record.task.items[0].targetItemId, undefined);
    assert.equal(calls.length, 1);
});

test('a flat build cannot claim success after losing the raw Builder record', async t => {
    const runId = Promise.withResolvers();
    const { plugin, versions, request, finished, context } = await fixture(t, {
        makeExecution: ({ cases: [selection] }) => async session => {
            await mkdir(join(context.outputDirectory, await runId.promise, 'builder-result.json'));
            return successfulWebBuild(session, selection);
        },
    });
    const { versionItemId, ...target } = versions[1];
    const draft = request('missing-raw');
    draft.target = target;
    draft.definitions = (await plugin.prepareCases({ chainId: 'build', target })).definitions;
    const [definition] = draft.definitions;
    draft.collection.cases = [{ instanceId: 'entry', caseId: definition.id, caseRevision: definition.revision,
        parameters: { useCurrentConfiguration: true } }];
    const preview = await plugin.preview(draft);
    const task = await plugin.start(preview.id);
    runId.resolve(task.id);
    const last = await finished(task);
    assert.equal(last.outcome, 'failed');
    assert.match(last.errors.join(), /原始执行记录写入失败/);
    const { record } = await plugin.detail(task.id);
    const [item] = record.task.items;
    assert.equal(record.task.outcome, 'failed');
    assert.equal(item.status, 'failed');
    assert.ok(item.checks.length && item.checks.every(check => check.status === 'passed'));
    assert.ok(item.evidence.some(entry => entry.error));
    assert.ok(!item.evidence.some(entry => entry.path === 'builder-result.json'));
    assert.ok(record.artifacts.some(entry => entry.id === 'builder-result' && entry.error));
});

test('legacy single requests never invent a target from the collection, project or Creator version', async t => {
    const { plugin, versions, request, finished } = await fixture(t, { makeExecution: () => async () =>
        ({ status: 'failed', buildSubmitted: false, tasks: { idle: true }, execution: { cases: [] } }) });
    const { versionItemId, ...target } = versions[0];
    const draft = request('legacy');
    draft.target = target;
    draft.definitions = (await plugin.prepareCases({ chainId: 'build', target })).definitions;
    const [definition] = draft.definitions;
    draft.collection.cases = [{ instanceId: 'entry', caseId: definition.id, caseRevision: definition.revision,
        parameters: { useCurrentConfiguration: true } }];
    for (const targets of [[{ targetItemId: 'A', bindingRev: 1 }, { targetItemId: 'B', bindingRev: 1 }],
        [{ targetItemId: 'bad/id', bindingRev: 1 }], [{ targetItemId: 'B', bindingRev: -1 }]]) {
        const p = await plugin.preview(draft, { ...scope('single'), origin: { targets } });
        assert.equal(p.canStart, false);
        await assert.rejects(plugin.start(p.id), /预览/);
    }
    const mismatch = await plugin.preview({ ...draft, target: { ...draft.target, versionItemId } }, origin());
    assert.equal(mismatch.canStart, false);
    const legacy = await plugin.preview(draft);
    assert.equal(legacy.canStart, true, legacy.reason);
    const task = await finished(await plugin.start(legacy.id));
    assert.equal(task.targetUses, undefined);
    assert.equal((await plugin.resolveStart(draft.requestId, legacy.id)).targetUses, undefined);
});
