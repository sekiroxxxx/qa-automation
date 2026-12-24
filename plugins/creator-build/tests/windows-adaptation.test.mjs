import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as nodePath from 'node:path';
import { test } from 'node:test';
import { previewAutomaticBuild } from '../plugin/automatic-build.mjs';
import { projectCreationActions } from '../plugin/project-creation.mjs';
import { dashboardRequest } from '../connectors/launcher/dashboard.mjs';
import { connectDashboard } from '../connectors/launcher/index.mjs';
import { projectIdentity, readProject } from '../connectors/launcher/project.mjs';
import { quoteWindowsArg } from '../connectors/launcher/windows.mjs';
import { describe } from '../plugin/cases.mjs';
import buildOutputPath from '../executor/core/evidence/build-output-path.js';
import taskEvidence from '../executor/adapters/creator3/task-evidence.js';
import agcMaterial from '../executor/core/configuration/agc-material.js';

test('Windows automatic preview accepts .exe installation paths and treats .exe and its directory as one Dashboard', {
    skip: process.platform !== 'win32',
}, async t => {
    const root = await realpath(await mkdtemp(nodePath.join(tmpdir(), 'creator-win-auto-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const dashDir = nodePath.join(root, 'Dashboard');
    const dashExe = nodePath.join(dashDir, 'CocosDashboard.exe');
    const creatorDir = nodePath.join(root, 'Creator-3.8.8');
    const creatorExe = nodePath.join(creatorDir, 'CocosCreator.exe');
    const projectRoot = nodePath.join(root, 'projects');
    await Promise.all([
        mkdir(dashDir, { recursive: true }),
        mkdir(creatorDir, { recursive: true }),
        mkdir(projectRoot, { recursive: true }),
    ]);
    await Promise.all([writeFile(dashExe, 'stub'), writeFile(creatorExe, 'stub')]);

    const request = {
        requestId: 'req-win-auto',
        chainId: 'build',
        title: 'Windows 自动构建',
        collection: { id: 'col-1', pluginId: 'creator-build', chainId: 'build', cases: [] },
        target: {
            buildMode: 'automatic',
            defaultTemplate: 'hello-world',
            projectRoot,
            versionItems: [
                { versionItemId: 'A', launchMode: 'dashboard', dashboardPath: dashExe, creatorPath: creatorExe, version: '3.8.8' },
                { versionItemId: 'B', launchMode: 'dashboard', dashboardPath: dashDir.toUpperCase(), creatorPath: creatorDir, version: '3.8.8' },
            ],
        },
    };
    const result = await previewAutomaticBuild(request);
    assert.equal(result.preview.canStart, true, result.preview.reason);
    assert.equal(result.targets.length, 2);
});

test('Windows project creation receipt matches .exe target against directory receipt and case differences', {
    skip: process.platform !== 'win32',
}, async t => {
    const root = await realpath(await mkdtemp(nodePath.join(tmpdir(), 'creator-win-receipt-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const dataDirectory = nodePath.join(root, 'data');
    const dashDir = nodePath.join(root, 'Dashboard');
    const dashExe = nodePath.join(dashDir, 'CocosDashboard.exe');
    const creatorDir = nodePath.join(root, 'Creator-3.8.8');
    const creatorExe = nodePath.join(creatorDir, 'CocosCreator.exe');
    const parentDirectory = nodePath.join(root, 'projects');
    const expectedProject = nodePath.join(parentDirectory, 'win_proj');
    await Promise.all([
        mkdir(dashDir, { recursive: true }),
        mkdir(creatorDir, { recursive: true }),
        mkdir(parentDirectory, { recursive: true }),
    ]);
    await Promise.all([writeFile(dashExe, 'stub'), writeFile(creatorExe, 'stub')]);

    const actions = projectCreationActions({
        dataDirectory,
        exclusive: fn => fn(),
        sessions: {
            async dashboardFor() {
                return {
                    async createProjectFromTemplate() {
                        await mkdir(expectedProject, { recursive: true });
                        return {
                            dashboardPath: dashDir,
                            creatorPath: creatorDir,
                            version: '3.8.8',
                            projectPath: expectedProject,
                            template: 'hello-world',
                            templateId: 'local-hello',
                        };
                    },
                };
            },
        },
    });
    const created = await actions.create({
        requestId: 'win-create-1',
        dashboardPath: dashExe,
        creatorPath: creatorExe,
        version: '3.8.8',
        template: 'hello-world',
        parentDirectory,
        projectName: 'win_proj',
    });
    assert.equal(created.items[0].values.status, 'created', created.message);

    const verified = await actions.receipt('win-create-1', {
        dashboardPath: dashExe.toUpperCase(),
        creatorPath: creatorExe.toLowerCase(),
        projectPath: expectedProject.toUpperCase(),
        version: '3.8.8',
    });
    assert.equal(verified.version, '3.8.8');
});

test('Windows task-evidence accepts Windows absolute buildPath and rejects traversal', {
    skip: process.platform !== 'win32',
}, () => {
    const output = taskEvidence.outputDirectory('D:\\creator\\388_pro', {
        buildPath: 'D:\\creator\\388_pro\\build',
        outputName: 'web-desktop',
    });
    assert.equal(output, 'D:\\creator\\388_pro\\build\\web-desktop');
    assert.throws(() => taskEvidence.outputDirectory('D:\\creator\\388_pro', {
        buildPath: 'project://..\\escape',
        outputName: 'web-desktop',
    }), /CREATOR3_BUILD_PATH_INVALID/);
});

test('AGC material decodes Windows file:// URLs and matches paths case-insensitively', {
    skip: process.platform !== 'win32',
}, () => {
    const material = agcMaterial.selectAgcMaterial({
        projectPath: 'D:\\creator\\388_pro',
        supplied: 'D:\\Materials\\agconnect-services.JSON',
        legacy: { target: 'file:///d:/materials/agconnect-services.json' },
    });
    assert.equal(material.required, true);
    assert.equal(material.sourcePath.toLowerCase(), 'd:\\materials\\agconnect-services.json');
});

test('Windows targetDefaults omit macOS /Applications paths', {
    skip: process.platform !== 'win32',
}, () => {
    const descriptor = describe('0.1.0');
    const defaults = descriptor.chains[0].targetDefaults;
    assert.equal(defaults.dashboardPath, '');
    assert.equal(defaults.creatorPath, '');
});

test('Dashboard hello-world-template and open match Windows paths case-insensitively with .exe registration', async t => {
    const appPath = 'C:\\Program Files\\Cocos Creator 3.8.8';
    const executable = appPath + '\\CocosCreator.exe';
    const resourcesPath = appPath + '\\resources';
    const templatePath = resourcesPath + '\\templates\\hello-3d-world';
    const previousRequire = globalThis.require;
    const ipc = {
        send(channel) {
            return {
                callback(fn) {
                    if (channel === 'lib-editor:query') {
                        fn(null, [{ file: executable.toUpperCase(), version: '3.8.8', state: 'success', progress: 'finish' }]);
                    } else if (channel === 'lib-template:queryEditorTemplate') {
                        fn(null, [{ path: templatePath.toLowerCase().replace(/\\/g, '/') }]);
                    } else {
                        fn(new Error('unexpected ' + channel));
                    }
                },
            };
        },
    };
    globalThis.require = name => ({
        '@base/electron-base-ipc': ipc,
        fs: {
            realpathSync: value => value,
            statSync: value => ({
                isDirectory: () => value.endsWith('\\assets'),
                isFile: () => value.endsWith('\\package.json'),
            }),
        },
        path: nodePath.win32,
    })[name];
    t.after(() => {
        if (previousRequire === undefined) delete globalThis.require;
        else globalThis.require = previousRequire;
    });
    const result = await dashboardRequest({
        action: 'hello-world-template',
        appPath,
        executable,
        resourcesPath,
        version: '3.8.8',
    });
    assert.deepEqual(result, { available: true });
});

test('quoteWindowsArg escapes spaces, quotes, trailing backslashes, and empty values', () => {
    assert.equal(quoteWindowsArg('--project'), '--project');
    assert.equal(quoteWindowsArg('D:\\creator\\388_pro'), 'D:\\creator\\388_pro');
    assert.equal(quoteWindowsArg('D:\\my projects\\测试工程 3.8'), '"D:\\my projects\\测试工程 3.8"');
    assert.equal(quoteWindowsArg('D:\\path with space\\'), '"D:\\path with space\\\\"');
    assert.equal(quoteWindowsArg('say "hi"'), '"say \\"hi\\""');
    assert.equal(quoteWindowsArg(''), '""');
});

test('Windows projectIdentity tolerates casing/slashes and readProject strips UTF-8 BOM', {
    skip: process.platform !== 'win32',
}, async t => {
    const root = await realpath(await mkdtemp(nodePath.join(tmpdir(), 'creator-win-proj-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(nodePath.join(root, 'assets'), { recursive: true });
    await writeFile(nodePath.join(root, 'package.json'), '\uFEFF{"creator":{"version":"3.8.8"}}\n', 'utf8');
    const idCanonical = await projectIdentity(root);
    const idMixed = await projectIdentity(root.toLowerCase().replace(/\\/g, '/'));
    assert.equal(idMixed, idCanonical);
    const prepared = await readProject(root, '3.8.8');
    assert.equal(prepared.projectFlag, '--project');
});

test('Windows agc-material malformed file:// URL fallback never produces /C:/ paths', {
    skip: process.platform !== 'win32',
}, () => {
    const material = agcMaterial.selectAgcMaterial({
        projectPath: 'D:\\creator\\388_pro',
        legacy: { target: 'file:///C:/foo/100%/agconnect-services.json' },
    });
    assert.equal(material.sourcePath.startsWith('/'), false);
    assert.match(material.sourcePath, /^C:\/foo\/100%\/agconnect-services\.json$/);
});

test('Windows build-output-path handles case-insensitive generic output scanning and returns JSON-safe numeric sizes', {
    skip: process.platform !== 'win32',
}, async t => {
    const root = await realpath(await mkdtemp(nodePath.join(tmpdir(), 'creator-win-out-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const existingDir = nodePath.join(root, 'build', 'Custom-Out');
    await mkdir(existingDir, { recursive: true });
    await writeFile(nodePath.join(existingDir, 'old.txt'), 'old-content');
    const preparedPath = nodePath.join(root, 'build', 'custom-out');
    const baseline = buildOutputPath.captureArtifacts(root, {
        platformId: 'unknown-platform',
        outputPath: preparedPath,
    }, '3.8.8');
    await writeFile(nodePath.join(existingDir, 'new.txt'), 'fresh-output');
    const checked = buildOutputPath.checkBuildArtifact(root, {
        id: 'task-1',
        state: 'success',
        builderPlatform: 'unknown-platform',
        outputPath: preparedPath,
    }, baseline);
    assert.equal(checked.status, 'passed', checked.reason);
    assert.equal(typeof checked.size, 'number');
    assert.doesNotThrow(() => JSON.stringify(checked));
});

test('connectDashboard polls readDashboardOwner until the spawned process appears in the process table', async t => {
    const root = await realpath(await mkdtemp(nodePath.join(tmpdir(), 'creator-dash-poll-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const app = { appPath: root, resourcesPath: root, executable: nodePath.join(root, 'Dashboard.exe'), version: '2.2.2' };
    let queries = 0;
    const spawned = { pid: 54321, parent: process.pid };
    const row = {
        pid: spawned.pid,
        parent: spawned.parent,
        startedAt: '2026-12-23T10:00:00.000Z',
        executablePath: app.executable,
        command: `"${app.executable}"`,
    };
    const host = {
        readApp: async () => app,
        processes: async () => {
            queries++;
            return queries >= 3 ? [row] : [];
        },
        isExecutable: (entry, exe) => entry.executablePath === exe,
        samePath: (a, b) => a.toLowerCase() === b.toLowerCase(),
        ownedProcess: async owner => (owner.pid === row.pid ? row : null),
        spawnWithCdp: async () => spawned,
        waitForOwnedCdp: async () => 'http://127.0.0.1:9222',
    };
    const page = {
        url: () => 'file:///' + nodePath.join(root, 'dashboard-render/static/html/main.html').replace(/\\/g, '/'),
        isClosed: () => false,
        evaluate: async () => { throw new Error('stop-after-bind'); },
    };
    const browser = {
        isConnected: () => true,
        contexts: () => [{ pages: () => [page] }],
        close: async () => {},
    };
    await assert.rejects(
        connectDashboard({ dashboardPath: app.executable, dataDirectory: root, timeoutMs: 4000 }, host, async () => browser),
        error => !/Dashboard 在接入前退出/.test(error.message),
    );
    assert.ok(queries >= 3, `expected polling >= 3 queries, got ${queries}`);
});

test('Windows dashboard list preserves custom Creator .exe filenames and keeps matching distinct from CocosCreator.exe', {
    skip: process.platform !== 'win32',
}, async t => {
    const root = await realpath(await mkdtemp(nodePath.join(tmpdir(), 'creator-win-custom-exe-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const standardExe = nodePath.join(root, 'CocosCreator.exe');
    const customExe = nodePath.join(root, 'CocosCreator-custom.exe');
    await writeFile(standardExe, '');
    await writeFile(customExe, '');
    const records = [
        { file: standardExe, version: '3.8.8', state: 'success', progress: 'finish', upgrading: false },
        { file: customExe, version: '3.8.7', state: 'success', progress: 'finish', upgrading: false },
    ];
    const added = [];
    const previousRequire = globalThis.require;
    globalThis.require = name => ({
        '@base/electron-base-ipc': {
            send(channel, ...args) {
                return {
                    callback(cb) {
                        if (channel === 'lib-editor:query') cb(null, records);
                        else if (channel === 'lib-editor:add') {
                            added.push(args[0]);
                            cb(null, true);
                        } else cb(new Error('unexpected channel ' + channel));
                    },
                };
            },
        },
        fs: { realpathSync: value => value },
        path: nodePath.win32,
    })[name];
    t.after(() => {
        if (previousRequire === undefined) delete globalThis.require;
        else globalThis.require = previousRequire;
    });
    const list = await dashboardRequest({ action: 'list', appPath: root, resourcesPath: root });
    assert.deepEqual(list, [
        { appPath: root, version: '3.8.8', ready: true },
        { appPath: customExe, version: '3.8.7', ready: true },
    ]);
    const customMatch = await dashboardRequest({
        action: 'register',
        appPath: root,
        executable: customExe,
        resourcesPath: root,
        version: '3.8.7',
    });
    assert.equal(customMatch.ready, true);
    assert.deepEqual(added, []);
    await assert.rejects(
        dashboardRequest({
            action: 'register',
            appPath: root,
            executable: standardExe,
            resourcesPath: root,
            version: '3.8.7',
        }),
        /另一份安装/,
    );
    assert.deepEqual(added, []);
});
