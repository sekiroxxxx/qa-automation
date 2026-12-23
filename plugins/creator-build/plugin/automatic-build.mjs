import { randomUUID } from 'node:crypto';
import { newPreviewId } from '../executor/application/preview-permits.mjs';
import { realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { chainId, definitionFor, normalizeTarget, pluginId } from './cases.mjs';
import { writeJson } from '../shared/json.mjs';
import { assertProjectCreationAllowed } from '../connectors/launcher/project.mjs';
import verificationRules from '../executor/core/evidence/artifact-verification.js';
import { resolveInstallationPath, sameInstallation, samePath } from '../connectors/launcher/host.mjs';
import agc from '../executor/core/configuration/agc-material.js';

const groupingRevision = 'current-configuration-per-platform-v1';
const validId = value => typeof value === 'string' && /^[a-z\d][\w.-]{0,199}$/i.test(value);
const validTemplate = value => value === 'hello-world' || value === 'gi';

function automaticMaterial(target, row, diagnostic) {
    const override = row.agcServiceConfigPath !== undefined;
    const supplied = override ? row.agcServiceConfigPath : target.agcServiceConfigPath;
    if (supplied === undefined || supplied === '') return {};
    // A replacement approval for the default file does not authorize a different file.
    const replaceExisting = row.replaceAgcServiceConfig ?? (override ? false : target.replaceAgcServiceConfig ?? false);
    const material = agc.selectAgcMaterial({ supplied, replaceExisting });
    diagnostic.reason = agc.previewAgcMaterial(material) || [
        override ? 'AGC 使用本版本补充文件' : 'AGC 使用整轮默认补充文件', supplied,
        replaceExisting ? '允许替换无效配置' : '保留已有文件',
    ].join(' · ');
    return { agcServiceConfigPath: supplied, replaceAgcServiceConfig: replaceExisting };
}

async function directory(path, label) {
    if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('请选择' + label + '的完整路径');
    const resolved = await realpath(path);
    if (!(await stat(resolved)).isDirectory()) throw new Error(label + '需要是目录');
    return resolved;
}

export async function previewAutomaticBuild(request, projectCreation) {
    const { target, collection } = request;
    const versionItems = target.versionItems;
    const preview = { id: newPreviewId(chainId), requestId: request.requestId, pluginId, chainId, title: request.title,
        selectedCount: Array.isArray(versionItems) ? versionItems.length : 0, canStart: false, reason: '',
        resolvedCount: null, plannedSubmissions: null, items: [] };
    const targets = [];
    try {
        if (request.chainId !== chainId || collection?.chainId !== chainId || collection.pluginId !== pluginId
            || collection.cases?.length !== 0 || collection.groups !== undefined || request.definitions !== undefined
            || request.targetDefinitions !== undefined || !preview.selectedCount) {
            throw new Error('自动构建需要一个有序版本队列和空用例集合');
        }
        const defaultTemplate = target.defaultTemplate ?? 'hello-world';
        if (!validTemplate(defaultTemplate)) throw new Error('整轮默认模板需要是 Hello World 或 GI');
        const seen = new Set();
        let dashboard, projectRoot;
        for (const [index, row] of versionItems.entries()) {
            const targetItemId = row?.versionItemId;
            if (!validId(targetItemId) || seen.has(targetItemId)) throw new Error('版本项编号缺失、无效或重复');
            seen.add(targetItemId);
            const diagnostic = { id: targetItemId, targetItemId, title: String(row.version ?? targetItemId), status: 'ready' };
            preview.items.push(diagnostic);
            try {
                if (row.launchMode !== 'dashboard' || typeof row.version !== 'string'
                    || !/^[23]\.\d+\.\d+(?:[-+].*)?$/.test(row.version)) throw new Error('请选择 Dashboard 中具体的 Creator 2.x 或 3.x 版本');
                if (row.platformIds !== undefined && (!Array.isArray(row.platformIds) || row.platformIds.length))
                    throw new Error('自动构建覆盖全部实际平台，请清空单项平台选择');
                const dashboardPath = await resolveInstallationPath(row.dashboardPath, 'Dashboard 安装');
                const creatorPath = await resolveInstallationPath(row.creatorPath, 'Creator 安装');
                if (dashboard && !sameInstallation(dashboard, dashboardPath)) throw new Error('一轮自动队列需要使用同一个 Dashboard 安装');
                dashboard = dashboardPath;
                const installation = { launchMode: 'dashboard', dashboardPath, creatorPath, version: row.version,
                    platformIds: [], ...automaticMaterial(target, row, diagnostic) };
                let item;
                if (row.projectPath !== undefined) {
                    if (row.template !== undefined) throw new Error('已有工程需要移除模板覆盖');
                    if (row.creationReceiptId !== undefined && !validId(row.creationReceiptId)) throw new Error('建项回执编号无效');
                    await directory(row.projectPath, '已有工程');
                    const existing = await normalizeTarget({ ...installation, projectPath: row.projectPath,
                        creationReceiptId: row.creationReceiptId });
                    if (existing.creationReceiptId) await projectCreation.receipt(existing.creationReceiptId, existing);
                    item = { target: existing, project: { source: 'existing', projectPath: row.projectPath } };
                } else {
                    if (row.creationReceiptId !== undefined) throw new Error('使用已有建项回执时需要同时提供已建工程路径');
                    const template = row.template ?? defaultTemplate;
                    if (!validTemplate(template)) throw new Error('工程模板需要是 Hello World 或 GI');
                    projectRoot ??= await directory(target.projectRoot, '新建工程根目录');
                    const name = 'creator-' + row.version.split(/[-+]/, 1)[0].replaceAll('.', '-') + '-' + (index + 1) + '-' + preview.id;
                    item = { target: { ...installation, projectPath: join(projectRoot, name) },
                        project: { source: 'template', template, expectedProjectPath: join(target.projectRoot, name) },
                        creationRequestId: preview.id + '-' + (index + 1) };
                }
                targets.push({ targetItemId, ...item, groups: [], members: [] });
            } catch (error) {
                Object.assign(diagnostic, { status: 'blocked', reason: error.message });
                preview.reason ||= diagnostic.title + '：' + error.message;
            }
        }
        if (preview.reason) return { preview };
        preview.canStart = true;
        preview.automaticPlan = { platformScope: 'all', groupingRevision, requiresGroupVerification: true,
            targets: targets.map(({ targetItemId, project }) => ({ targetItemId, project })) };
        return { preview, request, targets, groups: [], members: [] };
    } catch (error) {
        preview.reason = error.message;
        return { preview };
    }
}

export async function resolveAutomaticTarget(item, row, projectCreation, checkpoint, signal) {
    const { target, project, creationRequestId, targetItemId } = item;
    if (project.source === 'existing') return target;
    Object.assign(row, { creationRequestId, creationStatus: 'creating', expectedProjectPath: project.expectedProjectPath });
    await checkpoint(true);
    let action;
    try {
        assertProjectCreationAllowed(signal);
        action = await projectCreation.create({
            requestId: creationRequestId, targetItemId, dashboardPath: target.dashboardPath, creatorPath: target.creatorPath,
            version: target.version, template: project.template, parentDirectory: dirname(target.projectPath),
            projectName: basename(target.projectPath),
        }, { alreadyExclusive: true, signal });
    } catch (error) {
        if (error.outcome === 'stopped') row.creationStatus = 'stopped';
        throw error;
    }
    const created = action.items[0].values;
    row.creationStatus = created.status;
    if (created.status !== 'created')
        throw Object.assign(new Error(created.reason || '工程创建状态待确认'), {
            outcome: ['blocked', 'stopped'].includes(created.status) ? created.status : 'unknown',
        });
    row.creationReceiptId = created.creationReceiptId;
    if (!samePath(created.projectPath, target.projectPath) || created.version !== target.version || !validId(created.creationReceiptId)) {
        row.observedProjectPath = created.projectPath;
        throw Object.assign(new Error('建项回执与确认的工程路径或 Creator 版本不一致'), { outcome: 'unknown' });
    }
    row.projectPath = project.expectedProjectPath;
    row.canonicalProjectPath = created.projectPath;
    await checkpoint(true);
    return { ...target, creationReceiptId: created.creationReceiptId };
}

export async function registerAutomaticDiscovery(state, item, prepared, checkpoint) {
    const { task, directory } = state;
    const { targetItemId } = item;
    const { status, reason } = prepared.discovery;
    if (prepared.targetItemId !== targetItemId || !['complete', 'interrupted'].includes(status))
        throw new Error('Builder 发现结果与当前版本项不一致');
    const candidates = new Map(prepared.groups.map(group => [group.platformId, group]));
    if (candidates.size !== prepared.groups.length || prepared.identity?.creatorVersion !== item.target.version ||
        prepared.identity?.projectPath !== item.target.projectPath)
        throw new Error('发现清单与核验的 Creator 版本、工程或平台不匹配');
    const seen = new Set(), groups = [], groupResults = [], itemResults = [];
    const platforms = prepared.discovery.platforms.map(platform => {
        const { platformId, title, readiness } = platform;
        if (!validId(platformId) || seen.has(platformId) || !title) throw new Error('Builder 平台编号重复或无效');
        seen.add(platformId);
        const entry = { platformId, title, groups: [] };
        const candidate = candidates.get(platformId);
        if (!candidate || status !== 'complete' || prepared.holdReason) return { ...entry,
            status: readiness === 'ready' ? 'skipped' : readiness,
            reason: platform.reason || reason || '本版准备未完成，未派发构建' };
        const groupId = 'group-' + randomUUID(), instanceId = 'member-' + randomUUID(), id = 'result-' + randomUUID();
        if (platform.reason) entry.reason = platform.reason;
        const { selection, execute } = candidate;
        if (readiness !== 'ready' || selection.platform.platformId !== platformId ||
            selection.useCurrentConfiguration !== true || selection.steps?.length !== 0)
            throw new Error('发现清单只能登记当次平台的沿用工程配置用例');
        const definition = definitionFor({ platform: selection.platform, title, steps: [], editableFields: [] }, prepared.identity);
        const member = { instanceId, caseId: definition.id };
        const scope = { groupId, targetItemId, platformId };
        const pending = () => ({ title, status: 'pending', checks: [], nativeTasks: [], evidence: [] });
        const reuse = { version: 1, useCurrentConfiguration: true, caseRevision: definition.revision, definition };
        const verification = verificationRules.verificationFor(prepared.identity.creatorVersion, selection);
        entry.groups.push({ groupId, title, verification, expectedItems: [{ id, ...member, reuse }] });
        groups.push({ ...scope, title, selection, execute, verification, members: [{ member, definition, selection }] });
        groupResults.push({ ...scope, ...pending() });
        itemResults.push({ ...scope, ...pending(), id, ...member, target: platformId });
        return entry;
    });
    if ([...candidates.keys()].some(id => !seen.has(id))) throw new Error('执行组合超出本轮发现平台');
    const discovery = { targetItemId, status, ...(reason && { reason }), platforms };
    const index = task.discoveries.findIndex(row => row.targetItemId === targetItemId);
    if (task.discoveries[index]?.status !== 'pending') throw new Error('平台清单已登记');
    await writeJson(join(directory, 'discovery'), targetItemId + '.json',
        { taskId: task.id, requestId: task.requestId, ...discovery }, { immutable: true });
    task.discoveries[index] = discovery;
    task.groups.push(...groupResults);
    task.items.push(...itemResults);
    if (task.discoveries.every(row => row.status === 'complete')) task.counts.total = task.items.length;
    await checkpoint(true);
    return { groups, groupResults, itemResults };
}
