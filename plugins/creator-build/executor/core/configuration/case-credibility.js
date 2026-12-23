'use strict';

const { isDeepStrictEqual } = require('util');
const { assessObservedChoice, availableObservedChoices } = require('./observed-choices');
const { lockedRemoteValue, supportsBundleLink } = require('./main-bundle-configuration');
const { caseTemplate } = require('./case-templates');

const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const controlsByKind = {
    text: ['text'],
    menu: ['button', 'combobox'],
    game: ['button', 'combobox'],
    toggle: ['checkbox', 'switch'],
    number: ['number'],
};

function sameBinding(left, right) {
    return left?.key === right.key && left.schemaOwner === right.schemaOwner
        && left.pluginId === right.pluginId && left.optionsKey === right.optionsKey
        && left.targetPlatform === right.targetPlatform && left.viewSource === right.viewSource;
}

const androidPackage = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/;
const isAndroidPackage = purpose => purpose === 'packages.android.packageName' || purpose === 'packages.google-play.packageName';

// The dynamic definition must retain stricter Builder constraints. A stored
// definition may predate this rule, so check the purpose again at execution.
function packageConstraints(schema) {
    return { ...schema, pattern: schema?.pattern
        ? '^(?=.*(?:' + schema.pattern + '))' + androidPackage.source
        : androidPackage.source,
        description: 'Android 包名至少两段，以点分隔。每段以字母开头，只能包含英文字母、数字和下划线，并须符合 Builder 的格式要求。' };
}

function validText(value, schema, purpose) {
    return typeof value === 'string' && (value.trim().length > 0 || value === '' && schema.allowEmpty)
        && (!isAndroidPackage(purpose) || androidPackage.test(value))
        && (schema.minLength === undefined || Array.from(value).length >= schema.minLength)
        && (schema.maxLength === undefined || Array.from(value).length <= schema.maxLength)
        && (schema.pattern === undefined || new RegExp(schema.pattern, 'u').test(value));
}

function isBuilderRequired(field) {
    const rules = field.verifyRules ?? field.external?.verifyRules;
    return field.builderRequired === true || field.required === true || Array.isArray(rules) && rules.includes('required');
}

function fieldConstraints(field, purpose, control) {
    // A product requirement concerns the final form. It does not require
    // every QA member to override a value the project already supplies.
    const required = isBuilderRequired(field) ? { builderRequired: true } : undefined;
    if (control === 'number') return { ...required, minimum: field.minimum, maximum: field.maximum, exclusiveMinimum: field.exclusiveMinimum,
        exclusiveMaximum: field.exclusiveMaximum, multipleOf: field.multipleOf,
        integer: field.integer ?? field.type === 'integer' };
    if (control === 'text') {
        return { ...required, minLength: field.minLength, maxLength: field.maxLength, pattern: field.pattern,
            ...(purpose !== 'name' && !required && { allowEmpty: true }) };
    }
    return required;
}

function fieldResult(observation, template, purpose, { explicit, target, requiredChoices }) {
    const expected = template.binding || { key: template.key, schemaOwner: 'common' };
    const result = { purpose, ...expected, ...(explicit ? { target } : {}) };
    const unavailable = reason => ({ ...result, status: explicit || requiredChoices.length ? 'blocked' : 'retain', reason });
    const blocked = (reason, details) => ({ ...result, status: 'blocked', reason, ...details });
    const schema = observation.schemaFields.filter(field => sameBinding(field?.binding, expected));
    const rendered = observation.controls.filter(control => sameBinding(control?.binding, expected));
    const visible = rendered.filter(control => control.visible === true);
    if (schema.length > 1 || visible.length > 1) return blocked('FIELD_BINDING_AMBIGUOUS');
    const [field] = schema, [control] = visible;
    if (!field) return unavailable('FIELD_SCHEMA_UNAVAILABLE');
    if (!control && !(field.hidden === true || rendered.length && rendered.every(item => item.visible === false))) {
        return blocked('FIELD_PRESENTATION_UNVERIFIED');
    }
    if (!control || field.hidden === true || field.readonly === true || control.editable === false) {
        return unavailable('FIELD_NOT_EDITABLE');
    }
    if (!control.id || control.editable !== true || observation.controls.some(item => item && item !== control
        && item.id === control.id && item.visible === true)) return blocked('FIELD_CONTROL_UNVERIFIED');
    if (field.type !== template.type || !controlsByKind[template.control].includes(control.type)) {
        return unavailable('FIELD_CONTROL_UNSUPPORTED');
    }
    if (control.reason) return unavailable(control.reason);
    const before = control.value;
    if (typeof before !== template.type || template.type === 'number' && !Number.isFinite(before)) return blocked('FIELD_VALUE_UNVERIFIED');
    const binding = { ...field.binding, controlId: control.id, controlType: control.type,
        ...(control.group ? { group: control.group } : {}) };
    const verified = { ...result, status: 'verified', binding, before,
        ...(isBuilderRequired(field) && { constraints: { builderRequired: true } }) };
    if (template.control === 'game') {
        try {
            const allowedValues = availableObservedChoices(control.choices).map(choice => choice.value);
            if (explicit && !allowedValues.includes(target)) return blocked('OPENPAAS_GAME_UNAVAILABLE');
            if (!allowedValues.length) return unavailable('OPENPAAS_GAMES_UNAVAILABLE');
            return { ...verified, allowedValues };
        } catch (error) {
            if (error.code !== 'OBSERVED_CHOICES_INVALID') throw error;
            return blocked(error.code);
        }
    }
    if (template.control === 'number') {
        const constraints = fieldConstraints(field, purpose, template.control);
        if (explicit && !validNumber(target, constraints)) return blocked('TARGET_INVALID');
        return { ...verified, constraints };
    }
    if (template.control === 'text') {
        const constraints = fieldConstraints(field, purpose, template.control);
        try {
            if (constraints.pattern !== undefined) new RegExp(constraints.pattern, 'u');
            if (explicit && !validText(target, constraints, purpose)) return blocked('TARGET_INVALID');
        } catch {
            return blocked('FIELD_CONSTRAINT_INVALID');
        }
        return { ...verified, constraints };
    }
    if (template.control === 'toggle') return explicit && typeof target !== 'boolean' ? blocked('TARGET_INVALID') : verified;

    if (control.menuClosed !== true || !isDeepStrictEqual(before, control.valueAfterMenu)) {
        return blocked('MENU_RESTORATION_UNVERIFIED');
    }
    if (!Array.isArray(field.values) || !field.values.length || new Set(field.values).size !== field.values.length
        || field.values.some(value => typeof value !== field.type)) {
        return unavailable('FIELD_CHOICES_SCHEMA_UNAVAILABLE');
    }
    const assess = target => assessObservedChoice({ choices: control.choices, target, current: before });
    try {
        const required = requiredChoices.filter(value => !field.values.includes(value) || assess(value).status !== 'available');
        if (required.length) return blocked('REQUIRED_CHOICES_UNAVAILABLE', { missingValues: required });
        if (!field.values.includes(before) || !template.androidApiLevel && assess(before).status !== 'available') {
            return unavailable('CURRENT_CHOICE_UNVERIFIED');
        }
        if (explicit) {
            if (!field.values.includes(target)) return blocked('TARGET_NOT_IN_SCHEMA');
            const outcome = assess(target);
            if (outcome.status !== 'available') return blocked(outcome.reason);
        }
        const allowedValues = field.values.filter(value => assess(value).status === 'available');
        return { ...verified, allowedValues };
    } catch (error) {
        if (error.code !== 'OBSERVED_CHOICES_INVALID') throw error;
        return blocked(error.code);
    }
}

function validNumber(value, schema) {
    return Number.isFinite(value) && (!schema.integer || Number.isInteger(value))
        && (schema.minimum === undefined || value >= schema.minimum)
        && (schema.maximum === undefined || value <= schema.maximum)
        && (typeof schema.exclusiveMinimum !== 'number' || value > schema.exclusiveMinimum)
        && (typeof schema.exclusiveMaximum !== 'number' || value < schema.exclusiveMaximum)
        && (schema.multipleOf === undefined || schema.multipleOf > 0
            && Math.abs(value / schema.multipleOf - Math.round(value / schema.multipleOf)) < 1e-8);
}

function verifyCaseInputs(observation, request, { requiredChoices = {}, template = caseTemplate(request?.identity) } = {}) {
    const platform = request?.platform;
    const identity = request?.identity;
    const diagnostic = (reason, details) => ({ stage: 'credibility', platform, reason, ...details });
    const reject = (reason, details) => ({ status: 'blocked', platform, diagnostics: [diagnostic(reason, details)] });
    if (!template || !['projectPath', 'os', 'builderUiVersion', 'builderWebVersion'].every(key => typeof identity[key] === 'string' && identity[key])
        || !isDeepStrictEqual(observation?.identity, identity)) return reject('HOST_IDENTITY_UNVERIFIED');
    if (!platform || !platform.categoryId || !platform.platformId || !isDeepStrictEqual(observation.platform, platform)
        || observation.form?.status !== 'read' || !isDeepStrictEqual(observation.form.platform, platform)
        || !Array.isArray(observation.schemaFields) || !Array.isArray(observation.controls)) return reject('PLATFORM_FORM_UNVERIFIED');
    if (observation.safety?.draft !== 'safe' || observation.safety?.tasks !== 'idle') return reject('HOST_STATE_UNSAFE');
    const targets = request.targets;
    const explicit = targets !== undefined;
    if (explicit && (!targets || Object.getPrototypeOf(targets) !== Object.prototype || !Object.keys(targets).length)) {
        return reject('TARGETS_INVALID');
    }
    const purposes = explicit ? Object.keys(template).filter(purpose => has(targets, purpose))
        : ['name', 'compression'].filter(purpose => has(template, purpose));
    if (explicit && Object.keys(targets).length !== purposes.length) {
        return reject('TARGET_UNSUPPORTED', { targets: Object.keys(targets).filter(purpose => !has(template, purpose)) });
    }
    const inScope = proof => proof?.status === 'verified' && typeof proof.reference === 'string' && proof.reference
        && isDeepStrictEqual(proof.platform, platform)
        && isDeepStrictEqual(proof.identity, identity);
    const inspect = purpose => fieldResult(observation, template[purpose] || caseTemplate(identity)[purpose], purpose, {
        explicit: explicit && has(targets, purpose), target: targets?.[purpose],
        requiredChoices: requiredChoices[purpose] || [],
    });
    const fields = purposes.filter(purpose => purpose !== 'remote').map(inspect);
    let derived;
    if (explicit && (has(targets, 'compression') || has(targets, 'remote'))) {
        const compression = fields.find(field => field.purpose === 'compression') || inspect('compression');
        if (compression.status !== 'verified') return reject(compression.reason, {
            field: compression.key, ...(has(targets, 'compression') ? { target: targets.compression } : {}),
            ...(compression.missingValues ? { missingValues: compression.missingValues } : {}),
        });
        const mode = targets.compression ?? compression.before;
        const value = lockedRemoteValue(mode);
        if (value !== undefined) {
            const linked = supportsBundleLink(identity, template);
            if (!linked && (observation.bundleRemoteLock?.kind !== 'compression-lock' || !inScope(observation.bundleRemoteLock))) {
                return reject('REMOTE_LOCK_UNVERIFIED', { field: compression.key, target: mode });
            }
            const remote = template.remote || caseTemplate(identity).remote;
            if (has(targets, 'remote') && targets.remote !== value) {
                return reject('REMOTE_LOCK_CONFLICT', { field: remote.key, target: targets.remote, expected: value });
            }
            const switches = observation.controls.filter(c => c.visible && c.binding?.key === remote.key
                && ['checkbox', 'switch'].includes(c.type));
            derived = { kind: 'derived-field', after: template.compression.key, key: remote.key, value,
                compression: mode, reference: linked ? 'creator3.mainBundleCompressionType' : observation.bundleRemoteLock.reference,
                ...(switches.length === 1 && { controlId: switches[0].id }) };
        } else if (has(targets, 'remote')) fields.push(inspect('remote'));
    }
    const diagnostics = fields.filter(field => field.status !== 'verified').map(field => diagnostic(field.reason, {
        field: field.key, purpose: field.purpose, status: field.status, ...(has(field, 'target') ? { target: field.target } : {}),
        ...(field.missingValues ? { missingValues: field.missingValues } : {}),
    }));
    return JSON.parse(JSON.stringify({ status: fields.some(field => field.status === 'blocked') ? 'blocked' : 'verified',
        identity, platform, source: observation.source, explicit, targets, fields, derived, diagnostics }));
}

module.exports = { validText, validNumber, verifyCaseInputs, fieldResult, fieldConstraints, isBuilderRequired,
    isAndroidPackage, packageConstraints };
