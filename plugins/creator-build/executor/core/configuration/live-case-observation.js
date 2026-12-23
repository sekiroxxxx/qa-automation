'use strict';

const { fieldDefinitions, schemaFields: declaredFields, targetPurposes } = require('./case-fields');
const { fieldResult, isBuilderRequired, isAndroidPackage, packageConstraints } = require('./case-credibility');
const { lockedRemoteValue, supportsBundleLink } = require('./main-bundle-configuration');
const { readRenderedChoices } = require('./configuration-session');
const { readOpenPaasGames, platformGameKey } = require('./openpaas-game');
const { readAndroidApiLevels } = require('./android-api-level');
const { defaultTarget } = require('../planning/case-generation');

async function readCaseFields(frame, form, schema, identity, platform, targets, assertCurrent, { sdkPending = false, only, authorize } = {}) {
    const template = fieldDefinitions(identity, schema);
    const purposes = targetPurposes(targets, template);
    if (supportsBundleLink(identity, template) && lockedRemoteValue(targets?.compression) !== undefined
        && !purposes.includes('remote')) purposes.push('remote');
    const schemaFields = [], controls = [];
    for (const purpose of purposes) {
        if (only && !only.has(purpose)) continue;
        const expected = Object.prototype.hasOwnProperty.call(template, purpose) && template[purpose];
        if (!expected) continue;
        if (expected.binding.targetPlatform && expected.binding.targetPlatform !== platform.platformId) continue;
        if (expected.control === 'game' && expected.key !== platformGameKey(platform.platformId)) continue;
        const { binding, property } = expected;
        const options = property.editPresentationOptions;
        const declaration = { binding, type: expected.type, values: property.enum, hidden: property.hidden && expected.control !== 'game',
            readonly: property.builderReadonly || options?.readonly || options?.disabled, verifyRules: property.external?.verifyRules,
            builderRequired: isBuilderRequired(property),
            minLength: property.minLength, maxLength: property.maxLength, pattern: property.pattern,
            minimum: property.minimum, maximum: property.maximum, exclusiveMinimum: property.exclusiveMinimum,
            exclusiveMaximum: property.exclusiveMaximum, multipleOf: property.multipleOf, integer: property.type === 'integer' };
        schemaFields.push(declaration);
        const matches = form.fields.filter(field => field.key === expected.key);
        const visible = matches.filter(field => field.visible === true);
        if (visible.length === 1) {
            const rendered = visible[0];
            if (rendered.required) declaration.builderRequired = true;
            if (expected.control === 'text') {
                if (rendered.minLength != null) declaration.minLength = Math.max(declaration.minLength ?? 0, rendered.minLength);
                if (rendered.maxLength != null) declaration.maxLength = Math.min(declaration.maxLength ?? Infinity, rendered.maxLength);
                if (rendered.pattern && !declaration.pattern) declaration.pattern = '^(?:' + rendered.pattern + ')$';
            }
        }
        for (const field of matches) {
            const row = { binding, id: field.id, group: field.group, type: field.controlType,
                label: field.label, visible: field.visible, editable: field.editable };
            controls.push(row);
            if (expected.androidApiLevel && sdkPending) {
                row.reason = 'ANDROID_SDK_WRITE_PENDING';
                continue;
            }
            if (visible.length !== 1 || row.visible !== true || !row.id) continue;
            if (row.editable !== true && expected.control !== 'game') continue;
            if (row.editable !== true && only) {
                row.reason = 'FIELD_CHOICES_UNCONFIRMED';
                continue;
            }
            if (assertCurrent) await assertCurrent();
            const control = frame.locator('[id=' + JSON.stringify(row.id) + ']').filter({ visible: true });
            if (await control.count() !== 1) continue;
            if (expected.control === 'game' && ['button', 'combobox'].includes(row.type)) {
                try {
                    await control.and(frame.locator(':enabled:not([aria-disabled="true"])')).waitFor({ state: 'visible' });
                    if (assertCurrent) await assertCurrent();
                    row.editable = true;
                    const observed = await readOpenPaasGames(control, frame, authorize, binding.key);
                    row.value = observed.selected;
                    row.choices = observed.choices;
                } catch (error) {
                    if (error.stopObservation || error.choiceCleanupError || error.code === 'UI_CHOICE_MENU_ALREADY_OPEN') {
                        error.stopObservation = true;
                        error.fieldIssue = { field: binding.key, purpose, stage: 'binding', reason: error.code || error.message };
                        throw error;
                    }
                    row.reason = error.code || error.message;
                }
                continue;
            }
            if (expected.control === 'text' && row.type === 'text') row.value = await control.inputValue();
            if (expected.control === 'number' && row.type === 'number') {
                const value = await control.inputValue();
                if (value.trim() !== '') row.value = Number(value);
            }
            if (expected.control === 'toggle' && ['checkbox', 'switch'].includes(row.type)) row.value = await control.isChecked();
            if (expected.control === 'menu' && ['button', 'combobox'].includes(row.type)) {
                let observed;
                try {
                    if (purpose === 'startScene') {
                        // Asset DB readiness precedes the scene picker's initial render.
                        const labels = property.enumDescriptions.map(label =>
                            label.replace(/[^a-zA-Z0-9]/gu, char => '\\u{' + char.codePointAt(0).toString(16) + '}'));
                        await control.filter({ hasText: new RegExp('^(?:' + labels.join('|') + ')$', 'u') })
                            .waitFor({ state: 'visible', timeout: 3000 });
                    }
                    if (expected.androidApiLevel) {
                        observed = await readAndroidApiLevels(control, frame, expected, authorize);
                        declaration.values = observed.options.map(choice => choice.value);
                        expected.property = { ...property, enum: declaration.values,
                            enumDescriptions: observed.options.map(choice => choice.label) };
                    } else {
                        observed = await readRenderedChoices(control, frame,
                            { enum: property.enum, enumDescriptions: property.enumDescriptions }, expected.key, authorize);
                    }
                } catch (error) {
                    if (error.choiceCleanupError || error.code === 'UI_CHOICE_MENU_ALREADY_OPEN') error.stopObservation = true;
                    row.reason = error.code || error.message;
                    if (expected.androidApiLevel && error.availableChoices) row.availableChoices = error.availableChoices;
                    if (error.stopObservation) {
                        error.fieldIssue = { field: binding.key, purpose, stage: 'binding', reason: row.reason };
                        throw error;
                    }
                    continue;
                }
                row.value = observed.selectedValue;
                row.choices = observed.options;
                row.menuClosed = observed.inspection.closed;
                row.valueAfterMenu = observed.inspection.selectionUnchanged ? observed.selectedValue : undefined;
            }
        }
    }
    return { identity, platform, form: { platform, status: form.status },
        safety: { draft: 'safe', tasks: 'idle' }, schemaFields, controls, template };
}

function selectableFields(observation, fromModel = new Map()) {
    const candidates = Object.entries(observation.template).flatMap(([purpose, definition]) => {
        const model = fromModel.get(purpose);
        if (model) return model.field ? [model.field] : [];
        const field = fieldResult(observation, definition, purpose, { explicit: false, requiredChoices: [] });
        if (field.status !== 'verified') return [];
        const control = observation.controls.find(control => control.id === field.binding.controlId);
        const values = field.allowedValues && control.choices.filter(choice => field.allowedValues.includes(choice.value)
            && (purpose !== 'compression' || lockedRemoteValue(choice.value) === undefined
                || supportsBundleLink(observation.identity, observation.template)))
            .map(({ label, value }) => ({ label, value }));
        if (values?.length === 0) return [];
        const suggestedValue = ['name', 'compression'].includes(purpose) ? defaultTarget(field, observation.platform).target : undefined;
        return [{ id: purpose, key: definition.key, scope: definition.binding.schemaOwner, label: control.label || definition.key,
            ...(suggestedValue !== undefined && { suggestedValue }),
            group: control.group, control: purpose === 'buildScriptsOnly' ? 'menu' : definition.control,
            constraints: field.constraints, choices: purpose === 'buildScriptsOnly' ? [{ label: '关闭', value: false }] : values }];
    });
    const counts = new Map();
    for (const field of candidates) counts.set(field.label, (counts.get(field.label) || 0) + 1);
    return candidates.map(field => {
        if (isAndroidPackage(field.id)) field = { ...field, constraints: packageConstraints(field.constraints) };
        return counts.get(field.label) > 1
            ? { ...field, label: field.label + '（' + field.key.split('.').pop() + '）' } : field;
    });
}

function fieldDiagnostics(observation, schema, form, editableFields, fromModel = new Map()) {
    const offered = new Set(editableFields.map(field => field.id));
    const declared = declaredFields(observation.identity, schema);
    const result = declared.filter(field => !offered.has(field.purpose)).map(field => {
        const group = form.fields.find(control => control.key === field.key && control.visible === true);
        const observed = observation.controls.find(control => control.binding.key === field.key && control.reason);
        const known = group || fromModel.has(field.purpose) || field.binding.targetPlatform || field.property.builderBindingError;
        const readiness = !field.unavailable && observation.template[field.purpose]
            && fieldResult(observation, observation.template[field.purpose], field.purpose, { explicit: false, requiredChoices: [] });
        return { id: field.purpose, key: field.key, scope: field.binding.schemaOwner,
            title: group?.label || field.property.title || field.property.label || field.key,
            ...((field.control === 'game' || field.sharedField && field.key.endsWith('.appid')) && { game: true }),
            ...(field.sharedField && { sharedField: true }),
            ...(known && (isBuilderRequired(field.property) || group?.required) && { required: true }),
            ...(observed?.availableChoices && { availableChoices: observed.availableChoices }),
            reason: field.unavailable || field.property.inventoryReason || fromModel.get(field.purpose)?.reason
                || observed?.reason || readiness?.reason || 'FIELD_CHOICES_UNAVAILABLE' };
    });
    for (const field of form.fields) {
        if (field.visible && !field.key && (field.label || field.id))
            result.push({ ...(field.id && { id: field.id }), title: field.label || field.id, reason: 'FIELD_BINDING_UNVERIFIED' });
    }
    return result;
}

module.exports = { readCaseFields, selectableFields, fieldDiagnostics };
