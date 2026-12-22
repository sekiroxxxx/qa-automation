'use strict';

const { redactEvidence } = require('../execution/case-errors');

// Only text from the owned pages. Never serialize JS handles, arguments,
// source URLs, stacks, local paths or raw authentication payloads.
function summary(text) {
    if (typeof text !== 'string' || !text.trim()) return 'Creator 未提供错误摘要';
    if (text.length > 8192) return '错误信息过长，正文已隐藏';
    if (/-----BEGIN |(?:Bearer|Basic)\s+\S+|authorization|cookie|password|passphrase|token|secret|private.?key|signature|keystore|xxtea|credential|(?:access|api).?key|(?:app|game).?id\s*[:=]|凭据|密钥|密码/i.test(text))
        return '错误包含敏感信息，正文已隐藏';
    return redactEvidence(text.split(/[\r\n]/, 1)[0])
        .replace(/(?:[a-z][a-z0-9+.-]*:\/\/|(?:[a-z]:)?[\\/])[^\s]+/gi, '<location>')
        .replace(/[\w.+-]+@[\w.-]+|[a-z0-9_-]{32,}/gi, '<private-material>').slice(0, 500);
}

function collectBuilderErrors(view) {
    const records = new Map(), removers = [], sources = [];
    const pages = new Map();
    if (view?.editorPage) pages.set(view.editorPage, 'editor');
    if (view?.page) pages.set(view.page, view.page === view.editorPage ? 'editor-builder' : 'builder');
    let stage = 'observation', platformId, total = 0, dropped = 0, failed = false;
    let formFailure;
    for (const [page, source] of pages) {
        if (typeof page.on !== 'function' || typeof page.off !== 'function') continue;
        const add = (kind, text) => {
            const message = summary(text), at = new Date().toISOString();
            const key = JSON.stringify([source, kind, stage, platformId, message]);
            const prior = records.get(key);
            total++;
            if (prior) { prior.count++; prior.lastAt = at; }
            else if (records.size >= 100) dropped++;
            else records.set(key, { source, kind, stage, ...(platformId && { platformId }), message, count: 1, firstAt: at, lastAt: at });
        };
        try {
            for (const event of ['console', 'pageerror']) {
                const handler = entry => {
                    try {
                        if (event === 'pageerror') add(event, entry.message);
                        else if (entry.type() === 'error') add(event, entry.text());
                        else if (entry.type() === 'warning' && source !== 'editor' && platformId &&
                            (stage === 'form' || stage === 'binding')) {
                            const match = /^\[BuilderForm\]\s+(\{.{1,1024}\})$/.exec(entry.text());
                            if (!match) return;
                            let row;
                            try { row = JSON.parse(match[1]); } catch { return; }
                            if (row.platform === platformId && row.event === 'load-failed' &&
                                row.phase === 'settings-initialize' && row.step === 'engine-profile')
                                formFailure = 'BUILDER_ENGINE_PROFILE_FAILED';
                        }
                    } catch { failed = true; }
                };
                page.on(event, handler);
                removers.push(() => page.off(event, handler));
            }
            sources.push(source);
        } catch { failed = true; }
    }
    return {
        phase(nextStage, nextPlatform) { stage = nextStage; platformId = nextPlatform; formFailure = undefined; },
        formFailure(id) { return id === platformId ? formFailure : undefined; },
        finish() {
            for (const remove of removers) {
                try { remove(); } catch { failed = true; }
            }
            const status = !sources.length ? failed ? 'failed' : 'not-collected'
                : failed || dropped || sources.length < pages.size ? 'partial' : 'collected';
            return { status, scope: 'builder-observation', sources, total, dropped, entries: [...records.values()] };
        },
    };
}

module.exports = { collectBuilderErrors };
