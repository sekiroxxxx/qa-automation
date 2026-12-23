'use strict';

const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { caseTemplate } = require('../configuration/case-templates');
const { lockedRemoteValue } = require('../configuration/main-bundle-configuration');
const { agcConfigField } = require('../configuration/agc-material');

// These layouts were verified against actual Creator outputs. Do not assume a
// different Creator version or a linked task has the same output contract.
const nativeEntry = { file: 'main.js', title: '原生工程启动脚本', required: false };
const subcontextEntry = { file: 'index.js', title: '开放数据域入口脚本', required: false };
const creator2Entries = new Map([
    ['huawei-agc', { file: 'frameworks/runtime-src/proj.android-studio/settings.gradle', title: 'AGC Gradle 工程配置' }],
    ['android', nativeEntry], ['ios', nativeEntry], ['mac', nativeEntry],
    ['wechatgame-subcontext', subcontextEntry], ['bytedance-subcontext', subcontextEntry],
]);
const agcEntry = { file: 'proj/settings.gradle', title: 'AGC Gradle 工程配置' };

function artifactEntry(version, platform) {
    if (['web-desktop', 'web-mobile'].includes(platform)) return { file: 'index.html', title: 'Web 入口 index.html' };
    if (platform === 'alipay-mini-game') return { file: 'game.json', title: '支付宝小游戏配置' };
    if (version?.startsWith('2.')) return creator2Entries.get(platform);
    if (platform === 'huawei-agc') return agcEntry;
    if (version === '3.8.8' && platform === 'android') return { file: 'proj/gradle.properties', title: 'Android Gradle 配置' };
    if (version === '3.8.4' && platform === 'openpaas') return { file: 'manifest.json', title: 'OpenPaaS Manifest' };
}

// Resolve linked values from the requested mode, never from the saved
// preferences or the task that is being checked.
function selectedFields(steps, aliases, includeDerived = true) {
    const fields = steps.filter(step => step.purpose !== agcConfigField).map(({ purpose, target }) =>
        ({ purpose, target, key: aliases?.[purpose]?.key || purpose }));
    const remote = lockedRemoteValue(fields.find(field => field.purpose === 'compression')?.target);
    if (includeDerived && remote !== undefined && !fields.some(field => field.purpose === 'remote'))
        fields.push({ purpose: 'remote', target: remote, key: aliases?.remote?.key || 'remote', derived: true });
    return fields;
}

const parameterStages = new Map([
    ['saved-parameters', { stage: 'saved', title: '工程保存值' }],
    ['native-admission', { stage: 'native-admission', title: '原生入队参数' }],
    ['native-parameters', { stage: 'native-parameter', title: '原生任务终态参数' }],
]);

function verificationFor(version, { platform: { platformId }, steps }) {
    const entry = artifactEntry(version, platformId);
    const checks = [{ id: 'native-build', title: '原生构建', required: true, expected: 'success' }];
    const uncovered = [];
    const aliases = caseTemplate({ creatorVersion: version, adapter: 'creator' + version?.[0] });
    const fields = selectedFields(steps, aliases);
    const values = new Map(fields.map(field => [field.purpose, field.target]));
    if (fields.length) {
        const expected = Object.fromEntries(fields.map(field => [field.key, field.target]));
        for (const [id, { title }] of parameterStages) checks.push({ id, title, required: true, expected });
    }
    if (entry) {
        checks.push({ id: entry.file === 'index.html' ? 'artifact.index-html' : 'artifact.entry',
            title: entry.title + ' · 本任务新增或改写的非空文件', required: entry.required !== false, expected: entry.file });
    }
    if (!entry || entry.required === false)
        checks.push({ id: 'artifact.output', title: '任务输出目录', required: true, expected: '存在本轮写入的非空文件' });
    function compare(field, id, title, format = String) {
        if (values.has(field)) {
            checks.push({ id, title, required: true, expected: format(values.get(field)) });
            values.delete(field);
        } else uncovered.push(title + '（未指定独立预期）');
    }
    if (version === '3.8.4' && platformId === 'web-desktop') {
        compare('name', 'artifact.title', 'index.html 唯一标题', name => 'Cocos Creator | ' + name);
    } else if (entry?.file === 'proj/gradle.properties') {
        compare('packages.android.packageName', 'artifact.package', 'Gradle APPLICATION_ID');
        compare('packages.android.apiLevel', 'artifact.sdk', 'Gradle PROP_TARGET_SDK_VERSION', value => String(value).replace(/^android-/, ''));
    } else if (entry?.file === 'manifest.json') {
        compare('packages.openpaas.appid', 'artifact.game', 'Manifest gameId');
        checks.push({ id: 'artifact.sp', title: 'dist/*.sp', required: true, expected: '本任务新增或改写的非空包' });
        uncovered.push('.sp 包内内容');
    } else uncovered.push('此版本和平台的产物内容');
    if (values.size) uncovered.push('未核对产物中的字段 ' + [...values.keys()].join('、'));
    return { checks, ...(uncovered.length && { uncovered }) };
}

function htmlTitle(html) {
    const source = html.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
    const matches = [...source.matchAll(/<title\b[^>]*>([^<]*)<\/title\s*>/gi)];
    if (matches.length !== 1) throw new Error('HTML 标题数量为 ' + matches.length);
    const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
    return matches[0][1].trim().replace(/&(amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);/g, (_, key) =>
        entities[key] ?? String.fromCodePoint(Number(key.slice(1).replace(/^x/, '0x'))));
}

function gradleValue(text, key) {
    const lines = text.split(/\r?\n/).filter(line => new RegExp('^\\s*' + key + '(?:\\s|:|=|$)').test(line));
    if (lines.length !== 1) throw new Error(key + ' 缺失或重复');
    const match = lines[0].trim().match(/^\w+\s*=\s*([^\s\\]+)$/);
    if (!match) throw new Error(key + ' 格式无法确认');
    return match[1];
}

function readContent(verification, text) {
    const readers = {
        'artifact.title': () => htmlTitle(text),
        'artifact.package': () => gradleValue(text, 'APPLICATION_ID'),
        'artifact.sdk': () => gradleValue(text, 'PROP_TARGET_SDK_VERSION'),
        'artifact.game': () => {
            let game;
            try { game = JSON.parse(text).gameId; } catch { throw new Error('Manifest 无法解析'); }
            if (typeof game !== 'string' && !Number.isSafeInteger(game)) throw new Error('gameId 缺失或格式无效');
            return String(game);
        },
    };
    return verification.checks.filter(check => Object.hasOwn(readers, check.id)).map(({ id }) => {
        try {
            if (text === undefined) throw new Error('文件超过 8 MiB，未解析字段');
            return { id, actual: readers[id]() };
        } catch (error) {
            return { id, reason: error.message };
        }
    });
}

// Use the same stage readings for member details, group verdicts and the CLI.
// A terminal snapshot must never stand in for a missing admission snapshot.
function fieldReading({ configuration, submission, task }, key, stage, target) {
    const issue = configuration?.fieldIssues?.find(item => item.field === key && item.stage === stage);
    const receipt = submission?.receipt;
    let actual;
    if (stage === 'saved') {
        if (!configuration?.controls || configuration.controls[key] !== undefined ||
            configuration.requirements?.some(req => req.key === key) || issue) actual = configuration?.saved?.[key];
    } else if (stage === 'native-admission') {
        if (receipt?.id && receipt.id === task?.id) actual = receipt.parameters?.[key];
    } else if (stage === 'native-parameter') {
        if (task?.id && ['success', 'failed'].includes(task.state) && task !== receipt &&
            (!receipt || receipt.id === task.id)) actual = task.parameters?.[key];
    } else if (stage === 'control') actual = configuration?.controls?.[key];
    actual = issue?.actual ?? actual;
    const status = actual === undefined ? 'unknown' : !issue && isDeepStrictEqual(actual, target) ? 'passed' : 'failed';
    return { status, actual, reason: issue?.reason };
}

function parameterResult(result, stage, row) {
    const actual = {}, reasons = [];
    let status = 'passed';
    for (const [key, target] of Object.entries(result.expected)) {
        const reading = fieldReading(row, key, stage, target);
        if (reading.actual !== undefined) actual[key] = reading.actual;
        if (reading.status === 'passed') continue;
        if (status !== 'failed') status = reading.status;
        reasons.push(key + ' · ' + (reading.reason || (reading.status === 'unknown' ? '未取得本任务的值' : '与预期不符')));
    }
    return { ...result, actual, status, ...(reasons.length && { reason: result.title + ' · ' + reasons.join('、') }) };
}

function fileResult(result, task, file) {
    const { id, expected } = result;
    if (!file) return { ...result, status: 'unknown', reason: '未取得产物检查结果' };
    const actual = [file.path, file.size && file.size + ' 字节'].filter(Boolean).join(' · ');
    if (file.status !== 'passed') return { ...result, status: file.status === 'failed' ? 'failed' : 'unknown',
        ...(actual && { actual }), ...(file.reason && { reason: file.reason }) };
    if (typeof task?.id !== 'string' || !task.id || !file.nativeTaskId ||
        typeof task.outputPath !== 'string' || !path.isAbsolute(task.outputPath) ||
        typeof file.path !== 'string' || !path.isAbsolute(file.path) || !Number.isSafeInteger(file.size) || file.size <= 0)
        return { ...result, status: 'unknown', reason: '缺少原生任务、输出路径或非空产物证据' };
    if (file.nativeTaskId !== task.id) return { ...result, status: 'failed', reason: '产物不属于本组原生任务' };
    const relative = path.relative(task.outputPath, file.path);
    if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep) ||
        (id === 'artifact.sp' && (path.dirname(relative) !== 'dist' || !relative.endsWith('.sp'))) ||
        (['artifact.index-html', 'artifact.entry'].includes(id) &&
            (relative !== path.normalize(expected) || (file.file !== undefined && file.file !== expected))))
        return { ...result, status: 'failed', actual, reason: '产物路径与本任务预定文件不符' };
    return { ...result, status: 'passed', actual };
}

function evaluateChecks(verification, task, entry, { configuration, submission } = {}) {
    let primary;
    return verification.checks.map(({ id, title, expected }) => {
        const result = { id, title, expected };
        if (id === 'native-build') return { ...result, actual: task?.state, status: task?.state === 'success'
            ? 'passed' : task?.state === 'failed' ? 'failed' : 'unknown' };
        if (parameterStages.has(id))
            return parameterResult(result, parameterStages.get(id).stage, { configuration, submission, task });
        if (id === 'artifact.index-html' || id === 'artifact.entry') {
            primary = fileResult(result, task, entry);
            return primary;
        }
        if (id === 'artifact.sp') return fileResult(result, task, entry?.package);
        if (id === 'artifact.output') {
            if (primary && entry?.status === 'passed') return { ...primary, ...result };
            return fileResult(result, task, primary ? entry?.output : entry);
        }
        const matches = entry?.readings?.filter(check => check.id === id) ?? [];
        if (matches.length !== 1 || primary?.status !== 'passed')
            return { ...result, status: 'unknown', reason: '缺少唯一且归属明确的产物读数' };
        const { actual, reason } = matches[0];
        return { ...result, status: !reason && actual === expected ? 'passed' : 'failed',
            ...(actual !== undefined && { actual }), ...(reason && { reason }) };
    });
}

function requiredFailure(verification, results) {
    const problems = results.filter((check, index) => verification.checks[index].required && check.status !== 'passed');
    return problems.find(check => check.status === 'failed') || problems[0];
}

module.exports = { creator2Entries, agcEntry, artifactEntry, verificationFor, readContent, evaluateChecks,
    selectedFields, fieldReading, requiredFailure };
