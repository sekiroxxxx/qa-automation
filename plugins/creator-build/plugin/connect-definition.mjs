import { newPreviewId } from '../executor/application/preview-permits.mjs';
import { isAbsolute } from 'node:path';
import { realpath } from 'node:fs/promises';
import { creationDestination, readProject } from '../connectors/launcher/project.mjs';

const string = title => ({ type: 'string', title, minLength: 1 });
const properties = {
    versionItemId: string('版本项编号'), launchMode: { type: 'string', title: '启动方式', enum: ['dashboard', 'direct'],
        enumLabels: { dashboard: 'Dashboard', direct: 'Creator 直启' } },
    creatorPath: string('Creator 安装路径'), version: string('Creator 版本'), projectPath: string('工程路径'),
    dashboardPath: string('Dashboard 安装路径'), creationReceiptId: string('建项回执'),
    template: { title: '新工程模板', type: 'string', enum: ['hello-world', 'gi'], enumLabels: { 'hello-world': 'Hello World', gi: 'GI' } },
    cleanup: { type: 'string', title: '接入后处置', enum: ['wait', 'close', 'handoff'],
        enumLabels: { wait: '等待 QA 操作', close: '关闭本轮窗口', handoff: '交给 QA 后自动继续' } },
};
export const targetQueue = { itemsKey: 'versionItems', itemIdKey: 'versionItemId', resultFields: [
    ['requestedVersion', '待测版本'], ['actualVersion', '实际版本'], ['projectPath', '工程路径'], ['state', '会话状态'],
    ['processState', '进程状态'], ['pid', '进程 ID'], ['verified', '身份已核验'], ['cleanupState', '处置状态'], ['reason', '原因'],
].map(([key, title]) => ({ key, title })) };
const setup = (id, title, keys) => ({ id, title, inputSchema: { type: 'object', additionalProperties: false,
    required: keys, properties: Object.fromEntries(keys.map(key => [key, properties[key]])) } });
export const connectChain = {
    id: 'connect', title: '版本接入', description: '按队列接入 Creator，核验工程身份并处置窗口。', revision: '1',
    selectionMode: 'target', targetQueue,
    setupActions: [setup('listCreators', '读取 Dashboard 安装列表', ['dashboardPath']),
        setup('addCreator', '登记 Creator 安装', ['dashboardPath', 'creatorPath'])],
    targetSchema: { type: 'object', additionalProperties: false, required: ['versionItems'], properties: {
        versionItems: { type: 'array', title: '版本队列', items: { type: 'object', properties, additionalProperties: false,
            required: ['versionItemId', 'launchMode', 'version', 'creatorPath', 'projectPath', 'cleanup'] } },
    } },
    targetDefaults: { versionItems: [] }, cases: [], presets: [],
};

async function normalizeItem(row, projectCreation) {
    if (!['dashboard', 'direct'].includes(row.launchMode) || !/^[23]\.\d+\.\d+(?:[-+].*)?$/.test(row.version))
        throw new Error('请选择启动方式并填写 Creator 2.x 或 3.x 的版本');
    if (!['wait','close','handoff'].includes(row.cleanup)) throw new Error('请选择接入后的处置方式');
    if (row.template !== undefined && (row.launchMode !== 'dashboard' || !['gi','hello-world'].includes(row.template)))
        throw new Error('新建模板工程需要 Dashboard 和有效模板');
    if (row.creationReceiptId !== undefined && (row.launchMode !== 'dashboard' || row.template !== undefined ||
        typeof row.creationReceiptId !== 'string' || !/^[a-z\d][\w.-]{0,199}$/i.test(row.creationReceiptId)))
        throw new Error('已有建项回执只能用于 Dashboard 的对应工程');
    for (const key of ['creatorPath','projectPath',...(row.launchMode === 'dashboard' ? ['dashboardPath'] : [])])
        if (typeof row[key] !== 'string' || !isAbsolute(row[key])) throw new Error('需要完整路径：' + key);
    const target = { versionItemId: row.versionItemId, version: row.version, launchMode: row.launchMode, cleanup: row.cleanup,
        creatorPath: await realpath(row.creatorPath),
        ...(row.launchMode === 'dashboard' && { dashboardPath: await realpath(row.dashboardPath) }),
        ...(row.creationReceiptId && { creationReceiptId: row.creationReceiptId }),
        ...(row.template && { template: row.template }) };
    if (row.template) return { ...target, projectPath: (await creationDestination(row.projectPath)).project };
    target.projectPath = await realpath(row.projectPath);
    const receipt = row.creationReceiptId && await projectCreation?.receipt(row.creationReceiptId, target);
    if (row.creationReceiptId && !receipt) throw new Error('无法核对原工程建项回执');
    // A GI template may still declare its source version before first launch.
    // Only the verified, unconsumed Dashboard receipt can relax that one check.
    await readProject(target.projectPath, row.version, { justCreated: receipt?.firstOpen === true });
    return target;
}

export async function connectionPreview(request, projectCreation) {
    const preview = { id: newPreviewId('connect'), requestId: request.requestId, pluginId: 'creator-build', chainId: 'connect',
        title: request.title, canStart: false, reason: '', selectedCount: 0, resolvedCount: 0, plannedSubmissions: 0, items: [] };
    const queue = [], ids = new Set();
    try {
        if (request.collection.pluginId !== 'creator-build' || request.collection.chainId !== 'connect'
            || request.collection.groups !== undefined || request.collection.cases.length)
            throw new Error('版本接入仅接受目标队列');
        const items = request.target.versionItems;
        if (!Array.isArray(items) || !items.length) throw new Error('请至少添加一个版本项');
        preview.selectedCount = items.length;
        for (const [i, row] of items.entries()) {
            const id = row?.versionItemId;
            let reason, previewId = 'item-' + (i + 1);
            try {
                if (typeof id !== 'string' || !/^[a-z\d][\w.-]{0,199}$/i.test(id) || ids.has(id)) throw new Error('版本项编号缺失、无效或重复');
                ids.add(id);
                previewId = id;
                queue.push(await normalizeItem(row, projectCreation));
            } catch (error) { reason = error.message; }
            preview.items.push({ id: previewId,
                title: row?.version || '版本项 ' + (i + 1), status: reason ? 'blocked' : 'ready', ...(reason && { reason }) });
        }
        preview.resolvedCount = queue.length;
        const blocked = preview.items.find(item => item.reason);
        if (blocked) throw new Error(blocked.reason);
        preview.canStart = true;
    } catch (error) { preview.reason = error.message; }
    return { preview, request, queue };
}
