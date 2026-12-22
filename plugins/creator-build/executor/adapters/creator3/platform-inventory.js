'use strict';

const { hiddenByOS } = require('../../core/planning/platform-availability');

// Registry IDs identify the build target. The online catalog supplies the
// presentation and category; only its non-runtime IDs need alias resolution.
function platformInventory(catalog, registered, metadata, os) {
    const ids = new Set(registered);
    const hidden = new Set(metadata.hiddenOnHost);
    const hostUnknown = new Set(metadata.hostUnknown);
    const internal = new Set(metadata.internal);
    const disabled = new Set(metadata.disabled);
    const resolutions = new Map(metadata.resolutions);
    const records = new Map(metadata.display.map(record => [record.id, record]));
    const aliases = new Map();
    const entries = new Map();
    const unresolved = new Map();
    const seen = new Set();

    for (const entry of catalog.platforms) {
        const key = entry?.id;
        if (!key || seen.has(key)) throw new Error('OBSERVATION_PLATFORM_CATALOG_INVALID');
        seen.add(key);

        let id = key;
        if (!ids.has(key)) {
            if (hostUnknown.has(key)) {
                unresolved.set(key, { id: key, reason: 'platform-host-check-failed' });
                continue;
            }
            // A known target (including a disabled or a template target) has
            // its own configuration. It may never resolve to its provider.
            if (disabled.has(key)) unresolved.set(key, { id: key, reason: 'platform-disabled' });
            else if (!entry.builder?.template && !entry.platformTemplate) {
                const resolved = resolutions.get(key);
                if (resolved === false) unresolved.set(key, { id: key, reason: 'platform-resolution-failed' });
                else if (ids.has(resolved)) {
                    id = resolved;
                    aliases.set(key, id);
                } else if (resolved) {
                    unresolved.set(key, { id: key, reason: 'ambiguous-platform-binding' });
                }
            }
        }
        if (hidden.has(key) || hiddenByOS(key, os)) hidden.add(id);
        // Keep a single entry for a runtime. A failed or contradictory alias
        // lookup never changes the state of an independently identified ID.
        if (!entries.has(id) || key === id) {
            const { categoryId, title, titleZh } = entry;
            entries.set(id, { id, categoryId, title, titleZh });
        }
    }

    for (const id of registered) {
        if (hiddenByOS(id, os)) hidden.add(id);
        if (hidden.has(id)) continue;
        const record = records.get(id);
        let reason;
        if (internal.has(id)) reason = 'platform-internal-template';
        else if (disabled.has(id)) reason = 'platform-disabled';
        else if (record?.available === false) reason = 'platform-not-available';
        else if (hostUnknown.has(id)) reason = 'platform-host-check-failed';
        else if (!entries.has(id)) {
            // The product's active inventory proves availability even when no
            // web card exists. Unknown availability must still use a real card.
            if (record?.available === true && record.title && record.categoryId) {
                entries.set(id, { id, categoryId: record.categoryId, title: record.title, nativeEntry: true });
            } else reason = record?.displayFailed ? 'platform-display-failed' : 'platform-not-in-catalog';
        }
        if (reason) unresolved.set(id, { id, title: record?.title || id, reason });
    }
    return { catalog: { ...catalog, platforms: [...entries.values()] }, aliases,
        hiddenOnHost: [...hidden], unresolved: [...unresolved.values()] };
}

module.exports = { platformInventory };
