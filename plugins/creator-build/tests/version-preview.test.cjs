const assert = require('node:assert/strict');
const { test } = require('node:test');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { mkdtemp, rmdir } = require('node:fs/promises');

test('a missing project blocks its groups only and a reduced plan needs a new permit', async t => {
    const { definitionFor } = await import('../plugin/cases.mjs');
    const { previewVersions } = await import('../plugin/version-preview.mjs');
    const { createCreatorApplication } = await import('../executor/application/creator-application.mjs');
    const root = await mkdtemp(join(tmpdir(), 'creator-preview-'));
    t.after(() => rmdir(root));
    const definition = definitionFor({
        platform: { categoryId: 'native', platformId: 'web-desktop' },
        title: 'Web', steps: [], editableFields: [{ id: 'md5', label: 'MD5', control: 'toggle' }],
    }, { creatorVersion: '3.8.7' });
    const version = (versionItemId, projectPath) => ({
        versionItemId, launchMode: 'direct', version: '3.8.7', creatorPath: root, projectPath, retainAfterBuild: false,
    });
    const group = (targetItemId, groupId) => ({ targetItemId, groupId, title: 'Web', members: [{
        instanceId: 'member-' + groupId, caseId: definition.id, caseRevision: definition.revision, parameters: { md5: false },
    }] });
    const request = { requestId: 'full', chainId: 'build', title: '双版本',
        target: { versionItems: [version('a', join(root, 'missing')), version('b', root)] },
        targetDefinitions: ['a', 'b'].map(targetItemId => ({ targetItemId, definitions: [definition] })),
        collection: { id: 'round', chainId: 'build', pluginId: 'creator-build', cases: [],
            groups: [group('a', 'a1'), group('a', 'a2'), group('b', 'b1')] } };
    const app = createCreatorApplication({
        sessions: {},
        planFor: input => previewVersions(input, () => () => assert.fail('preview must not build')),
    });
    const scope = { draftId: 'round', inputRev: 1 };
    const blocked = await app.preview(request, scope);
    assert.equal(blocked.canStart, false);
    assert.deepEqual(blocked.groups.map(g => g.status), ['blocked', 'blocked', 'ready']);
    assert.deepEqual(blocked.diagnostics.map(d => [d.targetItemId, d.groupId, d.status]),
        [['a', 'a1', 'blocked'], ['a', 'a2', 'blocked']]);
    assert.match(blocked.diagnostics[0].reason, /工程路径.*missing/);
    assert.throws(() => app.beginConfirmation({ previewId: blocked.id, requestId: 'full' }), /失效/);

    const replaced = structuredClone(request);
    replaced.target.versionItems[0].projectPath = __filename;
    const file = await app.preview(replaced, scope);
    assert.deepEqual(file.diagnostics.map(d => d.groupId), ['a1', 'a2']);

    const mixed = structuredClone(request);
    mixed.target.versionItems[1].creatorPath = join(root, 'missing-creator');
    const unsafe = await app.preview(mixed, scope);
    assert.ok(unsafe.diagnostics.some(d => d.status === 'blocked' && !d.groupId && !d.targetItemId));

    const reduced = { ...request, requestId: 'reduced', target: { versionItems: request.target.versionItems.slice(1) },
        targetDefinitions: request.targetDefinitions.slice(1),
        collection: { ...request.collection, groups: request.collection.groups.slice(2) } };
    const ready = await app.preview(reduced, scope);
    assert.equal(ready.canStart, true, ready.reason);
    assert.notEqual(ready.id, blocked.id);
    assert.throws(() => app.beginConfirmation({ previewId: ready.id, requestId: 'full' }), /不匹配/);
    app.beginConfirmation({ previewId: ready.id, requestId: 'reduced' });
});
