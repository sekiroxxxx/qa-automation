import { safeRemove, withWindowsRetry, writeJson } from '../shared/json.mjs';
import { samePath } from '../shared/platform-paths.mjs';
import { verifyLive } from '../executor/application/task-uses.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { collectEvidence } from './diagnostics.mjs';
import { constants, createWriteStream } from 'node:fs';
import { lstat, mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { applyAgcMaterialCheck, applyFieldChecks, applyVerification, caseResultReason } from './results.mjs';
import templates from '../executor/core/configuration/case-templates.js';
import paths from '../executor/core/evidence/build-output-path.js';
import dispatch from '../executor/core/execution/dispatch-order.js';

async function snapshotEntry(directory, project, row, relativePath, file) {
    const check = row.artifactCheck;
    if (!check.nativeTaskId || check.nativeTaskId !== row.task.id)
        throw new Error('入口文件核验不属于本组原生任务');
    const source = join(row.task.outputPath, file);
    paths.assertProjectOutput(project, dirname(source), { mustExist: true });
    if (!samePath(source, check.path)) throw new Error('入口文件与本组任务目录不匹配');
    const destination = join(directory, relativePath), temporary = destination + '.' + randomUUID() + '.tmp';
    await mkdir(dirname(destination), { recursive: true });
    const handle = await open(check.path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    const hash = createHash('sha256');
    let size = 0;
    try {
        const before = await handle.stat({ bigint: true });
        if (!before.isFile() || Number(before.size) !== check.size || !before.size) throw new Error('入口文件核对后已变化');
        const meter = new Transform({ transform(chunk, encoding, callback) {
            size += chunk.length; hash.update(chunk); callback(null, chunk);
        } });
        await pipeline(handle.createReadStream(), meter, createWriteStream(temporary, { flags: 'wx' }));
        const after = await lstat(check.path, { bigint: true });
        if (after.isSymbolicLink() || size !== check.size || after.ino !== before.ino || after.dev !== before.dev || after.mtimeNs !== before.mtimeNs)
            throw new Error('采集期间入口文件已变化');
        const sha256 = hash.digest('hex');
        if (check.sha256 !== undefined && check.sha256 !== sha256)
            throw new Error('入口文件内容与本组原生任务核验时的摘要不一致');
        await withWindowsRetry(() => rename(temporary, destination));
        return { path: relativePath, originalPath: check.path, size, sha256 };
    } finally {
        await handle.close().catch(() => {});
        await safeRemove(temporary).catch(() => {});
    }
}

function groupProgress(task, group, progress) {
    if (task.lifecycle !== 'stopping') {
        task.lifecycle = 'running';
        task.phase = { id: progress.state, label: group.title + (progress.state === 'configuring' ? ' · 应用配置' : ' · 跟踪原生任务') };
    }
    if (!progress.taskId) return;
    let native = group.nativeTasks.find(n => n.id === progress.taskId);
    if (!native) group.nativeTasks.push(native = { id: progress.taskId });
    native.state = progress.state;
    if (Number.isFinite(progress.fraction)) native.progress = progress.fraction;
}

function markRemaining(task, status, reason) {
    for (const row of [...task.groups, ...task.items]) {
        if (row.status === 'pending') Object.assign(row, { status, reason });
    }
}

function projectResult(group, { members, verification }, itemMap, row, report) {
    if (!row) {
        group.status = report.buildSubmitted !== false ? 'unknown' : report.status === 'stopped' ? 'skipped' : 'blocked';
        group.reason = report.error || report.execution?.reason || '未取得本组执行结果';
        for (const m of members) Object.assign(itemMap.get(m.member.instanceId), { status: group.status, reason: group.reason });
        return;
    }
    group.status = row.outcome === 'not-run' ? 'skipped' : row.outcome;
    applyAgcMaterialCheck(group, row);
    const reason = caseResultReason(row);
    if (reason) group.reason = reason;
    if (row.task) {
        group.nativeTasks = [row.task, ...(row.linkedTasks || [])].map(({ id, state, progress }) =>
            ({ id, state, ...(Number.isFinite(progress) && { progress }) }));
    }
    applyVerification(group, row, verification);
    if (row.linkedTasks?.some(t => t.state === 'failed')) { group.status = 'failed'; group.reason ||= '联动任务失败'; }
    const aliases = templates.caseTemplate({ ...report.identity, adapter: 'creator' + report.identity?.creatorVersion?.[0] });
    const explicitRemote = members.some(m => m.selection.steps.some(step => step.purpose === 'remote'));
    for (const member of members) {
        const item = itemMap.get(member.member.instanceId);
        item.status = member.selection.steps.length && row.task && ['success','failed'].includes(row.task.state) ? 'passed' : group.status;
        const ownsDerived = !explicitRemote && member.selection.steps.some(step => step.purpose === 'compression');
        applyFieldChecks(item, row, member, aliases, ownsDerived);
        if (item.status !== 'passed' && group.reason) item.reason = group.reason;
        if (group.status === 'passed' && item.status !== 'passed') group.status = item.status;
    }
}

export async function executeGroups(state, plan, session, artifacts, checkpoint) {
    const { task, directory, abort } = state;
    const itemMap = new Map(task.items.map(item => [item.instanceId, item]));
    let unsafe;
    for (const [index, unit] of plan.groups.entries()) {
        const group = task.groups[index];
        if (abort.signal.aborted) break;
        group.status = 'running';
        for (const m of unit.members) itemMap.get(m.member.instanceId).status = 'running';
        groupProgress(task, group, { state: 'configuring' }); checkpoint();
        const report = await unit.execute(session, { signal: abort.signal,
            ...state.submissions?.({ targetItemId: plan.targetItemId ?? plan.singleTargetItemId, groupId: group.groupId, checkpoint,
                items: task.items.filter(item => item.groupId === group.groupId),
                verify: () => verifyLive(session, plan.target) }),
            onProgress(progress) {
            groupProgress(task, group, progress); checkpoint();
        } });
        task.actualTarget = { ...task.actualTarget, ...report.identity };
        collectEvidence(state, report, { groupId: group.groupId, targetItemId: plan.targetItemId ?? plan.singleTargetItemId,
            members: unit.members });
        const rows = report.execution?.cases || [];
        const row = rows.length === 1 && rows[0].platform.platformId === unit.selection.platform.platformId ? rows[0] : undefined;
        projectResult(group, unit, itemMap, row, report);
        if (row?.preserveWindow) task.actualTarget.preserveWindow = true;
        unsafe = dispatch.executionHold(report);
        const readFailed = !unsafe && report.detachOnly;
        if (readFailed) {
            state.onReadFailure?.();
            task.errors.push(group.reason || report.error || '本组读取或交互受阻');
        }
        if (!row && report.buildSubmitted !== false) unsafe ||= '本组提交或归属状态不明';
        if (unsafe) state.onExecutionHold?.(report);
        const base = (plan.targetItemId ? 'targets/' + plan.targetItemId + '/' : '') + 'groups/' + group.groupId;
        const entry = { groupId: group.groupId, instanceIds: unit.members.map(m => m.member.instanceId), report };
        let archiveError;
        // Raw signing properties, game metadata and arbitrary platform files
        // stay in the project. The record retains their checked values and digest.
        if (row?.artifactCheck?.status === 'passed' && !row.artifactCheck.generic
            && !['proj/gradle.properties', 'manifest.json'].includes(row.artifactCheck.file)) {
            try {
                if (!/^[a-z0-9][\w.-]{0,199}$/i.test(row.task.id)) throw new Error('原生任务编号无效');
                const primary = group.checks.find(check => ['artifact.index-html', 'artifact.entry'].includes(check.id));
                if (primary && primary.status !== 'passed') throw new Error(primary.reason);
                const file = primary?.expected || 'index.html';
                const path = base + '/' + row.task.id + '/' + file;
                entry.entrySnapshot = await snapshotEntry(directory, plan.target.projectPath, row, path, file);
                group.evidence.push({ title: '本组入口文件快照', path });
                artifacts.push({ id: 'entry-' + group.groupId, title: group.title + ' · ' + file, kind: 'evidence', path });
            } catch (error) { archiveError = '入口文件快照失败：' + error.message; }
        }
        try {
            const path = base + '/builder-result.json';
            await writeJson(join(directory, base), 'builder-result.json', entry);
            group.evidence.push({ title: '本组 Builder 执行记录', path });
            artifacts.push({ id: 'builder-result-' + group.groupId, title: group.title + ' · 原始执行记录', kind: 'result', path });
        } catch (error) { archiveError = [archiveError, '本组执行记录写入失败：' + error.message].filter(Boolean).join('；'); }
        if (archiveError) {
            group.evidence.push({ title: '组合归档', error: archiveError });
            task.errors.push(archiveError);
            if (group.status === 'passed') group.status = 'failed';
            group.reason ||= archiveError;
        }
        if (group.status !== 'skipped') task.counts.completed += unit.members.length;
        if (unsafe) {
            if (archiveError || !dispatch.verifiedGroupWithClosedPanel(report, row)) {
                group.status = 'unknown';
                group.reason ||= unsafe;
            }
            task.errors.push(unsafe);
        }
        checkpoint();
        if (readFailed || unsafe || archiveError || row?.preserveWindow) {
            markRemaining(task, 'skipped', unsafe || archiveError || group.reason || '当前窗口已保留');
            break;
        }
    }
    markRemaining(task, 'skipped', '已停止后续派发');
    const states = task.groups.map(g => g.status);
    task.outcome = unsafe || states.includes('unknown') ? 'unknown' : states.includes('failed') ? 'failed'
        : abort.signal.aborted ? 'stopped' : states.every(s => s === 'passed') ? 'passed' : 'blocked';
    task.lifecycle = task.outcome === 'unknown' ? 'unknown' : 'finished';
    task.phase = { id: task.outcome, label: unsafe ? '现场待确认' : abort.signal.aborted ? '已停止后续派发' : '组合执行结束' };
    return unsafe;
}
