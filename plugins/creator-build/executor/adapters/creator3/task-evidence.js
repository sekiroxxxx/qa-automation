'use strict';

const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const own = (value, key) => value && Object.prototype.hasOwnProperty.call(value, key);
const at = (value, keys) => keys.reduce((value, key) => own(value, key) ? value[key] : undefined, value);
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

function readJsonFileSync(file, { rejectSymlink = false, symlinkError = 'CREATOR3_TASK_STORAGE_SYMLINK' } = {}) {
    for (let attempt = 0; ; attempt++) {
        try {
            if (rejectSymlink && fs.lstatSync(file).isSymbolicLink()) throw new Error(symlinkError);
            return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
        } catch (error) {
            const transient = process.platform === 'win32' && (error instanceof SyntaxError
                || ['EBUSY', 'EPERM', 'EACCES'].includes(error.code));
            if (!transient || attempt >= 5) throw error;
            Atomics.wait(sleepBuffer, 0, 0, 20 * (attempt + 1));
        }
    }
}

function persistedTasks(projectPath, { allowUninitialized = false } = {}) {
    const file = path.join(projectPath, 'profiles/v2/packages/builder.json');
    let stored;
    try {
        stored = readJsonFileSync(file, { rejectSymlink: true, symlinkError: 'CREATOR3_TASK_STORAGE_SYMLINK' });
    } catch (error) {
        if (error.code === 'ENOENT' && allowUninitialized) return undefined;
        throw error;
    }
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) throw new Error('CREATOR3_TASK_STORAGE_INVALID');
    const manager = stored.BuildTaskManager;
    if (own(stored, 'BuildTaskManager') && (!manager || typeof manager !== 'object' || Array.isArray(manager))) {
        throw new Error('CREATOR3_TASK_STORAGE_INVALID');
    }
    if (allowUninitialized && !own(manager, 'taskMap')) return undefined;
    const map = manager && manager.taskMap;
    if (!map || typeof map !== 'object' || Array.isArray(map)) throw new Error('CREATOR3_TASK_MAP_MISSING');
    for (const [id, task] of Object.entries(map)) {
        if (!task || task.id !== id || !task.options || typeof task.options !== 'object') throw new Error('CREATOR3_TASK_RECORD_INVALID');
    }
    return map;
}

function failureMessage(task, apiTask) {
    // detailMessage and the API error field can contain the final progress line,
    // e.g. "Asset DB is resume!", after the native failure was already reported.
    return task.message || apiTask.message || 'Creator returned ' + task.state + ' without a failure message';
}
function buildRoot(projectPath, value) {
    if (typeof value !== 'string' || !value || value.includes('\0')) throw new Error('CREATOR3_BUILD_PATH_INVALID');
    if (value.startsWith('project://')) {
        if (value.includes('\\')) throw new Error('CREATOR3_BUILD_PATH_INVALID');
        const relative = value.slice('project://'.length);
        if (!relative || path.posix.isAbsolute(relative) || relative.split('/').includes('..')) throw new Error('CREATOR3_BUILD_PATH_INVALID');
        return path.resolve(projectPath, relative);
    }
    if (process.platform !== 'win32' && value.includes('\\')) throw new Error('CREATOR3_BUILD_PATH_INVALID');
    if (!path.isAbsolute(value)) throw new Error('CREATOR3_BUILD_PATH_INVALID');
    return path.resolve(value);
}
function outputDirectory(projectPath, options) {
    if (!options || typeof options.outputName !== 'string' || !/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(options.outputName)) {
        throw new Error('CREATOR3_OUTPUT_NAME_INVALID');
    }
    return path.join(buildRoot(projectPath, options.buildPath), options.outputName);
}
function readPackageSnapshot(projectPath, taskId, id, lastRead = false) {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('CREATOR3_PACKAGE_ID_INVALID');
    const relative = 'profiles/v2/packages/' + id + '.json', file = path.join(projectPath, relative);
    let stored;
    try {
        stored = readJsonFileSync(file, { rejectSymlink: true, symlinkError: 'CREATOR3_PACKAGE_SNAPSHOT_SYMLINK' });
    } catch (error) {
        if (error.code === 'ENOENT') return;
        // Only the independent parameter file is optional evidence. Never
        // suppress a history, filesystem, ownership or path validation error.
        if (lastRead && error instanceof SyntaxError && id.toLowerCase() !== 'builder') return { unreadable: true };
        throw error;
    }
    const location = stored.builder ? ['builder', 'taskOptionsMap', taskId] : ['taskOptionsMap', taskId];
    const value = at(stored, location);
    if (value !== undefined) return { taskId, file: relative, path: location, value, hash: digest(value) };
}

module.exports = { persistedTasks, failureMessage, outputDirectory, readPackageSnapshot };
