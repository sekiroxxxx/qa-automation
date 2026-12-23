const assert = require('node:assert/strict');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const { mkdtemp, mkdir, realpath, rm, symlink } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { fieldResult } = require('../executor/core/configuration/case-credibility');
const { selectableFields } = require('../executor/core/configuration/live-case-observation');

test('package rules survive permissive models, old definitions and live text controls without affecting AppID', async () => {
    const { definitionFor, preparePreview } = await import('../plugin/cases.mjs');
    const { createCaseExecution } = await import('../executor/index.mjs');
    for (const platformId of ['android', 'google-play']) {
        const platform = { categoryId: 'native', platformId };
        const key = 'packages.' + platformId + '.packageName';
        const app = 'packages.openpaas.appid';
        const field = { id: key, key, label: '包名', control: 'text', constraints: { pattern: '^com[.].+' } };
        const appField = { id: app, key: app, label: 'AppID', control: 'text' };
        const editableFields = selectableFields({ template: { [key]: {}, [app]: {} } },
            new Map([[key, { field }], [app, { field: appField }]]));
        const define = fields => definitionFor({ title: platformId, platform, editableFields: fields, steps: [] }, {});
        const preview = (definition, parameters) => preparePreview({ chainId: 'build', definitions: [definition],
            collection: { chainId: 'build', pluginId: 'creator-build', cases: [], groups: [{
                groupId: 'g', title: 'Android', members: [{ instanceId: 'm', caseId: definition.id,
                    caseRevision: definition.revision, parameters }],
            }] } }, { platformIds: [] }).preview;
        const definition = define(editableFields);
        assert.equal(preview(definition, { [key]: 'com.example.App_2', [app]: 'game-id' }).canStart, true);
        assert.equal(preview(definition, { [key]: 'org.example.app' }).canStart, false);
        const invalid = 'com.example.bad-name';
        const blocked = preview(definition, { [key]: invalid });
        assert.equal(blocked.canStart, false);
        assert.deepEqual(blocked.diagnostics.map(d => [d.groupId, d.instanceId, d.fieldId]), [['g', 'm', key]]);
        assert.equal(preview(define([field]), { [key]: invalid }).canStart, false);
        assert.throws(() => createCaseExecution({ cases: [{ platform, steps: [{ purpose: key, target: invalid }] }] }),
            { fieldId: key, code: 'CREATOR_FIELD_INVALID' });
        const binding = { key, schemaOwner: 'platform' };
        const live = fieldResult({ schemaFields: [{ binding, type: 'string' }],
            controls: [{ id: 'name', binding, type: 'text', visible: true, editable: true, value: '' }] },
        { type: 'string', control: 'text', binding }, key, { explicit: true, target: invalid });
        assert.equal(live.reason, 'TARGET_INVALID');
    }
});

test('SDK refresh follows the actual global preference and a verified project override across installations', async () => {
    const { configureAndroidTools, queryAndroidTools, readAndroidToolState } =
        await import('../executor/adapters/creator3/android-tools.mjs');
    function editor(owner, path, localPath, version = '3.8.7') {
        const Editor = {
            Package: { getPackages: () => [{ name: owner, info: { contributions: { program: { androidSDK: {} } } } }] },
            Profile: {
                getConfig: (_, key, scope) => key === 'androidSDK' && { path: scope === 'global' ? path : localPath },
                setConfig: (_, key, value) => { path = value.path; },
            },
            Message: { request: () => ({ path: localPath || path }) },
        };
        return { version, status: () => ({ actualVersion: version, state: 'connected', projectPath: '/project' }),
            page: { evaluate: (fn, arg) => runInNewContext('(' + fn + ')(arg)', { Editor, arg }) } };
    }
    const source = editor('android', '/old', '/local');
    const { items } = await configureAndroidTools(source, {}, { requested: [
        { field: 'sdkPath', preference: 'androidSDK', title: 'SDK', path: '/new' },
    ], rejected: [] });
    assert.equal(items[0].values.previousPath, '/old');
    assert.equal(items[0].values.profileOwner, 'android');
    assert.equal(items[0].values.usesProjectPath, true);
    assert.equal((await queryAndroidTools(source)).items[0].values.usesProjectPath, true);
    for (const unaffected of [source, editor('program', '/new'), editor('android', '/unrelated')])
        assert.equal((await readAndroidToolState(unaffected)).profileOwner, undefined);
    const shared = editor('android', '/new', undefined, '3.8.8');
    assert.equal((await readAndroidToolState(shared)).profileOwner, 'android');
});

test('directory aliases leave stored SDK and NDK paths untouched, and later real changes still count', async t => {
    const { configureAndroidTools, readAndroidToolState } = await import('../executor/adapters/creator3/android-tools.mjs');
    const root = await mkdtemp(join(tmpdir(), 'creator-tool-alias-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const sdk = join(root, 'sdk'), other = join(root, 'other'), alias = join(root, 'alias');
    await Promise.all([mkdir(sdk), mkdir(other)]);
    const attachAlias = target => symlink(target, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await attachAlias(sdk);
    const paths = { androidSDK: alias, androidNDK: alias };
    const writes = [];
    const Editor = {
        Package: { getPackages: () => [{ name: 'android', info: { contributions: {
            program: { androidSDK: {}, androidNDK: {} },
        } } }] },
        Profile: {
            getConfig: (_, key, scope) => scope === 'global' ? { path: paths[key] } : null,
            setConfig: (_, key, value) => { writes.push(key); paths[key] = value.path; },
        },
        Message: { request: () => ({ path: sdk }) },
    };
    const session = { version: '3.8.7', status: () => ({ state: 'connected', actualVersion: '3.8.7', projectPath: root }),
        page: { evaluate: (fn, arg) => runInNewContext('(' + fn + ')(arg)', { Editor, arg }) } };
    const before = await readAndroidToolState(session);
    const same = await configureAndroidTools(session, { sdkPath: sdk, ndkPath: sdk });
    assert.deepEqual(same.items.map(item => item.values.status), ['read', 'read']);
    assert.deepEqual(same.items.map(item => item.values.path), [alias, alias]);
    assert.deepEqual(same.items.map(item => item.values.runtimeStatus), ['matched', 'matched']);
    assert.deepEqual(writes, []);
    assert.equal((await readAndroidToolState(session)).sdkRevision, before.sdkRevision);

    await rm(alias);
    await attachAlias(other);
    const changed = await configureAndroidTools(session, { sdkPath: sdk, ndkPath: sdk });
    assert.deepEqual(changed.items.map(item => item.values.status), ['saved', 'saved']);
    assert.deepEqual(paths, { androidSDK: await realpath(sdk), androidNDK: await realpath(sdk) });
    assert.deepEqual(writes, ['androidSDK', 'androidNDK']);
    assert.equal((await readAndroidToolState(session)).sdkRevision, before.sdkRevision + 1);
});
