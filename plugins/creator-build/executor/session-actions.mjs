import { isDeepStrictEqual } from 'node:util';
import history from './core/evidence/history-checks.js';
import { confirmedExitText, windowReasonText } from '../connectors/launcher/window-observation.mjs';

const mutating = new Set(['retainSession', 'handoffSession', 'closeSession', 'reconnectSession', 'unbindSession']);
const instanceActions = ['reconnectSession', 'unbindSession', 'closeSession'];

// The operation log is scoped to the live executor. Looking up an old result
// must not perform the command again, even after the handle has been revoked.
export class SessionActions {
    #operations = new Map();
    #checking = new Set();

    constructor(sessions) {
        this.sessions = sessions;
    }

    #claim(requestId, input) {
        if (typeof requestId !== 'string' || !requestId.trim()) throw new Error('现场操作需要独立请求号');
        const prior = this.#operations.get(requestId);
        if (prior && !isDeepStrictEqual(prior.input, input)) throw new Error('操作号已用于其他引用或操作，与原现场请求冲突');
        if (prior) return prior;
        const entry = { input: structuredClone(input) };
        this.#operations.set(requestId, entry);
        return entry;
    }

    taskAction(taskId, request) {
        const { requestId, actionId, targetId } = request;
        const entry = this.#claim(requestId, { taskId, actionId, targetId });
        if (!entry.result) {
            try {
                this.sessions.lifecycle.action(request);
                entry.result = { requestId, ...this.sessions.registry.setRetention(taskId, request) };
            } catch (error) {
                entry.result = { requestId, taskId, targetItemId: targetId, status: 'blocked', reason: error.message };
            }
        }
        if (entry.result.status === 'blocked') throw new Error(entry.result.reason);
        return structuredClone(entry.result);
    }

    release(input) {
        const entry = this.#claim(input.requestId, { ...input, actionId: 'releaseSessionRef' });
        // A pinned reference may subsequently become releasable. This never
        // redirects the release to the draft's current target.
        if (entry.result?.status !== 'released') {
            try { entry.result = this.sessions.registry.releaseSessionRef(input); }
            catch (error) {
                // A mismatched reference was never admitted.
                if (!entry.result) this.#operations.delete(input.requestId);
                throw error;
            }
        }
        return structuredClone(entry.result);
    }

    async run(actionId, input) {
        if (actionId === 'resolvePreparation' || actionId === 'queryPreparation') return this.sessions.queryPreparation(input);
        if (actionId === 'releaseSessionRef') return this.release(input);
        if (actionId === 'queryOperation') {
            const entry = this.#operations.get(input.operationId);
            if (!entry) {
                const prior = this.sessions.lifecycle.read('session-' + input.operationId);
                return prior?.receipt ? { ...prior.receipt, requestId: input.operationId, actions: [], historical: true }
                    : { status: 'unknown', reason: '找不到原操作，请核对请求号' };
            }
            if (entry.input.actionId === 'releaseSessionRef' && entry.result?.status === 'blocked' &&
                this.sessions.registry.releaseCompleted(input.operationId)) {
                const { reason, ...result } = entry.result;
                entry.result = { ...result, status: 'released' };
            }
            return structuredClone(entry.result ?? { status: 'pending', requestId: input.operationId });
        }
        if (actionId === 'querySession') return this.#inspect(actionId, structuredClone(input));
        if (!mutating.has(actionId)) throw new Error('未知的 Creator 现场操作');
        if (!this.#operations.has(input.requestId)) {
            const ref = this.sessions.registry.liveReference(input);
            if (!ref) return { requestId: input.requestId, status: 'unknown', actions: [], reason: '当前执行器没有匹配的有效现场引用' };
            if (ref.managementOnly && !instanceActions.includes(actionId))
                return { requestId: input.requestId, status: 'blocked', actions: [], reason: '此引用仅用于管理 Creator 现场' };
        }
        const entry = this.#claim(input.requestId, { ...input, actionId });
        entry.done ??= this.sessions.lifecycle.run('session-' + input.requestId, () => this.#inspect(actionId, entry.input),
            { kind: 'session', requestId: input.requestId, actionId }).then(result => {
            entry.result = { ...result, requestId: entry.input.requestId };
            return entry.result;
        });
        return structuredClone(await entry.done);
    }

    async #inspect(actionId, input) {
        const sessions = this.sessions;
        const registry = sessions.registry;
        const query = actionId === 'querySession';
        const ref = registry.liveReference(input);
        let refusal;
        const unable = (reason, status = 'blocked') => {
            const result = { status, reason, actions: [], observedAt: new Date().toISOString() };
            if (actionId === 'closeSession') refusal = result;
            return result;
        };
        if (!ref) return unable('当前执行器没有匹配的有效现场引用', 'unknown');
        if (ref.managementOnly && actionId !== 'querySession' && !instanceActions.includes(actionId))
            return unable('此引用仅用于管理 Creator 现场');
        const session = sessions.handleFor(ref.sessionId);
        if (!session) return unable('原窗口已失效，不能使用历史记录控制新窗口', 'unknown');
        if (this.#checking.has(session)) return unable('原窗口正在核验');
        this.#checking.add(session);
        let dispatched = false;
        let temporaryConnection = false;
        const sessionRef = { sessionId: ref.sessionId, referenceId: ref.referenceId, observedAt: ref.observedAt };
        const facts = () => {
            const { actualVersion, projectPath, pid, processState, connectionGeneration, state } = session.status();
            return { ...sessionRef, observedAt: new Date().toISOString(), sessionRef, targetItemId: ref.targetItemId,
                ...(actualVersion !== undefined && { actualVersion }), projectPath, pid, processState, connectionGeneration,
                state: state === 'connected' ? 'connected' : 'disconnected' };
        };
        // Local unbinding remains possible even if a process cannot be read or
        // its identity has changed. No external action is authorized in this case.
        const cannotVerifyProcess = reason => registry.liveReference(ref)
            ? { ...sessionRef, sessionRef, targetItemId: ref.targetItemId, status: 'available', state: 'disconnected',
                control: 'executor', processState: 'unknown', actions: ['unbindSession'], reason, observedAt: new Date().toISOString() }
            : unable('核验期间窗口引用已变化', 'unknown');
        try {
            if (actionId === 'unbindSession') {
                if (registry.liveReference(ref)?.pinned) return unable('原取例引用正在确认');
                const observed = facts();
                if (registry.isInUse(session, undefined, ref.referenceId)) {
                    registry.revokeReference(ref);
                } else {
                    await registry.dispose(session, undefined, async () => {
                        const outcome = await session.unbind();
                        if (!['unbound', 'closed', 'handed-off'].includes(outcome?.state))
                            throw new Error('解绑未收到明确回执');
                        registry.revokeSession(session, ref.referenceId);
                        sessions.forgetHandle(session, true);
                        return outcome;
                    }, ref, { localOnly: true });
                }
                return { ...observed, status: 'unbound', state: 'unbound', control: 'none', actions: [] };
            }
            const state = session.status().state;
            if (state === 'handed-off' || state === 'unbound') {
                sessions.forgetHandle(session, true);
                return unable(state === 'handed-off' ? '原窗口已交给 QA，工具不再控制' : '原窗口已解除绑定', query ? state : 'blocked');
            }
            const process = state === 'closed' ? 'closed' : await session.checkProcess();
            if (process === 'closed') {
                sessions.forgetHandle(session);
                return { ...facts(), ...unable('原窗口已经退出', query ? 'closed' : 'blocked'), control: 'none' };
            }
            if (process !== 'running') return query ? cannotVerifyProcess('原 Creator 进程状态尚未核实') : unable('原 Creator 进程状态尚未核实');
            registry.verifyProcessIdentity(session, ref.target);
            if (!registry.liveReference(ref)) return unable('核验期间窗口引用已变化');
            const pending = sessions.protected(session);
            if ((pending?.audit?.stage ?? pending?.source?.stage) === 'close') {
                const reason = '关闭结果尚未确认，请先核对原窗口是否退出';
                if (query) return { ...facts(), status: 'available', control: 'executor', actions: ['unbindSession'], reason };
                return unable(reason);
            }
            const actions = instanceActions.filter(action => action !== 'closeSession' ||
                sessions.inspectPreparationWindow || session.inspectWindow);
            if (!ref.managementOnly) {
                actions.push('handoffSession');
                if (!ref.taskId) actions.push('retainSession');
            }
            if (query)
                return { ...facts(), status: 'available', control: 'executor', actions };
            if (!actions.includes(actionId)) return unable('该引用不支持此现场操作');
            if (actionId === 'retainSession') {
                registry.retainPreparation(ref);
                return { ...facts(), status: 'retained', actions: [] };
            }
            if (actionId === 'reconnectSession') {
                await session.connect({ timeoutMs: 8000 });
                registry.verifyInstance(session, ref.target);
                if (!registry.liveReference(ref)) return unable('接入期间窗口引用已变化');
                return { ...facts(), state: 'connected', status: 'connected', control: 'executor', actions };
            }
            if (sessions.protected(session) || registry.isInUse(session, undefined, ref.referenceId))
                return unable('原窗口仍有其他使用者或未决操作');
            temporaryConnection = session.status().state !== 'connected';
            const evidence = await sessions.inspectSession(session, ref.target);
            if (!registry.liveReference(ref) || sessions.protected(session) || registry.isInUse(session, undefined, ref.referenceId))
                return unable('核验期间窗口引用或使用状态已变化');
            const handingOff = actionId === 'handoffSession';
            if (!handingOff && !evidence.safeToClose)
                return unable('工具已核对原窗口，关闭前检查未通过。' + windowReasonText(evidence.reasons) +
                    '，未发出关闭请求，保留原窗口');
            const expected = handingOff ? 'handed-off' : 'closed';
            const observed = facts();
            const outcome = await registry.dispose(session, undefined, () => {
                return sessions.lifecycle.disposition(session, handingOff ? 'handoff' : 'close', () => {
                    dispatched = true;
                    return handingOff ? session.handoff() : session.close({ requireSafe: true });
                });
            }, ref);
            const final = session.status();
            if (outcome?.state !== expected || final.state !== expected ||
                final.processState !== (handingOff ? 'running' : 'closed'))
                throw new Error('处置未收到明确回执');
            sessions.forgetHandle(session, handingOff);
            const close = !handingOff && outcome.closeReport;
            return { ...observed, status: expected, state: expected, processState: outcome.processState,
                ...(close && { closeReport: close, reason: confirmedExitText(close.request) }),
                control: handingOff ? 'qa' : 'none', actions: [] };
        } catch (error) {
            const uncertain = dispatched && error.closeIssued !== false;
            if (uncertain) sessions.hold(error.message,
                actionId === 'closeSession' ? { stage: 'close', buildSubmitted: false } : undefined, session);
            if (session.status().state === 'closed') sessions.forgetHandle(session);
            if (query) return cannotVerifyProcess(error.message);
            if (actionId === 'closeSession' && !dispatched)
                return unable(error.code === history.activeQueueCode
                    ? 'Builder 队列有在途任务，未发出关闭请求'
                    : '关闭前无法核实原窗口、使用权或队列状态，未发出关闭请求');
            const result = unable(error.message, uncertain ? 'unknown' : 'blocked');
            if (actionId === 'closeSession' && error.closeReport) result.closeReport = error.closeReport;
            return result;
        } finally {
            try {
                if (temporaryConnection && !['disconnected', 'closed', 'handed-off', 'unbound'].includes(session.status().state))
                    await session.disconnect();
            } catch (error) {
                const reason = '现场连接未确认释放，请核对原窗口';
                sessions.uncertain = refusal ? reason : error.message;
                if (refusal) return { ...refusal, status: 'unknown', reason: refusal.reason + '。' + reason };
                return unable(reason, 'unknown');
            } finally {
                this.#checking.delete(session);
            }
        }
    }
}
