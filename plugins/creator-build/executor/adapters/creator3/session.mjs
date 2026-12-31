import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { errors } from 'playwright-core';
import { deadline, withDeadline } from '../../../connectors/launcher/common.mjs';
import { loginInstructions } from '../../../connectors/launcher/observed-controls.mjs';
import { sameFileUrl } from '../../../shared/platform-paths.mjs';
import builderUi from '../../core/execution/builder-ui.js';
import navigation from './navigation.js';
import inventory from './platform-inventory.js';
import openPaasForm from '../../core/configuration/openpaas-form.js';
import openPaasGame from '../../core/configuration/openpaas-game.js';
import runtimeChoices from '../../core/configuration/runtime-choices.js';
import formModel from './form-model.js';
import history from '../../core/evidence/history-checks.js';
import taskEvidence from './task-evidence.js';

const { waitFor } = builderUi;
const { isTerminalState } = history;
const { persistedTasks } = taskEvidence;
const surface = '.builder-application-back,.platform-card,.home-scroll,.home-scenario-coming-soon,.home-empty-platforms,.history-list-scroll';

async function waitForBuilder(check, reason, signal) {
    try {
        return await withDeadline(() => waitFor(() => {
            if (signal?.aborted) throw new Error('RUN_STOP_REQUESTED');
            return check();
        }, 15000), deadline(16000), reason);
    }
    catch (error) {
        if (error.message !== 'OBSERVATION_VIEW_NOT_READY') throw error;
        throw new Error(reason, { cause: error });
    }
}

async function findBuilder(browser, editorPage, opening = false) {
    const subwindow = new URL('sub.html', editorPage.url()).href;
    const candidates = browser.contexts().flatMap(context => context.pages()).filter(page => {
        return page === editorPage || sameFileUrl(page.url(), subwindow);
    });
    let lost;
    const views = await Promise.all(candidates.map(async page => {
        const root = page.mainFrame();
        try {
            // A newly created Electron target can have a URL before its
            // execution context exists. Bound the locator operation itself.
            await root.locator(surface).filter({ visible: true }).first().waitFor({ state: 'visible', timeout: 300 });
            return { page, root };
        } catch (error) {
            if (page.isClosed?.() || root.isDetached?.()) lost = error;
            else if (!(error instanceof errors.TimeoutError)) throw error;
        }
    }));
    const matches = views.filter(Boolean);
    if (matches.length > 1) throw Object.assign(new Error('OBSERVATION_WINDOW_AMBIGUOUS'), { outcome: 'unknown', preserve: true });
    if (!matches.length && lost) throw Object.assign(new Error('查找 Builder 时页面已关闭或已分离', { cause: lost }),
        { code: 'BUILDER_TARGET_CHANGED', outcome: 'unknown', beforeObservation: !opening });
    return matches[0];
}

async function readCategory(projectPath) {
    const file = join(projectPath, 'profiles/v2/packages/builder-ui.json');
    for (let attempt = 0; ; attempt++) {
        try {
            const profile = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
            return profile.panelNavigation?.category || profile.panelCategory;
        } catch (error) {
            if (error.code === 'ENOENT') return;
            const transient = process.platform === 'win32' && (error instanceof SyntaxError
                || ['EBUSY', 'EPERM', 'EACCES'].includes(error.code));
            if (!transient || attempt >= 5) throw error;
            await new Promise(resolve => setTimeout(resolve, 25 * (attempt + 1)));
        }
    }
}

function currentNavigation(view, project) {
    return navigation.navigationAdapter(view.root, {}, () => readCategory(project), builderUi).navigation();
}

export async function inspectBuilderNavigation(session) {
    return withDeadline(async () => {
        const view = await findBuilder(session.browser, session.page);
        if (view) return currentNavigation(view, session.project);
    }, deadline(3000), 'builder-navigation');
}

// Builder extension and queue reads share a short responsiveness budget.
const readBudget = 8000;

export async function readCreator3Queue(editorPage) {
    const result = await withDeadline(() => editorPage.evaluate(() =>
        Editor.Message.request('builder', 'query-tasks-info', { type: 'build' })),
    deadline(readBudget), 'builder-queue-read');
    if (!result?.queue || typeof result.queue !== 'object' || Array.isArray(result.queue)
        || typeof result.free !== 'boolean') throw new Error('BUILDER_QUEUE_INVALID');
    const tasks = Object.entries(result.queue).flatMap(([id, task]) => {
        if (!task || String(task.id) !== id || typeof task.state !== 'string') throw new Error('BUILDER_QUEUE_INVALID');
        return task.type === 'build' ? [task] : [];
    });
    return { tasks, free: result.free };
}

export function readCreator3QueueWhenReady(editorPage, signal) {
    const read = async () => {
        try { return await readCreator3Queue(editorPage); }
        catch (error) {
            if (!error.message.includes('Message does not exist: builder - query-tasks-info')) throw error;
        }
    };
    return signal ? waitStartup(read, 'BUILDER_QUEUE_NOT_READY', signal, deadline(16000))
        : waitForBuilder(read, 'BUILDER_QUEUE_NOT_READY');
}

// The same budget covers extension startup, project import and panel restoration.
// Only read probes may repeat. A slow IPC stays single-flight until stop/deadline.
export async function waitStartup(check, stage, signal, until, progress) {
    progress?.(stage);
    try {
        while (true) {
            if (signal?.aborted) throw Object.assign(new Error('RUN_STOP_REQUESTED'), { outcome: 'stopped' });
            let abort;
            // asset-db can hold query-ready until cold import finishes. Keep the original startup deadline.
            const limit = stage === 'BUILDER_EXTENSION_NOT_READY' ? Math.min(until, deadline(readBudget)) : until;
            const value = await withDeadline(() => {
                if (!signal) return check(limit);
                return new Promise((resolve, reject) => {
                    abort = () => reject(Object.assign(new Error('RUN_STOP_REQUESTED'), { outcome: 'stopped' }));
                    if (signal.aborted) return abort();
                    signal.addEventListener('abort', abort, { once: true });
                    Promise.resolve(check(limit)).then(resolve, reject);
                });
            }, limit, stage).finally(() => { if (abort) signal.removeEventListener('abort', abort); });
            if (value) return value;
            await delay(Math.min(250, Math.max(0, until - Date.now())), undefined, { signal });
        }
    } catch (error) {
        if (error.code === 'LAUNCH_TIMEOUT') throw Object.assign(new Error(stage, { cause: error }), { code: error.code });
        throw error;
    }
}

export async function openBuilder(session, { signal, onPanelOpen, onStage, existingOnly = false, until = deadline(120000) } = {}) {
    if (!session.version?.startsWith('3.') || session.status().state !== 'connected' || !session.page || !session.browser) {
        throw new Error('CREATOR3_SESSION_REQUIRED');
    }
    const { page: editorPage, browser } = session;
    let view, opening = false, observing = false;
    // Keep the original Editor and Builder handles paired. A reconnect may
    // supply valid new handles, but cannot resume this operation on them.
    function requireLiveView(cause, editorOnly = false) {
        let code, message;
        if (browser.isConnected?.() === false) {
            code = 'CREATOR_CONNECTION_LOST'; message = 'Creator 调试连接已断开';
        } else if (editorPage.isClosed?.()) {
            code = 'CREATOR_PAGE_CLOSED'; message = 'Creator 编辑器页面已关闭';
        } else if (session.status().state !== 'connected' || session.browser !== browser || session.page !== editorPage) {
            code = 'CREATOR_CONNECTION_LOST'; message = 'Creator 连接已失效或已切换';
        } else if (!editorOnly && (view?.page.isClosed?.() || view?.root.isDetached?.())) {
            code = 'BUILDER_PAGE_CLOSED'; message = 'Builder 页面已关闭或已分离';
        }
        if (code) throw Object.assign(new Error(message, { cause }), {
            code, stopObservation: true, outcome: 'unknown', beforeObservation: !observing && !opening,
        });
    }
    async function evaluate(handle, fn, arg) {
        requireLiveView();
        let result;
        try { result = await handle.evaluate(fn, arg); }
        catch (error) { requireLiveView(error); throw error; }
        requireLiveView();
        return result;
    }
    const wait = (check, stage) => waitStartup(async limit => {
        if (!existingOnly && session.loginPending &&
            (stage === 'BUILDER_EXTENSION_NOT_READY' || stage === 'CREATOR_PROJECT_NOT_READY')) {
            requireLiveView();
            const login = await session.loginPending('expiry');
            requireLiveView();
            if (signal?.aborted) throw Object.assign(new Error('RUN_STOP_REQUESTED'), { outcome: 'stopped' });
            if (Date.now() >= limit) throw Object.assign(new Error(stage), { code: 'LAUNCH_TIMEOUT' });
            if (login) {
                const reason = login === 'expired' ? 'Creator 登录已过期。' + loginInstructions : loginInstructions;
                throw Object.assign(new Error(reason), { outcome: 'blocked', preserve: true });
            }
        }
        return check();
    }, stage, signal, until, onStage);
    const web = await wait(async () => {
        const available = await evaluate(editorPage, async () => {
            try {
                return await Editor.Message.request('builder-ui', 'query-builder-web');
            } catch (error) {
                if (error.message !== 'Message does not exist: builder-ui - query-builder-web') throw error;
            }
        });
        if (available?.url && available.version) return available;
    }, 'BUILDER_EXTENSION_NOT_READY');

    const locate = () => {
        onStage?.('builder-window');
        return withDeadline(() => findBuilder(browser, editorPage), Math.min(until, deadline(8000)), 'builder-window');
    };
    view = await locate();
    if (existingOnly && !view) throw new Error('原 Builder 页面不可用，无法核对配置');
    if (!view) {
        await wait(() => evaluate(editorPage, async () => {
            try {
                return await Editor.Message.request('asset-db', 'query-ready') === true;
            } catch (error) {
                if (error.message !== 'Message does not exist: asset-db - query-ready') throw error;
                return false;
            }
        }), 'CREATOR_PROJECT_NOT_READY');
        // Project loading can restore a detached Builder after our first scan.
        view = await locate();
    }
    if (!view) {
        if (signal?.aborted) throw new Error('RUN_STOP_REQUESTED');
        let openError;
        // Some editor versions resolve Panel.open only after the native
        // window is ready. Use the render target as the readiness evidence.
        requireLiveView();
        if (Date.now() >= until) throw Object.assign(new Error('CREATOR_PROJECT_NOT_READY'), { code: 'LAUNCH_TIMEOUT' });
        opening = true;
        await onPanelOpen?.();
        void evaluate(editorPage, () => Editor.Panel.open('builder-ui')).catch(error => { openError = error; });
        view = await wait(async () => {
            requireLiveView();
            if (openError) throw openError;
            return findBuilder(browser, editorPage, true);
        }, 'BUILDER_SURFACE_NOT_READY');
    }
    const renderer = await wait(() => evaluate(view.root, () => {
        const packages = Editor.Package.getPackages({ name: 'builder-ui', enable: true });
        const paths = [...new Set(packages.map(pkg => pkg.path))];
        const versions = [...new Set(packages.map(pkg => pkg.version))];
        if (paths.length !== 1 || versions.length !== 1 || !paths[0] || !versions[0]) {
            throw new Error('BUILDER_IDENTITY_UNVERIFIED');
        }
        // Resolve in this renderer, under the enabled package only. The
        // packaged Creator loader can cache the same module as .ccc.
        const path = require('path');
        const loaded = name => {
            const file = path.join(paths[0], 'dist', name);
            let resolved;
            try { resolved = require.resolve(file + '.js'); }
            catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }
            return [resolved, file + '.js', file + '.ccc'].find(key => key && require.cache[key]);
        };
        const modulePath = loaded('builder-api/creator');
        if (!require.cache[modulePath]?.exports.acquireCreatorBuilderApi) return;
        const modules = { manager: loaded('host/plugin'), home: loaded('host/components/platform-home-options'),
            translate: loaded('share/i18n'), panel: loaded('host/index'), builtin: loaded('adapters/builtin-view-schemas') };
        return { modulePath, modules, creatorVersion: Editor.App.version, builderUiVersion: versions[0] };
    }), 'BUILDER_PRODUCT_MODEL_NOT_READY');
    requireLiveView();
    if (renderer.creatorVersion !== session.version || !web.version) throw new Error('BUILDER_IDENTITY_UNVERIFIED');
    observing = true;

    // Use the model already loaded by the real panel for queries and the test project's SUD preference.
    const { modulePath, modules } = renderer;
    const callBuilderModel = (kind, platform) => withDeadline(() => evaluate(view.root, async ({ modulePath, modules, kind, platform }) => {
        const acquire = require.cache[modulePath]?.exports.acquireCreatorBuilderApi;
        if (!acquire) throw new Error('BUILDER_PRODUCT_MODEL_NOT_READY');
        const api = await acquire();
        try {
            if (kind === 'platforms') return await api.builder.getSupportedPlatforms();
            const path = require('path');
            const base = path.dirname(path.dirname(modulePath));
            const manager = require.cache[modules?.manager ?? path.join(base, 'host/plugin.js')]?.exports.pluginManager;
            const translate = require.cache[modules?.translate ?? path.join(base, 'share/i18n.js')]?.exports.t;
            if (kind === 'registered-platform-display') {
                const home = require.cache[modules?.home ?? path.join(base, 'host/components/platform-home-options.js')]?.exports;
                const { registered, catalogIds } = platform;
                const hiddenOnHost = [], hostUnknown = [];
                for (const id of new Set([...registered, ...catalogIds])) {
                    try { if (home?.isHiddenByOS?.(id)) hiddenOnHost.push(id); }
                    catch { hostUnknown.push(id); }
                }
                // This is the live platform map used by Builder's own panel.
                // In packaged 1.1.69 it differs from the registration list.
                let info;
                try { info = await manager?.getSupportPlatformInfoMap?.(); } catch {}
                const available = info && typeof info === 'object' && !Array.isArray(info);
                const listed = new Set(catalogIds);
                const display = registered.map(id => {
                    const record = { id, ...(available && { available: Object.prototype.hasOwnProperty.call(info, id) }) };
                    if (listed.has(id) || record.available === false || hiddenOnHost.includes(id) || hostUnknown.includes(id)) return record;
                    try {
                        const label = available && info[id]?.label;
                        const name = label?.startsWith?.('i18n:') ? translate?.(label) : label;
                        record.title = typeof name === 'string' && !name.startsWith('i18n:') && name.trim() || undefined;
                        const category = home?.categorizePlatform?.(id, true);
                        record.categoryId = typeof category === 'string' && category.trim() || undefined;
                    } catch { record.displayFailed = true; }
                    return record;
                });
                const internal = new Set();
                for (const pkg of Editor.Package?.getPackages({ enable: true }) ?? []) {
                    if (!registered.includes(pkg.name)) continue;
                    // A provider's explicit declaration is useful to explain
                    // an exclusion; the live map already controls availability.
                    let manifest;
                    try { manifest = pkg.info ?? (pkg.path && JSON.parse(require('fs').readFileSync(path.join(pkg.path, 'package.json'), 'utf8'))); }
                    catch { continue; }
                    const declaration = manifest?.creator?.builder;
                    if (manifest?.name === pkg.name && declaration?.internal === true && Array.isArray(declaration.platforms))
                        for (const id of declaration.platforms) if (registered.includes(id)) internal.add(id);
                }
                return { display, hiddenOnHost, hostUnknown, internal: [...internal], availabilityKnown: Boolean(available) };
            }
            if (kind === 'platform-config') {
                const configs = await api.builder.queryPlatformConfig?.();
                return configs?.map(({ platform, displayName, isNative }) => ({ platform, displayName, isNative }));
            }
            if (kind === 'dynamic-platforms') {
                const definitions = await api.builder.getDynamicPlatformDefinitions?.();
                return definitions?.map(({ id, enabled }) => ({ id, enabled }));
            }
            if (kind === 'schema') {
                const schema = await api.builder.getPlatformBuildSchema(platform);
                const builtinPath = path.join(base, 'adapters/builtin-view-schemas.js');
                const builtin = require.cache[modules?.builtin]?.exports.builtinViewSchemas
                    ?? (require('fs').existsSync(builtinPath) ? require(builtinPath).builtinViewSchemas : undefined);
                // Some native package controls project their choices from their registered
                // UI View instead of listing the choices in the build schema.
                for (const plugin of schema?.platformOptions?.plugins || []) {
                    const options = manager?.getPlatformRawOptions?.(platform, plugin.pluginId);
                    for (const [key, field] of Object.entries(plugin.properties || {})) {
                        const items = options?.[key]?.render?.items ?? builtin?.[plugin.pluginId]?.[key]?.render?.items;
                        if (field.enum || !['string', 'number', 'integer'].includes(field.type) || !Array.isArray(items) || !items.length) continue;
                        const type = field.type === 'integer' ? 'number' : field.type;
                        if (!items.every(item => typeof item?.value === type && typeof item?.label === 'string')) continue;
                        const labels = items.map(({ label }) => label.startsWith('i18n:') ? translate?.(label) : label);
                        const values = items.map(({ value }) => value);
                        if (labels.every(Boolean) && new Set(labels).size === labels.length && new Set(values).size === values.length)
                            Object.assign(field, { enum: values, enumDescriptions: labels });
                    }
                }
                const view = platform === 'openpaas' && builtin?.openpaas;
                const shared = schema?.platformOptions?.plugins?.some(plugin =>
                    ['openpaas', 'gi-openpaas'].includes(plugin.pluginId) && plugin.pluginId !== platform);
                let context;
                if (shared) {
                    try { context = await api.builder.getPlatformContext?.(platform); }
                    catch { context = { failed: true }; }
                }
                return { schema, ...(context && { context: { failed: context.failed, id: context.id, owner: context.owner,
                    template: context.template, resourcePlatform: context.resourcePlatform } }), ...(view && { openPaasView: { deviceOrientation: view.deviceOrientation,
                    networkTimeout: view.networkTimeout } }) };
            }
            if (kind === 'preferences') return await api.builder.preferences.get(platform);
            if (kind === 'sud-linkage-disabled')
                return (await api.builder.preferences.get('openpaas'))?.packages?.openpaas?.autoBuildWithOtherPlatforms === false;
            if (kind === 'agc-config-state') {
                const options = await api.builder.preferences.get(platform);
                const stored = options?.packages?.['huawei-agc']?.serviceConfigPath;
                if (typeof stored !== 'string' || !stored) return { present: false, valid: false };
                const file = Editor.UI?.__protected__?.File || Editor.UI?.File;
                const decodeFileUrl = value => {
                    try { return require('url').fileURLToPath(value); }
                    catch {
                        const raw = value.slice('file://'.length);
                        return process.platform === 'win32' && /^\/[A-Za-z]:/.test(raw) ? raw.slice(1) : raw;
                    }
                };
                const path = stored.startsWith('project://') ? file?.resolveToRaw(stored)
                    : stored.startsWith('file://') ? decodeFileUrl(stored) : stored;
                const check = await api.builder.checkBuildOption(platform, 'packages.huawei-agc.serviceConfigPath', path || '', options);
                return { present: true, path, valid: check.valid === true || check.level === 'warn', reason: check.message };
            }
            if (kind === 'disable-automatic-sud-linkage') {
                return await api.builder.preferences.update('openpaas', { packages: { openpaas: { autoBuildWithOtherPlatforms: false } } });
            }
            if (kind === 'runtime-platform') return await api.builder.resolveRuntimePlatformId?.(platform);
            throw new Error('BUILDER_MODEL_OPERATION_UNSUPPORTED');
        } finally {
            api.dispose();
        }
    }, { modulePath, modules, kind, platform }), deadline(8000), 'builder-model');

    function readFormState(platform, mode, contextId) {
        return evaluate(view.root, ({ modulePath, modules, platform, mode, contextId }) => {
            const path = require('path');
            const root = path.dirname(path.dirname(modulePath));
            const toggleDebug = require.cache[modules?.panel ?? path.join(root, 'host/index.js')]?.exports.methods?.['change-debug-mode'];
            if (typeof toggleDebug !== 'function') return { supported: false };

            // Builder exposes its panel host for CDP acceptance. Restore the
            // debug setting in the same turn and return only form metadata.
            const restoreDebug = !window.pluginManager;
            if (restoreDebug) toggleDebug();
            let panel;
            try { panel = window.__builderVm; }
            finally { if (restoreDebug) toggleDebug(); }
            const { controller, port } = panel?._sharedUi || {};
            const hasActionLock = () => port?.locked === true || port?.interaction === true || port?.patching === true
                || panel?.sharedSubmitting === true || panel?.settingsType === 'check';
            const readOpenPaasChoices = () => {
                const state = port?.openpaas;
                if (!state?.view || state.context !== panel.sharedContextId || panel.task?.options !== state.options) {
                    return { state: 'unconfirmed' };
                }
                if (panel.sharedOpenPaasLoading === true) return { state: 'loading' };
                if (state.view.error) {
                    // Transport only the error category. Provider messages may contain credentials.
                    const message = String(state.view.error);
                    const status = Number(/\bHTTP(?:\/\d(?:\.\d)?)?\s*[:=]?\s*([45]\d\d)\b/i.exec(message)?.[1]);
                    if (/\bmissing\b.{0,70}\b(?:token|access_token)\b|\b(?:token|access_token)\b.{0,40}\b(?:missing|empty)\b/i.test(message))
                        return { state: 'failed', failure: 'missingCredential' };
                    if (status === 401 || /unauthorized|登录过期|请先登录|未登录|login required/i.test(message))
                        return { state: 'failed', failure: 'auth' };
                    if (status === 403 || /forbidden|无权限|权限不足/i.test(message))
                        return { state: 'failed', failure: 'forbidden' };
                    if (status) return { state: 'failed', failure: 'service' };
                    if (/network|fetch failed|failed to fetch|timed?\s*out|ECONN|EAI_AGAIN|ENOTFOUND|网络|超时/i.test(message))
                        return { state: 'failed', failure: 'network' };
                    // A package-context rejection can coexist with a successful
                    // game list. Allow replacement, never reuse it as proof of apply.
                    if (!/\/api\/game\/package\/context\b/.test(message)) return { state: 'failed' };
                }
                if (panel.sharedOpenPaasLoading !== false || !Array.isArray(state.view.games)) return { state: 'unconfirmed' };
                if (!state.view.games.length) return { state: 'empty' };
                if (!state.view.games.every(game => typeof game?.id === 'string' && /^\d+$/.test(game.id))) return { state: 'failed' };
                return { state: 'ready', choices: state.view.games.map(({ id, label }) => ({ value: id, label })) };
            };
            if (mode === 'game') {
                const id = panel?.sharedContextId;
                if (!id || panel.task?.options?.platform !== platform || panel.showSettings === false)
                    return { state: 'changed' };
                const result = readOpenPaasChoices();
                if (result.state !== 'ready') return { state: result.state, contextId: id };
                const pkg = panel.task.options.packages?.[platform];
                return { contextId: id, state: 'ready', games: result.choices.map(row => row.value),
                    applied: !hasActionLock() && !port.openpaas.view.error && !port.schemaError &&
                        !port.projectionFailure && port.initialPackageValidationRequest === undefined
                        && typeof pkg?.appid === 'string' ? pkg.appid : undefined };
            }
            if (mode === 'choices') {
                if (panel?.sharedContextId !== contextId || panel.task?.options?.platform !== platform
                    || panel.showSettings === false) return { state: 'changed' };
                if (hasActionLock() || panel.isDBReady === false || port?.schemaError || port?.projectionFailure)
                    return { state: 'blocked' };
                return { ...readOpenPaasChoices(), presentationLocked: port?.initialPackageValidationRequest !== undefined };
            }
            if (typeof controller?.getSnapshot !== 'function') return null;
            const snapshot = controller.getSnapshot();
            if (snapshot?.platform !== platform || !snapshot.fields?.length) return null;
            if (mode === 'build-mode') {
                const options = panel.task?.options;
                if (!snapshot.contextId || snapshot.contextId !== panel.sharedContextId ||
                    options?.platform !== platform || panel.showSettings === false || panel.sharedSubmitting ||
                    port?.schemaError || port?.projectionFailure) return null;
                return options.buildMode;
            }
            if (panel.task?.options?.platform && panel.task.options.platform !== platform
                || snapshot.contextId && panel.sharedContextId && snapshot.contextId !== panel.sharedContextId) return null;
            const games = mode === 'prepare' ? snapshot.fields.filter(field =>
                ['openpaas', 'gi-openpaas'].includes(field.binding?.pluginId) && field.binding.key === 'appid'
                && field.binding.builtin === true && field.kind === 'select' && !field.hidden && !field.unsupportedReason
                && (!field.readonly || panel.sharedOpenPaasLoading === true)) : [];
            const game = games.length === 1 && games[0];
            const gameChoices = game && readOpenPaasChoices();
            // Creator 3 holds initialPackageValidationRequest through the cold SUD refresh.
            // Its current model metadata is readable while the native controls are locked.
            const candidateLock = Boolean(snapshot.lockedReason && gameChoices?.state === 'loading'
                && snapshot.contextId && port.schemaContext === snapshot.contextId && panel.sharedContextId === snapshot.contextId
                && port.schemaPlatform === platform && panel.task?.options?.platform === platform
                && panel.configurationState?.optionsReady === true && panel.isDBReady === true
                && Number.isInteger(port.initialPackageValidationRequest)
                && port.locked === false && port.interaction === false && panel.sharedSubmitting === false
                && !hasActionLock() && !port.schemaError && !port.projectionFailure);
            if (snapshot.lockedReason && !candidateLock) return null;
            function descriptor(field) {
                return {
                    kind: field.kind, label: field.label, readonly: field.readonly !== undefined && field.readonly !== false,
                    required: field.required === true || Array.isArray(field.verifyRules) && field.verifyRules.includes('required'),
                    minimum: field.minimum, maximum: field.maximum,
                    minLength: field.minLength, maxLength: field.maxLength, pattern: field.pattern,
                    ...(Array.isArray(field.choices) && {
                        choices: field.choices.map(({ value, label, disabled, missing }) => ({ value, label, disabled, missing })),
                    }),
                    ...(field.properties && { properties: Object.fromEntries(Object.entries(field.properties)
                        .map(([key, child]) => [key, descriptor(child)])) }),
                };
            }
            return { supported: true, ...(game && { contextId: snapshot.contextId, gameChoices, candidateLock }),
                fields: snapshot.fields.map(field => ({
                    ...descriptor({ ...field.schema, ...field }),
                    id: field.id, hidden: field.hidden === true, unsupported: Boolean(field.unsupportedReason),
                    ...(field.binding && { binding: { pluginId: field.binding.pluginId, key: field.binding.key, builtin: field.binding.builtin === true,
                        optionsKey: field.binding.optionsKey } }),
                    ...(field.kind === 'custom' && !field.hidden && field.view?.pluginId && { view: { pluginId: field.view.pluginId } }),
                    ...(!field.binding && field.id === 'mainBundleCompressionType' && { selectedChoice: field.value }),
                })) };
        }, { modulePath, modules, platform, mode, contextId });
    }

    let scenes;
    async function readSchema(platform, forPreparation, formFailure) {
        const { schema, openPaasView, context } = await callBuilderModel('schema', platform);
        const model = await waitForBuilder(async () => {
            const state = await readFormState(platform, forPreparation ? 'prepare' : 'schema');
            const failure = !state && formFailure?.(platform);
            if (failure) throw new Error(failure);
            return state;
        }, 'BUILDER_FORM_MODEL_NOT_READY', forPreparation ? signal : undefined);
        formModel.projectBuilderForm(schema, model.fields || [], platform, context);
        if (!model.supported) openPaasForm.projectOpenPaasForm(schema, openPaasView);
        const common = schema?.common?.properties;
        if (!common) return schema;
        if (common.nativeCodeBundleMode && !common.nativeCodeBundleMode.enum) {
            // These values and labels are supplied by Builder's shared form projection.
            Object.assign(common.nativeCodeBundleMode, { enum: ['wasm', 'asmjs', 'both'],
                enumDescriptions: ['Wasm', 'Asmjs', 'Wasm + Asmjs'] });
        }
        if (common.startScene && !common.startScene.enum) {
            scenes ??= waitForBuilder(() => evaluate(editorPage, async () => {
                if (!await Editor.Message.request('asset-db', 'query-ready')) return null;
                const assets = await Editor.Message.request('asset-db', 'query-assets', { type: 'scene' });
                if (!Array.isArray(assets)) return null;
                return assets.filter(asset => typeof asset.uuid === 'string' && typeof asset.url === 'string')
                    .map(({ uuid, url }) => ({ uuid, url }));
            }), 'builder-scene-catalog').catch(error => {
                if (error.stopObservation) throw error;
                return null;
            });
            const assets = await scenes;
            if (assets?.length) Object.assign(common.startScene, {
                enum: assets.map(asset => asset.uuid), enumDescriptions: assets.map(asset => asset.url),
            });
            else common.startScene.inventoryReason = assets ? 'SCENE_CATALOG_EMPTY' : 'SCENE_CATALOG_UNAVAILABLE';
        }
        if (!forPreparation) return schema;
        const observation = { schema, hasModel: model.supported };
        const gameKey = openPaasGame.platformGameKey(platform);
        if (!model.gameChoices) return observation;
        if (platform !== 'openpaas' && !schema.platformOptions.plugins.some(plugin =>
            plugin.builderTarget === platform && plugin.properties?.appid?.builderGame)) {
            return { ...observation, modelOnly: model.candidateLock };
        }
        const resolved = await runtimeChoices.waitForRuntimeChoices(async () => {
            const state = await withDeadline(() => readFormState(platform, 'choices', model.contextId),
                deadline(2500), 'builder-runtime-choices').catch(error => {
                    if (error.stopObservation) throw error;
                    return { state: 'failed', presentationLocked: true };
                });
            if (state?.state === 'changed')
                throw Object.assign(new Error('OBSERVATION_FORM_CHANGED'), { stopObservation: true });
            if (state?.state === 'blocked')
                throw Object.assign(new Error('BUILDER_FORM_STATE_UNSAFE'), { stopObservation: true });
            return state?.state ? state : { state: 'unconfirmed' };
        }, model.gameChoices, { signal });
        const { presentationLocked, ...choices } = resolved;
        const modelOnly = model.candidateLock && (presentationLocked || ['timeout', 'unconfirmed'].includes(choices.state));
        return { ...observation, modelOnly, runtimeChoices: { [gameKey]: choices } };
    }
    const builder = {
        getSupportedPlatforms: () => callBuilderModel('platforms'),
        getPlatformBuildSchema: (platform, failure) => readSchema(platform, false, failure),
        getPlatformFormObservation: (platform, failure) => readSchema(platform, true, failure),
        gameState: platform => readFormState(platform, 'game'),
        activeBuildMode: platform => readFormState(platform, 'build-mode'),
        readAgcConfig: platform => callBuilderModel('agc-config-state', platform),
        preferences: {
            get: platform => callBuilderModel('preferences', platform),
            async disableAutomaticSudLinkage({ initial, audit, signal, authorize, guard, beforeWrite } = {}) {
                if (!initial || !audit) return callBuilderModel('disable-automatic-sud-linkage');
                // A preference call may coincide with a change of view. Unlike
                // the verified 2.x mount there is no known 3.x transition to own.
                Object.assign(audit, { before: initial, stage: 'check', write: 'not-started' });
                const check = async () => {
                    requireLiveView();
                    const current = await currentNavigation(view, session.project);
                    requireLiveView();
                    if (!isDeepStrictEqual(current, initial)) {
                        audit.unexpected = current;
                        throw Object.assign(new Error('OBSERVATION_NAVIGATION_CHANGED'),
                            { stopObservation: true, navigationChanged: true });
                    }
                };
                await check();
                const disabled = await callBuilderModel('sud-linkage-disabled');
                await check();
                if (disabled) {
                    audit.write = 'not-needed';
                    audit.stage = 'complete';
                    return;
                }
                await guard?.();
                await authorize?.('configuration');
                if (signal?.aborted) throw new Error('RUN_STOP_REQUESTED');
                beforeWrite?.();
                audit.stage = 'write';
                audit.write = 'pending';
                await callBuilderModel('disable-automatic-sud-linkage');
                audit.write = 'acknowledged';
                await check();
                audit.stage = 'complete';
            },
        },
        resolveRuntimePlatformId: platform => callBuilderModel('runtime-platform', platform),
    };
    view.page.setDefaultTimeout(8000);
    const projectPath = session.project;
    return {
        view: { ...view, editorPage }, builder,
        host: {
            version: session.version, os: process.platform, projectPath,
            builderUiVersion: renderer.builderUiVersion, builderWebVersion: web.version,
        },
        readQueue() {
            // The Editor can still report native tasks after the panel closed.
            requireLiveView(undefined, true);
            return readCreator3Queue(editorPage);
        },
        async readCatalog(registered) {
            const url = new URL('./baseline.json', web.url).href;
            const catalog = await evaluate(view.root, async url => {
                const controller = new AbortController();
                const timer = setTimeout(() => controller.abort(), 8000);
                try {
                    const response = await fetch(url, { signal: controller.signal });
                    if (!response.ok) throw new Error('OBSERVATION_CATALOG_UNAVAILABLE');
                    return await response.json();
                } finally { clearTimeout(timer); }
            }, url);
            if (!Array.isArray(catalog?.platforms)) return { catalog };
            registered ??= await builder.getSupportedPlatforms();
            const catalogIds = catalog.platforms.map(entry => entry.id);
            const metadata = await callBuilderModel('registered-platform-display', { registered, catalogIds });
            const readOptional = async (kind, id, failed) => {
                if (signal?.aborted) throw new Error('RUN_STOP_REQUESTED');
                try { return await callBuilderModel(kind, id); }
                catch (error) {
                    requireLiveView(error);
                    if (signal?.aborted) throw new Error('RUN_STOP_REQUESTED');
                    if (error.stopObservation) throw error;
                    return failed;
                }
            };
            // Older panels may lack the active map. Use the public list in
            // that case. Its failure leaves exact rendered cards available
            // for verification, but cannot establish a native-only entry.
            if (!metadata.availabilityKnown) {
                const configs = await readOptional('platform-config');
                if (Array.isArray(configs)) for (const record of metadata.display) {
                    const rows = configs.filter(item => item.platform === record.id);
                    record.available = rows.length === 1;
                    if (record.available) {
                        record.title ||= rows[0].displayName;
                        if (!record.categoryId && rows[0].isNative === true) record.categoryId = 'native';
                    }
                }
            }
            const ids = new Set(registered);
            const candidates = catalog.platforms.filter(entry => !ids.has(entry.id)
                && !entry.builder?.template && !entry.platformTemplate);
            const resolutions = await Promise.all(candidates.map(async entry =>
                [entry.id, await readOptional('runtime-platform', entry.id, false)]));
            // Dynamic definitions explain explicitly disabled targets. They
            // do not determine availability of any independently known ID.
            let disabled = [];
            if (metadata.display.some(record => record.available === false) || catalogIds.some(id => !ids.has(id))) {
                const definitions = await readOptional('dynamic-platforms');
                disabled = definitions?.filter(row => row.enabled === false).map(row => row.id) || [];
            }
            return inventory.platformInventory(catalog, registered, { ...metadata, resolutions, disabled }, process.platform);
        },
        openCategory(category) {
            return evaluate(editorPage, category => Editor.Message.request('builder-ui', 'open-category', category), category);
        },
        async openPlatform(platform) {
            const response = await evaluate(editorPage, id => Editor.Message.request('builder-ui', 'open-platform-settings', id), platform);
            if (response?.ok !== true || response.platform !== platform) throw new Error('BUILDER_PLATFORM_OPEN_FAILED: ' + platform);
        },
        readCategory: () => readCategory(projectPath),
        readNative(apiCount, { allowActive = false } = {}) {
            const taskRecords = persistedTasks(projectPath, { allowUninitialized: !apiCount }) || {};
            const tasks = Object.values(taskRecords);
            const idle = tasks.every(task => isTerminalState(task.state));
            if (!idle && !allowActive) throw new Error('OBSERVATION_NATIVE_TASK_STATE_UNSAFE');
            return { records: taskRecords, taskRecords, count: tasks.length, idle };
        },
    };
}
