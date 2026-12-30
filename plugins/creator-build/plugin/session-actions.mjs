const titles = {
    resolvePreparation: '核对取例引用', queryPreparation: '核对取例引用', releaseSessionRef: '解除取例引用',
    querySession: '查询现场', retainSession: '保留取例窗口', queryAndroidTools: '查询 Android 工具实际路径',
    handoffSession: '交给 QA', closeSession: '关闭已核验的现场', queryOperation: '核对现场操作',
    reconnectSession: '重新接入 Creator', unbindSession: '解除 Creator 绑定',
};
const sessionRef = ['sessionId', 'referenceId'];
const fields = {
    resolvePreparation: ['requestId', 'targetItemId'], queryPreparation: ['requestId', 'targetItemId'],
    releaseSessionRef: ['requestId', 'preparationRequestId', 'targetItemId', ...sessionRef],
    querySession: sessionRef, handoffSession: ['requestId', ...sessionRef], closeSession: ['requestId', ...sessionRef],
    reconnectSession: ['requestId', ...sessionRef], unbindSession: ['requestId', ...sessionRef],
    queryOperation: ['operationId'], retainSession: ['requestId', ...sessionRef], queryAndroidTools: sessionRef,
};

export function sessionActions(sessions, application) {
    const actions = [];
    if (['beginPreparation', 'completePreparation', 'queryPreparation', 'releaseSessionRef', 'beginConfirmation',
        'resolveConfirmation'].every(key => typeof sessions[key] === 'function')) {
        actions.push('resolvePreparation', 'queryPreparation', 'releaseSessionRef');
    }
    if (sessions.sessionAction) actions.push('querySession', 'retainSession', 'handoffSession', 'closeSession', 'reconnectSession', 'unbindSession', 'queryOperation');
    const descriptors = [...actions, ...(sessions.inspectSession && sessions.handleFor ? ['queryAndroidTools'] : [])].map(id => ({
        id, title: titles[id], inputSchema: {
            type: 'object', additionalProperties: false, required: [...fields[id]],
            properties: Object.fromEntries(fields[id].map(key => [key, { type: 'string', title: key, minLength: 1 }])),
        },
    }));

    async function perform(id, raw) {
        const input = structuredClone(raw);
        if (!actions.includes(id) || fields[id].some(key => typeof input?.[key] !== 'string' ||
            !/^[a-z\d][\w.-]{0,199}$/i.test(input[key]))) throw new Error('现场操作缺少有效的归属编号');
        let values;
        if (id === 'resolvePreparation' || id === 'queryPreparation') values = await sessions.queryPreparation(input);
        else if (id === 'releaseSessionRef') values = await sessions.releaseSessionRef(input);
        else if (id === 'queryOperation') values = await sessions.sessionAction(id, input);
        else values = await application.exclusive(() => sessions.sessionAction(id, input));
        const note = (id === 'resolvePreparation' || id === 'queryPreparation') && sessions.registry?.retirementMessage?.(input);
        return { message: note || values.reason || titles[id], items: [{ title: titles[id], values: structuredClone(values) }] };
    }
    return { descriptors, supports: id => actions.includes(id), perform };
}
