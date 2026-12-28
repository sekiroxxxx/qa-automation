import { isDeepStrictEqual } from 'node:util';

// This function runs in the renderer. Keep the identity and input history in
// a short-lived handle, never in a persisted report or a global on the page.
function watchPanel(child) {
    const panel = child ? undefined : Editor.Panel.find('builder')?._vm;
    if (!child && !panel) throw new Error('OBSERVATION_PANEL_CHANGED');
    let interrupted;
    // Only a navigation or task action can take over an owned transition.
    // The live field observer handles custom controls in the host and iframe.
    let protectNavigation = child;
    let unwatch;
    const events = ['input', 'change', 'click'];
    const onInput = event => {
        if (!event.isTrusted) return;
        const path = event.composedPath?.() ?? [];
        if (panel?.$el && !path.includes(panel.$el)) return;
        if (event.type === 'click') {
            if (!protectNavigation || !path.some(node => !node.disabled && node.matches?.(
                '.platform-card,.home-tab[aria-selected=false],.home-footer-history,.builder-application-back,' +
                '.home-footer-build,button[data-build-action]'))) return;
        } else if (path[0]?.matches?.('input[type=search],[role=searchbox]') &&
            path.some(node => node.matches?.('.builder-scene-box .builder-search,.builder-select-filter,.history-search'))) return;
        interrupted = 'OBSERVATION_USER_INPUT';
    };
    for (const event of events) window.addEventListener(event, onInput, true);
    return {
        check() {
            if (!child && Editor.Panel.find('builder')?._vm !== panel) throw new Error('OBSERVATION_PANEL_CHANGED');
            if (interrupted) throw new Error(interrupted);
        },
        protect() { this.check(); protectNavigation = true; },
        async preference({ apiPath, platform, write, expected }) {
            const verify = () => {
                this.check();
                const state = panel._applicationState();
                if (panel.task || panel.buildAllRunning || panel._sharedQueuePending || panel.sharedBuilderLocked ||
                    panel.editingHistoryTaskId || state.route !== expected.route ||
                    (state.category || panel.activeCategory) !== expected.category || panel.local.actualPlatform !== expected.platform)
                    throw new Error('OBSERVATION_NAVIGATION_CHANGED');
            };
            verify();
            // An intermediate switch away and back must not look like an owned mount.
            if (!unwatch && typeof panel.$watch === 'function') {
                unwatch = panel.$watch('local.actualPlatform', (value, prior) => {
                    if (value !== prior && value !== platform) interrupted = 'OBSERVATION_NAVIGATION_CHANGED';
                }, { sync: true });
            }
            const api = require(apiPath).createCreatorBuilderApi(panel, {});
            const key = 'runtimeSetting.autoBuildWithOtherPlatforms';
            try {
                verify();
                if (write) await api.builder.preferences.update(platform, { values: { [key]: false } });
                else return (await api.builder.preferences.get(platform)).values[key];
            } finally {
                api.dispose();
                this.check();
            }
        },
        finishPreference() {
            unwatch?.();
            unwatch = undefined;
            protectNavigation = false;
            this.check();
        },
        close() {
            for (const event of events) window.removeEventListener(event, onInput, true);
            this.finishPreference();
        },
    };
}

export async function beginPreparation(root) {
    return root.evaluateHandle(watchPanel, false);
}

// Events inside the embedded Builder document do not bubble to its host.
// Arm these listeners for the preference operation only (no automated clicks).
async function watchForms(root, handles) {
    for (const frame of root.childFrames()) {
        if (await frame.locator('.builder-form-page,.configuration-build-buttons').filter({ visible: true }).count()) {
            handles.push(await frame.evaluateHandle(watchPanel, true));
        }
        await watchForms(frame, handles);
    }
}

// Creator 2 mounts the platform on preferences.get(), even for a false value.
// Only that exact change is attributable to the operation. A page replacement
// or intervening edit invalidates the observation even when the final IDs match.
export async function disableSudLinkage({ root, monitor, navigation, routes, apiPath }, { initial, audit, guard, signal, authorize }) {
    const platform = routes.get('openpaas');
    if (!platform) return;
    const frames = [];
    let owned = initial;
    Object.assign(audit, { before: initial, write: 'not-started', stage: 'read' });
    if (!initial.category || !routes.has(initial.platform))
        throw new Error('OBSERVATION_ORIGINAL_PLATFORM_UNAVAILABLE');
    async function check() {
        await guard();
        for (const frame of frames) await frame.evaluate(watch => watch.check());
        const current = await navigation();
        if (!isDeepStrictEqual(current, owned)) {
            audit.unexpected = current;
            throw new Error('OBSERVATION_NAVIGATION_CHANGED');
        }
    }
    async function preference(write = false) {
        await authorize?.(write ? 'configuration' : undefined);
        if (write) audit.write = 'pending';
        const expected = { ...owned, platform: routes.get(owned.platform) || owned.platform };
        return monitor.evaluate((watch, args) => watch.preference(args), { apiPath, platform, expected, write });
    }
    try {
        await monitor.evaluate(watch => watch.protect());
        await watchForms(root, frames);
        if (signal?.aborted) throw new Error('RUN_STOP_REQUESTED');
        const prior = await preference();
        if (typeof prior === 'boolean') audit.original = prior;
        const after = await navigation();
        if (!isDeepStrictEqual(after, initial) && !isDeepStrictEqual(after, { ...initial, platform: 'openpaas' })) {
            audit.unexpected = after;
            throw new Error('OBSERVATION_NAVIGATION_CHANGED');
        }
        audit.after = after;
        owned = after;
        if (typeof prior !== 'boolean') throw new Error('SUD_LINKAGE_UNVERIFIED');
        if (prior) {
            await check();
            if (signal?.aborted) throw new Error('RUN_STOP_REQUESTED');
            audit.stage = 'write';
            await preference(true);
            await check();
            audit.stage = 'readback';
            const saved = await preference();
            if (typeof saved === 'boolean') audit.saved = saved;
            if (saved !== false) throw new Error('SUD_LINKAGE_READBACK_FAILED');
            audit.write = 'confirmed';
        } else audit.write = 'not-needed';
        await check();
        audit.stage = 'complete';
    } catch (error) {
        if (error.message === 'RUN_STOP_REQUESTED') throw error;
        if (!audit.unexpected) {
            // The API can fail after mounting. A passive snapshot can explain
            // what changed but cannot grant ownership of that change.
            const last = await navigation().catch(() => undefined);
            if (last && !isDeepStrictEqual(last, owned)) audit.unexpected = last;
        }
        if (audit.unexpected || !isDeepStrictEqual(owned, initial)) error.navigationChanged = true;
        throw Object.assign(error, { stopObservation: true });
    } finally {
        const cleanup = await Promise.allSettled([
            monitor.evaluate(watch => watch.finishPreference()),
            ...frames.map(async frame => {
                try { await frame.evaluate(watch => watch.close()); }
                finally { await frame.dispose(); }
            }),
        ]);
        const lost = cleanup.find(result => result.status === 'rejected');
        if (lost) throw Object.assign(lost.reason, { stopObservation: true, navigationChanged: true, preserveWindow: true });
    }
}
