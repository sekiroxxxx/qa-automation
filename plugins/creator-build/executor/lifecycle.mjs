import { randomUUID, createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { canonicalAppPath, normalizePathKey, pathsSeparate } from '../shared/platform-paths.mjs';
import { ProjectOwnership } from './project-ownership.mjs';
import { loginInstructions } from '../connectors/launcher/observed-controls.mjs';

const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
const realpathNative = realpathSync.native ?? realpathSync;
const retryCodes = new Set(['EPERM', 'EBUSY', 'EACCES']);

function retrySync(action, maxAttempts = 6) {
    for (let attempt = 0; ; attempt++) {
        try { return action(); }
        catch (error) {
            if (process.platform !== 'win32' || !retryCodes.has(error?.code) || attempt >= maxAttempts - 1) throw error;
            Atomics.wait(sleepBuffer, 0, 0, 20 * (attempt + 1));
        }
    }
}

function readJsonSync(file) {
    return JSON.parse(retrySync(() => readFileSync(file, 'utf8')).replace(/^\uFEFF/, ''));
}

const probes = new WeakMap();
export function observeStage(session, stage, write) { probes.get(session)?.(stage, write); }
// Normalization also covers the missing last component of a template destination.
export function pathKey(path) {
    if (!path) return;
    let normalized;
    try { normalized = realpathNative(path); }
    catch (error) {
        if (error.code !== 'ENOENT') return;
        try { normalized = join(realpathNative(dirname(path)), basename(path)); }
        catch { return; }
    }
    return normalizePathKey(normalized);
}
export function separate(a, b) {
    if (!a || !b || !isAbsolute(a) || !isAbsolute(b)) return false;
    const x = pathKey(a), y = pathKey(b);
    return Boolean(x && y && pathsSeparate(x, y));
}
// A completed manual re-read can establish a new baseline for this live
// handle. Reconnecting, previewing or starting another group cannot.
const observedEdits = new WeakMap();
export function confirmPreparation(session, preparation) {
    if (Number.isSafeInteger(preparation.builderEdits)) observedEdits.set(session, preparation.builderEdits);
}
export function unchangedInput(session, evidence, preparation) {
    return evidence?.automationOwned === true && evidence.loginPending === false &&
        evidence.humanEditing === true && evidence.reasons?.length === 1 && evidence.reasons[0] === 'input-observed' &&
        Number.isSafeInteger(evidence.builderEdits) && evidence.builderEdits >= 0 &&
        evidence.builderEdits === (preparation?.builderEdits ?? observedEdits.get(session) ?? 0);
}
export async function assertInteractive(session, signal, preparation) {
    if (!session.inspectWindow) return; // legacy connectors
    let window;
    try { window = await session.inspectWindow({ signal }); }
    catch (error) { if (error?.outcome === 'stopped') throw error; }
    if (window?.automationOwned === true && window.loginPending === false && Array.isArray(window.reasons)) {
        if (preparation && Number.isSafeInteger(window.builderEdits)) preparation.builderEdits ??= window.builderEdits;
        if (unchangedInput(session, window, preparation)) return;
        if (window.humanEditing === false && !window.reasons.length) return;
    }
    const reason = window?.loginPending ? loginInstructions :
        window?.reasons?.includes('modal-visible') ? '请先在原窗口处理对话框' :
        window?.reasons?.includes('modified') ? '存在未保存修改' :
        window?.reasons?.includes('input-observed') && Number.isSafeInteger(window.builderEdits)
            ? (preparation ? '本次取例期间检测到 Builder 输入' : 'Builder 输入已变化') + '，请结束编辑后重新获取用例'
            : '请检查编辑器和 Builder';
    throw Object.assign(new Error('无法确认原窗口可安全操作，' + reason), { outcome: 'blocked', preserve: true });
}

const key = value => createHash('sha256').update(value).digest('hex');

// Persist only unresolved external effects. Progress, navigation and connection
// failures belong to the live handle. Project creation has its own journal.
function durable(fact) {
    const stage = fact.audit?.stage ?? fact.stage;
    if (fact.audit?.configurationPending || fact.dispatch === 'open-issued') return true;
    if (stage === 'observation') return fact.audit?.buildSubmitted !== false || fact.audit?.tasks?.unchanged === false;
    if (stage === 'submission') return fact.audit?.buildSubmitted !== false;
    return ['dashboard', 'register', 'configuration', 'android-tools', 'submission-intent',
        'builder-opening', 'close', 'handoff', 'starting', 'unknown'].includes(stage);
}

export function localConfiguration(audit) {
    return audit?.stage === 'configuration' && audit.projectOnly === true && audit.buildSubmitted === false;
}

// A panel request or quit can affect its own editor, not another
// installation and project. Never narrow a submission or configuration.
export function windowEffect(row) {
    if (row.scope === 'editor') return true;
    const { audit, source } = row;
    if (audit?.configurationPending || audit?.buildSubmitted === true || source?.dispatch === 'submitted') return false;
    const stage = audit?.stage ?? source?.stage;
    return (stage === 'builder-opening' || stage === 'close') &&
        (audit?.buildSubmitted === false || (row.historical && source?.pid && source?.startedAt));
}

function interruptedProject(row) {
    if (row.source?.launchMode === 'direct' && row.source.stage === 'starting' && !row.audit) return true;
    return row.audit?.missingReport || (row.historical && row.operation?.projectClaims &&
        row.source?.stage === 'submission' && !row.audit);
}

// A snapshot describes facts, never a transferable handle or a close permission.
function describe(row) {
    const { id, session, reason, audit, detail, source, historical, operation } = row;
    const stage = audit?.configurationPending ? 'configuration' : audit?.stage ?? source?.stage ?? operation?.stage ?? 'unknown';
    const local = windowEffect(row) || localConfiguration(audit) || interruptedProject(row);
    return { ...source, operationId: id, stage, reason, detail, historical,
        requestId: source?.requestId ?? operation?.requestId, probe: audit?.probe,
        version: session?.version ?? audit?.identity?.creatorVersion ?? source?.version,
        projectPath: session?.project ?? audit?.identity?.projectPath ?? source?.projectPath,
        pid: audit?.identity?.pid ?? session?.status().pid ?? source?.pid,
        dispatch: source?.dispatch ?? (stage === 'builder-opening' ? 'open-issued'
            : audit?.buildSubmitted === false ? 'not-submitted' : audit?.buildSubmitted === true ? 'submitted' : 'unknown'),
        scope: local ? 'project' : 'shared',
        recovery: stage === 'project-create' ? '按原建项请求核对 Dashboard 回执及目录，切勿重复建项'
            : stage === 'configuration' ? (audit?.pendingWrite?.kind === 'agc'
                ? '请核对原工程的 AGC 配置和保存文件，切勿重复导入' : '请核对原工程配置，切勿重复写入')
            : historical ? '仅核对原记录。请确认原进程已退出，并核对原请求、工程目录及原生任务'
            : stage === 'builder-opening' ? '核对原 Builder 是否已打开，勿重复开窗'
            : stage === 'close' ? '原窗口退出尚未确认，请核对原进程'
            : stage === 'submission' ? '按原请求核对原生任务和联动任务，切勿重复提交'
            : local ? '请检查原窗口，恢复原页面或保存并关闭后重新核验' : '核对原请求、窗口和任务状态',
        actions: historical || audit?.missingReport || ['dashboard','register','project-create'].includes(audit?.stage) || audit && session ? ['recheck'] : [] };
}

export class Lifecycle {
    holds = new Map();
    epochs = new Map();
    sources = new WeakMap();
    #attempted = new Set();
    #recorded = new WeakSet();
    #submitting = new WeakSet();
    constructor(dataDirectory) {
        this.directory = dataDirectory && join(dataDirectory, 'creator-lifecycle');
        this.projects = new ProjectOwnership(this.directory, pathKey);
        if (!dataDirectory) return;
        mkdirSync(this.directory, { recursive: true, mode: 0o700 });
        for (const name of readdirSync(this.directory).filter(name => name.endsWith('.json'))) {
            let operation;
            try {
                operation = readJsonSync(join(this.directory, name));
                if (name !== key(operation.operationId) + '.json' ||
                    !['settled','running','unknown'].includes(operation.status)) throw new Error('记录身份不符');
            } catch {
                this.hold('现场凭据损坏，请人工核对 ' + name);
                continue;
            }
            // The process may have exited between saving a settlement and
            // removing its pointer. Only the original receipt can release it.
            const pending = operation.status === 'settled' ? [] : this.unresolved(operation);
            this.projects.clear(operation, pending);
            for (const fact of pending) {
                const { requestId, targetItemId, taskId, creatorPath, projectPath, dashboardPath, version,
                    pid, stage, dispatch, directoryIdentity, startedAt, launchId, launchMode } = fact;
                const id = fact.operationId;
                const source = { requestId, targetItemId, taskId, creatorPath, projectPath, dashboardPath, version,
                    pid, stage, dispatch, directoryIdentity, startedAt, launchId, launchMode };
                this.holds.set(id, { id, reason: fact.reason || '历史操作未完成，请核对 ' + operation.operationId,
                    historical: true, source, operation, audit: fact.audit ?? (stage === 'configuration' ? {
                        stage, configurationPending: true, buildSubmitted: false, pendingWrite: fact.pendingWrite,
                        identity: { creatorVersion: version, projectPath },
                    } : undefined), submissionPath: fact.submissionPath ?? operation.submissionPath });
            }
        }
    }
    // One immutable acknowledgement per fact. Two readers resolving different
    // entries can never overwrite each other or clear a newer operation.
    acknowledgement(operation, fact) {
        const digest = key(JSON.stringify([operation.operationId, operation.started, operation.controller, fact]));
        return join(this.directory, digest + '.resolved');
    }
    unresolved(operation) {
        const facts = operation.pending?.length ? operation.pending : [operation];
        return facts.filter(fact => {
            if (!durable(fact)) return false;
            try { return readFileSync(this.acknowledgement(operation, fact), 'utf8') !== fact.operationId; }
            catch (error) { if (error.code !== 'ENOENT') throw error; return true; }
        });
    }
    read(id) {
        if (!this.directory) return;
        try {
            const record = readJsonSync(join(this.directory, key(id) + '.json'));
            if (record.operationId !== id) throw new Error('操作凭据身份不匹配');
            if (record.status === 'settled') return record;
            const pending = this.unresolved(record);
            return { ...record, pending, status: pending.length ? record.status : 'settled' };
        }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    write(row, first = false) {
        if (!this.directory) return;
        const file = join(this.directory, key(row.operationId) + '.json');
        const path = first ? file : file + '.' + randomUUID() + '.tmp';
        writeFileSync(path, JSON.stringify(row), { flag: 'wx', mode: 0o600, flush: true });
        if (!first) {
            try { retrySync(() => renameSync(path, file)); }
            catch (error) {
                try { rmSync(path, { force: true }); } catch {}
                throw error;
            }
        }
    }
    facts(operation) {
        return [...this.holds.values()].filter(row => row.operation === operation)
            .map(row => ({ ...describe(row), audit: row.audit, submissionPath: row.submissionPath })).filter(durable);
    }
    checkpoint(operation) {
        // An independent later target must not replace an earlier unresolved
        // effect in the same task, even if the host exits before finish().
        this.projects.record(operation);
        const prior = this.facts(operation);
        this.write(prior.length ? { ...operation, pending: [...prior, operation] } : operation,
            !this.#recorded.has(operation));
        this.#recorded.add(operation);
        this.projects.pin(operation);
    }
    enterProject(path) { return this.projects.enter(this.current, path); }
    async leaveProject() {
        if (!this.current) return;
        this.preserveSubmission(this.current);
        this.projects.clear(this.current, this.facts(this.current));
        await this.projects.leave(this.current);
    }
    // Serial owner spans all windows in a task. Native build receipts and
    // project-creation records remain the authoritative per-effect records.
    async run(operationId, action, source = {}) {
        if (this.current) throw new Error('上一项现场操作尚未结束');
        const operation = { operationId, controller: process.pid, stage: 'preparing', ...source, status: 'running', started: Date.now() };
        if (this.#attempted.has(operationId) || this.read(operationId))
            throw new Error('该请求已登记，请按原号核对');
        this.#attempted.add(operationId);
        this.current = operation;
        try {
            if (source.kind === 'cleanup') {
                await this.enterProject(source.projectPath);
                this.checkpoint(operation);
            }
            const result = await action();
            if (source.kind === 'session' && result) operation.receipt = { status: result.status, reason: result.reason };
            return result;
        } catch (error) {
            if (source.kind === 'cleanup' && error.closeIssued !== false) this.hold(error.message, undefined, undefined, source);
            throw error;
        } finally {
            try { this.finish(operation); }
            finally {
                await this.projects.leave(operation);
                this.current = undefined;
            }
        }
    }
    // A thrown caller or an ordinary disconnect is not a negative receipt.
    // Usually release() already supplied the richer live recheck evidence.
    preserveSubmission(operation) {
        if (!this.#submitting.delete(operation)) return;
        if (this.facts(operation).some(row => row.submissionPath === operation.submissionPath &&
            row.stage === 'submission')) return;
        const { requestId, taskId, targetItemId, version, projectPath, pid, startedAt, directoryIdentity, dispatch } = operation;
        this.hold('原生提交结果待核对，请按原请求核实，切勿重发', { stage: 'submission', missingReport: true }, undefined,
            { stage: 'submission', requestId, taskId, targetItemId, version, projectPath, pid, startedAt, directoryIdentity, dispatch }, operation);
    }
    finish(operation) {
        this.preserveSubmission(operation);
        const pending = this.facts(operation);
        if (!pending.length && !this.#recorded.has(operation) && !operation.receipt) return;
        try {
            this.projects.clear(operation, pending);
            // Never accumulate completed per-read snapshots. Only remove a
            // checkpoint claimed by this run. Business receipts stay intact.
            if (!pending.length && !operation.receipt) {
                if (this.directory) retrySync(() => unlinkSync(join(this.directory, key(operation.operationId) + '.json')));
                this.#recorded.delete(operation);
                return;
            }
            const record = pending.length ? { ...operation, status: 'unknown', pending } :
                { operationId: operation.operationId, status: 'settled', receipt: operation.receipt };
            this.write(record, !this.#recorded.has(operation));
            this.#recorded.add(operation);
        }
        catch (error) {
            this.hold('无法登记现场结果，请核对原请求 ' + operation.operationId);
            throw error;
        }
    }
    stage(stage, source) {
        if (!this.current) return;
        if (stage === 'submission-verified') {
            this.#submitting.delete(this.current);
            return;
        }
        if (stage === 'observation') this.#submitting.delete(this.current);
        if (stage === 'connection' || stage === 'starting' && !source?.pid) {
            for (const field of ['dispatch','submissionPath','pid','startedAt','directoryIdentity','launchId','pendingWrite']) delete this.current[field];
        }
        if (stage === 'builder-opening') this.current.dispatch = 'open-issued';
        if (['CREATOR_PROJECT_NOT_READY', 'BUILDER_EXTENSION_NOT_READY'].includes(stage)) this.current.dispatch = 'not-opened';
        if (['observation','configuration','configuration-check'].includes(stage)) this.current.dispatch = 'not-submitted';
        Object.assign(this.current, source, { stage });
        if (['starting', 'builder-opening', 'configuration', 'submission', 'close', 'handoff'].includes(stage)) {
            this.checkpoint(this.current);
            if (stage === 'submission') this.#submitting.add(this.current);
        } else if (this.#recorded.has(this.current) && ['connected','observation'].includes(stage)) {
            const pending = this.facts(this.current);
            this.write(pending.length ? { ...this.current, pending } : {
                operationId: this.current.operationId, status: 'settled', projectClaims: this.current.projectClaims });
            this.projects.clear(this.current, pending);
        }
    }
    action(input) {
        if (!this.current) return;
        const commands = this.current.commands ?? [];
        const command = { requestId: input.requestId, actionId: input.actionId, targetId: input.targetId };
        if (commands.some(row => row.requestId === command.requestId))
            throw new Error('该现场请求已登记，请按原号核对');
        this.stage(this.current.stage, { commands: [...commands, command] });
    }
    // An optional retirement has no caller waiting for its result. Keep the
    // close receipt separate from an unrelated preparation's operation.
    async retire(session) {
        const source = { ...this.sources.get(session), stage: 'close' };
        const operation = { ...source, operationId: randomUUID(), controller: process.pid,
            status: 'running', started: Date.now(), kind: 'cleanup' };
        await this.projects.enter(operation, session.project);
        try {
            this.checkpoint(operation);
            const result = await session.close({ requireSafe: true });
            if (result?.state !== 'closed') throw new Error('原 Creator 尚未确认退出');
            return result;
        } catch (error) {
            if (error.closeIssued !== false)
                this.hold(error.message, { stage: 'close', buildSubmitted: false }, session, source, operation);
            throw error;
        } finally {
            try { this.finish(operation); }
            finally { await this.projects.leave(operation); }
        }
    }
    async disposition(session, stage, action) {
        const facts = this.sources.get(session) ?? {};
        const { requestId, taskId, ...target } = facts;
        if (this.current) {
            await this.enterProject(session.project);
            this.stage(stage, target);
            return action();
        }
        return this.run(randomUUID(), action, { kind: 'cleanup', requestId, taskId, ...target, stage });
    }
    track(session, source) {
        const status = session.status();
        source = { ...source, pid: status.pid, startedAt: session.startedAt, directoryIdentity: session.directoryIdentity };
        this.stage('connected', source);
        this.sources.set(session, source);
        probes.set(session, (stage, write) => this.stage(stage, { ...source, pendingWrite: write }));
    }
    touch(project, dashboard) {
        const resource = project ? 'project:' + pathKey(project) : dashboard ? 'dashboard:' + pathKey(dashboard) : '*';
        this.epochs.set(resource, (this.epochs.get(resource) || 0) + 1);
    }
    stamp(targets) {
        const resources = new Set(['*']);
        for (const target of targets) {
            resources.add('project:' + pathKey(target.projectPath));
            if (target.launchMode === 'dashboard') resources.add('dashboard:' + pathKey(target.dashboardPath));
        }
        return JSON.stringify([...resources].map(id => [id, this.epochs.get(id) || 0]));
    }
    hold(reason, audit, session, source = this.sources.get(session), operation = this.current) {
        if (this.current?.dispatch && audit?.stage === 'submission')
            source = { ...source, dispatch: this.current.dispatch };
        if (!source && this.current) {
            const { version, projectPath, targetItemId, creatorPath, taskId, pid, dashboardPath, stage } = this.current;
            source = { version, projectPath, targetItemId, creatorPath, taskId, pid, dashboardPath, stage };
        }
        const id = randomUUID();
        const row = { id, reason, audit, session, source, operation, submissionPath: operation?.submissionPath };
        this.holds.set(id, row);
        this.touch(session?.project ?? source?.projectPath, source?.dashboardPath);
        return row;
    }
    resolve(row) {
        if (this.holds.get(row.id) !== row) return;
        if (row.historical) {
            const operation = row.operation;
            const fact = operation.pending?.find(item => item.operationId === row.id) ?? operation;
            const file = this.acknowledgement(operation, fact);
            const tmp = file + '.' + randomUUID() + '.tmp';
            writeFileSync(tmp, row.id, { flag: 'wx', mode: 0o600, flush: true });
            try { retrySync(() => renameSync(tmp, file)); }
            catch (error) {
                try { rmSync(tmp, { force: true }); } catch {}
                throw error;
            }
            // Re-read after acknowledging this exact fact. A stale reader
            // must not release a later checkpoint of the same operation.
            const current = this.read(operation.operationId);
            if (current?.controller === operation.controller && current.started === operation.started)
                this.projects.clear(operation, current.pending ?? []);
        } else if (row.audit?.stage === 'submission' && row.operation?.submissionPath === row.submissionPath) {
            this.#submitting.delete(row.operation);
        }
        this.holds.delete(row.id);
        this.touch(row.session?.project ?? row.source?.projectPath, row.source?.dashboardPath);
        if (row.operation && row.operation !== this.current && !row.historical) this.finish(row.operation);
    }
    conflicts(row, targets, operation) {
        // The extra interrupted-request guard covers only its own project.
        // Existing shared configuration and live queue holds keep their scope.
        if (interruptedProject(row)) {
            if (operation === 'query') return false;
            return !targets.length || targets.some(target => !separate(target.projectPath, row.source.projectPath));
        }
        if (['dashboard','register','project-create'].includes(row.audit?.stage) && targets.length && operation !== 'create' &&
            targets.every(target => target.launchMode === 'direct' && separate(target.projectPath, row.source?.projectPath)))
            return false;
        if (row.audit?.stage === 'register' && targets.length && targets.every(target => target.launchMode === 'direct')) return false;
        if (localConfiguration(row.audit))
            return !targets.length || targets.some(target => !separate(target.projectPath, row.session?.project ?? row.source?.projectPath));
        if (!windowEffect(row)) return true;
        if (!targets.length) return true;
        return targets.some(target => {
            if (!separate(target.projectPath, row.session?.project ?? row.source?.projectPath)) return true;
            if (operation === 'create' || (row.audit?.stage ?? row.source?.stage) === 'close') return false;
            const installation = pathKey(canonicalAppPath(target.creatorPath)), original = pathKey(canonicalAppPath(row.source?.creatorPath));
            return !installation || !original || installation === original;
        });
    }
    blocker(targets = [], operation = 'execute') {
        const conflicts = [...this.holds.values()].filter(row => this.conflicts(row, targets, operation));
        return conflicts.find(row => !windowEffect(row) && !localConfiguration(row.audit)) ?? conflicts[0];
    }
    snapshot() {
        const rows = [...this.holds.values()].map(describe);
        if (this.current) {
            const { operationId, controlId, kind, stage, requestId, taskId, targetItemId, version, projectPath, pid,
                started, dispatch } = this.current;
            rows.unshift({ operationId: controlId ?? operationId, kind, stage, requestId, taskId, targetItemId,
                version, projectPath, pid, dispatch, elapsedMs: Date.now() - started, status: 'running',
                actions: kind === 'prepare' ? ['stop'] : [] });
        }
        return rows;
    }
}
