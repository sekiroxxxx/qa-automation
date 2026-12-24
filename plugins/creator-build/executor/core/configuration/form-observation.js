'use strict';

const { UiError } = require('../execution/case-errors');

// Collect presentation and control state only, never field values or secrets.
async function readFormPresentation(frame, controlIds) {
    const selector = controlIds ? ['.builder-form-page', ...controlIds.map(id => '[id=' + JSON.stringify(id) + ']')].join(',')
        : '.builder-form-page,.builder-field,input[id],textarea[id],select[id],button[id][aria-haspopup],button[id][role="combobox"]';
    const observation = await frame.locator(selector).evaluateAll((nodes, targeted) => {
        const closest = (node, selector) => {
            for (; node; node = node.parentElement || node.getRootNode().host) if (node.matches(selector)) return node;
            return null;
        };
        const visible = node => !!node && node.getClientRects().length > 0
            && getComputedStyle(node).visibility !== 'hidden' && !closest(node, '[hidden],[aria-hidden="true"]');
        const forms = nodes.filter(node => node.matches('.builder-form-page'));
        const active = forms.filter(visible);
        if (forms.length && active.length !== 1) return { error: active.length ? 'FORM_PRESENTATION_AMBIGUOUS' : 'FORM_PRESENTATION_UNAVAILABLE' };
        if (active[0]?.getAttribute('aria-busy') === 'true') return { error: 'FORM_PRESENTATION_NOT_READY' };
        const current = nodes.filter(node => !active.length || closest(node, '.builder-form-page') === active[0]);
        const labelText = node => {
            if (!node) return undefined;
            const clone = (node.querySelector('.builder-field-label-text') || node).cloneNode(true);
            clone.querySelectorAll('.builder-required,.builder-field-experiment,[aria-hidden="true"]').forEach(child => child.remove());
            return clone.textContent.trim() || undefined;
        };
        const controls = current.filter(node => node.matches('input[id],textarea[id],select[id],button[id][aria-haspopup],button[id][role="combobox"]'));
        const rows = current.filter(node => node.matches('.builder-field'));
        const records = rows.map(row => {
            const label = row.querySelector('.builder-field-label-text') || row.querySelector('.builder-field-label');
            const linked = row.querySelector('label[for]');
            const control = controls.find(node => closest(node, '.builder-field') === row && linked?.htmlFor === node.id)
                || controls.find(node => closest(node, '.builder-field') === row);
            return { row, label: labelText(label), control };
        });
        for (const control of controls) if (!records.some(record => record.control === control)) {
            const record = records.find(record => record.row === closest(control, '.builder-field'));
            if (record?.control && control.id === record.control.id + '-source'
                && control.matches('button[role="combobox"]')) continue;
            records.push({ control, ...(targeted && { row: closest(control, '.builder-field') }) });
        }
        return { fields: records.map(({ row, label, control }) => {
            const labelled = control && (control.labels && control.labels[0] || control.getRootNode().getElementById(control.getAttribute('aria-labelledby')));
            const group = closest(row || control, '.builder-form-group');
            const readonly = control ? control.readOnly === true || control.getAttribute('aria-readonly') === 'true' : undefined;
            const controlVisible = control ? visible(control) : undefined;
            return { id: control && control.id, label: labelText(labelled) || control && control.getAttribute('aria-label') || label || undefined,
                controlType: control && (control.getAttribute('role') || (control.tagName === 'INPUT' ? control.type : control.tagName.toLowerCase())),
                controlVisible,
                required: control?.required === true || control?.getAttribute('aria-required') === 'true'
                    || !!row?.querySelector('.builder-required'),
                ...(control?.minLength >= 0 && { minLength: control.minLength }),
                ...(control?.maxLength >= 0 && { maxLength: control.maxLength }),
                ...(control?.pattern && { pattern: control.pattern }),
                editable: control ? controlVisible && !control.matches(':disabled') && !readonly && !closest(control, '[aria-disabled="true"]') : undefined,
                group: group && group.getAttribute('aria-label') || undefined,
                visible: visible(row || control), enabled: control ? !control.disabled && control.getAttribute('aria-disabled') !== 'true' : undefined,
                valueMissing: control && control.willValidate && control.validity ? control.validity.valueMissing === true : false,
                readonly };
        }) };
    }, Boolean(controlIds));
    if (observation.error || !controlIds && !observation.fields.length) {
        throw new UiError(observation.error || 'FORM_PRESENTATION_UNAVAILABLE', 'Current form presentation is not observable');
    }
    return observation.fields;
}

const paintTabs = frame => frame.evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve())));

async function readPlatformCards(frame, authorize) {
    const ready = frame.locator('.platform-card,.home-scroll,.home-scenario-coming-soon,.home-empty-platforms')
        .filter({ visible: true }).first();
    const read = async () => {
        await ready.waitFor({ state: 'visible' });
        if (await frame.locator('.home-empty-platforms [role="alert"]').filter({ visible: true }).count()) throw new Error('PLATFORM_CARDS_UNAVAILABLE');
        return frame.locator('.platform-card').evaluateAll(nodes => nodes.filter(node => node.getClientRects().length
            && getComputedStyle(node).visibility !== 'hidden').map(node => ({
            label: ((node.querySelector('.platform-card-title') || {}).textContent || '').trim(),
        })));
    };
    await paintTabs(frame);
    const cards = await read();
    await visitSecondaryTabs(frame, authorize, async () => {
        const pageCards = await read();
        // The same card can occur on multiple tabs. Duplicates within one
        // tab remain ambiguous even if the first tab had one match.
        const previous = new Set(cards.map(card => card.label));
        const seen = new Set();
        for (const card of pageCards) {
            if (!previous.has(card.label) || seen.has(card.label)) cards.push(card);
            seen.add(card.label);
        }
    });
    return cards;
}

// Only a successful card click transfers navigation to the form. A stopped
// search still owns its last verified tab and must restore the original one.
async function visitSecondaryTabs(frame, authorize, visit) {
    const tabs = frame.locator('.home-tabs [role="tab"]').filter({ visible: true });
    const labels = await tabs.allTextContents();
    const selectedTabs = async () => {
        const indices = [];
        for (let index = 0; index < labels.length; index++)
            if (await tabs.nth(index).getAttribute('aria-selected') === 'true') indices.push(index);
        return indices;
    };
    const selected = await selectedTabs();
    if (selected.length > 1) throw new Error('PLATFORM_TABS_AMBIGUOUS');
    // No secondary selection is the current UI's unfiltered list.
    if (!selected.length) return false;
    let owned = selected[0], failure, opened = false;
    try {
        for (let index = 0; index < labels.length; index++) {
            if (index === owned) continue;
            if (JSON.stringify(await tabs.allTextContents()) !== JSON.stringify(labels)
                || await tabs.nth(owned).getAttribute('aria-selected') !== 'true') throw new Error('PLATFORM_TABS_CHANGED');
            await authorize?.();
            try { await tabs.nth(index).click(); }
            catch (error) {
                // The click may have landed. Never assume the old tab is still owned.
                throw Object.assign(error, { stopObservation: true, navigationChanged: true });
            }
            owned = index;
            if (await tabs.nth(index).getAttribute('aria-selected') !== 'true') throw new Error('PLATFORM_TABS_CHANGED');
            await paintTabs(frame);
            opened = await visit();
            if (opened) return true;
        }
    } catch (error) { failure = error; throw error; }
    finally {
        try {
            if (!opened && owned !== selected[0]) {
                await authorize?.('restore');
                const current = await selectedTabs();
                if (JSON.stringify(await tabs.allTextContents()) !== JSON.stringify(labels)
                    || current.length !== 1 || current[0] !== owned) throw new Error('PLATFORM_TABS_CHANGED');
                await tabs.nth(selected[0]).click(); await paintTabs(frame);
                const restored = await selectedTabs();
                if (JSON.stringify(await tabs.allTextContents()) !== JSON.stringify(labels) ||
                    restored.length !== 1 || restored[0] !== selected[0]) throw new Error('PLATFORM_TABS_RESTORE_FAILED');
            }
        } catch (cleanup) {
            const error = failure || cleanup;
            error.details = { ...error.details, navigationCleanup: { message: cleanup.message, code: cleanup.code } };
            if (!failure) throw Object.assign(cleanup, { stopObservation: true });
        }
    }
    return false;
}

async function selectPlatformCard(frame, label, authorize, authorizeRead) {
    const cards = () => frame.locator('.platform-card').filter({ has: frame.getByText(label, { exact: true }) }).filter({ visible: true });
    const click = async () => {
        if (await cards().count() > 1) throw new Error('PLATFORM_CARD_AMBIGUOUS: ' + label);
        if (await cards().count() !== 1) return false;
        await authorize?.();
        await cards().click(); return true;
    };
    if (await click()) return;
    if (authorizeRead) {
        if (await visitSecondaryTabs(frame, authorizeRead, click)) return;
        throw new Error('PLATFORM_CARD_UNAVAILABLE: ' + label);
    }
    const tabs = frame.locator('.home-tabs [role="tab"]').filter({ visible: true });
    for (let index = 0; index < await tabs.count(); index++) {
        await authorize?.();
        await tabs.nth(index).click();
        await frame.evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve())));
        if (await click()) return;
    }
    throw new Error('PLATFORM_CARD_UNAVAILABLE: ' + label);
}

function matchPlatformCards(platforms, category, cards) {
    if (!Array.isArray(cards)) throw new Error('PLATFORM_CARDS_UNAVAILABLE');
    const counts = new Map();
    for (const card of cards) {
        if (typeof card?.label === 'string' && card.label) counts.set(card.label, (counts.get(card.label) || 0) + 1);
    }
    return [...counts].flatMap(([label, count]) => {
        const matches = platforms.filter(platform => platform.categoryId === category
            && [platform.titleZh, platform.title].includes(label));
        if (!matches.length) return [{ label, category }];
        return matches.map(entry => ({ id: entry.hostId || entry.id, label, category,
            ...(count > 1 || matches.length > 1 ? { reason: 'ambiguous-card' } : {}) }));
    });
}

async function observePlatformEntries(catalog, readCategory) {
    if (!catalog || !Array.isArray(catalog.platforms) || !catalog.platforms.length) throw new Error('PLATFORM_CATALOG_UNAVAILABLE');
    const categories = [...new Set((catalog.categories || []).map(category => category.id)
        .concat(catalog.platforms.map(platform => platform.categoryId)))];
    if (categories.some(id => typeof id !== 'string' || !id)) throw new Error('PLATFORM_CATALOG_UNAVAILABLE');
    const entries = [];
    for (const category of categories) {
        entries.push(...matchPlatformCards(catalog.platforms, category, await readCategory(category)));
    }
    return { status: 'read', source: 'rendered-platform-cards', categories, entries };
}

function bindFormPresentation(metadata, presentation, declaredBindings = []) {
    const fields = metadata.map(field => {
        const controls = presentation.filter(control => control.id && control.id === field.id);
        if (controls.length > 1) throw new Error('FORM_CONTROL_AMBIGUOUS: ' + field.id);
        const control = controls[0];
        return { ...field, ...(control || {}), label: control?.label || field.label,
            visible: control ? control.visible : field.hidden === true ? false : undefined };
    });
    for (const control of presentation) if (!metadata.some(field => field.id && field.id === control.id)) {
        const bindings = declaredBindings.filter(binding => binding.id && binding.id === control.id);
        if (bindings.length > 1) throw new Error('FORM_CONTROL_AMBIGUOUS: ' + control.id);
        if (bindings.length === 1) fields.push({ ...control, key: bindings[0].key, schemaMissing: true });
        else if (control.label) fields.push(control);
    }
    return { status: 'read', source: 'current-form-and-rendered-controls', fields };
}
module.exports = { readFormPresentation, readPlatformCards, selectPlatformCard, matchPlatformCards, observePlatformEntries, bindFormPresentation };
