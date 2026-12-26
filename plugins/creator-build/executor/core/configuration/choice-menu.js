'use strict';

const { UiError } = require('../execution/case-errors');

async function withChoiceMenu(control, frame, key, visit, authorize) {
    if (await control.count() !== 1 || !await control.isVisible()) {
        throw new UiError('UI_CHOICES_UNAVAILABLE', 'Missing unique visible choice control: ' + key);
    }
    // A popup can repeat the trigger's accessible label.
    const id = await control.getAttribute('id');
    control = id ? frame.locator('[id=' + JSON.stringify(id) + ']')
        : control.and(frame.locator('button,[role="combobox"]'));
    if (await control.count() !== 1 || await control.getAttribute('role') === 'listbox') {
        throw new UiError('UI_CHOICE_CONTROL_UNBOUND', 'Choice trigger has no unique identity: ' + key);
    }
    if (!await control.isEnabled()) throw new UiError('UI_CONTROL_NOT_EDITABLE', 'Choice control is not editable: ' + key);
    if (await control.getAttribute('aria-expanded') === 'true') {
        throw new UiError('UI_CHOICE_MENU_ALREADY_OPEN', 'Choice menu was already open: ' + key);
    }

    const selected = (await control.innerText()).trim();
    let listbox, association, opened = false, picking = false, failure;
    try {
        await authorize?.();
        await control.click();
        opened = true;
        association = await control.getAttribute('aria-controls');
        if (!association?.trim()) {
            await control.and(frame.locator('[aria-controls]')).waitFor({ state: 'visible' });
            association = await control.getAttribute('aria-controls');
        }
        const ids = (association || '').trim().split(/\s+/).filter(Boolean);
        if (ids.length !== 1) throw new UiError('UI_CHOICE_MENU_UNBOUND', 'Choice menu has no unique control association: ' + key);
        const candidate = frame.locator('[id=' + JSON.stringify(ids[0]) + ']');
        await candidate.waitFor({ state: 'visible' });
        if (await candidate.count() !== 1 || await candidate.getAttribute('role') !== 'listbox') {
            throw new UiError('UI_CHOICE_MENU_UNBOUND', 'Associated choice list is unavailable: ' + key);
        }
        listbox = candidate;
        const options = await listbox.getByRole('option', { includeHidden: true }).evaluateAll(nodes => nodes.filter(node => {
            const style = getComputedStyle(node);
            return node.getClientRects().length && style.display !== 'none' && style.visibility !== 'hidden'
                && !node.closest('[hidden],[aria-hidden="true"]');
        }).map(node => ({ label: (node.innerText || '').trim(), enabled: !node.matches(':disabled')
            && node.getAttribute('aria-disabled') !== 'true' && !node.hasAttribute('data-disabled') })));
        const pick = async (label, onClick) => {
            const matches = options.filter(option => option.label === label);
            const option = listbox.getByRole('option', { name: label, exact: true });
            if (matches.length !== 1 || !matches[0].enabled || await option.count() !== 1 || !await option.isEnabled()) {
                throw new UiError('UI_CHOICE_UNAVAILABLE', 'Choice must be uniquely available in the current menu: ' + key);
            }
            const { clickObservedOption } = await import('../../../connectors/launcher/observed-controls.mjs');
            await clickObservedOption(option, authorize, () => {
                onClick();
                picking = true;
            });
        };
        return await visit({ selected, options, pick });
    } catch (error) {
        failure = error.stopObservation || error instanceof UiError ? error
            : new UiError(!opened ? 'UI_CHOICE_OPEN_FAILED' : !listbox ? 'UI_CHOICE_MENU_UNBOUND' :
                'UI_CHOICE_OBSERVATION_FAILED', 'Could not inspect the rendered choices: ' + key);
        if (!opened && await control.getAttribute('aria-expanded').catch(() => null) !== 'false')
            failure.stopObservation = true;
        throw failure;
    } finally {
        if (opened && !picking && failure?.stopObservation) {
            failure.choiceCleanupError = { code: 'UI_CHOICE_MENU_RESTORE_FAILED' };
        } else if (opened && !picking) {
            try {
                if (listbox) {
                    // A tooltip can consume Escape before the menu receives it.
                    if (await listbox.isVisible()) {
                        await authorize?.('restore');
                        // A searchable menu can close on blur while ownership is
                        // checked. Clicking a collapsed trigger would reopen it.
                        if (await control.getAttribute('aria-expanded') === 'true') {
                            if (await control.getAttribute('aria-controls') !== association ||
                                await listbox.count() !== 1 || await listbox.getAttribute('role') !== 'listbox' || !await listbox.isVisible())
                                throw new Error('Choice menu changed');
                            await control.click();
                        }
                    }
                    await listbox.waitFor({ state: 'hidden' });
                } else if (await control.getAttribute('aria-expanded') !== 'false') {
                    // With no verified listbox, sending a key could affect an
                    // unrelated control and be recorded as unattributed input.
                    throw new Error('Choice menu state unavailable');
                }
                if (await control.getAttribute('aria-expanded') === 'true') throw new Error('Choice menu remains open');
                if ((await control.innerText()).trim() !== selected) {
                    throw new UiError('UI_CHOICE_INSPECTION_CHANGED_VALUE', 'Reading choices changed the selection: ' + key);
                }
            } catch (error) {
                const cleanup = error instanceof UiError ? error
                    : new UiError('UI_CHOICE_MENU_RESTORE_FAILED', 'Choice inspection did not restore the menu state: ' + key);
                cleanup.choiceCleanupError = { code: cleanup.code, message: cleanup.message };
                if (error.stopObservation) throw Object.assign(error, { choiceCleanupError: cleanup.choiceCleanupError });
                if (!failure) throw cleanup;
                failure.choiceCleanupError = cleanup.choiceCleanupError;
            }
        }
    }
}

module.exports = { withChoiceMenu };
