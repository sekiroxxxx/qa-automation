'use strict';

const { UiError } = require('../execution/case-errors');
const { choiceValue, choiceLabel } = require('./choice-binding');
const { withChoiceMenu } = require('./choice-menu');
const { selectedGame, applyOpenPaasGame } = require('./openpaas-game');

async function setToggle(locator, field, expectedBefore, value, authorize) {
    // The observed binding narrows the action. The observer independently
    // verifies the live native element and its synchronous events.
    if (field.control === 'checkbox' && field.id && typeof expectedBefore === 'boolean' && value === !expectedBefore) {
        const { setObservedCheckbox } = await import('../../../connectors/launcher/observed-controls.mjs');
        const handled = await setObservedCheckbox(locator, expectedBefore, value, authorize);
        if (handled === true) return;
        if (handled !== false) throw Object.assign(new Error('BUILDER_CHECKBOX_UNCONFIRMED'), { inputPerformed: true });
        // A declined attempt never clicked. Do not overwrite a concurrent edit.
        if (await locator.isChecked() !== expectedBefore)
            throw Object.assign(new Error('CASE_FIELD_CHANGED: ' + field.key), { stopObservation: true });
    }
    await authorize?.();
    await locator.setChecked(value);
}

// Metadata supplies value identities; the opened control supplies availability.
// The caller limits observation to supported fields.
async function readRenderedChoices(control, frame, metadata, key, authorize) {
    const declaredActions = metadata.actions === undefined ? [] : metadata.actions;
    if (!Array.isArray(declaredActions) || declaredActions.some(action => !action || typeof action.id !== 'string' || !action.id
        || typeof action.label !== 'string' || !action.label || action.enabled !== undefined && typeof action.enabled !== 'boolean')
        || new Set(declaredActions.map(action => action.id)).size !== declaredActions.length) {
        throw new UiError('UI_CHOICE_ACTIONS_INVALID', 'Choice action metadata is invalid: ' + key);
    }
    return withChoiceMenu(control, frame, key, ({ selected, options: visible }) => {
        const selectedValue = choiceValue(metadata, selected, key);
        if (declaredActions.some(action => action.label === selected))
            throw new UiError('UI_CHOICE_AMBIGUOUS', 'Selected value conflicts with a declared action: ' + key);
        const options = [], actions = [];
        for (const option of visible) {
            const matches = declaredActions.filter(action => action.label === option.label);
            if (matches.length) {
                if (matches.length !== 1 || metadata.enumDescriptions.includes(option.label)) {
                    throw new UiError('UI_CHOICE_AMBIGUOUS', 'Rendered item has conflicting value or action identities: ' + key);
                }
                const action = matches[0];
                if (typeof action.enabled === 'boolean' && action.enabled !== option.enabled) {
                    throw new UiError('UI_CHOICE_ACTION_STATE_MISMATCH', 'Rendered action state differs from its declaration: ' + key);
                }
                actions.push({ id: action.id, enabled: option.enabled });
            } else options.push({ ...option, value: choiceValue(metadata, option.label, key) });
        }
        if (!options.length || new Set(options.map(option => option.value)).size !== options.length) {
            throw new UiError('UI_CHOICES_AMBIGUOUS', 'Rendered choices are empty or duplicate: ' + key);
        }
        if (new Set(actions.map(action => action.id)).size !== actions.length) throw new UiError('UI_CHOICES_AMBIGUOUS', 'Rendered actions are duplicate: ' + key);
        return { source: 'rendered-options', selectedValue, options, actions, inspection: {
            source: 'current-menu', controlBound: true, menuBound: true, closed: true, selectionUnchanged: true,
        } };
    }, authorize);
}

function createFormDriver({ control, frame, metadata, wait, flush, readSavedGame, authorize, gameState }) {
    async function read(field, { rendered = false } = {}) {
        const locator = control(field);
        if (await locator.count() !== 1 || !await locator.isVisible()) throw new Error('Missing unique visible control: ' + field.key);
        if (field.control === 'game') {
            const current = await selectedGame(locator);
            return current || (!rendered && await readSavedGame(field.key)) || '';
        }
        if (field.control === 'enum') return choiceValue(metadata(field), (await locator.innerText()).trim(), field.key);
        if (field.type === 'boolean') return locator.isChecked();
        const value = await locator.inputValue();
        if (field.type !== 'number') return value;
        return value.trim() === '' ? undefined : Number(value);
    }
    async function set(field, value, expectedBefore, beginWrite) {
        const current = await read(field);
        if (expectedBefore !== undefined && current !== expectedBefore) throw new Error('CASE_FIELD_CHANGED: ' + field.key);
        if (current === value) return false;
        const locator = control(field);
        if (!await locator.isEnabled()) throw Object.assign(new UiError('UI_CONTROL_NOT_EDITABLE', 'Control is not editable: ' + field.key), { inputPerformed: false });
        let cancelWrite;
        const write = async () => {
            await authorize?.();
            cancelWrite = beginWrite?.();
        };
        if (field.control === 'game') {
            return applyOpenPaasGame({ key: field.key, control: locator, frame: frame(), value, wait, authorize, beginWrite,
                gameState, original: expectedBefore, flush: () => flush(field, value) });
        }
        let inputPerformed = false;
        let actual, stage = 'control';
        try {
            if (field.control === 'enum') {
                const label = choiceLabel(metadata(field), value, field.key);
                await authorize?.();
                await locator.click();
                const { clickObservedOption } = await import('../../../connectors/launcher/observed-controls.mjs');
                await clickObservedOption(frame().getByRole('option', { name: label, exact: true }), authorize,
                    () => { cancelWrite = beginWrite?.(); });
            } else if (field.type === 'boolean') await setToggle(locator, field, current, value, write);
            else {
                const { fillObservedControl } = await import('../../../connectors/launcher/observed-controls.mjs');
                await fillObservedControl(locator, String(value), write, current);
            }
            inputPerformed = true;
            await wait(async () => (actual = await read(field)), current => current === value, 'UI target did not settle: ' + field.key);
            stage = 'saved';
            await flush(field, value);
            return true;
        } catch (error) {
            if (error.inputPerformed === true) {
                inputPerformed = true;
                error.stopObservation = true;
            }
            if (inputPerformed) delete error.inputRefused;
            else if (error.inputRefused) cancelWrite?.();
            Object.assign(error, { inputPerformed, fieldStage: stage, controlActual: actual });
            throw error;
        }
    }
    return { read, set };
}

module.exports = { readRenderedChoices, createFormDriver };
