import { newPreviewId } from '../executor/application/preview-permits.mjs';
import { rejectedMember } from './diagnostics.mjs';
import { isAbsolute } from 'node:path';
import { realpath, stat } from 'node:fs/promises';
import digest from '../executor/core/content-digest.js';
import credibility from '../executor/core/configuration/case-credibility.js';
import verificationRules from '../executor/core/evidence/artifact-verification.js';
import agc from '../executor/core/configuration/agc-material.js';
import { lockedRemoteValue } from '../executor/core/configuration/main-bundle-configuration.js';
import { createCaseExecution } from '../executor/index.mjs';

export const pluginId = 'creator-build';
export const chainId = 'build';
export const chainRevision = '1';
export const caseTargets = { itemsKey: 'versionItems', itemIdKey: 'versionItemId' };
export const androidToolsAction = 'configureAndroidTools';
const text = title => ({ type: 'string', title, minLength: 1 });
const platformIdPattern = /^[a-z\d][a-z\d_.-]*$/i;
const caseId = platform => [pluginId, platform.categoryId, platform.platformId].join('.');
const projectInstallation = {
    dashboardPath: text('Dashboard 安装路径'), creatorPath: text('Creator 安装路径'), version: text('Creator 版本'),
};
const projectRequest = { requestId: text('建项请求编号') };
const projectAction = (id, title, properties, required = Object.keys(properties)) => ({
    id, title, inputSchema: { type: 'object', additionalProperties: false, properties, required },
});
const projectActions = [
    projectAction('listProjectTemplates', '查询 Creator 工程模板', projectInstallation),
    projectAction('createProject', '创建 Creator 工程', {
        ...projectInstallation, ...projectRequest, targetItemId: text('版本项编号'),
        parentDirectory: { ...text('父目录'), format: 'directory' }, projectName: text('工程名称'),
        template: { type: 'string', title: '工程模板', enum: ['hello-world', 'gi'],
            enumLabels: { 'hello-world': 'Hello World', gi: 'GI' } },
    }, [...Object.keys(projectInstallation), 'requestId', 'parentDirectory', 'projectName', 'template']),
    projectAction('getProjectCreationStatus', '查询建项结果', projectRequest),
];

export function describe(version) {
    const targetSchema = { type: 'object', additionalProperties: false,
        required: ['launchMode', 'creatorPath', 'version', 'projectPath', 'platformIds'],
        properties: {
            launchMode: { type: 'string', title: '启动方式', enum: ['dashboard', 'direct'],
                enumLabels: { dashboard: 'Dashboard', direct: 'Creator 直启' } },
            dashboardPath: text('Dashboard 安装路径'), creatorPath: text('Creator 安装路径'),
            version: text('Creator 版本'), projectPath: text('工程路径'),
            creationReceiptId: text('工程创建回执'),
            platformIds: { type: 'array', title: '平台 ID（留空获取全部）', items: text('平台 ID') },
            agcServiceConfigPath: { ...text('华为 AGC 服务配置文件'), format: 'file',
                description: '华为 AGC 缺少有效配置时使用本轮提供的 JSON 文件。' },
            replaceAgcServiceConfig: { type: 'boolean', title: '允许替换未通过校验的 AGC 配置' },
        } };
    const versionItems = { type: 'array', title: '本轮版本', items: {
        type: 'object', additionalProperties: false,
        required: ['versionItemId', 'launchMode', 'creatorPath', 'version', 'projectPath'],
        properties: { versionItemId: text('版本项编号'), ...targetSchema.properties,
            retainAfterBuild: { type: 'boolean', title: '构建后保留 Creator' } },
    } };
    const automaticTemplate = projectActions[1].inputSchema.properties.template;
    const automaticVersions = { ...versionItems, minItems: 1, items: {
        ...versionItems.items,
        required: ['versionItemId', 'launchMode', 'creatorPath', 'version', 'dashboardPath'],
        properties: { ...versionItems.items.properties,
            launchMode: { type: 'string', enum: ['dashboard'] }, template: automaticTemplate },
    } };
    const buildMode = { type: 'string', title: '构建方式', enum: ['automatic'] };
    const buildTargetSchema = { type: 'object', additionalProperties: false,
        properties: { ...targetSchema.properties, buildMode, defaultTemplate: automaticTemplate,
            retainAfterBuild: { type: 'boolean', title: '构建后保留当前版本的 Creator' },
            projectRoot: { ...text('新建工程根目录'), format: 'directory' }, versionItems: { ...versionItems, items: {
                ...versionItems.items, required: ['versionItemId', 'launchMode', 'creatorPath', 'version'],
                properties: { ...versionItems.items.properties, template: automaticTemplate },
            } } },
        oneOf: [
            { required: targetSchema.required, not: { required: ['buildMode'] } },
            { required: ['versionItems'], properties: { versionItems }, not: { required: ['buildMode'] } },
            { required: ['buildMode', 'versionItems'], properties: { versionItems: automaticVersions } },
        ] };
    return { kind: 'qa-automation-plugin', protocolVersion: 1, id: pluginId, name: 'Creator 构建测试', version,
        chains: [{ id: chainId, title: 'Builder 平台构建', description: '获取实际 Builder 字段，编辑用例后构建所选平台。',
            revision: chainRevision, selectionMode: 'cases', supportsPrepareCases: true, supportsExecutionGroups: true, supportsAutomaticBuild: true,
            targetSchema: buildTargetSchema, caseTargets,
            setupActions: [{ id: androidToolsAction, title: '配置 Android SDK / NDK', inputSchema: {
                ...targetSchema, description: '应用后会更新 Creator 的工具路径偏好。',
                properties: { ...targetSchema.properties,
                    requestId: text('配置请求编号'),
                    sdkPath: { ...text('Android SDK 目录'), format: 'directory' },
                    ndkPath: { ...text('Android NDK 目录'), format: 'directory' },
                },
            } }, ...projectActions],
            targetDefaults: process.platform === 'darwin'
                ? { launchMode: 'dashboard', dashboardPath: '/Applications/CocosDashboard.app',
                    creatorPath: '/Applications/Cocos/Creator/3.8.7/CocosCreator.app', version: '3.8.7',
                    projectPath: '', platformIds: [] }
                : { launchMode: 'dashboard', dashboardPath: '', creatorPath: '', version: '',
                    projectPath: '', platformIds: [] }, cases: [], presets: [],
        }] };
}

async function projectDirectory(path) {
    try {
        const directory = await realpath(path);
        if ((await stat(directory)).isDirectory()) return directory;
    } catch (error) {
        if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'].includes(error.code)) throw error;
    }
    throw Object.assign(new Error(`工程路径不可用，请重新选择工程：${path}`), { code: 'CREATOR_PROJECT_PATH_UNAVAILABLE' });
}

export async function normalizeTarget(target) {
    if (!target || !['dashboard', 'direct'].includes(target.launchMode) || !/^[23]\.\d+\.\d+(?:[-+].*)?$/.test(target.version))
        throw new Error('请选择启动方式并填写 Creator 2.x 或 3.x 的实际版本');
    for (const key of ['creatorPath', 'projectPath', ...(target.launchMode === 'dashboard' ? ['dashboardPath'] : [])]) {
        if (typeof target[key] !== 'string' || !isAbsolute(target[key])) throw new Error('需要完整路径：' + key);
    }
    const platformIds = target.platformIds === undefined ? [] : target.platformIds;
    if (!Array.isArray(platformIds) || new Set(platformIds).size !== platformIds.length
        || platformIds.some(id => typeof id !== 'string' || !platformIdPattern.test(id)))
        throw new Error('请填写不重复的有效平台 ID，或留空获取全部');
    // Resolve shared installations before attributing a failure to a single project.
    return { launchMode: target.launchMode, version: target.version, creatorPath: await realpath(target.creatorPath),
        ...(target.launchMode === 'dashboard' && { dashboardPath: await realpath(target.dashboardPath) }),
        projectPath: await projectDirectory(target.projectPath), platformIds: [...platformIds],
        ...(target.creationReceiptId !== undefined && { creationReceiptId: target.creationReceiptId }),
        ...(target.agcServiceConfigPath !== undefined && { agcServiceConfigPath: target.agcServiceConfigPath }),
        ...(target.replaceAgcServiceConfig !== undefined && { replaceAgcServiceConfig: target.replaceAgcServiceConfig }) };
}

function schemaFor(field) {
    const result = { title: field.label, ...field.constraints };
    if (field.choices?.length) return { ...result, type: typeof field.choices[0].value,
        enum: field.choices.map(row => row.value), enumLabels: Object.fromEntries(field.choices.map(row => [String(row.value), row.label])) };
    if (field.control === 'toggle') return { ...result, type: 'boolean' };
    if (field.control === 'number') return { ...result, type: field.constraints?.integer ? 'integer' : 'number' };
    return { ...result, type: 'string' };
}

export function definitionFor(row, identity) {
    const properties = Object.fromEntries(row.editableFields.map(field => [field.id, schemaFor(field)]));
    properties.useCurrentConfiguration = { title: '沿用当前配置构建', type: 'boolean', enum: [true], enumLabels: { true: '是' } };
    const defaults = {};
    for (const step of row.steps) {
        const value = step.target ?? row.editableFields.find(field => field.id === step.purpose)?.suggestedValue;
        if (value !== undefined) defaults[step.purpose] = value;
    }
    const definition = { id: caseId(row.platform), title: row.title, summary: '配置并构建' + row.title + '，核对实际入队参数和任务结果。',
        steps: [{ title: '执行构建', action: '保存所选字段并点击 Builder 构建按钮', expected: '原生任务参数符合选值，返回任务终态和适用的产物检查。' }],
        parameters: { type: 'object', additionalProperties: false, properties }, defaults };
    const fieldIdsFor = scope => row.editableFields.filter(field => field.scope === scope).map(field => field.id);
    const fieldGroups = [
        { title: '公共配置', fieldIds: fieldIdsFor('common') },
        { title: '平台专属配置', fieldIds: fieldIdsFor('platform') },
    ].filter(group => group.fieldIds.length > 0);
    return { ...definition, revision: digest.contentDigest(definition),
        groupScopes: [{ id: row.platform.platformId, title: row.title }],
        ...(fieldGroups.length > 0 && { fieldGroups }),
        source: { kind: 'prepared', context: { ...identity, platform: { ...row.platform } } } };
}

function stepsFor(member, definition) {
    const values = member.parameters;
    if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error('用例参数格式无效');
    if (Object.hasOwn(values, 'useCurrentConfiguration')) {
        if (values.useCurrentConfiguration !== true || Object.keys(values).length !== 1)
            throw new Error('沿用当前配置构建须单独选择');
        return { steps: [], useCurrentConfiguration: true };
    }
    const fields = Object.entries(values);
    if (!fields.length) throw new Error('请选择字段，或显式选择沿用当前配置构建');
    const steps = fields.map(([purpose, target]) => {
        const properties = definition.parameters.properties;
        if (!Object.hasOwn(properties, purpose)) throw Object.assign(new Error('用例定义中没有字段：' + purpose),
            { code: 'CREATOR_FIELD_UNAVAILABLE', fieldId: purpose });
        const schema = properties[purpose];
        const type = schema.type === 'integer' ? 'number' : schema.type;
        if (typeof target !== type || schema.enum && !schema.enum.includes(target)
            || type === 'string' && !credibility.validText(target, schema, purpose)
            || type === 'number' && !credibility.validNumber(target, { ...schema, integer: schema.type === 'integer' }))
            throw Object.assign(new Error('字段取值不符合定义：' + purpose), { code: 'CREATOR_FIELD_INVALID', fieldId: purpose });
        return { purpose, target };
    });
    if (Object.hasOwn(values, 'remote')) {
        const linked = lockedRemoteValue(values.compression);
        if (linked !== undefined && values.remote !== linked)
            throw new Error('所选压缩模式会将主包远程设置锁定为' + (linked ? '开启' : '关闭') + '，与本轮选值冲突');
    }
    return { steps };
}

function resolveMember(request, member, target) {
    const matches = request.definitions?.filter(row => row.id === member.caseId && row.revision === member.caseRevision);
    if (matches?.length !== 1) throw new Error('缺少唯一的动态用例快照');
    const definition = matches[0];
    // Layout is optional in saved definitions and has no bearing on the execution revision.
    const { source, revision, fieldGroups, groupScopes, ...body } = definition;
    if (source?.kind !== 'prepared' || member.caseRevision !== revision || digest.contentDigest(body) !== revision)
        throw new Error('用例快照修订不匹配');
    const platform = source.context.platform;
    if (!platform || caseId(platform) !== definition.id
        || target.platformIds.length && !target.platformIds.includes(platform.platformId)
            && !target.platformIds.includes(platform.catalogId))
        throw new Error('用例平台超出所选目标');
    return { member, definition, selection: { platform: { ...platform }, ...stepsFor(member, definition) } };
}

function readyMember(request, member, target, ids) {
    if (ids.has(member.instanceId)) throw new Error('成员实例编号重复');
    ids.add(member.instanceId);
    return resolveMember(request, member, target);
}

function previewMaterial(selection, target) {
    if (selection.platform.platformId !== agc.agcPlatform) return;
    return agc.previewAgcMaterial(agc.selectAgcMaterial({
        projectPath: target.projectPath, supplied: target.agcServiceConfigPath, replaceExisting: target.replaceAgcServiceConfig,
        legacy: selection.steps.find(step => step.purpose === agc.agcConfigField),
    }));
}

function buildGroup(input, request, target, ids, makeExecution, preview) {
    const { groupId, title } = input;
    const group = { groupId, title, members: [] }, items = [];
    const values = new Map();
    let reason = input.members.length ? '' : '请选择平台用例', materialHint;
    for (const member of input.members) {
        const item = { id: member.instanceId, instanceId: member.instanceId, groupId, title: member.caseId, status: 'ready' };
        items.push(item);
        try {
            const row = readyMember(request, member, target, ids);
            item.title = row.definition.title;
            const { platformId } = row.selection.platform;
            if (input.scopeId && input.scopeId !== platformId || group.members.length && group.members[0].definition.id !== row.definition.id)
                throw new Error('同一构建组合仅可使用同一平台的配置');
            for (const [key, value] of Object.entries(member.parameters)) {
                if (values.has(key) && values.get(key) !== value) throw new Error('组内字段取值冲突：' + key);
                values.set(key, value);
            }
            group.members.push({ ...row, groupId });
        } catch (error) {
            rejectedMember(preview, error, member, input);
            item.reason = error.message;
            reason ||= error.message;
        }
    }
    if (!reason) {
        try {
            const first = group.members[0];
            const merged = stepsFor({ parameters: Object.fromEntries(values) }, first.definition);
            group.selection = { platform: first.selection.platform, ...merged };
            group.verification = verificationRules.verificationFor(target.version, group.selection);
            materialHint = previewMaterial(group.selection, target);
            group.execute = makeExecution({ cases: [group.selection] }, { expectedTarget: target });
        } catch (error) { reason = error.message; rejectedMember(preview, error, undefined, input); }
    }
    preview.groups.push({ groupId, title, status: reason ? 'blocked' : 'ready', plannedSubmissions: reason ? 0 : 1,
        ...(!reason && { verification: group.verification }),
        ...((reason || materialHint) && { reason: reason || materialHint }) });
    for (const item of items) {
        if (reason) { item.status = 'blocked'; item.reason ||= '本组受阻：' + reason; }
        else preview.expectedItems.push({ id: item.id, instanceId: item.instanceId, groupId, title: item.title });
    }
    preview.items.push(...items);
    preview.reason ||= reason;
    return group;
}

export function preparePreview(request, target, makeExecution = createCaseExecution) {
    const { collection } = request;
    const grouped = collection.groups !== undefined;
    const preview = { id: newPreviewId(chainId), requestId: request.requestId, pluginId, chainId, title: request.title,
        canStart: false, reason: '', selectedCount: grouped ? collection.groups.reduce((n,g) => n + g.members.length, 0) : collection.cases.length,
        resolvedCount: 0, plannedSubmissions: 0, items: [], ...(grouped && { groups: [], expectedItems: [] }) };
    const ids = new Set();
    try {
        if (request.chainId !== chainId || collection.chainId !== chainId || collection.pluginId !== pluginId)
            throw new Error('用例集合与执行器不匹配');
        if (grouped) {
            if (collection.cases.length || !collection.groups.length) throw new Error('请在执行组合内选择成员');
            const groupIds = new Set();
            const groups = collection.groups.map(input => {
                if (typeof input.groupId !== 'string' || !/^[a-z0-9][\w.-]{0,199}$/i.test(input.groupId)
                    || groupIds.has(input.groupId) || !input.title?.trim()) throw new Error('组合名称或编号无效');
                groupIds.add(input.groupId);
                return buildGroup(input, request, target, ids, makeExecution, preview);
            });
            preview.resolvedCount = preview.expectedItems.length;
            if (preview.reason) return { preview };
            preview.plannedSubmissions = groups.length;
            preview.canStart = true;
            return { preview, groups, members: groups.flatMap(g => g.members), target, request };
        }
        const members = [], platforms = new Set();
        if (!collection.cases.length) throw new Error('请选择平台用例');
        for (const member of collection.cases) {
            try {
                const row = readyMember(request, member, target, ids);
                const id = row.selection.platform.platformId;
                if (platforms.has(id)) throw new Error('本轮每个平台支持一个构建组合');
                platforms.add(id);
                const hint = previewMaterial(row.selection, target);
                row.verification = verificationRules.verificationFor(target.version, row.selection);
                members.push(row);
                preview.items.push({ id: member.instanceId, title: row.definition.title, status: 'ready', verification: row.verification, ...(hint && { reason: hint }) });
            } catch (error) {
                rejectedMember(preview, error, member);
                preview.items.push({ id: member.instanceId, title: member.caseId, status: 'blocked', reason: error.message });
                preview.reason ||= error.message;
            }
        }
        preview.resolvedCount = members.length;
        if (preview.reason) return { preview };
        const execute = makeExecution({ cases: members.map(row => row.selection) }, { expectedTarget: target });
        preview.plannedSubmissions = members.length;
        preview.canStart = true;
        return { preview, members, execute, target, request };
    } catch (error) { preview.reason = error.message; return { preview }; }
}
