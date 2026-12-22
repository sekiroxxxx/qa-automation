'use strict';

const { UiError } = require('../execution/case-errors');
const { withChoiceMenu } = require('./choice-menu');

const isAndroidBuildPlatform = id => ['android', 'google-play', 'huawei-agc'].includes(id);

function androidApiLevelControlId(key) {
    const match = /^packages\.(android|google-play)\.apiLevel$/.exec(key);
    return match && 'custom-package:' + match[1] + ':apiLevel';
}

async function readAndroidApiLevels(control, frame, { key, type }, authorize) {
    const valueFor = label => {
        const match = /^android-(0|[1-9]\d*)$/.exec(label);
        if (!match) return undefined;
        if (type === 'string') return label;
        const value = Number(match[1]);
        return Number.isSafeInteger(value) ? value : undefined;
    };
    return withChoiceMenu(control, frame, key, ({ selected, options }) => {
        const choices = options.flatMap(option => {
            const value = valueFor(option.label);
            return value === undefined ? [] : [{ ...option, value }];
        });
        if (!choices.some(choice => choice.enabled)) {
            throw new UiError('ANDROID_API_LEVELS_UNAVAILABLE', 'The current Builder menu has no enabled Android API levels');
        }
        if (new Set(choices.map(choice => choice.value)).size !== choices.length) {
            throw new UiError('UI_CHOICES_AMBIGUOUS', 'Android API levels have duplicate values: ' + key);
        }
        const selectedValue = valueFor(selected);
        if (selectedValue === undefined) {
            // The visible options remain useful evidence, but an unknown previous
            // value cannot be safely restored. Never invent a default selection.
            throw Object.assign(new UiError('CURRENT_CHOICE_UNVERIFIED', 'The current Android API level has no unique menu identity'), {
                availableChoices: choices.filter(choice => choice.enabled).map(({ label, value }) => ({ label, value })),
            });
        }
        if (!choices.some(choice => choice.value === selectedValue)) {
            choices.push({ label: selected, value: selectedValue, enabled: false });
        }
        return { selectedValue, options: choices, inspection: { closed: true, selectionUnchanged: true } };
    }, authorize);
}

module.exports = { androidApiLevelControlId, readAndroidApiLevels, isAndroidBuildPlatform };
