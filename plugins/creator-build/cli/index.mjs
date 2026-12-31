#!/usr/bin/env node
import { homedir } from 'node:os';
import { executionEvidence } from '../executor/recovery.mjs';
import { observationEvidence } from '../executor/core/planning/automatic-version.js';
import { lstat, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { randomUUID } from 'node:crypto';
import { CreatorSessions } from '../executor/session.mjs';
import { readJsonFile, writeJson } from '../shared/json.mjs';
import { submissionJournal } from '../executor/storage/submissions.mjs';
import digest from '../executor/core/content-digest.js';
import dispatch from '../executor/core/execution/dispatch-order.js';
import verificationRules from '../executor/core/evidence/artifact-verification.js';
import { caseTasks } from '../executor/core/execution/build-receipts.js';
import { createCaseExecution, prepareCases } from '../executor/index.mjs';
import { verifyLive } from '../executor/application/task-uses.mjs';

const usage = [
    'creator-build run --creator <安装路径> --project <工程> --version <版本> [--platform <平台>] --cases <新用例文件> [--dashboard <Dashboard 路径>]',
    'creator-build prepare --creator <安装路径> --project <工程> --version <版本> [--platform <平台>] [--dashboard <Dashboard 路径>]',
    'creator-build execute --creator <安装路径> --project <工程> --version <版本> --cases <用例 JSON> [--dashboard <Dashboard 路径>]',
    'run 和 prepare 可重复指定 --platform，省略时读取当前 Builder 的全部平台。run 保存后等待 execute、execute close 或 quit。',
    '执行时在用例文件旁的 .creator-runs/<本轮编号> 保存本轮确认、提交意图与原生回执。',
].join('\n');

async function waitForExecution(file, signal, preparedCases, expectedTarget) {
    if (signal.aborted) return;
    console.error('用例已生成到 ' + file + '。编辑保存后输入 execute 开始，输入 execute close 在结束后关闭，或输入 quit 退出。');
    const input = createInterface({ input: process.stdin, crlfDelay: Infinity, signal });
    try {
        for await (const line of input) {
            if (signal.aborted) return;
            const answer = line.trim();
            if (answer === 'quit') return;
            if (answer === 'execute' || answer === 'execute close') {
                try {
                    const edited = await readCases(file);
                    const execute = createCaseExecution(edited, { preparedCases, expectedTarget });
                    return { execute, edited, cleanup: answer === 'execute close' ? 'close' : 'handoff' };
                } catch (error) {
                    console.error('请修正用例后重新输入 execute。' + error.message);
                    continue;
                }
            }
            console.error('请输入 execute、execute close 或 quit。');
        }
    } finally {
        input.close();
    }
}

const safePreparation = report => !report.preserveWindow && !dispatch.preparationHold(report) && report.status !== 'failed'
    && report.tasks?.idle === true && report.tasks.unchanged
    && ['passed', 'not-needed'].includes(report.restoration?.status);
const safeExecution = report => !report.detachOnly && !report.preserveWindow && report.tasks?.idle === true
    && !!report.execution && !dispatch.executionHold(report)
    && !report.execution.cases.some(row => row.preserveWindow);

// The executor resolves generated steps and evaluates the platform rules.
// A CLI success must include one passing result for every required check.
function completeCase(raw) {
    const row = reconcileWebResult(raw);
    const plan = row.verification?.checks;
    if (row.outcome !== 'passed' || row.configuration?.fieldIssues?.length ||
        !plan?.some(check => check.required && check.id === 'native-build') ||
        new Set(plan.map(check => check.id)).size !== plan.length) return false;
    return plan.every(check => {
        if (!check.required) return true;
        const results = row.checks?.filter(result => result.id === check.id);
        if (results?.length !== 1) return false;
        const { status, actual, expected } = results[0];
        if (status !== 'passed' || actual == null ||
            (check.expected !== undefined && !isDeepStrictEqual(check.expected, expected))) return false;
        if (check.id !== 'native-build') return true;
        // The workbench receives this same primary + linked set as nativeTasks.
        const tasks = caseTasks(row);
        return (actual === 'success' || actual === 'passed') &&
            (check.expected === undefined || actual === check.expected) &&
            tasks.length > 0 && tasks.every(task => typeof task?.id === 'string' && task.id.trim() && task.state === actual) &&
            new Set(tasks.map(task => task.id)).size === tasks.length;
    });
}

function reconcileWebResult(row) {
    const id = row.verification?.checks?.find(check =>
        check.id === verificationRules.webDesktopMd5Id || check.id === 'artifact.title')?.id;
    if (!id) return row;
    const verified = verificationRules.evaluateReportedChecks(row.verification, row);
    const result = verified.find(check => check.id === id);
    // A stale passed row cannot override a missing title reading or an
    // unrelated index.html. Never manufacture a missing passing check.
    if (id === 'artifact.title' && result.status === 'passed') return row;
    const corrections = verified.filter(check => check.id === id ||
        (id === 'artifact.title' && check.id === 'artifact.index-html' && check.status !== 'passed'));
    const unchanged = (row.checks ?? []).filter(check => !corrections.some(item => item.id === check.id));
    const view = { ...row, checks: [...unchanged, ...corrections] };
    // Match the workbench's group verdict without changing native or session evidence.
    if (row.outcome === 'passed' && result.status !== 'passed') {
        const failure = verificationRules.requiredFailure(row.verification, verified);
        if (failure) {
            view.outcome = failure.status === 'failed' ? 'failed' : 'unknown';
            view.reason = failure.reason || failure.title + '与预期不符';
        }
    }
    return view;
}

const readCases = file => readJsonFile(file);

async function assertNewCaseFile(file) {
    try { await lstat(file); }
    catch (error) {
        if (error.code === 'ENOENT') return;
        throw error;
    }
    throw new Error('CASE_FILE_EXISTS: ' + file);
}

async function main() {
    const [command, ...args] = process.argv.slice(2);
    if (!command || command === '--help') {
        console.log(usage);
        return;
    }
    const { values } = parseArgs({ args, options: {
        creator: { type: 'string' }, project: { type: 'string' }, version: { type: 'string' },
        platform: { type: 'string', multiple: true }, cases: { type: 'string' }, dashboard: { type: 'string' },
    } });
    if (!['run', 'prepare', 'execute'].includes(command) || !values.creator || !values.project ||
        !/^[23]\.\d+\.\d+(?:[-+].*)?$/.test(values.version || '')
        || (command === 'execute' && (values.platform || !values.cases))
        || (command === 'run' && !values.cases) || (command === 'prepare' && values.cases)) throw new Error(usage);

    if (command === 'run') await assertNewCaseFile(values.cases);
    const target = {
        creatorPath: resolve(values.creator), projectPath: await realpath(resolve(values.project)),
        version: values.version, launchMode: values.dashboard ? 'dashboard' : 'direct',
        ...(values.dashboard && { dashboardPath: resolve(values.dashboard) }),
    };
    const input = command === 'execute' && await readCases(values.cases);
    const standalone = command === 'execute' && createCaseExecution(input, { expectedTarget: target });
    const abort = new AbortController();
    const stop = () => abort.abort();
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    const outputDirectory = values.cases && join(dirname(resolve(values.cases)), '.creator-runs');
    const sessions = new CreatorSessions({ dataDirectory: join(homedir(), '.creator-build', 'cli'), outputDirectory });
    let session, report, preparation;
    let cleanup = 'disconnect';
    const taskId = randomUUID();
    let evidenceDirectory, audit;
    async function execute(run, cases) {
        const requestId = randomUUID(), previewId = randomUUID();
        const directory = join(outputDirectory, taskId);
        // A later prepare has no --cases. Recovery must consult this run's
        // original evidence, never a new caller's choice of cases directory.
        sessions.lifecycle.stage('execution', { requestId, outputDirectory });
        const items = cases.cases.map(({ platform }, i) => ({
            id: 'item-' + i, instanceId: 'row-' + i, caseId: platform.categoryId + '.' + platform.platformId,
            target: platform.platformId,
        }));
        await writeJson(directory, 'admission.json', { requestId, previewId, taskId, target, items,
            caseDigest: digest.contentDigest(cases.cases) }, { immutable: true });
        evidenceDirectory = directory;
        const callbacks = submissionJournal({ directory, taskId, requestId, previewId, writeJson, signal: abort.signal,
            onEvidence(kind, submissionPath) {
                sessions.lifecycle.stage(kind === 'intent' ? 'submission-intent' : 'submission',
                    { submissionPath, dispatch: kind === 'intent' ? 'unknown' : 'submitted' });
            },
            onFailure: () => abort.abort() })({
            items, verify: () => verifyLive(session, target),
        });
        const result = await run(session, { signal: abort.signal, ...callbacks, onProgress: status => console.error(JSON.stringify(status)) });
        if (result.status === 'passed') {
            const rows = result.execution?.cases ?? [];
            const hold = dispatch.executionHold(result);
            if (hold || rows.length !== items.length ||
                items.some(item => rows.filter(row => row.platform.platformId === item.target).length !== 1)) {
                result.status = 'failed';
                result.holdReason = hold || '未取得与确认平台一一对应的执行结果';
            } else if (!rows.every(completeCase)) result.status = 'partial';
        }
        return result;
    }
    async function perform() {
        try {
            session = await sessions.acquire(target, taskId, { signal: abort.signal });
            if (abort.signal.aborted) throw new Error('RUN_STOP_REQUESTED');
            if (command === 'execute') {
                report = await execute(standalone, input);
                if (safeExecution(report)) cleanup = 'handoff';
            } else {
                report = await prepareCases(session, { platformIds: values.platform, signal: abort.signal });
                if (safePreparation(report)) cleanup = 'close';
                if (command === 'run' && cleanup === 'close' && report.cases.length) {
                    const preparedCases = report.cases;
                    preparation = {
                        status: report.status, identity: report.identity, tasks: report.tasks, session: session.status(),
                        platforms: report.platforms.map(({ id, status, reason }) => ({ id, status, reason })),
                    };
                    await writeFile(values.cases, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
                    cleanup = 'disconnect';
                    await sessions.lifecycle.leaveProject();
                    const decision = await waitForExecution(values.cases, abort.signal, preparedCases, target);
                    if (!decision || abort.signal.aborted) report = { ...report, status: 'stopped' };
                    else {
                        await sessions.lifecycle.enterProject(target.projectPath);
                        await session.connect();
                        report = await execute(decision.execute, decision.edited);
                        const selected = new Set(decision.edited.cases.map(row => row.platform.platformId));
                        for (const platform of preparation.platforms) platform.selected = selected.has(platform.id);
                        if (preparation.status === 'partial' && report.status === 'passed') report.status = 'partial';
                        if (safeExecution(report)) cleanup = decision.cleanup;
                    }
                }
            }
        } catch (error) {
            session ||= error.session;
            audit = error.startupAudit;
            if (!error.preserve && command === 'prepare' && error.stage === 'builder-startup' && error.outcome === 'blocked') cleanup = 'close';
            report = { status: error.outcome === 'stopped' ? 'stopped' : 'failed',
                error: error.message, stage: error.stage, outcome: error.outcome };
        }
        if (preparation) report.preparation = preparation;
        if (evidenceDirectory) report.evidenceDirectory = evidenceDirectory;
        if (session) {
            // Keep the result before cleanup even when the overall command fails.
            if (cleanup === 'close') report.operationStatus = report.status;
            try {
                if (cleanup === 'close') report.session = await sessions.closeCurrent();
                else if (cleanup === 'handoff') report.session = await sessions.handoff() ?? session.status();
                else {
                    const hold = audit ? report.error : report.tasks && (evidenceDirectory
                        ? dispatch.executionHold(report) : dispatch.preparationHold(report));
                    report.session = await sessions.release(hold, audit ?? (hold && (evidenceDirectory
                        ? executionEvidence(report) : observationEvidence(report))));
                }
            } catch (error) {
                report.session = session.status();
                if (cleanup === 'close') {
                    // A late detach callback may replace the live session's reason.
                    report.session = { ...report.session, reason: error.message,
                        ...(error.closeReport && { closeReport: error.closeReport }) };
                }
                report.sessionError = error.message;
                report.status = 'failed';
            }
        }
        if (sessions.dashboard) {
            try {
                const close = report.session?.state === 'closed' || (!session && report.outcome === 'blocked');
                const dashboard = await sessions.finishDashboard(!close);
                if (close) report.dashboard = dashboard;
            }
            catch (error) {
                report.dashboardError = error.message;
                report.status = 'failed';
            }
        }
    }
    await sessions.lifecycle.run('cli-' + taskId, perform, { kind: 'cli', taskId });
    const issues = sessions.lifecycle.snapshot();
    if (issues.length) report.lifecycle = issues;
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    if (report.execution?.cases) {
        report.execution = { ...report.execution, cases: report.execution.cases.map(reconcileWebResult) };
    }
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.status === 'passed' ? 0 : ['partial', 'stopped'].includes(report.status) ? 2 : 1;
}

main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});
