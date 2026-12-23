import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as nodePath from 'node:path';
import { test } from 'node:test';
import { previewAutomaticBuild } from '../plugin/automatic-build.mjs';
import { projectCreationActions } from '../plugin/project-creation.mjs';
import { dashboardRequest } from '../connectors/launcher/dashboard.mjs';
import { quoteWindowsArg } from '../connectors/launcher/windows.mjs';
import { describe } from '../plugin/cases.mjs';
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
