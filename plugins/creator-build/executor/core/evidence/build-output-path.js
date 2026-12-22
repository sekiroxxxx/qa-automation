'use strict';

const fs = require('fs');
const path = require('path');
const { createHash } = require('node:crypto');

function lstatIfExists(file) {
    try { return fs.lstatSync(file); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function assertProjectOutput(projectPath, output, { mustExist = false } = {}) {
    const root = fs.realpathSync(projectPath);
    const relative = path.relative(root, output);
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
        throw new Error('BUILD_OUTPUT_OUTSIDE_PROJECT');
    }
    let current = root;
    for (const part of relative.split(path.sep)) {
        current = path.join(current, part);
        const stat = lstatIfExists(current);
        if (!stat) {
            if (!mustExist) return;
            throw new Error('BUILD_OUTPUT_MISSING');
        }
        if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('BUILD_OUTPUT_UNSAFE');
    }
}

function assertTaskOutput(projectPath, output, preparedOutput) {
    if (path.relative(path.dirname(preparedOutput), path.dirname(output)) !== '') {
        throw new Error('BUILD_TASK_SCOPE_MISMATCH');
    }
    assertProjectOutput(projectPath, output);
}

function checkWebEntryPoint(projectPath, task) {
    if (task.state !== 'success' || !['web-desktop', 'web-mobile'].includes(task.builderPlatform)) return;
    return inspectArtifact(projectPath, task, 'index.html');
}

const alipayEntry = { file: 'game.json', title: '支付宝小游戏配置' };

function fingerprint(stat) {
    return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join('/');
}

// Creator can allocate a sibling output directory. Remember only Web entry
// identities, never use the newest file as a substitute for the native task.
function captureWebEntries(projectPath, prepared) {
    if (!['web-desktop', 'web-mobile'].includes(prepared.platformId)) return;
    const entries = new Map();
    const parent = path.dirname(prepared.outputPath);
    assertProjectOutput(projectPath, prepared.outputPath);
    if (!lstatIfExists(parent)) return entries;
    for (const item of fs.readdirSync(parent, { withFileTypes: true })) {
        if (!item.isDirectory()) continue;
        const file = path.join(parent, item.name, 'index.html');
        const stat = lstatIfExists(file);
        if (stat?.isFile()) entries.set(file, fingerprint(stat));
    }
    return entries;
}

function verifyWebEntry(projectPath, task, before) {
    const entry = checkWebEntryPoint(projectPath, task);
    if (!before || entry?.status !== 'passed') return entry;
    let fd;
    try {
        fd = fs.openSync(entry.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        const stat = fs.fstatSync(fd);
        const stamp = fingerprint(stat);
        if (before.get(entry.path) === stamp) throw new Error('BUILD_ARTIFACT_UNCHANGED');
        if (!stat.isFile() || !stat.size || stat.size !== entry.size) throw new Error('BUILD_ARTIFACT_CHANGED');
        const hash = createHash('sha256');
        const chunk = Buffer.alloc(65536);
        for (let remaining = stat.size; remaining > 0;) {
            const count = fs.readSync(fd, chunk, 0, Math.min(chunk.length, remaining), null);
            if (!count) throw new Error('BUILD_ARTIFACT_CHANGED');
            hash.update(chunk.subarray(0, count));
            remaining -= count;
        }
        if (fingerprint(fs.lstatSync(entry.path)) !== stamp) throw new Error('BUILD_ARTIFACT_CHANGED');
        return { ...entry, nativeTaskId: task.id, sha256: hash.digest('hex') };
    } catch (error) {
        return { status: 'failed', path: entry.path, nativeTaskId: task.id, reason: error.code || error.message };
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
    }
}

function checkBuildArtifact(projectPath, task, webEntries) {
    if (task.state !== 'success') return;
    const entry = task.artifactEntry ?? (task.builderPlatform === 'alipay-mini-game' ? alipayEntry : undefined);
    if (!entry) return verifyWebEntry(projectPath, task, webEntries);
    const { file, title, required } = entry;
    const checked = inspectArtifact(projectPath, task, file);
    if (checked.status === 'failed' && required === false) checked.status = 'unknown';
    return { ...checked, file, title };
}

function inspectArtifact(projectPath, task, relative) {
    const file = path.join(task.outputPath, relative);
    try {
        assertProjectOutput(projectPath, path.dirname(file), { mustExist: true });
        const stat = lstatIfExists(file);
        if (!stat) throw new Error('BUILD_ARTIFACT_MISSING');
        if (!stat.isFile()) throw new Error('BUILD_ARTIFACT_NOT_FILE');
        if (!stat.size) throw new Error('BUILD_ARTIFACT_EMPTY');
        return { status: 'passed', path: file, size: stat.size };
    } catch (error) {
        return { status: 'failed', path: file, reason: error.code || error.message };
    }
}

module.exports = { assertProjectOutput, assertTaskOutput, checkWebEntryPoint, checkBuildArtifact, captureWebEntries, lstatIfExists };
