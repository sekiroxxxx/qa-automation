import { newPreviewId } from '../executor/application/preview-permits.mjs';
import { chainId, normalizeTarget, pluginId, preparePreview } from './cases.mjs';

const validId = id => typeof id === 'string' && /^[a-z\d][\w.-]{0,199}$/i.test(id);

export async function previewVersions(request, makeExecution) {
    const { collection, target } = request;
    const groups = collection.groups || [];
    const preview = { id: newPreviewId(chainId), requestId: request.requestId, pluginId, chainId, title: request.title,
        canStart: false, reason: '', selectedCount: groups.reduce((count, group) => count + group.members.length, 0),
        resolvedCount: 0, plannedSubmissions: 0, groups: [], items: [], expectedItems: [] };
    const versions = new Map(), targets = [];
    try {
        if (request.chainId !== chainId || collection.chainId !== chainId || collection.pluginId !== pluginId
            || collection.cases.length || !groups.length || request.definitions !== undefined
            || !Array.isArray(request.targetDefinitions) || !Array.isArray(target.versionItems)) {
            throw new Error('多版本构建需要逐项用例快照与执行组合');
        }
        for (const row of target.versionItems) {
            if (!validId(row?.versionItemId) || versions.has(row.versionItemId)) throw new Error('版本项编号缺失、无效或重复');
            versions.set(row.versionItemId, row);
        }
        const selected = new Set(groups.map(group => group.targetItemId));
        if ([...selected].some(id => !versions.has(id))) throw new Error('选中的组合没有对应版本项');
        const definitions = new Map();
        for (const snapshot of request.targetDefinitions) {
            if (!selected.has(snapshot.targetItemId) || definitions.has(snapshot.targetItemId)
                || !Array.isArray(snapshot.definitions)) throw new Error('版本项定义快照缺失、重复或超出选择范围');
            definitions.set(snapshot.targetItemId, snapshot.definitions);
        }
        if (definitions.size !== selected.size) throw new Error('所选版本项缺少用例快照');
        const members = groups.flatMap(group => group.members);
        if (new Set(groups.map(group => group.groupId)).size !== groups.length
            || new Set(members.map(member => member.instanceId)).size !== members.length) {
            throw new Error('组合或用例实例编号在本轮重复');
        }
        for (const [targetItemId, input] of versions) {
            if (!selected.has(targetItemId)) continue;
            const subset = groups.filter(group => group.targetItemId === targetItemId);
            let target;
            try { target = await normalizeTarget(input); }
            catch (error) {
                // Only a failure resolving this project can be dropped with its groups.
                // Shared installation errors and unexpected failures still block the plan.
                const projectError = error.code === 'CREATOR_PROJECT_PATH_UNAVAILABLE';
                const reason = error.message;
                preview.reason ||= reason;
                const diagnostics = preview.diagnostics ??= [];
                if (!projectError) diagnostics.push({ code: 'CREATOR_PREVIEW_BLOCKED', status: 'blocked', reason });
                for (const { groupId, title } of subset) {
                    preview.groups.push({ groupId, title, targetItemId, status: 'blocked', reason, plannedSubmissions: 0 });
                    if (projectError) diagnostics.push({ code: error.code,
                        status: 'blocked', targetItemId, groupId, reason });
                }
                continue;
            }
            const resolved = preparePreview({ ...request, definitions: definitions.get(targetItemId),
                collection: { ...collection, groups: subset } }, target, makeExecution);
            for (const key of ['groups', 'items', 'expectedItems']) {
                preview[key].push(...resolved.preview[key].map(row => ({ ...row, targetItemId })));
            }
            preview.reason ||= resolved.preview.reason;
            for (const issue of resolved.preview.diagnostics || [])
                (preview.diagnostics ??= []).push({ ...issue, targetItemId });
            if (resolved.preview.canStart) targets.push({ ...resolved, targetItemId });
        }
        preview.resolvedCount = preview.expectedItems.length;
        if (preview.reason) return { preview };
        preview.plannedSubmissions = targets.reduce((count, item) => count + item.groups.length, 0);
        preview.canStart = true;
        return { preview, request, targets,
            groups: targets.flatMap(item => item.groups.map(group => ({ ...group, targetItemId: item.targetItemId }))),
            members: targets.flatMap(item => item.members.map(member => ({ ...member, targetItemId: item.targetItemId }))) };
    } catch (error) { preview.reason = error.message; return { preview }; }
}
