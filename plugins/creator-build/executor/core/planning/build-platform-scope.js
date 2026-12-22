'use strict';

// A matching card or an old saved selection cannot override a host exclusion.
function unavailablePlatforms({ unresolved = [], hiddenOnHost = [] }) {
    const unavailable = new Map(unresolved.map(entry => [entry.id, entry]));
    for (const id of hiddenOnHost) unavailable.set(id, { id, reason: 'platform-hidden-on-os' });
    return unavailable;
}

function buildPlatformScope(catalog, registered, platformId = item => item.id, availability = {}) {
    const scope = new Map(registered.map(id => [id, { reason: 'BUILD_PLATFORM_NO_CATALOG_ENTRY' }]));
    for (const item of catalog.platforms) {
        const id = platformId(item);
        const previous = scope.get(id);
        if (!previous) continue;
        scope.set(id, previous.reason === 'BUILD_PLATFORM_NO_CATALOG_ENTRY'
            ? { categoryId: item.categoryId } : { reason: 'BUILD_PLATFORM_CATALOG_AMBIGUOUS' });
    }
    for (const [id, { reason }] of unavailablePlatforms(availability)) {
        if (scope.has(id)) scope.set(id, { reason });
    }
    for (const [alias, runtime] of availability.aliases || []) {
        const entry = scope.get(runtime);
        if (entry?.categoryId) (entry.aliases ??= []).push(alias);
    }
    return scope;
}

module.exports = { buildPlatformScope, unavailablePlatforms };
