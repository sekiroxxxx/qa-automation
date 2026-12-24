'use strict';

const { createHash } = require('node:crypto');
const { lstat, readFile, realpath } = require('node:fs/promises');
const { accessSync, constants, statSync } = require('node:fs');
const { dirname, extname, isAbsolute, join, resolve } = require('node:path');
const { fileURLToPath } = require('node:url');

function sameLocalPath(left, right) {
    if (typeof left !== 'string' || typeof right !== 'string' || !left || !right) return false;
    const a = resolve(left);
    const b = resolve(right);
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

const isJsonPath = value => extname(value).toLowerCase() === '.json';

const agcConfigField = 'packages.huawei-agc.serviceConfigPath';
const agcPlatform = 'huawei-agc';
const agcConfigControl = 'field-package:huawei-agc:serviceConfigPath';

function problem(code, message, status = 'blocked') {
    return Object.assign(new Error(message), {
        code, agcMaterial: { status, reason: message }, ...(status === 'unknown' && { stopObservation: true }),
    });
}

function resolveAgcPath(value, projectPath) {
    if (value.startsWith('project://') && projectPath) return resolve(projectPath, value.slice('project://'.length));
    if (value.startsWith('file://')) {
        try { return fileURLToPath(value); }
        catch {
            const raw = value.slice('file://'.length);
            return process.platform === 'win32' && /^\/[A-Za-z]:/.test(raw) ? raw.slice(1) : raw;
        }
    }
    return value;
}

function selectAgcMaterial({ legacy, supplied, replaceExisting = false, projectPath }) {
    const hasSupplied = supplied !== undefined && supplied !== '';
    const issue = (hasSupplied && (typeof supplied !== 'string' || !isAbsolute(supplied) || !isJsonPath(supplied)))
        || (hasSupplied || legacy) && typeof replaceExisting !== 'boolean'
        ? 'AGC 材料需要完整本机 JSON 路径，替换选项需为布尔值' : undefined;
    if (legacy) {
        if (issue || typeof legacy.target !== 'string' || !legacy.target) throw new Error(issue || '旧用例没有指定 AGC 材料');
        const sourcePath = resolveAgcPath(legacy.target, projectPath);
        if (hasSupplied && !sameLocalPath(supplied, sourcePath))
            throw new Error('本轮 AGC 材料与旧用例中保存的文件不同');
        return { sourcePath, replaceExisting, required: true };
    }
    return hasSupplied ? issue ? { issue } : { sourcePath: supplied, replaceExisting } : undefined;
}

function previewAgcMaterial(material) {
    if (!material) return;
    let issue = material.issue;
    if (material.required && !isAbsolute(material.sourcePath) && !material.sourcePath.startsWith('project://'))
        issue = '旧用例指定的 AGC 文件路径无效';
    if (!issue && isAbsolute(material.sourcePath)) {
        try {
            if (!isJsonPath(material.sourcePath) || !statSync(material.sourcePath).isFile()) throw new Error();
            accessSync(material.sourcePath, constants.R_OK);
        } catch {
            issue = 'AGC 补充文件不是可读取的本机 JSON 文件';
        }
    }
    if (issue && material.required) throw new Error(issue);
    if (issue) return issue + '，执行时先检查工程现有配置';
}

async function entry(path) {
    try { return await lstat(path); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function prepareAgcMaterial({ projectPath, platformId, material, state: readState, importConfig, waitFor, beginWrite, finishWrite }) {
    if (!material) return { status: 'skipped', reason: 'AGC 配置交由 Builder 原生检查' };
    const unavailable = reason => {
        if (material.required) throw problem('AGC_MATERIAL_UNAVAILABLE', reason);
        return { status: 'skipped', reason: reason + '，由 Builder 检查工程配置' };
    };
    let current;
    try { current = await readState(); }
    catch { return unavailable('无法读取 Builder 的 AGC 配置状态'); }
    if (current.valid && !material.required) return { status: 'existing' };
    if (material.issue) return unavailable(material.issue);

    const requested = resolveAgcPath(material.sourcePath, projectPath);
    const source = isAbsolute(requested) && isJsonPath(requested) && await realpath(requested).catch(() => undefined);
    if (!source || !(await entry(source))?.isFile()) {
        return unavailable('QA 提供的 AGC 材料需要是可读取的本机 JSON 文件');
    }
    const contents = await readFile(source).catch(() => undefined);
    if (!contents) return unavailable('无法读取 QA 提供的 AGC 材料');
    if (current.valid) {
        const existing = current.path && await readFile(current.path).catch(() => undefined);
        if (existing?.equals(contents)) return { status: 'existing' };
        throw problem('AGC_MATERIAL_CONFLICT', '工程已有有效配置，但与旧用例明确指定的 AGC 文件不同');
    }

    const destination = join(projectPath, 'settings', 'agconnect-services.json');
    const settings = await entry(dirname(destination));
    const previous = await entry(destination);
    if (settings && !settings.isDirectory() || previous && !previous.isFile()) {
        throw problem('AGC_DESTINATION_UNVERIFIED', 'Builder 的 AGC 保存目标不是工程内的普通文件路径');
    }
    if (previous && !sameLocalPath(source, destination) && !material.replaceExisting) {
        throw problem('AGC_REPLACEMENT_REQUIRED', '工程内已有 AGC 配置，替换需要 QA 明确确认');
    }

    let started = false, cancelWrite;
    const write = { kind: 'agc', platformId, sha256: createHash('sha256').update(contents).digest('hex') };
    const confirmPath = async () => {
        const saved = await readState();
        if (!saved.valid || !sameLocalPath(saved.path, destination)) return false;
        write.pathVerified = true;
        return true;
    };
    try {
        await importConfig(source, () => {
            if (started) return;
            cancelWrite = beginWrite?.(write);
            started = true;
        });
        await waitFor(async () => {
            if (!await confirmPath()) return false;
            const imported = await readFile(destination).catch(() => undefined);
            return imported?.equals(contents);
        });
        finishWrite?.();
        return { status: 'imported' };
    } catch (error) {
        if (error.inputRefused) {
            cancelWrite?.();
            throw error;
        }
        if (started) {
            // A late read may corroborate the original destination. It
            // neither resends the import nor changes this failed run.
            if (!write.pathVerified) await confirmPath().catch(() => {});
            throw problem('AGC_IMPORT_UNCONFIRMED', 'AGC 导入已发起，无法确认 Builder 保存路径和文件内容', 'unknown');
        }
        if (error.agcMaterial || error.stopObservation || error.code === 'RUN_STOP_REQUESTED') throw error;
        throw problem('AGC_IMPORT_UNAVAILABLE', error.message.split('\n')[0]);
    }
}

function supportsAgcMaterial(schema) {
    const plugins = schema?.platformOptions?.plugins?.filter(plugin => plugin.optionsKey === 'packages.huawei-agc');
    if (plugins?.length !== 1) return false;
    const [plugin] = plugins;
    return plugin.pluginId === 'huawei-agc' && plugin.builtin === true && Boolean(plugin.views?.length)
        && Object.hasOwn(plugin.properties || {}, 'serviceConfigPath');
}

const agcMaterialEntry = {
    field: agcConfigField,
    control: agcConfigControl,
    title: 'AGC 服务配置文件',
    readState: 'agc-config-state',
    prepare: prepareAgcMaterial,
};

module.exports = {
    agcConfigField, agcPlatform, agcConfigControl, agcMaterialEntry, supportsAgcMaterial,
    prepareAgcMaterial, selectAgcMaterial, previewAgcMaterial,
};
