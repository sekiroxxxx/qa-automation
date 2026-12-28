import { realpath, stat } from 'node:fs/promises';
import { deadline, waitFor, withDeadline } from '../../../connectors/launcher/common.mjs';
import { fileUrlToPathKey, isAbsolutePath, sameInstallation, samePath } from '../../../shared/platform-paths.mjs';

const sameOptionalPath = (left, right) => (!left && !right) || samePath(left, right);

const tools = [
    { field: 'sdkPath', preference: 'androidSDK', title: 'Android SDK' },
    { field: 'ndkPath', preference: 'androidNDK', title: 'Android NDK' },
];
const pending = new Map();
// At most one current global preference per registered owner (program/android).
const sdkChanges = new Map();

function toolResult(tool, status, path = '', error) {
    return { title: tool.title + ' · ' + (error || path),
        values: { field: tool.field, status, path, ...(error && { error }) } };
}

export function androidToolsResult(items) {
    const confirmed = items.filter(item => ['saved', 'read'].includes(item.values.status)).length;
    const unknown = items.some(item => ['unknown', 'skipped'].includes(item.values.status));
    const message = unknown ? 'Android 工具路径写入待确认'
        : confirmed === items.length ? 'Creator 已回读 Android 工具路径'
            : confirmed ? '部分 Android 工具路径未能确认' : 'Creator 未能确认 Android 工具路径';
    return { message, items };
}

async function verifiedDirectory(path) {
    if (typeof path !== 'string' || !isAbsolutePath(path)) return;
    const resolved = await realpath(path).catch(() => undefined);
    if (resolved && (await stat(resolved).catch(() => undefined))?.isDirectory()) return resolved;
}

async function sameDirectory(left, right) {
    if (left === right) return true;
    const [a, b] = await Promise.all([verifiedDirectory(left), verifiedDirectory(right)]);
    return !!a && a === b;
}

export async function inspectAndroidToolPaths(input) {
    const fields = tools.flatMap(tool => {
        const path = input?.[tool.field];
        return path === undefined || path === '' ? [] : [{ ...tool, path }];
    });
    if (!fields.length) throw new Error('请至少提供一个 Android SDK 或 NDK 目录');
    const requested = [], rejected = [];
    for (const field of fields) {
        if (typeof field.path !== 'string' || !isAbsolutePath(field.path)) {
            rejected.push(toolResult(field, 'failed', '', '需要完整目录路径'));
            continue;
        }
        const path = await verifiedDirectory(field.path);
        if (!path) rejected.push(toolResult(field, 'failed', '', '目录不存在或无法读取'));
        else requested.push({ ...field, path });
    }
    return { requested, rejected };
}

// Runs in the editor. The program message service and the package storing
// a preference are independent. A migrated profile can still contain both.
async function accessToolProfile(input) {
    const reading = typeof input === 'string';
    const key = reading ? input : input.key;
    const owners = () => Editor.Package.getPackages({ enable: true }).filter(pkg => {
        const registration = pkg.info?.contributions?.program;
        // 3.7.2 registers keys directly, newer Android packages use properties.
        const fields = registration?.properties ?? registration;
        return !pkg.invalid && fields && Object.prototype.hasOwnProperty.call(fields, key);
    });
    const registrations = owners();
    const owner = registrations.length === 1 && registrations[0].name;
    if (owner !== 'program' && owner !== 'android') return null;
    if (!reading) {
        if (owner !== input.owner) return null;
        // Only the path belongs to this request. Preserve other live options.
        let current;
        try { current = await Editor.Profile.getConfig(owner, key, 'global') ?? null; }
        catch { return null; }
        const live = owners();
        if (live.length !== 1 || live[0].name !== owner ||
            (current !== null && (typeof current !== 'object' || Array.isArray(current))) ||
            current?.path !== input.previousPath) return null;
        try { await Editor.Profile.setConfig(owner, key, { ...current, path: input.path }, 'global'); return {}; }
        catch { return { error: 'Creator 返回工具路径写入失败，请重新查询已保存的设置' }; }
    }
    const config = await Editor.Profile.getConfig(owner, key, 'global') ?? null;
    let localPath;
    try {
        const local = await Editor.Profile.getConfig(owner, key, 'local');
        if (typeof local?.path === 'string') localPath = local.path;
    } catch { /* Only query-program-info establishes the running value. */ }
    return { owner, config, projectOverride: localPath !== undefined, localPath };
}

function readConfig(connection, key) {
    return withDeadline(() => connection.page.evaluate(accessToolProfile, key), deadline(5000), 'android-tools-readback');
}

function preferenceResult(tool, status, preference, error) {
    const item = toolResult(tool, status, preference?.config?.path ?? '', error);
    if (preference?.projectOverride) {
        item.values.projectOverride = true;
        item.title += '（此工程有局部路径配置，已保留）';
    }
    return item;
}

// The launcher verifies the editor page inside the selected installation.
// Keep its exact file, excluding transient URL parameters, across a restart.
function editorFile(page) {
    const url = page?.url?.();
    if (typeof url !== 'string') return undefined;
    const key = fileUrlToPathKey(url);
    if (key) return key;
    const posix = fileUrlToPathKey(url, 'posix');
    return posix ? (process.platform === 'win32' ? posix.toLowerCase() : posix) : undefined;
}

// Pin the page for the whole operation. A reconnect may retain the same
// project path, so checking the path alone cannot authorize another write.
function toolConnection(session, target = {}) {
    const page = session.page;
    const { pid, actualVersion, projectPath, connectionGeneration, creatorPath } = session.status();
    const identity = { pid, actualVersion, projectPath, creatorPath: creatorPath ?? session.creatorPath ?? target.creatorPath,
        file: editorFile(page) };
    if ((target.version && target.version !== session.version) || (actualVersion && actualVersion !== session.version) ||
        (target.projectPath && projectPath && !samePath(target.projectPath, projectPath)))
        throw new Error('Android 工具设置与当前 Creator 版本或工程不匹配');
    function check() {
        const now = session.status();
        if (now.state !== 'connected' || session.page !== page || page?.isClosed?.() || now.pid !== pid ||
            now.connectionGeneration !== connectionGeneration || now.actualVersion !== actualVersion || !sameOptionalPath(now.projectPath, projectPath) ||
            (now.creatorPath || creatorPath ? !sameInstallation(now.creatorPath, creatorPath) : false) || editorFile(page) !== identity.file)
            throw new Error('读取或应用工具路径期间 Creator 会话已变化，请重新核对');
    }
    return { page, check, identity, identified: Boolean(actualVersion && projectPath) };
}

async function runtimeReading(page, tool, path, localPath) {
    const runtime = await withDeadline(() => page.evaluate(async key => {
        const info = await Editor.Message.request('program', 'query-program-info', key);
        return typeof info?.path === 'string' ? info.path : null;
    }, tool.preference), deadline(5000), 'android-tools-query').catch(() => null);
    return { runtimeStatus: typeof runtime !== 'string' || path === undefined ? 'unknown'
        : !runtime ? 'unset' : await sameDirectory(path, runtime) ? 'matched' : 'different',
        ...(typeof runtime === 'string' && { runtimePath: runtime }),
        ...(runtime && await sameDirectory(runtime, localPath) && { usesProjectPath: true }) };
}

// An explicit settings query is passive. In particular it must not settle a
// pending write, refresh a form, start Creator or assume a working toolchain.
export async function queryAndroidTools(session) {
    const version = /^3\.(\d+)\./.exec(session?.version || '');
    if (!version || Number(version[1]) < 7 || session.status?.().state !== 'connected' || !session.page)
        throw new Error('需要已接入的 Creator 3.7 或以上 3.x 会话才能读取 Android 工具路径');
    const connection = toolConnection(session);
    const items = await Promise.all(tools.map(async tool => {
        const preference = await readConfig(connection, tool.preference).catch(() => undefined);
        connection.check();
        const config = preference?.config;
        const readable = !!preference && (config == null || typeof config === 'object' && !Array.isArray(config)
            && (config.path == null || typeof config.path === 'string'));
        const path = readable ? config?.path || '' : '';
        const status = pending.has(tool.field) ? 'pending' : !readable ? 'unknown' : path ? 'read' : 'unset';
        const result = preferenceResult(tool, status, readable ? preference : undefined,
            status === 'pending' ? '上次写入仍待确认' : !readable ? '无法确认工具路径的配置归属或保存值' : undefined);
        if (connection.identified && readable && tool.field === 'sdkPath') result.values.profileOwner = preference.owner;
        if (status === 'unset') result.title = tool.title + ' · 全局路径未设置';
        Object.assign(result.values, await runtimeReading(connection.page, tool, readable ? path : undefined, preference?.localPath));
        return result;
    }));
    connection.check();
    return { message: 'Android 工具路径查询完成，工具链可用性仍需在 Builder 核验', items };
}

function recordChange(tool, operation, readback) {
    const path = readback.config?.path ?? '';
    if (tool.field !== 'sdkPath' || sameOptionalPath(path, operation.previous)) return;
    const revision = (sdkChanges.get(readback.owner)?.revision ?? 0) + 1;
    sdkChanges.set(readback.owner, { path, revision });
}

function settle(tool, operation, readback) {
    if (!readback || readback.owner !== operation.profileOwner ||
        (!operation.acknowledged && !samePath(readback.config?.path, operation.expected))) return false;
    if (pending.get(tool.field) === operation) {
        pending.delete(tool.field);
        recordChange(tool, operation, readback);
    }
    return true;
}

function replacesExitedWriter(operation, session, connection) {
    const prior = operation.identity, next = connection.identity;
    let old;
    try { old = operation.owner.status(); } catch { return false; }
    const now = session.status();
    if (old?.state !== 'closed' || old.processState !== 'closed' || old.pid !== prior.pid ||
        now.state !== 'connected' || now.processState !== 'running' || !connection.page || connection.page.isClosed?.() ||
        !Number.isSafeInteger(prior.pid) || prior.pid <= 0 || !Number.isSafeInteger(next.pid) || next.pid <= 0 || prior.pid === next.pid ||
        !connection.identified || !samePath(prior.projectPath, next.projectPath) || prior.actualVersion !== next.actualVersion) return false;
    if (prior.creatorPath && next.creatorPath && !sameInstallation(prior.creatorPath, next.creatorPath)) return false;
    return prior.file || next.file ? prior.file === next.file
        : Boolean(prior.creatorPath && isAbsolutePath(prior.creatorPath) && sameInstallation(prior.creatorPath, next.creatorPath));
}

async function settlePending(session, target) {
    await Promise.all(tools.map(async tool => {
        const operation = pending.get(tool.field);
        if (!operation) return;
        const replacement = operation.owner !== session;
        const connection = toolConnection(session, target);
        if (replacement && !replacesExitedWriter(operation, session, connection)) return;
        connection.check();
        const readback = await readConfig(connection, tool.preference).catch(() => undefined);
        connection.check();
        if (!readback || readback.owner !== operation.profileOwner) return;
        if (!replacement) return settle(tool, operation, readback);
        // This establishes the new baseline only. Never acknowledge the old
        // operation from the new process, even when its path matches.
        const config = readback?.config;
        if (config !== null && (Array.isArray(config) || typeof config?.path !== 'string' || (config.path && !isAbsolutePath(config.path)))) return;
        if (pending.get(tool.field) !== operation || !replacesExitedWriter(operation, session, connection)) return;
        pending.delete(tool.field);
        recordChange(tool, operation, readback);
    }));
}

export async function readAndroidToolState(session, target) {
    await settlePending(session, target);
    const state = { sdkRevision: 0, pending: [...pending.keys()] };
    if (!sdkChanges.size || pending.has('sdkPath')) return state;
    const connection = toolConnection(session, target);
    const sdk = tools[0];
    const profile = await readConfig(connection, sdk.preference).catch(() => undefined);
    connection.check();
    const change = sdkChanges.get(profile?.owner);
    if (!change) return state;
    state.sdkRevision = change.revision;
    if (!sameOptionalPath(change.path, profile.config?.path ?? '')) return state;
    if (profile.localPath) {
        const runtime = await runtimeReading(connection.page, sdk, change.path, profile.localPath);
        connection.check();
        if (runtime.usesProjectPath) return state;
    }
    return { ...state, profileOwner: profile.owner };
}

async function writeToolPath(session, connection, tool, before) {
    const waiting = () => toolResult(tool, pending.has(tool.field) ? 'unknown' : 'skipped', '',
        'Creator 的上一项工具路径写入待确认');
    if (pending.size) return waiting();
    connection.check();
    if (!before) return toolResult(tool, 'failed', '', '无法确认 Creator 工具路径的配置归属或保存值，未写入');
    const current = before.config;
    if (current != null && (typeof current !== 'object' || Array.isArray(current) ||
        (current.path != null && typeof current.path !== 'string'))) {
        return toolResult(tool, 'failed', '', 'Creator 的工具路径配置格式不受支持');
    }
    const unchanged = await sameDirectory(current?.path, tool.path);
    connection.check();
    if (unchanged) {
        const live = await readConfig(connection, tool.preference).catch(() => undefined);
        connection.check();
        if (!live || live.owner !== before.owner) return toolResult(tool, 'failed', '', '无法核实当前配置归属，未写入');
        if (live.config?.path !== current.path)
            return preferenceResult(tool, 'failed', live, '工具路径在配置期间已变化，已保留当前值');
        const item = preferenceResult(tool, 'read', live);
        item.title += '（读到相同路径，本次未写入）';
        return { ...item, localPath: live.localPath };
    }
    if (pending.size) return waiting();

    const operation = { owner: session, identity: connection.identity, profileOwner: before.owner,
        expected: tool.path, previous: current?.path ?? '', acknowledged: false };
    pending.set(tool.field, operation);
    const writing = connection.page.evaluate(accessToolProfile,
        { owner: before.owner, key: tool.preference, previousPath: current?.path, path: tool.path })
        .then(result => {
            if (result === null) {
                operation.notIssued = true;
                if (pending.get(tool.field) === operation) pending.delete(tool.field);
                return;
            }
            operation.acknowledged = true;
            operation.error = result.error;
        }, () => {});
    await withDeadline(() => writing, deadline(15000), 'android-tools-configuration').catch(() => {});
    connection.check();
    if (operation.notIssued) return toolResult(tool, 'failed', '', '工具路径的配置归属或原值无法核实，未写入');
    const saved = await readConfig(connection, tool.preference).catch(() => undefined);
    connection.check();
    const confirmed = settle(tool, operation, saved);
    const error = operation.error || (!samePath(saved?.config?.path, tool.path) ? 'Creator 未保存所选路径' : undefined);
    const item = confirmed ? preferenceResult(tool, error ? 'failed' : 'saved', saved, error)
        : toolResult(tool, 'unknown', '', '写入已发起，尚无法确认 Creator 保存的路径');
    if (tool.field === 'sdkPath') Object.assign(item.values, { profileOwner: before.owner, previousPath: operation.previous });
    return { ...item, localPath: saved?.localPath };
}

export async function configureAndroidTools(session, input, inspected) {
    const { requested, rejected } = inspected || await inspectAndroidToolPaths(input);
    if (!requested.length) return androidToolsResult(rejected);
    const version = /^3\.(\d+)\./.exec(session.version || '');
    if (session.status().state !== 'connected' || !session.page || !version || Number(version[1]) < 7) {
        throw new Error('当前 Creator 会话无法使用此 Android 工具设置入口');
    }
    const connection = toolConnection(session, input);
    const until = deadline(45000);
    await waitFor(async () => {
        connection.check();
        try {
            await withDeadline(() => connection.page.evaluate(key =>
                Editor.Message.request('program', 'query-program-info', key), requested[0].preference), until, 'android-tools-ready');
            return true;
        } catch (error) {
            if (!error.message.includes('Message does not exist: program - query-program-info')) throw error;
            return false;
        }
    }, until, 'android-tools-ready');
    connection.check();
    const unresolved = new Map(pending);
    await settlePending(session, input);
    // Capture both targets before changing either. A user may edit NDK while
    // the SDK save is awaiting its acknowledgement.
    const baseline = await Promise.all(requested.map(tool =>
        readConfig(connection, tool.preference).catch(() => undefined)));
    connection.check();
    const items = [...rejected];
    for (const [index, field] of requested.entries()) {
        const prior = unresolved.get(field.field);
        if (prior && prior.owner !== session && !pending.has(field.field)) {
            items.push(toolResult(field, 'unknown', '', '已核实新进程的配置，原写入结果未知，本次未重发'));
            continue;
        }
        let item;
        try {
            connection.check();
            const { localPath, ...result } = await writeToolPath(session, connection, field, baseline[index]);
            item = result;
            items.push(item);
            connection.check();
            // A failed write may still have changed Creator's cached SDK.
            const changed = item.values.status === 'failed' && item.values.previousPath !== undefined &&
                !sameOptionalPath(item.values.path, item.values.previousPath);
            if (!connection.identified || (!changed && !['saved', 'read'].includes(item.values.status))) continue;
            const runtime = await runtimeReading(connection.page, field, item.values.path, localPath);
            connection.check();
            Object.assign(item.values, runtime);
            if (runtime.runtimeStatus === 'different') item.title += '（当前运行路径不同：' + runtime.runtimePath + '）';
            else if (runtime.runtimeStatus === 'unset') item.title += '（运行路径未设置）';
            else if (runtime.runtimeStatus === 'unknown') item.title += '（运行路径未核实）';
        } catch (error) {
            const issued = pending.get(field.field)?.owner === session;
            if (!item && !issued && index === 0) throw error;
            if (!item) items.push(toolResult(field, issued ? 'unknown' : 'skipped', '',
                issued ? '写入后会话中断，结果待确认' : '会话中断，未执行写入'));
            for (const rest of requested.slice(index + 1)) items.push(toolResult(rest, 'skipped', '', '会话中断，未执行写入'));
            break;
        }
    }
    return androidToolsResult(tools.flatMap(tool => items.filter(item => item.values.field === tool.field)));
}
