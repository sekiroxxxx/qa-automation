const id = value => typeof value === 'string' && /^[a-z\d][\w.-]{0,199}$/i.test(value);

export function rejectedMember(preview, error, member, group) {
    (preview.diagnostics ??= []).push({
        code: error.code || 'CREATOR_CASE_INVALID', reason: error.message, status: 'blocked',
        ...(id(group?.groupId) && { groupId: group.groupId }),
        ...(id(group?.scopeId) && { platformId: group.scopeId }),
        ...(id(member?.instanceId) && { instanceId: member.instanceId }),
        ...(error.fieldId && { fieldId: error.fieldId }),
    });
}

export function collectEvidence(state, report, { targetItemId, groupId, members } = {}) {
    const { task, events } = state;
    for (const issue of report.diagnostics || []) {
        const matches = members?.filter(({ selection }) => (!issue.platformId || selection.platform.platformId === issue.platformId)
            && (!issue.fieldId || selection.steps.some(step => step.purpose === issue.fieldId)));
        const instanceId = matches?.length === 1 && matches[0].member.instanceId;
        (task.diagnostics ??= []).push({ ...issue, ...(targetItemId && { targetItemId }),
            ...(groupId && { groupId }), ...(instanceId && { instanceId }) });
    }
    const evidence = report.consoleEvidence;
    if (!evidence || !events) return;
    const label = [targetItemId, groupId, 'Builder 控制台'].filter(Boolean).join(' · ');
    events.push(label + ' · ' + evidence.status + ' · ' + evidence.total + ' 条错误');
    for (const row of evidence.entries || []) {
        events.push([label, row.platformId, row.stage, row.source, row.message, '×' + row.count].filter(Boolean).join(' · '));
    }
}
