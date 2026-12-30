import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { submissionJournal } from '../executor/storage/submissions.mjs';
import { writeJson } from '../shared/json.mjs';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendFileSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { CreatorSessions } from '../executor/session.mjs';
import { observeStage } from '../executor/lifecycle.mjs';
import { projectIdentity } from '../connectors/launcher/project.mjs';
import { createPlugin } from '../plugin/index.mjs';

// Each actor has its own Node process. Both real entry points use the real
// sessions and journals. Only the product launchers and Builder are doubles.
async function actor(root, role, mode, project) {
    assert.equal(await realpath(homedir()), root);
    const log = text => appendFileSync(join(root, 'effects'), role + ' ' + text + '\n');
    const wait = async () => {
        const next = once(process, 'message');
        process.send('ready');
        await next;
    };
    const target = { version: '3.8.8', projectPath: join(root, project),
        creatorPath: join(root, 'Creator'), dashboardPath: join(root, 'Dashboard'),
        launchMode: role === 'dashboard' ? 'dashboard' : 'direct' };
    const launch = async input => {
        input.onDirectLaunch?.();
        log('launch');
        if (mode === 'launch') await wait();
        if (mode === 'refuse') throw Object.assign(new Error('not sent'), { outcome: 'blocked' });
        let state = 'connected';
        const editor = { project: input.projectPath, version: input.version, startedAt: 'editor',
            directoryIdentity: await projectIdentity(input.projectPath),
            status: () => ({ actualVersion: input.version, projectPath: input.projectPath, state,
                pid: 55, processState: state === 'closed' ? 'closed' : 'running' }),
            connect() { state = 'connected'; return this; },
            disconnect() { state = 'disconnected'; return this.status(); },
            close() { log('close'); state = 'closed'; return this.status(); },
        };
        input.onOwned?.(editor);
        if (mode === 'connecting') process.exit(77);
        return editor;
    };
    const deps = { direct: launch, assertIdle: async () => {}, processList: () => mode === 'editor-alive' ? [{ pid: 55, startedAt: 'editor' }] : [],
        dashboard: async () => ({ openCreator: launch, listCreators: () => [], ensureConnected: () => 'connected',
            async createProjectFromTemplate(input) { log('create'); await mkdir(input.projectPath); await wait(); return input; } }) };
    const prepare = async session => {
        if (mode === 'write') {
            observeStage(session, 'configuration');
            log('write');
            await wait();
            observeStage(session, 'observation');
        }
        return { status: 'passed', identity: { projectPath: session.project, creatorVersion: session.version },
            buildSubmitted: false, tasks: { unchanged: true, idle: true }, restoration: { status: 'passed' },
            platforms: [], cases: [] };
    };
    if (['preflight', 'spawn-call', 'pid-only', 'spawn-refused'].includes(mode)) {
        // Use the real direct launcher and project reader. Replace only OS
        // calls, exiting on either side of the native dispatch boundary.
        let spawned = false;
        mock.module(new URL('../connectors/launcher/host.mjs', import.meta.url), { exports: {
            readApp: () => ({ executable: target.creatorPath, version: target.version }),
            processes() {
                if (mode === 'preflight') process.exit(80);
                if (spawned) process.exit(82);
                return [];
            },
            spawnWithCdp() {
                if (mode === 'spawn-refused') throw Object.assign(new Error('not launched'), { syscall: 'spawn fake' });
                log('spawn');
                if (mode === 'spawn-call') process.exit(81);
                spawned = true;
                return 55;
            },
        } });
        deps.direct = (await import('../connectors/launcher/index.mjs?offline-direct')).startCreator;
    }
    if (role === 'cli') {
        class Sessions extends CreatorSessions {
            constructor(options) {
                super({ ...options, ...deps });
                if (mode === 'owned-write-error') {
                    const write = this.lifecycle.write.bind(this.lifecycle);
                    this.lifecycle.write = (row, first) => {
                        if (row.status === 'running' && row.stage === 'starting' && row.pid)
                            throw new Error('journal unavailable after spawn');
                        write(row, first);
                    };
                }
                if (mode === 'stale') {
                    // Delay a cleanup from the original launch past a new click.
                    const projects = this.lifecycle.projects;
                    const clear = projects.clear.bind(projects);
                    const pin = projects.pin.bind(projects);
                    let saved;
                    projects.clear = (operation, pending) => {
                        if (operation.stage === 'connected') saved = structuredClone(operation);
                        clear(operation, pending);
                    };
                    projects.pin = operation => {
                        pin(operation);
                        if (operation.stage === 'submission') clear(saved, []);
                    };
                }
                if (mode === 'settled') {
                    const projects = this.lifecycle.projects;
                    const clear = projects.clear.bind(projects);
                    projects.clear = (operation, pending) => {
                        if (operation.stage === 'connected') process.exit(78);
                        clear(operation, pending);
                    };
                }
            }
        }
        mock.module(new URL('../executor/session.mjs', import.meta.url), { exports: { CreatorSessions: Sessions } });
        mock.module(new URL('../executor/index.mjs', import.meta.url), { exports: {
            prepareCases: prepare, createCaseExecution: () => async (session, hooks) => {
                const scope = { caseId: 'case', platformId: 'web-desktop' };
                await hooks.beforeSubmit({ ...scope, parametersDigest: 'test', outputPath: session.project, baselineTaskIds: [] });
                if (mode === 'intent') process.exit(74);
                observeStage(session, 'submission');
                if (mode === 'unsent') {
                    observeStage(session, 'observation');
                    throw new Error('button refused the click');
                }
                log('submit');
                if (mode === 'throw') throw new Error('response lost');
                if (mode === 'lost' || mode === 'stale') process.exit(75);
                await hooks.onReceipt({ ...scope, id: 'primary', linkedTaskIds: mode === 'primary-only' ? [] : ['linked'], parametersMatch: true });
                process.exit(76);
            },
        } });
        const build = ['intent', 'unsent', 'lost', 'stale', 'receipt', 'primary-only', 'throw'].includes(mode);
        process.argv = [process.execPath, 'creator-build', build ? 'execute' : 'prepare',
            '--creator', target.creatorPath, '--version', target.version, '--project', target.projectPath,
            ...(build ? ['--cases', join(root, 'cases.json')] : [])];
        await import('../cli/index.mjs');
        return;
    }
    const context = { dataDirectory: join(root, mode.startsWith('split') ? 'split' : 'workbench-' + process.pid), outputDirectory: join(root, 'runs') };
    const sessions = new CreatorSessions({ ...context, ...deps });
    const plugin = createPlugin(context, { sessions, prepare });
    if (mode === 'local-report') {
        const taskId = randomUUID(), requestId = 'interrupted', previewId = 'preview';
        const directory = join(context.outputDirectory, taskId);
        const scope = { taskId, requestId, previewId };
        await writeJson(directory, 'admission.json', { ...scope, target });
        await sessions.lifecycle.run('task-' + requestId, async () => {
            const session = await sessions.acquire(target, taskId);
            const hooks = submissionJournal({ directory, ...scope, writeJson,
                onEvidence(kind, submissionPath) {
                    sessions.lifecycle.stage(kind === 'intent' ? 'submission-intent' : 'submission',
                        { submissionPath, dispatch: kind === 'intent' ? 'unknown' : 'submitted' });
                } })({ items: [{ id: 'one', target: 'web-desktop' }] });
            const item = { caseId: 'one', platformId: 'web-desktop' };
            await hooks.beforeSubmit({ ...item, parametersDigest: 'test', outputPath: session.project, baselineTaskIds: [] });
            observeStage(session, 'submission');
            await hooks.onReceipt({ ...item, id: 'primary', parametersMatch: true });
            // No report reached the coordinator. Disconnect alone is not proof.
            await sessions.release();
        }, { kind: 'task', requestId });
        const action = (actionId, operationId) => plugin.setupAction({ chainId: 'build', actionId, input: { operationId } });
        const [row] = (await action('queryLifecycle')).lifecycle;
        assert.equal(row.scope, 'project');
        assert.deepEqual(row.actions, ['recheck']);
        assert.equal((await action('recheckLifecycle', row.operationId)).lifecycle.length, 1);
        await wait();
        await writeJson(join(target.projectPath, 'profiles/v2/packages'), 'builder.json', {
            BuildTaskManager: { taskMap: { primary: { id: 'primary', state: 'success', options: {} } } } });
        assert.deepEqual((await action('recheckLifecycle', row.operationId)).lifecycle, []);
        console.log('resolved');
    } else if (mode === 'split') {
        const life = sessions.lifecycle;
        await life.run('two-projects', async () => {
            for (const name of ['A', 'B']) {
                const projectPath = join(root, name);
                const source = { ...target, projectPath, pid: 55, startedAt: 'editor',
                    directoryIdentity: await projectIdentity(projectPath) };
                await life.enterProject(projectPath);
                // The later Dashboard target must not overwrite the earlier
                // direct launch identity when the operation is read back.
                if (name === 'A') {
                    life.stage('starting', source);
                    life.hold('lost', undefined, undefined, { ...source, stage: 'starting' });
                } else {
                    Object.assign(source, { launchMode: 'dashboard', launchId: 'later' });
                    life.stage('close', source);
                    life.hold('lost', { stage: 'close', buildSubmitted: false }, undefined, source);
                }
            }
        });
        const recovered = new CreatorSessions({ ...context, ...deps });
        recovered.lifecycle.projects.clear = () => process.exit(79); // acknowledgement already persisted
        await recovered.recheck(recovered.pending.id);
    } else if (mode === 'split-restart') {
        assert.equal(sessions.lifecycle.holds.size, 1);
        assert.equal(sessions.pending.source.projectPath, join(root, 'B'));
    } else if (mode === 'query') {
        await sessions.dashboardFor(target.dashboardPath, 'query');
        console.log(JSON.stringify(sessions.lifecycle.snapshot()));
    } else if (mode === 'create') {
        const result = await plugin.setupAction({ chainId: 'build', actionId: 'createProject', input: {
            ...target, parentDirectory: root, projectName: project, requestId: 'create', template: 'hello-world' } });
        console.log(JSON.stringify(result));
    } else if (mode === 'retire') {
        const owned = await sessions.lifecycle.run('prior', () => sessions.acquire(target, 'prior'));
        await wait();
        await sessions.lifecycle.retire(owned).catch(error => console.log(error.message));
    } else {
        const reply = await plugin.prepareCases({ chainId: 'build', target });
        console.log(JSON.stringify(reply));
    }
}

async function fixture(t) {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'creator-project-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    for (const path of ['Creator', 'Dashboard', 'A', 'B']) await mkdir(join(root, path));
    await symlink(join(root, 'A'), join(root, 'alias'), 'junction');
    await writeFile(join(root, 'effects'), '');
    await writeFile(join(root, 'cases.json'), JSON.stringify({ cases: [{ platform: { platformId: 'web-desktop' } }] }));
    function start(role, mode = 'prepare', project = 'A') {
        const child = fork(new URL(import.meta.url), ['actor', root, role, mode, project], {
            silent: true, execArgv: ['--experimental-test-module-mocks'], timeout: 15000,
            env: { ...process.env, HOME: root, USERPROFILE: root },
        });
        let output = '', errors = '';
        child.stdout.on('data', chunk => output += chunk);
        child.stderr.on('data', chunk => errors += chunk);
        const done = once(child, 'close').then(([code]) => {
            assert.ok([0, 1, 74, 75, 76, 77, 78, 79, 80, 81, 82].includes(code) && (code !== 1 || output.includes('"status"')), errors + output);
            return { code, output };
        });
        const ready = Promise.race([once(child, 'message'), done.then(() => false)]);
        return { done, ready, resume() { child.send('finish'); return done; } };
    }
    return { root, start, effects: () => readFileSync(join(root, 'effects'), 'utf8') };
}

if (process.argv[2] === 'actor' && process.send) {
    await actor(...process.argv.slice(3));
} else {
    for (const [first, mode, second] of [
        ['direct', 'launch', 'cli'], ['dashboard', 'launch', 'cli'], ['cli', 'launch', 'dashboard'],
        ['dashboard', 'write', 'cli'], ['cli', 'write', 'direct'],
    ]) test(`${first} ${mode} excludes ${second} only on that project`, async t => {
        const { start, effects } = await fixture(t);
        const a = start(first, mode);
        assert.ok(await a.ready);
        const b = await start(second, 'prepare', 'alias').done;
        assert.match(b.output, /另一入口/);
        assert.equal(effects().split('launch').length, 2);
        assert.equal((await start('dashboard', 'query').done).output.trim(), '[]');
        await start(second, 'prepare', 'B').done;
        assert.equal(effects().split('launch').length, 3);
        await a.resume();
        await start(second).done;
        assert.equal(effects().split('launch').length, 4);
    });

    test('a later retirement cannot close a competing project', async t => {
        const { start, effects } = await fixture(t);
        const old = start('direct', 'retire');
        assert.ok(await old.ready);
        const owner = start('cli', 'write');
        assert.ok(await owner.ready);
        assert.match((await old.resume()).output, /另一入口/);
        assert.doesNotMatch(effects(), /close/);
        await owner.resume();
    });

    test('Dashboard creation excludes direct launch after directory appears', async t => {
        const { start, effects } = await fixture(t);
        const creator = start('dashboard', 'create', 'New');
        assert.ok(await creator.ready);
        assert.match((await start('cli', 'prepare', 'New').done).output, /另一入口/);
        assert.equal(effects(), 'dashboard create\n');
        assert.match((await creator.resume()).output, /"created"/);
        await start('cli', 'prepare', 'New').done;
        assert.match(effects(), /cli launch/);
    });

    test('only the original workbench can resolve a lost report against its matching receipt', async t => {
        const { start, effects } = await fixture(t);
        const owner = start('direct', 'local-report');
        assert.ok(await owner.ready);
        assert.match((await start('cli').done).output, /切勿重发/);
        assert.match((await owner.resume()).output, /resolved/);
        await start('cli').done;
        assert.equal(effects(), 'direct launch\ncli launch\ncli close\n');
    });

    test('a crash after acknowledging A leaves only B protected in the same operation', async t => {
        const { start, effects } = await fixture(t);
        assert.equal((await start('direct', 'split').done).code, 79);
        await start('direct', 'split-restart').done;
        await start('cli').done;
        assert.match((await start('cli', 'prepare', 'B').done).output, /切勿重发/);
        assert.equal(effects(), 'cli launch\ncli close\n');
    });

    for (const mode of ['preflight', 'spawn-refused', 'spawn-call', 'pid-only'])
        test('direct launcher interruption at ' + mode, async t => {
            const { root, start, effects } = await fixture(t);
            await mkdir(join(root, 'A/assets'));
            await writeJson(join(root, 'A'), 'package.json', { creator: { version: '3.8.8' } });
            const first = await start('cli', mode).done;
            assert.equal(first.code, ({ preflight: 80, 'spawn-call': 81, 'pid-only': 82 })[mode] ?? 1);
            if (mode === 'preflight' || mode === 'spawn-refused') {
                await start('direct').done;
                await start('cli').done;
                assert.equal(effects(), 'direct launch\ncli launch\ncli close\n');
                return;
            }
            assert.match((await start('dashboard').done).output, /切勿重发/);
            const original = JSON.parse((await start('cli').done).output);
            assert.equal(original.lifecycle[0].scope, 'project');
            assert.equal(original.lifecycle[0].pid, mode === 'pid-only' ? 55 : undefined);
            await start('cli', 'prepare', 'B').done;
            assert.equal(effects(), 'cli spawn\ncli launch\ncli close\n');
        });

    test('Creator 3 original receipt must include or uniquely identify the late linked build', async t => {
        const { start, effects, root } = await fixture(t);
        assert.equal((await start('cli', 'primary-only').done).code, 76);
        const profile = join(root, 'A/profiles/v2/packages');
        const task = (id, state = 'success', batch = 15) => ({ id, state, type: 'build', stage: 'build',
            options: { platform: id === 'primary' ? 'web-desktop' : 'openpaas',
                __builderUiAutoLinkedBuild: id !== 'primary', __builderUiBuildAllBatchTime: batch } });
        const save = (...rows) => writeJson(profile, 'builder.json', {
            BuildTaskManager: { taskMap: Object.fromEntries(rows.map(row => [row.id, row])) } });
        for (const rows of [[task('primary')], [task('primary'), task('other', 'success', 17)],
            [task('primary'), task('linked', 'generated')], [task('primary', 'generated'), task('linked')],
            [task('primary'), task('linked'), task('duplicate')]]) {
            await save(...rows);
            await start('cli').done;
            assert.equal(effects(), 'cli launch\ncli submit\n');
        }
        assert.match((await start('direct').done).output, /切勿重发/);
        await save(task('primary'), task('linked', 'failed'));
        await start('cli').done;
        await start('dashboard').done;
        assert.equal(effects(), 'cli launch\ncli submit\ncli launch\ncli close\ndashboard launch\n');
    });

    test('ordinary Creator 3 task ignores unrelated generated history but waits for its own terminal state', async t => {
        const { start, effects, root } = await fixture(t);
        assert.equal((await start('cli', 'primary-only').done).code, 76);
        const save = state => writeJson(join(root, 'A/profiles/v2/packages'), 'builder.json', {
            BuildTaskManager: { taskMap: { primary: { id: 'primary', options: {}, state },
                other: { id: 'other', options: {}, state: 'generated' } } } });
        await save('generated');
        await start('cli').done;
        assert.equal(effects(), 'cli launch\ncli submit\n');
        await save('success');
        await start('cli').done;
        assert.match(effects(), /cli submit\ncli launch\ncli close/);
    });

    for (const mode of ['connecting', 'settled', 'owned-write-error']) test('exit during ' + mode + ' followed by original CLI check', async t => {
        const { start, effects } = await fixture(t);
        const result = await start('cli', mode).done;
        assert.equal(result.code, ({ connecting: 77, settled: 78 })[mode] ?? 1);
        if (mode === 'owned-write-error') assert.equal(JSON.parse(result.output).outcome, 'unknown');
        assert.match((await start('direct').done).output, /切勿重发/);
        if (mode !== 'settled') {
            await start('cli', 'editor-alive').done;
            assert.equal(effects(), 'cli launch\n');
        }
        await start('cli').done;
        await start('dashboard').done;
        assert.match(effects(), /cli launch\ncli close\ndashboard launch/);
    });

    for (const mode of ['refuse', 'intent', 'unsent', 'throw', 'lost', 'stale', 'receipt'])
        test('CLI exit at ' + mode + ' and original-request recovery', async t => {
            const { start, effects, root } = await fixture(t);
            const result = await start('cli', mode).done;
            assert.equal(result.code, ({ intent: 74, lost: 75, stale: 75, receipt: 76 })[mode] ?? 1);
            const other = await start('dashboard').done;
            if (['refuse', 'intent', 'unsent'].includes(mode)) {
                assert.match(effects(), /dashboard launch/);
                assert.doesNotMatch(effects(), /submit/);
                return;
            }
            assert.match(other.output, /原请求.*切勿重发/);
            assert.equal(effects(), 'cli launch\ncli submit\n');
            const profile = join(root, 'A/profiles/v2/packages');
            await mkdir(profile, { recursive: true });
            const history = state => writeFile(join(profile, 'builder.json'), JSON.stringify({
                BuildTaskManager: { taskMap: { primary: { id: 'primary', state: 'success', options: {} },
                    linked: { id: 'linked', state, options: {} } } } }));
            await start('cli', 'prepare', 'B').done;
            assert.equal(effects(), 'cli launch\ncli submit\ncli launch\ncli close\n');
            await history('building');
            await start('cli').done;
            assert.equal(effects(), 'cli launch\ncli submit\ncli launch\ncli close\n');
            await history('success');
            await start('cli').done;
            await start('direct').done;
            if (mode === 'receipt') assert.match(effects(), /cli close\ncli launch\ncli close\ndirect launch/);
            else assert.equal(effects(), 'cli launch\ncli submit\ncli launch\ncli close\n');
        });
}
