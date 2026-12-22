import { deadline, withDeadline } from '../../../connectors/launcher/common.mjs';
import ui from '../../core/execution/builder-ui.js';
import presentation from '../../core/configuration/form-observation.js';
import fieldPolicy from '../../core/configuration/case-fields.js';
import formModel from '../creator3/form-model.js';
import nativeBuild from './frozen-build.js';
import availability from '../../core/planning/platform-availability.js';
import { beginPreparation, disableSudLinkage } from './preparation.mjs';

const { waitFor } = ui;

async function findPanel(browser, { signal, editorPage, waitForOpen = false, needsCatalog = false } = {}) {
    let seenPanel = waitForOpen;
    let absentPages;
    return await waitFor(async () => {
        if (signal?.aborted) throw new Error('RUN_STOP_REQUESTED');
        const candidates = browser.contexts().flatMap(context => context.pages());
        const states = await Promise.all(candidates.map(page => page.evaluate(needsCatalog => {
            if (typeof globalThis.Editor?.Panel?.find !== 'function') return 'other';
            const panel = Editor.Panel.find('builder');
            if (!panel) return 'absent';
            const vm = panel._vm;
            if (!vm || (needsCatalog && (typeof vm._cardPlatforms !== 'function'
                || typeof vm._applicationState !== 'function' || !vm.local))) return 'loading';
            return 'ready';
        }, needsCatalog).catch(() => 'unreadable')));
        if (signal?.aborted) throw new Error('RUN_STOP_REQUESTED');
        if (needsCatalog && (!editorPage || !candidates.includes(editorPage) || editorPage.isClosed?.()))
            throw new Error('BUILDER_IDENTITY_UNVERIFIED');
        const matches = candidates.filter((_, index) => ['ready', 'loading'].includes(states[index]));
        if (matches.length > 1) throw Object.assign(new Error('OBSERVATION_WINDOW_AMBIGUOUS'), { outcome: 'unknown', preserve: true });
        if (matches.length) seenPanel = true;
        // An unreadable page may be the detached Builder during startup.
        // Neither a transient gap nor a previous open request permits another open.
        if (states.includes('loading') || states.includes('unreadable')) {
            absentPages = undefined;
            return;
        }
        if (!seenPanel && states[candidates.indexOf(editorPage)] === 'absent') {
            // A new detached renderer may appear while the editor is being queried.
            if (needsCatalog && (!absentPages || absentPages.length !== candidates.length ||
                !candidates.every(page => absentPages.includes(page)))) {
                absentPages = candidates;
                return;
            }
            return { absent: true };
        }
        absentPages = undefined;
        return matches[0];
    }, 15000);
}

function readQueue(root) {
    return withDeadline(() => root.evaluate(() => {
        const panel = Editor.Panel.find('builder')._vm;
        const packagePath = Editor.url('app://editor/builtin/builder/package.json');
        const { normalizeTasks } = require(require('path').join(require('path').dirname(packagePath), 'builder-api/index.js'));
        return { tasks: normalizeTasks(panel), free: !panel.task && !panel.buildAllRunning && !panel._sharedQueuePending };
    }), deadline(8000), 'builder-queue-read');
}

export async function readCreator2Queue(browser, projectPath, editorPage, { requirePanel = false } = {}) {
    const page = await withDeadline(() => findPanel(browser, { editorPage }), deadline(16000), 'builder-window');
    if (page.absent) {
        if (requirePanel) throw new Error('无法实时核对 Creator 2 的 Builder 队列');
        // A connect-only window can have no Builder panel. Check its saved history without opening one.
        const native = nativeBuild.readNative(projectPath, 0);
        return { tasks: Object.values(native.taskRecords), free: native.idle };
    }
    return readQueue(page.mainFrame());
}

function readFormSchema(fields) {
    const schema = { common: { properties: {} }, platformOptions: { properties: {} } };
    for (const field of fields) {
        if (!fieldPolicy.validFieldKey(field.key) || !['text','number','boolean','select','object'].includes(field.kind)) continue;
        const properties = field.owner === 'common' ? schema.common.properties : schema.platformOptions.properties;
        formModel.projectField(properties, [field.key], field, field.id);
    }
    return schema;
}

// Builder's native inventory can precede the web catalog. A runtime with no
// unique public route still belongs in the version's discovery manifest.
export function platformInventory(catalog, cards, os = process.platform) {
    const routes = new Map(), aliases = new Map(), unresolved = [];
    const byRuntime = new Map();
    const byPublicId = new Map();
    for (const card of cards) {
        if (typeof card.runtime !== 'string' || !card.runtime) throw new Error('OBSERVATION_REGISTRY_INVALID');
        const candidates = catalog.platforms.filter(entry => card.runtime === entry.id || card.ids.includes(entry.id));
        if (!candidates.length) {
            // Legacy native targets (e.g. android-instant) have a runtime
            // card and no web category. Only trust the matching host row.
            const categoryId = card.categoryId || (card.isNative === true && 'native');
            const title = card.title;
            if (typeof categoryId === 'string' && categoryId && typeof title === 'string' && title.trim())
                candidates.push({ id: card.runtime, categoryId, title });
        }
        const existing = byRuntime.get(card.runtime);
        if (existing) existing.duplicate = true;
        else byRuntime.set(card.runtime, { card, candidates });
        for (const entry of candidates) byPublicId.set(entry.id, (byPublicId.get(entry.id) || 0) + 1);
    }
    const publicCards = [];
    for (const [runtime, { card, candidates, duplicate }] of byRuntime) {
        const [entry] = candidates;
        const unique = !duplicate && candidates.length === 1 && byPublicId.get(entry.id) === 1;
        if (!unique) {
            unresolved.push({ id: runtime, title: card.title || runtime,
                reason: duplicate || candidates.length ? 'ambiguous-platform-binding' : 'platform-not-in-catalog' });
            continue;
        }
        routes.set(entry.id, runtime);
        aliases.set(runtime, entry.id);
        publicCards.push({ ...entry, nativeEntry: true });
    }
    const order = new Map(catalog.platforms.map((entry, index) => [entry.id, index]));
    publicCards.sort((a, b) => (order.get(a.id) ?? order.size) - (order.get(b.id) ?? order.size));
    const registered = [...publicCards.map(entry => entry.id), ...unresolved.map(entry => entry.id)];
    const hiddenOnHost = publicCards.filter(row => availability.hiddenByOS(row.id, os)).map(row => row.id);
    return { routes, aliases, registered, unresolved, hiddenOnHost, catalog: { ...catalog, platforms: publicCards } };
}

async function navigationState(root, platformMap, monitor) {
    const result = await root.evaluate(watch => {
        watch?.check();
        const panel = Editor.Panel.find('builder')._vm;
        if (panel.task || panel.buildAllRunning || panel._sharedQueuePending || panel.sharedBuilderLocked) return null;
        const state = panel._applicationState();
        return { route: state.route, category: state.category || panel.activeCategory,
            platform: panel.local.actualPlatform, ...(state.route === 'form' && { rebuild: Boolean(panel.editingHistoryTaskId) }) };
    }, monitor);
    if (!result) throw Object.assign(new Error('OBSERVATION_NAVIGATION_BUSY'), { code: 'OBSERVATION_NAVIGATION_BUSY' });
    return { ...result, platform: platformMap[result.platform] || result.platform };
}

export async function inspectBuilderNavigation(session, platformMap = {}) {
    return withDeadline(async () => {
        const page = await findPanel(session.browser, { editorPage: session.page });
        if (!page.absent) return navigationState(page.mainFrame(), platformMap);
    }, deadline(3000), 'builder-navigation');
}

export async function openBuilder2(session, { signal, onPanelOpen } = {}) {
    if (!session.version?.startsWith('2.') || session.status().state !== 'connected') throw new Error('CREATOR2_SESSION_REQUIRED');
    const { browser, page: editorPage, project: projectPath } = session;
    const locate = waitForOpen => withDeadline(() => findPanel(browser, { signal, editorPage, waitForOpen, needsCatalog: true }),
        deadline(16000), 'builder-window');
    let page = await locate(false);
    if (page.absent) {
        if (signal?.aborted) throw new Error('RUN_STOP_REQUESTED');
        await onPanelOpen?.();
        await withDeadline(() => editorPage.evaluate(() => {
            if (!Editor.Panel.find('builder')) Editor.Panel.open('builder');
        }), deadline(16000), 'builder-open');
        page = await locate(true);
    }
    const root = page.mainFrame();
    const metadata = await withDeadline(() => root.evaluate(async () => {
        const panel = Editor.Panel.find('builder')._vm;
        const packagePath = Editor.url('app://editor/builtin/builder/package.json');
        const manifest = JSON.parse(require('fs').readFileSync(packagePath, 'utf8'));
        const web = await new Promise((resolve, reject) => Editor.Ipc.sendToMain('builder:query-builder-web',
            (error, result) => error ? reject(new Error(String(error))) : resolve(result)));
        const baseline = await fetch(new URL('./baseline.json', web.url).href);
        if (!baseline.ok) throw new Error('OBSERVATION_CATALOG_UNAVAILABLE');
        const catalog = await baseline.json();
        if (panel !== Editor.Panel.find('builder')?._vm) throw new Error('BUILDER_IDENTITY_UNVERIFIED');
        const cards = panel._cardPlatforms().map(card => ({ runtime: card.platform, ids: card.pinkPlatformIds || [],
            title: card.displayName, categoryId: card.categoryId ?? card.category }));
        const apiPath = require('path').join(require('path').dirname(packagePath), 'builder-api/creator.js');
        // Creator 2's own API derives isNative from this table and
        // _actualPlatform2Platform. Query only the actual uncategorized cards;
        // queryPlatformConfig also traverses every platform's build buttons.
        const missing = cards.filter(card => !card.categoryId && !catalog.platforms.some(item =>
            item.id === card.runtime || card.ids.includes(item.id)));
        if (missing.length) {
            let platformTypes;
            try { platformTypes = Editor.require?.('app://editor/share/build-platforms'); } catch {}
            if (platformTypes && typeof panel._actualPlatform2Platform === 'function') {
                for (const card of missing) {
                    try { card.isNative = platformTypes[panel._actualPlatform2Platform(card.runtime)]?.isNative === true; }
                    catch { /* Missing classification leaves just this card unresolved. */ }
                }
            }
        }
        if (panel !== Editor.Panel.find('builder')?._vm) throw new Error('BUILDER_IDENTITY_UNVERIFIED');
        return { builderUiVersion: manifest.version, builderWebVersion: web.version, catalog, cards, apiPath };
    }), deadline(30000), 'builder-metadata');
    const { routes, aliases, registered, unresolved, hiddenOnHost, catalog } = platformInventory(metadata.catalog, metadata.cards);
    const platformMap = Object.fromEntries(aliases);
    let monitor, authorize;
    const preferences = async platform => {
        // 2.x can mount a platform as a side effect of preferences.get.
        await authorize?.();
        return root.evaluate(async ({ apiPath, platform }) => {
            const panel = Editor.Panel.find('builder')._vm;
            const api = require(apiPath).createCreatorBuilderApi(panel, {});
            try { return (await api.builder.preferences.get(platform)).values; }
            finally { api.dispose(); }
        }, { apiPath: metadata.apiPath, platform });
    };
    const navigation = async () => {
        try { return await navigationState(root, platformMap, monitor); }
        catch (error) {
            if (monitor) Object.assign(error, { stopObservation: true, navigationChanged: true });
            throw error;
        }
    };
    const openCategory = async category => {
        await authorize?.();
        await root.evaluate(async watch => {
            watch?.check();
            await Editor.Panel.find('builder')._vm._applicationInvoke('home');
        }, monitor);
        await authorize?.();
        await root.evaluate(async ({ id, watch }) => {
            watch?.check();
            await Editor.Panel.find('builder')._vm._applicationInvoke('category', id);
        }, { id: category, watch: monitor });
        await waitFor(async () => {
            const state = await navigation();
            return state.route === 'home' && state.category === category;
        });
    };
    const isForm = (state, card) => state.route === 'form' && state.category === card.category && state.platform === card.id;
    const openForm = async card => {
        await authorize?.();
        await root.evaluate(async ({ id, watch }) => {
            watch?.check();
            if (!id) throw new Error('BUILDER_PLATFORM_OPEN_FAILED');
            await Editor.Panel.find('builder')._vm._cardOpenBuildConfig(id);
        }, { id: routes.get(card.id), watch: monitor });
        await waitFor(async () => isForm(await navigation(), card));
    };
    const readForm = async platform => await waitFor(() => root.evaluate(runtime => {
        const panel = Editor.Panel.find('builder')._vm;
        if (panel.local.actualPlatform !== runtime) return;
        const form = panel._sharedUi?.controller?.getSnapshot();
        if (!form?.fields?.length || form.lockedReason) return;
        function describe(field) {
            return { kind: field.kind, label: field.label, hidden: field.hidden === true,
                readonly: Boolean(field.readonly), required: field.required === true ||
                    Array.isArray(field.verifyRules) && field.verifyRules.includes('required'),
                minimum: field.minimum, maximum: field.maximum,
                minLength: field.minLength, maxLength: field.maxLength, pattern: field.pattern,
                ...(field.choices && { choices: field.choices.map(({ value, label, disabled, missing }) => ({ value, label, disabled, missing })) }),
                ...(field.properties && { properties: Object.fromEntries(Object.entries(field.properties)
                    .map(([key, child]) => [key, describe(child)])) }) };
        }
        return form.fields.filter(field => field.binding?.key).map(field => ({
            ...describe({ ...field.schema, ...field }), id: field.id, key: field.binding.key, owner: field.binding.pluginId,
        }));
    }, routes.get(platform)));

    const adapter = { root, navigation, isForm, openCategory, openForm, platformId: entry => entry.id,
        async beginObservation() {
            const active = await beginPreparation(root);
            monitor = active;
            return async () => {
                monitor = undefined;
                try { await active.evaluate(watch => watch.close()); }
                finally { await active.dispose(); }
            };
        },
        beginRestore: () => monitor.evaluate(watch => watch.protect()),
        buildControl: frame => frame.getByRole('button', { name: /^(构建|Build)$/i }),
        bindForm(_root, _card, schema, fields) {
            const metadata = [];
            function visit(node, key) {
                if (node.properties) {
                    for (const [child, value] of Object.entries(node.properties)) visit(value, key ? key + '.' + child : child);
                } else if (node.builderControlId) {
                    metadata.push({ id: node.builderControlId, key, type: node.type, hidden: node.hidden });
                }
            }
            visit(schema.common, '');
            visit(schema.platformOptions, '');
            return presentation.bindFormPresentation(metadata, fields);
        },
        emptyReason: async () => 'no-cards',
        async restore(initial) {
            if (initial.platform && (await navigation()).platform !== initial.platform) {
                const original = catalog.platforms.find(entry => entry.id === initial.platform);
                if (!original) throw new Error('OBSERVATION_ORIGINAL_PLATFORM_UNAVAILABLE');
                await openCategory(original.categoryId);
                await openForm({ id: initial.platform, category: original.categoryId });
            }
            await openCategory(initial.category);
            if (initial.route === 'history') await authorize?.();
            if (initial.route === 'history') await root.evaluate(async watch => {
                watch?.check();
                const panel = Editor.Panel.find('builder')._vm;
                await panel._applicationInvoke('history');
                watch?.check();
                await panel._sharedUi?.navigate('history');
            }, monitor);
        },
    };
    const builder = {
        getSupportedPlatforms: async () => registered,
        getPlatformBuildSchema: async platform => readFormSchema(await readForm(platform)),
        preferences: {
            get: platform => preferences(routes.get(platform)),
            disableAutomaticSudLinkage: context => disableSudLinkage({ root, monitor, navigation, routes, apiPath: metadata.apiPath }, context),
        },
        resolveRuntimePlatformId: async platform => routes.get(platform),
    };
    return { builder, view: { page, root, editorPage },
        host: { version: session.version, projectPath, os: process.platform,
            builderUiVersion: metadata.builderUiVersion, builderWebVersion: metadata.builderWebVersion },
        createNavigationAdapter(_root, input) {
            authorize = input?.authorize;
            return adapter;
        },
        readCatalog: async () => ({ catalog, unresolved, hiddenOnHost }),
        platformMap,
        async readQueue() {
            const { tasks, free } = await readQueue(root);
            return { tasks: tasks.map(task => ({ ...task, builderPlatform: platformMap[task.platform] || task.platform })), free };
        },
        readNative: apiCount => nativeBuild.readNative(projectPath, apiCount, platformMap),
    };
}
