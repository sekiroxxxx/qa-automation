'use strict';

const { isTerminalState } = require('../evidence/history-checks');
const { isDeepStrictEqual } = require('node:util');
const { redactEvidence } = require('./case-errors');
const path = require('path');
const terminalBuild = record => record.state !== 'generated' && isTerminalState(record.state);

async function runtimePlatformId(builder, platformId) {
    if (typeof builder.resolveRuntimePlatformId !== 'function') return platformId;
    const id = await builder.resolveRuntimePlatformId(platformId);
    if (typeof id !== 'string' || !/^[a-z\d][a-z\d_.-]*$/i.test(id)) throw new Error('BUILD_RUNTIME_PLATFORM_UNVERIFIED');
    return id;
}

function matchesBuildPlatform(prepared, nativePlatform, builderPlatform) {
    if (typeof nativePlatform !== 'string' || !nativePlatform) return false;
    if (builderPlatform !== undefined && builderPlatform !== prepared.platformId) return false;
    return nativePlatform === prepared.platformId
        || nativePlatform === prepared.runtimePlatformId && builderPlatform === prepared.platformId;
}

function orderBuildRecords(records, prepared, host) {
    if (!records.length) return records;
    if (records.length === 1) {
        // A linked task may become visible ahead of the selected platform.
        if (prepared.platformId !== 'openpaas' && host.isLinkedCandidate(records[0])) return [];
        if (!host.isPrimary(records[0], prepared)) throw new Error('BUILD_TASK_SCOPE_MISMATCH');
        return records;
    }
    const primaries = records.filter(record => host.isPrimary(record, prepared));
    const primary = primaries[0];
    const linked = records.filter(record => record !== primary);
    if (prepared.platformId === 'openpaas' || primaries.length !== 1 || linked.length !== 1 || !host.isLinked(primary, linked[0])) {
        throw new Error('BUILD_TASK_LINK_UNVERIFIED');
    }
    return [primary, ...linked];
}

function caseTasks(row) {
    return row?.task ? [row.task, ...(Array.isArray(row.linkedTasks) ? row.linkedTasks : [])] : [];
}

// Compare a single snapshot. A missing value cannot disprove a match, but a
// different observed value still does, even if another field is missing.
function matchTaskParameters(expected, parameters) {
    let match = true;
    for (const [key, value] of Object.entries(expected)) {
        if (parameters[key] === undefined) match = undefined;
        else if (!isDeepStrictEqual(parameters[key], value)) return false;
    }
    return match;
}

function taskProgress(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : undefined;
}

function taskLogPath(projectPath, value) {
    if (typeof value !== 'string' || !value || /[\0\r\n]/.test(value)) return;
    const absolute = value.startsWith('project://') ? path.resolve(projectPath, value.slice('project://'.length)) : value;
    if (!path.isAbsolute(absolute)) return;
    const relative = path.relative(projectPath, absolute);
    if (relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) return absolute;
}

function taskFailureDetail(projectPath, { message, log, options }) {
    const secrets = new Set();
    function collect(value) {
        for (const [key, entry] of Object.entries(value || {})) {
            if (entry && typeof entry === 'object') collect(entry);
            else if (typeof entry === 'string' && /password|passphrase|token|authorization|secret|private.?key|certificate|keystore|xxtea|contextSignature/i.test(key)) {
                if (entry) secrets.add(entry);
            }
        }
    }
    collect(options);
    const detail = typeof message === 'string' ? redactEvidence(message.trim(), [...secrets]).slice(0, 4096) : undefined;
    const logPath = taskLogPath(projectPath, log);
    return { ...(detail && { failureMessage: detail }), ...(logPath && { logPath }) };
}

async function readBuildReceipts({ readNative, readRecentTasks, baselineTaskIds, assertScope, receipt, isNativeSettled = terminalBuild }) {
    const native = await readNative();
    const records = assertScope({ native, taskIds: baselineTaskIds }).map(id => native.taskRecords[id]);
    if (!records.length || !records.every(isNativeSettled)) return records.map((record, index) => receipt(record, undefined, index));

    // The owned task can progress between API requests. Read one page for its
    // terminal state and leave the complete task-set audit to the idle check.
    const tasks = await readRecentTasks();
    if (!Array.isArray(tasks) || tasks.some(task => !task || (typeof task.id !== 'string'
        && !Number.isSafeInteger(task.id)) || !String(task.id).trim())
        || new Set(tasks.map(task => String(task.id))).size !== tasks.length) {
        throw new Error('BUILD_TASK_QUERY_INVALID');
    }
    assertScope({ native, taskIds: tasks.map(task => String(task.id)) });
    return records.map((record, index) => receipt(record, tasks.find(task => String(task.id) === record.id), index));
}

module.exports = { readBuildReceipts, runtimePlatformId, matchesBuildPlatform, matchTaskParameters, orderBuildRecords, caseTasks, terminalBuild,
    taskProgress, taskLogPath, taskFailureDetail };
