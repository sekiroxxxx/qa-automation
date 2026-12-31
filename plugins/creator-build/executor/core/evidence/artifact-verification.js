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
const webDesktopMd5Id = 'artifact.web-desktop-md5';
const webDesktopMd5Title = 'Web Desktop 入口 MD5 核验或不适用依据';
const webDesktopEntryScript = /^index(?:\.([0-9a-f]{5}))?\.js$/;

function supportsWebDesktopMd5(version, platformId) {
    return platformId === 'web-desktop' && (version === '3.8.7' || version === '3.8.8');
}

function webDesktopMd5Scope({ templateBefore, templateAfter, debugAdmission, debugTerminal }) {
    if (typeof debugTerminal !== 'boolean' || debugAdmission !== debugTerminal)
        return { reason: '缺少一致的本任务调试模式证据' };
    if (debugTerminal) return { applicable: false, reason: '本任务的原生入队与终态均为调试构建' };
    if (templateBefore === templateAfter && ['index.ejs', 'index.html'].includes(templateAfter))
        return { applicable: false, reason: '提交前和终态均存在项目替换入口 build-templates/web-desktop/' + templateAfter };
    if (templateBefore !== 'default' || templateAfter !== 'default')
        return { reason: '无法确认提交前后均使用默认 Web Desktop 模板' };
    return { applicable: true };
}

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
    if (supportsWebDesktopMd5(version, platformId)) {
        const target = values.get('md5');
        if (typeof target === 'boolean') {
            checks.push({ id: webDesktopMd5Id, title: webDesktopMd5Title, required: true, expected: target });
            uncovered.push('非默认模板、调试构建，以及入口脚本和引用以外的 Web 内容与缓存行为');
            values.delete('md5');
        } else uncovered.push(webDesktopMd5Title + '（未指定独立预期）');
    } else if (version === '3.8.4' && platformId === 'web-desktop') {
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

// Inside <!-- <script> ... the first </script> only leaves the double
// escaped state. Never expose its following text to the title scanner.
function afterScript(html, start) {
    const markers = /<!--|-->|<\/?script(?=[\t\n\f\r />])/gi;
    markers.lastIndex = start;
    let escaped = false, doubleEscaped = false;
    for (let marker; (marker = markers.exec(html));) {
        const value = marker[0].toLowerCase();
        if (value === '<!--') escaped = true;
        else if (value === '-->') escaped = doubleEscaped = false;
        else if (value === '<script') doubleEscaped = escaped;
        else if (doubleEscaped) doubleEscaped = false;
        else {
            const close = /[\t\n\f\r ]*>/y;
            close.lastIndex = markers.lastIndex;
            if (close.test(html)) return close.lastIndex;
            throw new Error('无法核实 HTML 标题所在的脚本边界');
        }
    }
    return html.length;
}

function htmlTitle(html) {
    // Only document titles count. Skip quoted attributes and raw text as
    // units so markup inside them cannot open or close a template.
    const tags = /<!--[\s\S]*?(?:-->|$)|<(\/?)([a-z][^\s/>]*)(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi;
    const titles = [], containers = [];
    for (let token; (token = tags.exec(html));) {
        if (!token[2]) continue;
        const tag = token[2].toLowerCase();
        if (['template', 'svg', 'math'].includes(tag)) {
            if (token[1]) {
                if (containers.at(-1) === tag) containers.pop();
            } else {
                // In <svg attr=value/> the slash belongs to the unquoted value.
                const selfClosing = token[0].endsWith('/>') && !/=\s*[^\s"'>]*\/>$/.test(token[0]);
                if (tag === 'template' || !selfClosing) containers.push(tag);
            }
            continue;
        }
        if (token[1]) continue;
        if (tag === 'plaintext') break;
        if (tag === 'script') {
            tags.lastIndex = afterScript(html, tags.lastIndex);
            continue;
        }
        if (!['title', 'textarea', 'style', 'noscript', 'iframe', 'noembed', 'noframes', 'xmp'].includes(tag)) continue;
        const end = new RegExp('</' + tag + '\\s*>', 'ig');
        end.lastIndex = tags.lastIndex;
        const close = end.exec(html);
        if (!close) break;
        if (tag === 'title' && !containers.length) titles.push(html.slice(tags.lastIndex, close.index));
        tags.lastIndex = end.lastIndex;
    }
    if (titles.length !== 1) throw new Error('HTML 标题数量为 ' + titles.length);
    // Decode once: &amp;copy; denotes literal &copy;. Do not mistake an
    // unsupported character reference for proof of a literal project name.
    const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", copy: '©' };
    return titles[0].trim().replace(/&([a-z][a-z0-9]+|#\d+|#x[\da-f]+)(;?)/gi, (_, key, semicolon) => {
        if (semicolon && Object.hasOwn(entities, key)) return entities[key];
        if (semicolon && key.startsWith('#')) {
            const point = Number(key.slice(1).replace(/^x/i, '0x'));
            if (point > 0 && point <= 0x10ffff && !(point >= 0x80 && point <= 0x9f) &&
                !(point >= 0xd800 && point <= 0xdfff)) return String.fromCodePoint(point);
        }
        throw new Error('无法核实 HTML 标题中的字符引用');
    });
}

function gradleValue(text, key) {
    const lines = text.split(/\r?\n/).filter(line => new RegExp('^\\s*' + key + '(?:\\s|:|=|$)').test(line));
    if (lines.length !== 1) throw new Error(key + ' 缺失或重复');
    const match = lines[0].trim().match(/^\w+\s*=\s*([^\s\\]+)$/);
    if (!match) throw new Error(key + ' 格式无法确认');
    return match[1];
}

function webDesktopImport(html) {
    // The two installed templates place one active bootstrap at the end
    // of the body. Reject text and inert containers outside that layout.
    const source = html.replace(/<!--[\s\S]*?-->|<title>[^<]*<\/title\s*>/gi, '');
    const inactive = /<(?:template|textarea|title|style|noscript|xmp|iframe|noembed|noframes|plaintext)\b/i;
    const document = !inactive.test(source) &&
        source.match(/^\s*<!doctype html>\s*<html>\s*<head>([\s\S]*?)<\/head>\s*<body>([\s\S]*?)<\/body>\s*<\/html>\s*$/i);
    const body = document && !/<script\b/i.test(document[1]) && document[2].trimEnd();
    const scripts = [...(body || '').matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)]
        .filter(([, , body]) => body.trim());
    const [bootstrap] = scripts;
    const match = scripts.length === 1 && bootstrap.index + bootstrap[0].length === body.length && !bootstrap[1].trim() &&
        bootstrap[2].trim().match(/^System\.import\((['"])\.\/([^'"]+)\1\)\.catch\(function\(err\) \{ console\.error\(err\); \}\);?$/);
    if (!match || !webDesktopEntryScript.test(match[2])) throw new Error('未找到唯一的默认 Web Desktop 入口脚本引用');
    return match[2];
}

function readContent(verification, text) {
    const readers = {
        [webDesktopMd5Id]: () => webDesktopImport(text),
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

function webDesktopMd5Result(result, task, admission, primary, entry) {
    if (primary?.status !== 'passed') return { ...result, status: 'unknown', reason: '未确认本任务的 index.html' };
    const evidence = entry.webDesktopMd5;
    const scope = evidence?.scope;
    if (!scope || admission?.id !== task.id || admission.outputPath !== task.outputPath ||
        scope.debugAdmission !== admission.artifactDebug || scope.debugTerminal !== task.artifactDebug)
        return { ...result, status: 'failed', reason: '缺少本任务的入口 MD5 适用范围或原生回执' };
    const { applicable, reason: scopeReason } = webDesktopMd5Scope(scope);
    // This required result establishes either a content verdict or a proven
    // exclusion. A missing read must not be mistaken for an exclusion.
    if (applicable === false) return { ...result, status: 'passed', actual: '不适用（未核对入口脚本 MD5）', reason: scopeReason };
    if (applicable !== true || !evidence.script)
        return { ...result, status: 'failed', reason: scopeReason || evidence.reason || '缺少本任务的入口脚本核验证据' };
    const references = entry.readings?.filter(({ id }) => id === webDesktopMd5Id) ?? [];
    const name = references.length === 1 && references[0].actual;
    const match = typeof name === 'string' && name.match(webDesktopEntryScript);
    if (!match) return { ...result, status: 'failed', reason: '缺少唯一的入口脚本读数' };
    const script = fileResult({ ...result, id: 'artifact.entry', expected: name }, task, evidence.script);
    if (script.status !== 'passed') return { ...result, status: 'failed', reason: script.reason || '未确认本任务的入口脚本' };
    const actual = match[1] !== undefined;
    const reason = actual !== result.expected ? '入口脚本的指纹文件名与 MD5 缓存预期不符' :
        actual && match[1] !== evidence.script.md5Prefix ? '入口脚本指纹与该文件内容不符' : undefined;
    return { ...result, actual, status: reason ? 'failed' : 'passed', ...(reason && { reason }) };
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
        if (id === webDesktopMd5Id) return webDesktopMd5Result(result, task, submission?.receipt, primary, entry);
        const matches = entry?.readings?.filter(check => check.id === id) ?? [];
        if (matches.length !== 1 || primary?.status !== 'passed')
            return { ...result, status: 'unknown', reason: '缺少唯一且归属明确的产物读数' };
        const { actual, reason } = matches[0];
        return { ...result, status: !reason && actual === expected ? 'passed' : 'failed',
            ...(actual !== undefined && { actual }), ...(reason && { reason }) };
    });
}

function evaluateReportedChecks(verification, row) {
    return evaluateChecks(verification, row.task, row.artifactCheck, row).map(check => {
        if (check.id !== webDesktopMd5Id) return check;
        const reports = row.checks?.filter(({ id }) => id === check.id) ?? [];
        if (reports.length !== 1)
            return { ...check, status: 'failed', reason: reports.length ? '入口 MD5 核验结果重复' : '未回报必需的入口 MD5 核验结果' };
        if (check.status !== 'passed') return check;
        const { status, expected, actual, reason } = reports[0];
        if (status !== check.status || expected !== check.expected || actual !== check.actual || reason !== check.reason)
            return { ...check, status: 'failed', reason: '入口 MD5 回报与本任务的核验证据不一致' };
        return check;
    });
}

function requiredFailure(verification, results) {
    const problems = results.filter((check, index) => verification.checks[index].required && check.status !== 'passed');
    return problems.find(check => check.status === 'failed') || problems[0];
}

module.exports = { creator2Entries, agcEntry, artifactEntry, verificationFor, readContent, evaluateChecks, evaluateReportedChecks,
    selectedFields, fieldReading, requiredFailure, supportsWebDesktopMd5, webDesktopMd5Id, webDesktopEntryScript, webDesktopMd5Scope };
