'use strict';

// Only known prerequisites explicitly raised by the executor/material resolver may block a case.
class PreconditionError extends Error {
    constructor(code, message) {
        super(code + ': ' + message);
        this.name = 'PreconditionError';
        this.code = code;
    }
}

class UiError extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'UiError';
        this.code = code;
    }
}
function redactEvidence(value, secrets = [], seen = new Set()) {
    if (typeof value === 'string') {
        let text = value
            .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gi, '<private-material>')
            .replace(/\b(?:Bearer|Basic)\s+[^\s,;"']+/gi, '<private-material>')
            .replace(/(\b(?:authorization|cookie|set-cookie|password|passphrase|(?:access|refresh|id)?[_-]?token|(?:client[_-]?)?secret|private[_-]?key|api[_-]?key|xxteaKey|contextSignature)["']?\s*[:=]\s*)[^\r\n]*/gi, '$1<private-material>');
        for (const secret of secrets) if (typeof secret === 'string' && secret) text = text.split(secret).join('<private-material>');
        return text;
    }
    if (!value || typeof value !== 'object') return typeof value === 'bigint' ? String(value) : value;
    if (seen.has(value)) return '<circular-reference>';
    seen.add(value);
    const result = Array.isArray(value) ? value.map(item => redactEvidence(item, secrets, seen))
        : Object.fromEntries(Object.keys(value).map(key => [key, /password|passphrase|token|authorization|secret|private.?key|privatePem|certificate|keystore|xxtea|contextSignature/i.test(key)
            ? '<private-material>' : redactEvidence(value[key], secrets, seen)]));
    seen.delete(value);
    return result;
}

function serializeError(error, secrets = [], seen = new Set()) {
    if (!error || typeof error !== 'object') return { name: 'Error', message: redactEvidence(String(error), secrets), observedAt: Date.now() };
    if (seen.has(error)) return { name: 'Error', message: '<circular-cause>' };
    seen.add(error);
    const result = redactEvidence({ name: error.name || 'Error', message: error.message || String(error),
        code: error.code, stack: error.stack, details: error.details,
        observedAt: error.observedAt || Date.now(), phase: error.phase }, secrets);
    if (error.cause !== undefined) result.cause = serializeError(error.cause, secrets, seen);
    if (Array.isArray(error.errors)) result.errors = error.errors.map(item => serializeError(item, secrets, seen));
    seen.delete(error);
    return result;
}

function deserializeError(value) {
    if (!value || typeof value !== 'object') return new Error(String(value));
    const error = Object.assign(new Error(value.message || 'Remote error'), value);
    if (value.cause) error.cause = deserializeError(value.cause);
    return error;
}

function invocationFailure(error, { identity, runId, submissionState = 'unknown', previousResult } = {}) {
    const errorDetails = serializeError(error);
    return { kind: 'automation-invocation-failure', status: 'failed',
        buildSubmitted: previousResult?.buildSubmitted === true ? true : submissionState === 'not-started' ? false : null,
        submissionState, runId, identity, error: errorDetails.message, errorDetails,
        previousResult: redactEvidence(previousResult) };
}

module.exports = { PreconditionError, UiError, serializeError, deserializeError, redactEvidence, invocationFailure };
