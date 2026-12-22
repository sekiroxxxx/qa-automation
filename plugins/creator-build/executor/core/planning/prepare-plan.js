'use strict';

const { contentDigest } = require('../content-digest');
const { caseId } = require('./case-generation');
const { freezePlan } = require('./frozen-plan');

function prepareBuildIntent(identity, selections, platformScope) {
    const cases = [], diagnostics = [];
    for (const { platform, steps, agcMaterial } of selections) {
        const entry = platformScope.get(platform.platformId);
        if (entry?.categoryId && platform.catalogId !== undefined && !entry.aliases?.includes(platform.catalogId)) {
            diagnostics.push({ platform, stage: 'planning', reason: 'BUILD_PLATFORM_ALIAS_CHANGED' });
            continue;
        }
        if (entry?.categoryId !== platform.categoryId) {
            const reason = entry?.reason || (entry ? 'BUILD_PLATFORM_CATEGORY_MISMATCH' : 'BUILD_PLATFORM_NOT_REGISTERED');
            diagnostics.push({ platform, stage: 'planning', reason });
            continue;
        }
        const intent = { goal: 'selected-steps', source: 'explicit', steps, ...(agcMaterial && { agcMaterial }) };
        cases.push({ id: caseId(identity, platform, steps), platform, intent,
            operations: [], requirements: [], retained: [], source: { hostDigest: contentDigest(identity) } });
    }
    return freezePlan({ identity, mode: 'build', scope: selections.map(selection => selection.platform), cases, diagnostics });
}

module.exports = { prepareBuildIntent };
