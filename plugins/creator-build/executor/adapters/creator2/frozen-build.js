'use strict';

const { lstatSync, readFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { assertProjectOutput, assertTaskOutput } = require('../../core/evidence/build-output-path');
const { isTerminalState } = require('../../core/evidence/history-checks');
const { readFieldValue } = require('../../core/configuration/case-fields');
const { matchesBuildPlatform, matchTaskParameters, runtimePlatformId, taskFailureDetail, taskProgress } = require('../../core/execution/build-receipts');

const { creator2Entries: artifactEntries } = require('../../core/evidence/artifact-verification');

function nativePhase(task) {
    const compile = task.status === 'success' && (task.compile || task.buildStageGroup?.build?.includes('make'));
    return compile ? { stage: 'compile', state: task.compile?.status || 'waiting' } : { stage: 'build', state: task.status };
}

const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

function readJsonFileSync(file, { rejectSymlink = false, symlinkError = 'BUILD_TASK_STORAGE_SYMLINK' } = {}) {
    for (let attempt = 0; ; attempt++) {
        try {
            if (rejectSymlink && lstatSync(file).isSymbolicLink()) throw new Error(symlinkError);
            return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
        } catch (error) {
            const transient = process.platform === 'win32' && (error instanceof SyntaxError
                || ['EBUSY', 'EPERM', 'EACCES'].includes(error.code));
            if (!transient || attempt >= 5) throw error;
            Atomics.wait(sleepBuffer, 0, 0, 20 * (attempt + 1));
        }
    }
}

function readNative(project, apiCount, aliases = {}) {
    const filename = join(project, 'local', 'builder.json');
    let profile;
    try {
        profile = readJsonFileSync(filename, { rejectSymlink: true });
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        profile = {};
    }
    const history = profile.buildHistory === undefined && !apiCount ? [] : profile.buildHistory;
    if (!Array.isArray(history) || history.some(group => !Array.isArray(group.targets))) {
        throw new Error('OBSERVATION_NATIVE_HISTORY_INVALID');
    }
    const tasks = history.flatMap(group => group.targets.map(task => {
        const { stage, state } = nativePhase(task);
        return { ...task, id: task.taskId, groupId: group.id, stage, state,
            builderPlatform: aliases[task.platform] || task.platform };
    }));
    if (tasks.some(task => typeof task.id !== 'string' || !task.id) || new Set(tasks.map(task => task.id)).size !== tasks.length) {
        throw new Error('BUILD_TASK_RECORD_INVALID');
    }
    // Creator creates the task cursor with value 1 when it first saves an empty profile.
    return { count: tasks.length, records: { history, buildRunNextId: profile.buildRunNextId ?? 1 },
        idle: tasks.every(task => isTerminalState(task.state)), taskRecords: Object.fromEntries(tasks.map(task => [task.id, task])) };
}

function evictedTaskIds(before, current) {
    // Creator 2 prepends one run and retains the newest 50 run groups.
    const groupLimit = 50;
    const oldHistory = before.records.history;
    const newHistory = current.records.history;
    if (oldHistory.length !== groupLimit || newHistory.length !== groupLimit) return [];
    const [newGroup, ...retained] = newHistory;
    if (newGroup.id == null || oldHistory.some(group => group.id === newGroup.id)
        || !newGroup.targets.length || newGroup.targets.some(task => Object.hasOwn(before.taskRecords, task.taskId))
        || !isDeepStrictEqual(retained, oldHistory.slice(0, -1))) return [];
    return oldHistory.at(-1).targets.map(task => task.taskId);
}

function createBuildSession(projectPath, builder) {
    const isLinkedCandidate = task => task.platform === 'openpaas';
    async function inspect(testCase, registered, verifySaved) {
        const platformId = testCase.platform.platformId;
        if (!registered.includes(platformId)) throw new Error('BUILD_PLATFORM_NOT_REGISTERED');
        const saved = await builder.preferences.get(platformId);
        const expected = Object.fromEntries(testCase.operations.map(({ binding, target }) => [binding.key, target]));
        for (const [field, value] of Object.entries(expected)) {
            const actual = readFieldValue(saved, field);
            if (verifySaved && !isDeepStrictEqual(actual, value)) {
                throw Object.assign(new Error('BUILD_CONFIGURATION_CHANGED: ' + field), { fieldIssue: {
                    field, stage: 'before-submit', expected: value, actual,
                    reason: '提交前读到的 Builder 保存值与本轮目标不一致',
                } });
            }
        }
        const mode = verifySaved ? saved['local.buildScriptsOnly'] : expected['local.buildScriptsOnly'] ?? saved['local.buildScriptsOnly'];
        if (mode === true) throw new Error('BUILD_MODE_UNSUPPORTED: scripts-only');
        if (mode !== false) throw new Error('BUILD_MODE_UNCONFIRMED');
        const root = saved['local.buildPath'];
        if (typeof root !== 'string' || !root || root.includes('\0')) throw new Error('BUILD_OUTPUT_PATH_INVALID');
        const runtimeId = await runtimePlatformId(builder, platformId);
        const outputPath = resolve(projectPath, root, runtimeId);
        assertProjectOutput(projectPath, outputPath);
        return { outputPath, platformId, runtimePlatformId: runtimeId, expected };
    }
    return {
        preflight: (testCase, registered) => inspect(testCase, registered, false),
        prepare: (testCase, registered) => inspect(testCase, registered, true),
        isPrimary: (task, prepared) => matchesBuildPlatform(prepared, task.platform, task.builderPlatform),
        isLinkedCandidate,
        isLinked: (primary, linked) => isLinkedCandidate(linked) && primary.groupId != null && primary.groupId === linked.groupId,
        evictedTaskIds,
        isNativeSettled: task => isTerminalState(task.state),
        receipt(native, api, prepared, linked = false) {
            if (linked) prepared = { platformId: 'openpaas', expected: {} };
            const terminal = isTerminalState(native.state) && !!api && isTerminalState(api.state);
            if (!matchesBuildPlatform(prepared, native.platform, native.builderPlatform)
                || (api?.builderPlatform !== undefined && api.builderPlatform !== prepared.platformId)
                || (api?.platform !== undefined && api.platform !== native.platform && api.platform !== prepared.platformId)
                || (!linked && terminal && native.state === 'success' && !native.distPath)) {
                throw new Error('BUILD_TASK_SCOPE_MISMATCH');
            }
            if (terminal && (native.state === 'success') !== (api.state === 'success')) throw new Error('BUILD_TASK_TERMINAL_MISMATCH');
            const outputPath = typeof native.distPath === 'string' && native.distPath ? resolve(projectPath, native.distPath) : undefined;
            if (!linked && outputPath) assertTaskOutput(projectPath, outputPath, prepared.outputPath);
            const parameters = Object.fromEntries(Object.keys(prepared.expected).map(key => [key, readFieldValue(native.config, key)]));
            const state = terminal ? native.state === 'success' ? 'success' : 'failed' : 'running';
            const artifactEntry = state === 'success' && artifactEntries.get(prepared.platformId);
            const error = native.stage === 'compile' ? native.compile?.error : native.error;
            const failure = state === 'failed' ? taskFailureDetail(projectPath, {
                message: (typeof error === 'string' ? error : error?.message) || api.message, log: api.logPath || native.logPath,
                options: native.config,
            }) : {};
            return { id: native.id, builderPlatform: prepared.platformId, nativePlatform: native.platform,
                nativeState: native.state, apiState: api?.state, state, stage: native.stage,
                progress: taskProgress(api?.progress), ...failure, parameters,
                parametersMatch: linked ? undefined : matchTaskParameters(prepared.expected, parameters), outputPath,
                ...(artifactEntry && { artifactEntry: { ...artifactEntry } }),
                reference: 'creator2.persisted-task.config' };
        },
    };
}

module.exports = { readNative, createBuildSession };
