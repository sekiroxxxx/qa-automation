import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { writeJson } from '../executor/storage/json.mjs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import templates from '../executor/core/configuration/case-templates.js';
import agc from '../executor/core/configuration/agc-material.js';
import dispatch from '../executor/core/execution/dispatch-order.js';
import { caseTargets, chainId, pluginId } from './cases.mjs';

export function verifyLive(session, target) {
    const { state, actualVersion, projectPath, processState } = session.status();
    if (state !== 'connected' || actualVersion !== target.version || projectPath !== target.projectPath ||
        (processState && processState !== 'running')) throw new Error('提交前 Creator 版本、工程或连接已变化');
}

export { writeJson };

export function newTask(plan, version) {
    const automatic = plan.preview.automaticPlan;
    const versionItems = plan.targets?.map(item => {
        const requested = plan.request.target?.versionItems?.find(row => row.versionItemId === item.targetItemId);
        const row = { versionItemId: item.targetItemId, requestedVersion: item.target.version,
            ...(requested?.retainAfterBuild !== undefined && { retainAfterBuild: requested.retainAfterBuild }),
            launchMode: item.target.launchMode, state: 'pending' };
        if (!automatic) return { ...row, projectPath: item.target.projectPath };
        const { project, target } = item;
        return { ...row, status: 'pending',
            ...(project.source === 'template' ? { expectedProjectPath: project.expectedProjectPath } : { projectPath: project.projectPath }),
            ...(target.creationReceiptId && { creationReceiptId: target.creationReceiptId }),
        };
    });
    return { id: randomUUID(), pluginId, pluginVersion: version, chainId, collectionId: plan.request.collection.id,
        requestId: plan.preview.requestId, title: plan.request.title, startedAt: new Date().toISOString(),
        lifecycle: 'preparing', outcome: 'pending', phase: { id: 'connecting', label: '接入 Creator' },
        counts: { total: automatic ? null : plan.members.length, completed: 0 }, requestedTarget: plan.request.target, errors: [], diagnostics: [],
        ...(versionItems && { caseTargets: { ...caseTargets }, actualTarget: { versionItems } }),
        ...(automatic && { discoveries: automatic.targets.map(({ targetItemId }) => ({ targetItemId, status: 'pending', platforms: [] })) }),
        ...(plan.groups && { groups: plan.groups.map(({ groupId, title, targetItemId }) => ({
            groupId, title, ...(targetItemId && { targetItemId }), status: 'pending', checks: [], nativeTasks: [], evidence: [],
        })) }),
        items: plan.members.map(({ member, definition, selection, groupId, targetItemId }) => ({
            ...(groupId && { groupId }),
            ...(targetItemId && { targetItemId }),
            id: member.instanceId, instanceId: member.instanceId, caseId: member.caseId, title: definition.title,
            target: selection.platform.platformId, status: 'pending', checks: [], nativeTasks: [], evidence: [],
        })) };
}

export function applyProgress(task, progress) {
    const item = task.items.find(row => row.target === progress.platformId);
    if (!item) return;
    item.status = 'running';
    if (progress.taskId) {
        let native = item.nativeTasks.find(row => row.id === progress.taskId);
        if (!native) item.nativeTasks.push(native = { id: progress.taskId });
        native.state = progress.state;
        if (Number.isFinite(progress.fraction)) native.progress = progress.fraction;
    }
    if (task.lifecycle !== 'stopping') {
        task.lifecycle = 'running';
        task.phase = { id: progress.state, label: item.title + (progress.state === 'configuring' ? ' · 应用配置' : ' · 跟踪原生任务') };
    }
}

export function applyFieldChecks(item, row, { definition, selection }, aliases, includeDerived = true) {
    const fields = selection.steps.filter(step =>
        selection.platform?.platformId !== agc.agcPlatform || step.purpose !== agc.agcConfigField).map(({ purpose, target }) => ({
        purpose, target, key: aliases?.[purpose]?.key || purpose, title: definition.parameters.properties[purpose].title,
    }));
    for (const requirement of includeDerived ? row.configuration?.requirements || [] : []) {
        if (!fields.some(field => field.key === requirement.key)) fields.push({
            purpose: 'remote', target: requirement.value, key: requirement.key, title: '主包远程设置（随压缩模式）',
        });
    }
    for (const { purpose, key, title, target } of fields) {
        const binding = (row.diagnostics || []).find(d => d.field === key || d.purpose === purpose
            || d.targets?.includes(purpose));
        const issues = row.configuration?.fieldIssues || [];
        const issueAt = stage => issues.find(issue => issue.field === key && issue.stage === stage);
        const noSubmission = row.submission?.status === 'not-submitted' || row.outcome === 'not-run';
        const control = row.configuration?.controls?.[key];
        const admission = row.submission?.receipt?.parameters?.[key];
        const operation = row.configuration?.operations?.find(step => step.key === key);
        const derived = row.configuration?.requirements?.some(requirement => requirement.key === key);
        const saved = control === undefined && row.configuration?.controls && !issueAt('saved') && !derived
            ? undefined : row.configuration?.saved?.[key];
        const add = (stage, label, actual, status, reason) => {
            item.checks.push({ id: purpose + '.' + stage, title: title + ' · ' + label, expected: target, status,
                ...(actual !== undefined && { actual }), ...(reason && { reason }) });
            if (item.status === 'passed' && (status === 'failed' || status === 'unknown')) item.status = status;
        };
        const compare = (stage, label, actual, reason) => {
            const issue = issueAt(stage);
            const value = issue?.actual ?? actual;
            const status = issue ? 'failed' : value === undefined ? (noSubmission ? 'skipped' : 'unknown')
                : isDeepStrictEqual(value, target) ? 'passed' : 'failed';
            add(stage, label, value, status, issue?.reason || reason || (value === undefined ? '未取得' + label : undefined));
        };
        if (binding) add('binding', '控件绑定及候选值', binding.actual, 'blocked', binding.reason);
        if (control !== undefined || issueAt('control')) {
            compare('control', '控件回读', control,
                operation && !operation.steps.length && isDeepStrictEqual(control, target) ? '控件原值符合本轮目标' : undefined);
        }
        compare('saved', '保存值', saved);
        const validation = issueAt('validation');
        if (validation) add('validation', 'Builder 校验', validation.actual, 'failed', validation.reason);
        const beforeSubmit = issueAt('before-submit');
        if (beforeSubmit) add('before-submit', '提交前配置核对', beforeSubmit.actual, 'failed', beforeSubmit.reason);
        const packageName = key === 'packages.android.packageName' || key === 'packages.google-play.packageName';
        if (admission !== undefined) compare('native-admission', '原生入队参数', admission);
        else if (packageName && row.submission?.receipt)
            add('native-admission', '原生入队参数', undefined, 'unknown', '本任务入队时尚未取得包名');
        // An interrupted follow can return the admission receipt as row.task.
        // It still identifies the native task, but cannot prove its final value.
        if (packageName && row.submission?.receipt && (row.submission.receipt.id !== row.task?.id ||
            !['success', 'failed'].includes(row.task?.state) || row.task === row.submission.receipt))
            add('native-parameter', '原生任务参数', undefined, 'unknown', '未核实本任务终态的包名');
        else compare('native-parameter', '原生任务参数', row.task?.parameters?.[key]);
    }
}

export function applyAgcMaterialCheck(result, row) {
    if (!row.agcMaterial) return;
    const { status, reason } = row.agcMaterial;
    const passed = status === 'existing' || status === 'imported';
    result.checks.push({ id: 'agc.service-config', title: '华为 AGC 服务配置文件', status: passed ? 'passed' : status,
        actual: status === 'existing' ? '沿用工程配置' : status === 'imported' ? '已导入并核对内容' : undefined,
        ...(reason && { reason }) });
}

export function caseResultReason(row) {
    const reason = row.task?.failureMessage || row.reason;
    const restore = row.configurationRestoration;
    if (restore?.status === 'retained') return [reason, '未提交构建，工程已保留本次选择的游戏（AppID）'].filter(Boolean).join(' · ');
    if (restore?.status !== 'failed' || !restore.unrestoredFields?.length) return reason;
    return [reason, '请检查工程配置，以下字段未还原：' + restore.unrestoredFields.join('、')].filter(Boolean).join(' · ');
}

export function applyReport(task, plan, report) {
    const aliases = templates.caseTemplate({ ...report.identity, adapter: 'creator' + report.identity?.creatorVersion?.[0] });
    const rows = report.execution?.cases || [];
    for (const item of task.items) {
        const row = rows.find(candidate => candidate.platform.platformId === item.target);
        if (!row) {
            item.status = report.buildSubmitted === null ? 'unknown' : report.status === 'stopped' ? 'skipped' : 'blocked';
            item.reason = report.error || report.execution?.reason || '未取得平台执行结果';
            continue;
        }
        item.status = row.outcome === 'not-run' ? 'skipped' : row.outcome;
        const reason = caseResultReason(row);
        if (reason) item.reason = reason;
        item.nativeTasks = [row.task, ...(row.linkedTasks || [])].filter(Boolean)
            .map(({ id, state, progress }) => ({ id, state, ...(Number.isFinite(progress) && { progress }) }));
        if (row.linkedTasks?.some(linked => linked.state === 'failed')) {
            item.status = 'failed';
            item.reason ||= '联动任务失败';
        }
        const { definition, selection } = plan.members.find(m => m.member.instanceId === item.instanceId);
        applyFieldChecks(item, row, { definition, selection }, aliases);
        applyAgcMaterialCheck(item, row);
        if (row.artifactCheck) {
            const check = row.artifactCheck;
            item.checks.push({ id: check.file ? 'artifact.entry' : 'artifact.index-html', title: check.title || 'Web 入口 index.html', status: check.status,
                expected: '非空普通文件', actual: check.size === undefined ? check.reason : check.size + ' 字节' });
        }
        item.evidence.push({ title: 'Builder 执行记录', path: 'builder-result.json' });
    }
    task.counts.completed = rows.filter(row => row.outcome !== 'not-run').length;
    const hold = dispatch.executionHold(report);
    const unknown = Boolean(hold) || task.items.some(item => item.status === 'unknown');
    task.lifecycle = unknown ? 'unknown' : 'finished';
    const stopped = report.status === 'stopped' || report.execution?.reason === 'RUN_STOP_REQUESTED';
    if (unknown) task.outcome = 'unknown';
    else if (task.items.some(item => item.status === 'failed')) task.outcome = 'failed';
    else if (stopped) task.outcome = 'stopped';
    else if (report.status === 'passed' && task.items.every(item => item.status === 'passed')) task.outcome = 'passed';
    else task.outcome = 'blocked';
    task.phase = { id: task.outcome, label: unknown ? '现场待确认' : stopped ? '已停止后续派发' : '执行结束' };
    for (const message of [report.error, report.tasks?.error, report.execution?.reason]) if (message) task.errors.push(message);
    if (hold && !task.errors.includes(hold)) task.errors.push(hold);
    return hold;
}

function archivePath(directory, id, file) {
    if (!/^[a-f\d-]{36}$/.test(id)) throw new Error('无效的 Creator 任务编号');
    return join(directory, id, file);
}

export async function archivedTask(directory, id) {
    async function readRecordTask() {
        const record = JSON.parse(await readFile(archivePath(directory, id, 'record.json'), 'utf8'));
        return record.task;
    }
    let task;
    try { task = JSON.parse(await readFile(archivePath(directory, id, 'task.json'), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; return readRecordTask(); }
    if (['preparing', 'running', 'stopping'].includes(task.lifecycle)) {
        // A prior writer may have published a record despite losing its last checkpoint.
        try { return await readRecordTask(); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        task.lifecycle = 'unknown';
        task.outcome = 'unknown';
        task.phase = { id: 'unknown', label: '执行器已断开，现场待确认' };
    }
    return task;
}

export async function archivedDetail(directory, id) {
    try {
        const record = JSON.parse(await readFile(archivePath(directory, id, 'record.json'), 'utf8'));
        const { task, request, preview } = record;
        if (task.id !== id || task.pluginId !== pluginId || record.plugin.id !== pluginId ||
            task.requestId !== request.requestId || preview.requestId !== request.requestId ||
            task.chainId !== request.chainId || preview.chainId !== task.chainId) throw new Error('归档与原任务不匹配');
        const final = record.reportState === 'final' && ['finished', 'unknown'].includes(task.lifecycle);
        return { task, record, logs: record.logs, reportState: final ? 'final' : 'unknown',
            archive: { status: final ? 'saved' : 'unknown' } };
    } catch (error) { if (!['ENOENT', 'EISDIR'].includes(error.code)) throw error; }
    const task = await archivedTask(directory, id);
    try {
        const failure = JSON.parse(await readFile(archivePath(directory, id, 'archive-failure.json'), 'utf8'));
        if (failure.taskId === id && failure.requestId === task.requestId && failure.reason &&
            ['finished', 'unknown'].includes(task.lifecycle))
            return { task, logs: task.errors.join('\n'), reportState: 'final', archive: { status: 'failed', reason: failure.reason } };
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    return { task, logs: taskLogs(task), reportState: 'unknown', archive: { status: 'unknown' } };
}

export function taskLogs(task, events = []) {
    const lines = [task.phase.label, ...events];
    for (const item of task.actualTarget?.versionItems || []) {
        lines.push([item.versionItemId, item.actualVersion || item.requestedVersion, item.state,
            item.outcome, item.cleanupState, item.reason].filter(Boolean).join(' · '));
    }
    for (const row of task.groups || task.items) {
        const ids = (row.nativeTasks || []).map(native => native.id + ' ' + native.state);
        lines.push([row.targetItemId, row.platformId || row.target, row.groupId || row.id, row.status, ...ids,
            row.reason].filter(Boolean).join(' · '));
    }
    return [...lines, ...task.errors].join('\n');
}

export async function publishReport(state, plan, version, cases, artifacts) {
    const { task, directory } = state;
    const record = { kind: 'qa-automation-record', schemaVersion: 1, plugin: { id: pluginId, name: 'Creator 构建测试', version },
        request: plan.request, preview: plan.preview, task, cases, artifacts, reportState: 'final', logs: taskLogs(task, state.events) };
    state.reportState = 'final';
    state.record = record;
    state.archive = { status: 'writing' };
    // The immutable record is the final publication, not a signal that more
    // files still need to be created. A checkpoint alone never proves finality.
    try { await writeJson(directory, 'task.json', task); }
    catch (error) {
        task.errors.push('终态进度写入失败：' + error.message);
        record.logs = taskLogs(task, state.events);
    }
    try {
        await writeJson(directory, 'record.json', record, { immutable: true });
        state.archive = { status: 'saved' };
    } catch (error) {
        const reason = (plan.queue ? '队列归档写入失败：' : '归档写入失败：') + error.message;
        task.errors.push(reason);
        record.logs = taskLogs(task, state.events);
        try { await writeJson(directory, 'archive-failure.json', { taskId: task.id, requestId: task.requestId, reason }); }
        catch (failure) { task.errors.push('归档失败原因未能保存：' + failure.message); }
        try { await writeJson(directory, 'task.json', task); }
        finally { state.archive = { status: 'failed', reason }; }
    }
}
