'use strict';

const { isSharedProvider } = require('../../core/configuration/openpaas-form');

const segment = /^[a-z\d_][a-z\d_-]*$/i;
const safePath = path => typeof path === 'string'
    && path.split('.').every(key => segment.test(key) && !['__proto__', 'constructor', 'prototype'].includes(key));
const scalarTypes = { text: 'string', boolean: 'boolean', number: 'number' };

function projectField(properties, path, field, id, modelBinding = false) {
    const [key, ...rest] = path;
    if (!Object.hasOwn(properties, key)) properties[key] = rest.length ? { type: 'object' } : {};
    const property = properties[key];
    if (rest.length) {
        if (property.type === 'object') projectField(property.properties ||= {}, rest, field, id, modelBinding);
        return;
    }
    if (id) property.builderControlId = 'field-' + id;
    if (field.hidden !== undefined) property.hidden = field.hidden;
    if (field.readonly || field.unsupported) property.builderReadonly = true;
    if (field.required) property.builderRequired = true;
    if (field.kind === 'text') {
        if (Number.isSafeInteger(field.minLength) && field.minLength >= 0) property.minLength = field.minLength;
        if (Number.isSafeInteger(field.maxLength) && field.maxLength >= 0) property.maxLength = field.maxLength;
        if (typeof field.pattern === 'string' && field.pattern) property.pattern = field.pattern;
    }
    if (field.label) property.title = field.label;
    if (field.kind === 'object' && field.properties) {
        property.type = 'object';
        property.properties ||= {};
        for (const [child, model] of Object.entries(field.properties)) {
            if (safePath(child) && !child.includes('.')) {
                projectField(property.properties, [child], {
                    ...model,
                    readonly: field.readonly || field.unsupported || model.readonly,
                }, id && id + '-' + child, modelBinding);
            }
        }
        return;
    }
    if (field.kind === 'select') {
        const choices = field.choices || [];
        const type = typeof choices[0]?.value;
        if (!['string', 'number', 'boolean'].includes(type)
            || choices.some(choice => typeof choice.value !== type || !choice.label)
            || new Set(choices.map(choice => choice.value)).size !== choices.length
            || new Set(choices.map(choice => choice.label)).size !== choices.length) return;
        property.type = type;
        property.enum = choices.map(choice => choice.value);
        property.enumDescriptions = choices.map(choice => choice.label);
        property.builderMenu = true;
        if (id && modelBinding) {
            property.builderFieldKind = 'select';
            property.builderUnavailableChoices = choices.filter(choice => choice.disabled || choice.missing).map(choice => choice.value);
            if (choices.some(choice => choice.value === field.selectedChoice)) property.builderSelectedChoice = field.selectedChoice;
        }
    } else if (Object.hasOwn(scalarTypes, field.kind)) {
        if (id && modelBinding) property.builderFieldKind = field.kind;
        property.type = field.kind === 'number' && property.type === 'integer' ? 'integer' : scalarTypes[field.kind];
        if (field.minimum !== undefined) property.minimum = field.minimum;
        if (field.maximum !== undefined) property.maximum = field.maximum;
        delete property.enum;
        delete property.enumDescriptions;
    }
}

// A template's plugin owns the view. Its target owns the saved options.
// Only project declared, visible controls of the current built-in view.
function projectSharedPlugin(plugin, fields, platform, context, plugins) {
    const provider = plugin.pluginId;
    const prefix = 'packages.' + platform;
    const valid = !context?.failed && safePath(platform) && !platform.includes('.') && plugin.builtin === true
        && plugin.optionsKey === prefix && context?.id === platform && context.owner === provider
        && context.template === provider && context.resourcePlatform === provider
        && plugins.every(item => item === plugin || item.pluginId !== provider && item.optionsKey !== prefix);
    // Retain the requested target even on failure, for field identity and
    // diagnostics. Only a validated binding may produce selectable fields.
    if (safePath(platform) && !platform.includes('.')) plugin.builderTarget = platform;
    if (!valid) plugin.builderBindingError = context?.failed ? 'FIELD_OWNER_QUERY_FAILED' : 'FIELD_BINDING_UNVERIFIED';
    for (const [key, property] of Object.entries(plugin.properties || {})) {
        if (!['appid', 'versionName', 'deviceOrientation', 'networkTimeout'].includes(key)) {
            property.builderBindingError = 'FIELD_PROTECTED';
            continue;
        }
        const matches = fields.filter(field => field.binding?.pluginId === provider && field.binding.key === key);
        const [field] = matches;
        // The live model owns presentation and required metadata even when
        // the save path cannot be verified. It must not grant write access.
        if (matches.length === 1 && field.binding.builtin === true && field.required)
            property.builderRequired = true;
        if (!valid || matches.length !== 1 || field.binding.builtin !== true
            || field.binding.optionsKey !== undefined && field.binding.optionsKey !== prefix
            || field.id !== 'package:' + provider + ':' + key
            || fields.some(item => item !== field && item.id === field.id)) {
            property.builderBindingError = matches.length > 1 ? 'FIELD_BINDING_AMBIGUOUS' : 'FIELD_BINDING_UNVERIFIED';
            continue;
        }
        if (field.hidden || field.unsupported) {
            property.builderBindingError = field.hidden ? 'FIELD_HIDDEN' : 'FIELD_NOT_EDITABLE';
            continue;
        }
        if (key === 'appid') {
            if (field.kind !== 'select' || property.type !== 'string') {
                property.builderBindingError = 'FIELD_GAME_CONTROL_UNVERIFIED';
                continue;
            }
            property.builderGame = true;
        } else if (key === 'networkTimeout' ? field.kind !== 'object'
            : property.type !== 'string' || !['text', 'select'].includes(field.kind)) {
            property.builderBindingError = 'FIELD_CONTROL_UNSUPPORTED';
            continue;
        }
        projectField(plugin.properties, [key], field, field.id);
    }
}

function projectBuilderForm(schema, fields, platform, context) {
    const plugins = schema.platformOptions?.plugins || [];
    for (const plugin of plugins) {
        delete plugin.builderTarget;
        if (platform && platform !== plugin.pluginId && isSharedProvider(plugin.pluginId))
            projectSharedPlugin(plugin, fields, platform, context, plugins);
    }
    // A custom renderer can hide or replace controls independently of field.hidden.
    const customViews = new Set(fields.flatMap(field => field.view?.pluginId ? [field.view.pluginId] : []));
    for (const field of fields) {
        const binding = field.binding;
        const localKey = binding ? binding.key : field.id;
        if (!safePath(localKey)) continue;
        const matches = binding ? plugins.filter(plugin => plugin.pluginId === binding.pluginId
            && plugin.optionsKey === 'packages.' + binding.pluginId) : [];
        const properties = binding ? matches.length === 1 && matches[0].properties : schema.common?.properties;
        if (properties) projectField(properties, localKey.split('.'), field, field.id, !customViews.has(binding?.pluginId));
    }
    return schema;
}

module.exports = { projectBuilderForm, projectField };
