import { sameInstallation, samePath } from '../connectors/launcher/host.mjs';
import { readdirSync, readFileSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { writeJson } from '../shared/json.mjs';
import { assertProjectCreationAllowed, projectIdentity } from '../connectors/launcher/project.mjs';

const templateTitles = { 'hello-world': 'Hello World', gi: 'GI' };
const validId = value => typeof value === 'string' && /^[a-z\d][\w.-]{0,199}$/i.test(value);
const absolute = value => typeof value === 'string' && isAbsolute(value);

function installation(input) {
    const { dashboardPath, creatorPath, version } = input || {};
    if (!absolute(dashboardPath) || !absolute(creatorPath) || typeof version !== 'string' ||
        !/^[23]\.\d+\.\d+(?:[-+].*)?$/.test(version))
        throw new Error('请选择 Dashboard 和具体的 Creator 安装版本');
    return { dashboardPath, creatorPath, version };
}

function result(record) {
    const { request, expectedProjectPath, status, reason, reasonCode, receipt } = record;
    const message = reason || { creating: '正在创建工程', created: '工程已创建并核对版本登记' }[status];
    return { message, items: [{ title: request.projectName || '创建工程', values: {
        requestId: request.requestId, ...(request.targetItemId && { targetItemId: request.targetItemId }),
        status, ...(expectedProjectPath && { expectedProjectPath }),
        ...(receipt && { creationReceiptId: request.requestId, projectPath: receipt.projectPath, version: receipt.version }),
        ...(reason && { reason }), ...(reasonCode && { reasonCode }),
    } }] };
}

export function projectCreationActions({ dataDirectory, sessions, exclusive }) {
    const active = new Map();
    const projects = sessions.lifecycle?.projects;
    // Creation already has its own immutable request and Dashboard proof.
    const creation = record => ({ operationId: 'create-' + record.request.requestId,
        requestId: record.request.requestId, projectPath: record.canonical.projectPath, projectClaims: record.projectClaims });
    const directory = () => join(dataDirectory, 'project-creations');
    const filename = id => id + '.json';
    async function read(requestId) {
        if (!validId(requestId)) throw new Error('建项请求号无效');
        const record = await readFile(join(directory(), filename(requestId)), 'utf8').then(JSON.parse, error => {
            if (error.code !== 'ENOENT') throw error;
            return null;
        });
        if (record && record.request?.requestId !== requestId) throw new Error('建项记录与请求号不一致');
        return record;
    }
    function observed(record) {
        if (record.status === 'creating' && !active.has(record.request.requestId))
            return result({ ...record, status: 'unknown', reason: '建项未收到确认，请核对原目标路径和 Dashboard 登记' });
        return result(record);
    }
    function replay(record, request) {
        if (isDeepStrictEqual(record.request, request)) return observed(record);
        return result({ request: record.request, expectedProjectPath: record.expectedProjectPath,
            status: 'blocked', reasonCode: 'request_conflict', reason: '同一建项请求号的参数已变更，原记录保留' });
    }
    function protect(record, reason) {
        const { requestId, version, targetItemId, dashboardPath } = record.request;
        if (!sessions.lifecycle) { sessions.uncertain = reason; return; }
        if ([...sessions.lifecycle.holds.values()].some(row => row.audit?.stage === 'project-create' &&
            row.audit.requestId === requestId)) return;
        sessions.lifecycle.hold(reason, { stage: 'project-create', requestId }, undefined,
            { requestId, version, targetItemId, dashboardPath, projectPath: record.canonical?.projectPath ?? record.expectedProjectPath });
    }
    if (dataDirectory && sessions.lifecycle) {
        let names;
        try { names = readdirSync(directory()); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        for (const name of names ?? []) {
            if (!name.endsWith('.json')) continue;
            try {
                const record = JSON.parse(readFileSync(join(directory(), name), 'utf8'));
                if (!validId(record.request.requestId) || filename(record.request.requestId) !== name) throw new Error();
                if (['creating','unknown'].includes(record.status))
                    protect(record, '历史建项待核对，请核对原目标路径和 Dashboard 登记');
                else if (record.projectClaims && ['created','stopped','blocked'].includes(record.status))
                    projects?.clear(creation(record), []);
            } catch { sessions.lifecycle.hold('建项凭据无法读取，请核对 ' + name); }
        }
    }
    const service = {
        async reconcile(id) {
            const record = await read(id);
            if (!record || active.has(id) || !['creating','unknown'].includes(record.status) || !record.canonical)
                return record;
            const { canonical, request } = record;
            const proof = await sessions.dashboardProof(canonical.dashboardPath, id);
            if (proof?.stage !== 'project-create' || proof.id !== id ||
                !samePath(proof.target.project, canonical.projectPath) || !sameInstallation(proof.target.appPath, canonical.creatorPath) ||
                proof.target.version !== request.version || proof.target.template !== request.template) return record;
            const result = proof.receipt;
            if (result?.created === true && samePath(result.project, canonical.projectPath) &&
                result.directoryIdentity === await projectIdentity(canonical.projectPath)) {
                record.status = 'created';
                record.receipt = { ...canonical, version: request.version, template: request.template,
                    templateId: result.template, directoryIdentity: result.directoryIdentity, firstOpen: true };
                delete record.reason;
                delete record.reasonCode;
            } else if (result?.created === false || result?.stopped === true) {
                record.status = result.stopped ? 'stopped' : 'blocked';
                record.reason = result.reason || '已确认未建项';
            } else return record;
            await writeJson(directory(), filename(id), record);
            projects?.clear(creation(record), []);
            return record;
        },
        async listTemplates(input) {
            const target = installation(input);
            return exclusive(async () => {
                const dashboard = await sessions.dashboardFor(await realpath(target.dashboardPath), 'query');
                const choices = await dashboard.listProjectTemplates(target);
                return { message: '已查询所选版本的工程模板', items: choices.map(choice => ({
                    title: templateTitles[choice.template],
                    values: { ...choice, creatorPath: target.creatorPath, version: target.version },
                })) };
            });
        },
        async create(input, { alreadyExclusive = false, signal } = {}) {
            const { requestId, targetItemId, dashboardPath, creatorPath, version, template, parentDirectory, projectName } = input || {};
            if (!validId(requestId) || targetItemId !== undefined && !validId(targetItemId))
                throw new Error('建项请求号或版本项编号无效');
            const request = { requestId, ...(targetItemId && { targetItemId }),
                dashboardPath, creatorPath, version, template, parentDirectory, projectName };
            const pending = active.get(requestId);
            if (pending) return replay(pending, request);
            const prior = await read(requestId);
            if (prior) return replay(prior, request);
            let target;
            try { target = installation(input); }
            catch (error) {
                return result({ request: { requestId, targetItemId }, status: 'blocked',
                    reasonCode: 'invalid_installation', reason: error.message });
            }
            if (typeof template !== 'string' || !Object.hasOwn(templateTitles, template) || !absolute(parentDirectory) ||
                typeof projectName !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(projectName))
                return result({ request: { requestId, targetItemId }, status: 'blocked',
                    reasonCode: 'invalid_destination', reason: '请选择模板和父目录，工程名仅支持字母、数字、下划线和连字符' });
            const inFlight = active.get(requestId);
            if (inFlight) return replay(inFlight, request);
            const expectedProjectPath = join(parentDirectory, projectName);
            let record = { request, expectedProjectPath, status: 'creating' };
            const run = async () => {
                assertProjectCreationAllowed(signal);
                // Persist the intent before the native call. A caller that loses
                // its reply can query this request without replaying creation.
                try {
                    await writeJson(directory(), filename(requestId), record, { immutable: true });
                } catch (error) {
                    if (error.code !== 'EEXIST') throw error;
                    active.delete(requestId);
                    return replay(await read(requestId), request);
                }
                let invoked = false, returned = false, claim;
                try {
                    assertProjectCreationAllowed(signal);
                    const canonicalPath = join(await realpath(parentDirectory), projectName);
                    const [selectedCreator, selectedDashboard] = await Promise.all([realpath(creatorPath), realpath(dashboardPath)]);
                    sessions.registry?.assertCreationAvailable?.(canonicalPath, requestId, targetItemId, alreadyExclusive);
                    record.canonical = { projectPath: canonicalPath, creatorPath: selectedCreator, dashboardPath: selectedDashboard };
                    await writeJson(directory(), filename(requestId), record);
                    const dashboard = await sessions.dashboardFor(selectedDashboard, 'create', canonicalPath, signal);
                    assertProjectCreationAllowed(signal);
                    sessions.registry?.assertCreationAvailable?.(canonicalPath, requestId, targetItemId, alreadyExclusive);
                    claim = creation(record);
                    await projects?.enter(claim, canonicalPath);
                    assertProjectCreationAllowed(signal);
                    projects?.record(claim);
                    if (claim.projectClaims) {
                        record.projectClaims = claim.projectClaims;
                        await writeJson(directory(), filename(requestId), record);
                        assertProjectCreationAllowed(signal);
                        projects.pin(claim);
                    }
                    invoked = true;
                    const receipt = await dashboard.createProjectFromTemplate({
                        ...target, ...record.canonical, requestId, template, ...(signal && { signal }),
                    });
                    returned = true;
                    const directoryIdentity = await projectIdentity(canonicalPath);
                    if (!samePath(receipt.projectPath, canonicalPath) || receipt.version !== version || receipt.template !== template ||
                        !sameInstallation(receipt.creatorPath, selectedCreator) || !sameInstallation(receipt.dashboardPath, selectedDashboard) ||
                        (receipt.directoryIdentity && receipt.directoryIdentity !== directoryIdentity))
                        throw new Error('Dashboard 的建项回执与请求不一致');
                    record = { ...record, status: 'created', receipt: { ...receipt, directoryIdentity, firstOpen: true } };
                } catch (error) {
                    const knownRejection = ['blocked', 'stopped'].includes(error.outcome) ||
                        ['template_unavailable', 'destination_exists'].includes(error.reasonCode);
                    const unknown = returned || error.outcome === 'unknown' || (invoked && !knownRejection);
                    record = { ...record, status: unknown ? 'unknown' : error.outcome === 'stopped' ? 'stopped' : 'blocked',
                        reason: error.message, reasonCode: error.reasonCode };
                }
                if (record.status === 'unknown') protect(record, '工程创建结果不明，请核对 ' + expectedProjectPath + ' 和 Dashboard 登记');
                try {
                    await writeJson(directory(), filename(requestId), record);
                    if (claim && record.status !== 'unknown') projects?.clear(claim, []);
                } catch (error) {
                    const reason = '建项结果未能保存，请核对原目标：' + error.message;
                    protect(record, '工程创建未能保存回执，请核对 ' + expectedProjectPath + ' 和 Dashboard 登记');
                    return result({ request, expectedProjectPath, status: 'unknown', reason });
                } finally {
                    if (claim) await projects?.leave(claim);
                }
                return result(record);
            };
            active.set(requestId, record);
            try { return await (alreadyExclusive ? run() : exclusive(run)); }
            finally { active.delete(requestId); }
        },
        async status({ requestId } = {}) {
            let record = await read(requestId);
            if (record && !active.has(requestId) && ['creating','unknown'].includes(record.status)) {
                const row = [...(sessions.lifecycle?.holds.values() ?? [])].find(item =>
                    item.audit?.stage === 'project-create' && item.audit.requestId === requestId);
                if (row) {
                    try { await exclusive(() => sessions.reconcile(row)); }
                    catch { /* a busy owner cannot be preempted by a status query */ }
                    record = await read(requestId);
                }
            }
            return record ? observed(record)
                : result({ request: { requestId }, status: 'unknown', reason: '未找到可核验的建项记录' });
        },
        async receipt(id, target) {
            const record = await read(id);
            const receipt = record?.status === 'created' && record.receipt;
            if (!receipt || !samePath(receipt.projectPath, target.projectPath) || !sameInstallation(receipt.creatorPath, target.creatorPath) ||
                !sameInstallation(receipt.dashboardPath, target.dashboardPath) || receipt.version !== target.version)
                throw new Error('建项回执与本轮 Dashboard、Creator 安装、版本或工程路径不一致');
            if (receipt.directoryIdentity && await projectIdentity(receipt.projectPath) !== receipt.directoryIdentity)
                throw new Error('原工程已被替换，不能继续使用旧建项回执');
            // Legacy records remain readable, but cannot waive a version
            // mismatch without proof of the original directory and request.
            return { ...receipt, firstOpen: Boolean(receipt.directoryIdentity && receipt.firstOpen === true &&
                record.request.version === receipt.version && record.request.template === receipt.template &&
                record.request.projectName === basename(receipt.projectPath)) };
        },
        async confirmFirstOpen(id, target, status) {
            const receipt = await service.receipt(id, target);
            if (status.state !== 'connected' || status.actualVersion !== target.version || !samePath(status.projectPath, target.projectPath))
                throw new Error('首次接入与原始建项回执不一致');
            if (!receipt.firstOpen) return;
            const record = await read(id);
            await writeJson(directory(), filename(id), { ...record, receipt: { ...receipt, firstOpen: false },
                firstVerifiedAt: new Date().toISOString() });
        },
        async createForConnection(target, taskId, onStatus, signal) {
            const targetItemId = target.versionItemId;
            const requestId = 'connect-' + createHash('sha256').update(JSON.stringify([taskId, targetItemId])).digest('hex');
            const progress = { taskId, versionItemId: targetItemId, creationRequestId: requestId,
                requestedVersion: target.version, projectPath: target.projectPath };
            onStatus?.({ ...progress, state: 'creating' });
            const reply = await service.create({ ...target, requestId, targetItemId,
                parentDirectory: dirname(target.projectPath), projectName: basename(target.projectPath) },
                { alreadyExclusive: true, signal });
            const created = reply.items[0].values;
            if (created.status !== 'created') throw Object.assign(new Error(created.reason), {
                outcome: ['stopped', 'blocked'].includes(created.status) ? created.status : 'unknown' });
            onStatus?.({ ...progress, state: 'preparing', creationReceiptId: created.creationReceiptId });
            if (signal?.aborted) throw Object.assign(new Error('已保存建项回执，未启动 Creator'), { outcome: 'stopped' });
            const { template, ...existing } = target;
            return { ...existing, projectPath: created.projectPath, creationReceiptId: created.creationReceiptId };
        },
    };
    if (dataDirectory) sessions.bindProjectCreation?.(service);
    return service;
}
