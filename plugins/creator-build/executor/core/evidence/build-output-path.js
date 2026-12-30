'use strict';

const fs = require('fs');
const path = require('path');
const { createHash } = require('node:crypto');
const { artifactEntry, readContent, supportsWebDesktopMd5, webDesktopMd5Id, webDesktopEntryScript,
    webDesktopMd5Scope } = require('./artifact-verification');

const realpathNative = fs.realpathSync.native || fs.realpathSync;
const pathKey = value => process.platform === 'win32'
    ? path.win32.normalize(value).replace(/[\\/]+$/, '').toLowerCase()
    : path.posix.normalize(value).replace(/\/+$/, '');
const nameKey = value => process.platform === 'win32' ? value.toLowerCase() : value;

function lstatIfExists(file) {
    try { return fs.lstatSync(file, { bigint: true }); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function relativePartsInsideProject(projectPath, output) {
    const root = realpathNative(projectPath);
    if (process.platform !== 'win32') {
        const relative = path.relative(root, output);
        if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
            return null;
        }
        return { root, parts: relative.split(path.sep) };
    }
    const rootKey = pathKey(root);
    const rootStat = fs.lstatSync(root, { bigint: true });
    const tail = [];
    let current = path.resolve(output);
    for (;;) {
        if (pathKey(current) === rootKey) {
            return tail.length ? { root, parts: tail.reverse() } : null;
        }
        const stat = lstatIfExists(current);
        if (stat && !stat.isSymbolicLink() && stat.dev === rootStat.dev && stat.ino === rootStat.ino) {
            return tail.length ? { root, parts: tail.reverse() } : null;
        }
        const parent = path.dirname(current);
        if (parent === current) return null;
        tail.push(path.basename(current));
        current = parent;
    }
}

function assertProjectOutput(projectPath, output, { mustExist = false } = {}) {
    const inside = relativePartsInsideProject(projectPath, output);
    if (!inside) {
        throw new Error('BUILD_OUTPUT_OUTSIDE_PROJECT');
    }
    let current = inside.root;
    for (const part of inside.parts) {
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
    if (process.platform === 'win32') {
        const outInfo = relativePartsInsideProject(projectPath, output);
        const prepInfo = relativePartsInsideProject(projectPath, preparedOutput);
        if (outInfo && prepInfo) {
            if (pathKey(path.win32.dirname(outInfo.parts.join('\\'))) !== pathKey(path.win32.dirname(prepInfo.parts.join('\\')))) {
                throw new Error('BUILD_TASK_SCOPE_MISMATCH');
            }
        } else if (pathKey(path.dirname(path.resolve(preparedOutput))) !== pathKey(path.dirname(path.resolve(output)))) {
            throw new Error('BUILD_TASK_SCOPE_MISMATCH');
        }
    } else if (path.relative(path.dirname(preparedOutput), path.dirname(output)) !== '') {
        throw new Error('BUILD_TASK_SCOPE_MISMATCH');
    }
    assertProjectOutput(projectPath, output);
}

function checkWebEntryPoint(projectPath, task) {
    if (task.state !== 'success' || !['web-desktop', 'web-mobile'].includes(task.builderPlatform)) return;
    return inspectArtifact(projectPath, task, 'index.html');
}

function fileIdentity(stat) {
    return [stat.dev, stat.ino, stat.size].join('/');
}

function fingerprint(stat) {
    // chmod alone changes ctime without rewriting any bytes.
    return fileIdentity(stat) + '/' + (stat.mtimeNs ?? stat.mtimeMs);
}

// Builder may choose a sibling of the prepared directory. Only compare the
// exact paths later named by this task, never select the newest sibling.
function packages(projectPath, root) {
    const dist = path.join(root, 'dist');
    assertProjectOutput(projectPath, dist);
    return !lstatIfExists(dist) ? [] : fs.readdirSync(dist, { withFileTypes: true })
        .filter(item => item.isFile() && item.name.endsWith('.sp')).map(item => path.join(dist, item.name));
}

// Limit synchronous metadata work during submission. A partial inventory is
// never evidence that an unobserved file did not exist.
const genericScanLimit = 8192;
function* outputFiles(projectPath, root, budget) {
    const pending = [root];
    while (pending.length) {
        const dir = pending.pop();
        assertProjectOutput(projectPath, dir, { mustExist: true });
        const handle = fs.opendirSync(dir);
        try {
            for (let item; (item = handle.readSync());) {
                if (--budget.remaining < 0) throw new Error('输出目录较大，未完成文件身份核验');
                if (item.name.startsWith('.')) continue;
                const file = path.join(dir, item.name);
                if (item.isDirectory()) pending.push(file);
                if (!item.isFile()) continue;
                const stat = fs.lstatSync(file, { bigint: true });
                if (stat.isFile() && stat.size > 0n) yield { file, stat };
            }
        } finally { handle.closeSync(); }
    }
}

function directoryId(root) {
    const stat = fs.lstatSync(root, { bigint: true });
    if (!stat.isDirectory()) throw new Error('BUILD_OUTPUT_UNSAFE');
    return stat.dev + '/' + stat.ino;
}

// An old file with a touched timestamp is still the same object. For
// same-size in-place writes keep a bounded set of small-file digests.
function fileDigest(file, stat) {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
        const opened = fs.fstatSync(fd, { bigint: true });
        const linked = fs.lstatSync(file, { bigint: true });
        if (linked.isSymbolicLink() || linked.dev !== opened.dev || linked.ino !== opened.ino ||
            fingerprint(opened) !== fingerprint(stat)) throw new Error('BUILD_ARTIFACT_CHANGED');
        const size = Number(stat.size);
        const data = Buffer.allocUnsafe(size);
        if (fs.readSync(fd, data, 0, data.length, 0) !== data.length ||
            fingerprint(fs.fstatSync(fd, { bigint: true })) !== fingerprint(stat)) throw new Error('BUILD_ARTIFACT_CHANGED');
        return createHash('sha256').update(data).digest('hex');
    } finally { fs.closeSync(fd); }
}

function captureGeneric(projectPath, prepared, roots, remember) {
    const unscanned = new Set();
    const budget = { remaining: genericScanLimit };
    // Creator may allocate a numbered sibling. Do not walk unrelated output
    // trees (or the rest of the project if the build root is the project).
    const base = path.basename(prepared).replace(/-\d+$/, '');
    const preparedKey = pathKey(prepared);
    const baseKey = nameKey(base);
    const candidates = [];
    for (const root of roots) {
        const name = path.basename(root);
        const id = directoryId(root);
        if (pathKey(root) === preparedKey) candidates.unshift({ root, id });
        else if (nameKey(name) === baseKey || (nameKey(name).startsWith(baseKey) && /^-\d+$/.test(name.slice(base.length))))
            candidates.push({ root, id });
        else unscanned.add(id);
    }
    for (const { root, id } of candidates) {
        if (budget.remaining <= 0) { unscanned.add(id); continue; }
        try {
            for (const { file, stat } of outputFiles(projectPath, root, budget)) remember(file, stat);
        } catch { unscanned.add(id); }
    }
    return unscanned;
}

function webDesktopTemplate(projectPath) {
    // Both supported Web Desktop hooks can render a project template and
    // copy project overrides to the finished output. Check the source, not
    // whether the resulting HTML happens to look like the built-in template.
    try {
        const parent = path.join(projectPath, 'build-templates');
        const root = lstatIfExists(parent);
        if (!root) return 'default';
        if (!root.isDirectory() || root.isSymbolicLink()) return 'unknown';
        const directory = path.join(parent, 'web-desktop');
        const template = lstatIfExists(directory);
        if (!template) return 'default';
        if (!template.isDirectory() || template.isSymbolicLink()) return 'unknown';
        // The hooks render index.ejs first and then copy project files.
        // An index.html override therefore takes precedence.
        for (const name of ['index.html', 'index.ejs']) {
            const entry = lstatIfExists(path.join(directory, name));
            if (entry) return entry.isFile() && !entry.isSymbolicLink() ? name : 'unknown';
        }
        return 'default';
    } catch { return 'unknown'; }
}

function captureArtifacts(projectPath, prepared, version) {
    const entry = artifactEntry(version, prepared.platformId);
    const previous = new Map(), unreadable = new Map();
    const baseline = { entry, previous, unreadable, outputPath: prepared.outputPath, platformId: prepared.platformId };
    let digestBytes = 4 * 1024 * 1024, digestFiles = 256;
    function remember(file, stat) {
        const key = fileIdentity(stat);
        if (previous.has(key)) return;
        let digest;
        const size = Number(stat.size);
        if (digestFiles && size <= digestBytes) {
            digest = fileDigest(file, stat);
            digestBytes -= size;
            digestFiles--;
        }
        previous.set(key, digest);
    }
    const parent = path.dirname(prepared.outputPath);
    assertProjectOutput(projectPath, prepared.outputPath);
    const roots = lstatIfExists(parent) ? fs.readdirSync(parent, { withFileTypes: true })
        .filter(item => item.isDirectory()).map(item => path.join(parent, item.name)) : [];
    if (!entry || entry.required === false) baseline.unscanned = captureGeneric(projectPath, prepared.outputPath, roots, remember);
    if (!entry) return baseline;
    if (supportsWebDesktopMd5(version, prepared.platformId) && typeof prepared.expected?.md5Cache === 'boolean')
        baseline.webDesktopMd5 = { template: webDesktopTemplate(projectPath), unreadable: new Map() };
    for (const root of roots) {
        const file = path.join(root, entry.file);
        try {
            assertProjectOutput(projectPath, path.dirname(file));
            const files = entry.file === 'manifest.json' ? [file, ...packages(projectPath, root)] : [file];
            for (const candidate of files) {
                const stat = lstatIfExists(candidate);
                if (stat?.isFile()) remember(candidate, stat);
            }
        } catch (error) {
            // An unreadable neighbouring project must not block submission.
            // If the task actually chooses it, ownership cannot be proved.
            unreadable.set(pathKey(root), error.code || error.message);
        }
    }
    const md5 = baseline.webDesktopMd5;
    if (md5?.template === 'default') {
        for (const root of roots) {
            try {
                assertProjectOutput(projectPath, root);
                for (const name of fs.readdirSync(root)) {
                    // A lowercase reference can open the same existing file
                    // via an uppercase alias on a case-insensitive volume.
                    if (!webDesktopEntryScript.test(name.toLowerCase())) continue;
                    const file = path.join(root, name);
                    const stat = lstatIfExists(file);
                    if (stat?.isFile()) remember(file, stat);
                }
            } catch (error) { md5.unreadable.set(pathKey(root), error.code || error.message); }
        }
    }
    return baseline;
}

function verifyFile(projectPath, task, relative, { previous, unreadable }, verification, fingerprintMd5 = false) {
    const entry = inspectArtifact(projectPath, task, relative);
    entry.nativeTaskId = task.id;
    if (entry.status !== 'passed') return entry;
    let fd;
    try {
        fd = fs.openSync(entry.path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
        const stat = fs.fstatSync(fd, { bigint: true });
        const size = Number(stat.size);
        const stamp = fingerprint(stat);
        const outputKey = pathKey(task.outputPath);
        if (unreadable.has(outputKey)) throw new Error(unreadable.get(outputKey));
        const key = fileIdentity(stat);
        const priorDigest = previous.get(key);
        if (!priorDigest && previous.has(key)) throw new Error('BUILD_ARTIFACT_UNCHANGED');
        if (!stat.isFile() || size <= 0 || size !== entry.size) throw new Error('BUILD_ARTIFACT_CHANGED');
        const hash = createHash('sha256');
        const md5 = fingerprintMd5 && createHash('md5');
        const chunk = Buffer.alloc(65536);
        const contents = verification && size <= 8 * 1024 * 1024 ? [] : undefined;
        for (let remaining = size; remaining > 0;) {
            const count = fs.readSync(fd, chunk, 0, Math.min(chunk.length, remaining), null);
            if (!count) throw new Error('BUILD_ARTIFACT_CHANGED');
            hash.update(chunk.subarray(0, count));
            if (md5) md5.update(chunk.subarray(0, count));
            contents?.push(Buffer.from(chunk.subarray(0, count)));
            remaining -= count;
        }
        const after = fs.lstatSync(entry.path, { bigint: true });
        if (after.isSymbolicLink() || after.dev !== stat.dev || after.ino !== stat.ino || fingerprint(after) !== stamp) {
            throw new Error('BUILD_ARTIFACT_CHANGED');
        }
        const sha256 = hash.digest('hex');
        if (priorDigest === sha256) throw new Error('BUILD_ARTIFACT_UNCHANGED');
        return { ...entry, sha256,
            ...(md5 && { md5Prefix: md5.digest('hex').slice(0, 5) }),
            ...(verification && { readings: readContent(verification, contents && Buffer.concat(contents).toString('utf8')) }) };
    } catch (error) {
        const reason = error.code || error.message;
        // Identical in-place writes cannot be distinguished from a reused file.
        return { status: reason === 'BUILD_ARTIFACT_UNCHANGED' ? 'unknown' : 'failed',
            path: entry.path, nativeTaskId: task.id, reason };
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
    }
}

function genericOutput(projectPath, task, { previous, unscanned }) {
    const root = task.outputPath;
    if (!lstatIfExists(root)) throw new Error('未找到本任务的输出目录');
    if (unscanned.has(directoryId(root))) throw new Error('该任务目录没有完整的构建前文件记录，无法确认归属');
    for (const { file, stat } of outputFiles(projectPath, root, { remaining: genericScanLimit })) {
        const stamp = fileIdentity(stat);
        const prior = previous.get(stamp);
        if (!prior && previous.has(stamp)) continue;
        const digest = prior && fileDigest(file, stat);
        if (prior && digest === prior) continue;
        return { status: 'passed', nativeTaskId: task.id, path: file, size: Number(stat.size), fingerprint: stamp,
            ...(prior && { previousSha256: prior, sha256: digest }) };
    }
    return { status: 'unknown', nativeTaskId: task.id, reason: '未发现本轮写入的非空产物，无法确认归属' };
}

function checkWebDesktopMd5(projectPath, task, admission, baseline, readings) {
    const before = baseline.webDesktopMd5;
    if (!before || admission?.id !== task.id || admission.outputPath !== task.outputPath) return;
    const scope = {
        templateBefore: before.template, templateAfter: webDesktopTemplate(projectPath),
        debugAdmission: admission.artifactDebug, debugTerminal: task.artifactDebug,
    };
    if (webDesktopMd5Scope(scope).applicable !== true) return { scope };
    const reference = readings?.find(({ id }) => id === webDesktopMd5Id);
    const name = reference?.actual;
    if (typeof name !== 'string' || !webDesktopEntryScript.test(name))
        return { scope, reason: reference?.reason || '缺少本任务的入口脚本引用' };
    return { scope, script: verifyFile(projectPath, task, name, { previous: baseline.previous, unreadable: before.unreadable },
        undefined, name !== 'index.js') };
}

function checkBuildArtifact(projectPath, task, baseline, verification, admission) {
    if (task.state !== 'success') return;
    const entry = baseline?.entry ?? task.artifactEntry ?? artifactEntry(undefined, task.builderPlatform);
    const extra = entry && entry.file !== 'index.html' ? entry : {};
    try {
        if (!baseline) {
            if (verification) throw new Error('缺少产物检查基线');
            if (!entry) return;
            const result = inspectArtifact(projectPath, task, entry.file);
            if (result.status === 'failed' && entry.required === false) result.status = 'unknown';
            return { ...result, ...extra };
        }
        if (!task.id || task.builderPlatform !== baseline.platformId) throw new Error('BUILD_TASK_SCOPE_MISMATCH');
        assertTaskOutput(projectPath, task.outputPath, baseline.outputPath);
        if (!entry) return { ...genericOutput(projectPath, task, baseline), generic: true };
        const checked = verifyFile(projectPath, task, entry.file, baseline, verification);
        if (checked.status === 'passed' && verification?.checks.some(({ id }) => id === webDesktopMd5Id)) {
            const md5 = checkWebDesktopMd5(projectPath, task, admission, baseline, checked.readings);
            if (md5) checked.webDesktopMd5 = md5;
        }
        if (checked.status !== 'passed' && entry.required === false) {
            checked.status = 'unknown';
            checked.output = genericOutput(projectPath, task, baseline);
        }
        if (entry.file === 'manifest.json') {
            checked.package = { status: 'failed', reason: '缺少本轮生成的非空 .sp 包' };
            for (const file of packages(projectPath, task.outputPath)) {
                const result = verifyFile(projectPath, task, path.relative(task.outputPath, file), baseline);
                if (result.status === 'passed') { checked.package = result; break; }
                if (result.status === 'unknown') checked.package = result;
            }
        }
        return { ...checked, ...extra };
    } catch (error) {
        const reason = error.code || error.message;
        const status = !entry || entry.required === false ? 'unknown' : 'failed';
        return { status, nativeTaskId: task.id, ...extra, reason,
            ...(entry?.required === false && { output: { status, reason } }) };
    }
}

function inspectArtifact(projectPath, task, relative) {
    const file = path.join(task.outputPath, relative);
    try {
        assertProjectOutput(projectPath, path.dirname(file), { mustExist: true });
        const stat = lstatIfExists(file);
        if (!stat) throw new Error('BUILD_ARTIFACT_MISSING');
        if (!stat.isFile()) throw new Error('BUILD_ARTIFACT_NOT_FILE');
        if (!stat.size) throw new Error('BUILD_ARTIFACT_EMPTY');
        return { status: 'passed', path: file, size: Number(stat.size) };
    } catch (error) {
        return { status: 'failed', path: file, reason: error.code || error.message };
    }
}

module.exports = { assertProjectOutput, assertTaskOutput, checkWebEntryPoint, checkBuildArtifact, captureArtifacts, lstatIfExists };
