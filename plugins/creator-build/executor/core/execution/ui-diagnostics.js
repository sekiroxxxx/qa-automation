'use strict';

const { UiError, redactEvidence } = require('./case-errors');

// Observe semantic validation messages only. Never dump the full page or input values.
async function readUiDiagnostics(page, privateLabels = []) {
    const frames = [];
    for (const frame of page.frames()) {
        const observed = await frame.evaluate(privateLabels => {
            const roots = [document];
            for (let index = 0; index < roots.length; index++) {
                for (const node of roots[index].querySelectorAll('*')) if (node.shadowRoot) roots.push(node.shadowRoot);
            }
            const select = selector => roots.flatMap(root => Array.from(root.querySelectorAll(selector)));
            const visible = node => {
                const rect = node.getBoundingClientRect(), style = getComputedStyle(node);
                return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
            };
            const secrets = select('input, textarea, [role="combobox"]')
                .filter(node => node.type === 'password' || privateLabels.includes(node.getAttribute('aria-label'))
                    || Array.from(node.labels || []).some(label => privateLabels.includes(label.textContent.trim())))
                .map(node => node.value || node.textContent.trim()).filter(Boolean);
            const redact = value => secrets.reduce((text, secret) => text.split(secret).join('<private-material>'), value).slice(0, 1600);
            const text = node => redact((node.textContent || '').trim());
            const alerts = select('[role="alert"], [role="alertdialog"]')
                .filter(visible).map(text).filter(Boolean).slice(0, 20);
            const invalidNodes = select('[aria-invalid="true"], input:invalid, textarea:invalid, select:invalid')
                .filter(node => visible(node) && !node.disabled);
            const invalid = invalidNodes.slice(0, 20).map(node => {
                    const refs = [node.getAttribute('aria-errormessage'), node.getAttribute('aria-describedby')]
                        .filter(Boolean).join(' ').split(/\s+/).filter(Boolean);
                    return { controlId: node.id || undefined, label: node.getAttribute('aria-label') || Array.from(node.labels || []).map(text).join(' '),
                        messages: refs.map(id => node.getRootNode().getElementById(id)).filter(node => node && visible(node)).map(text).filter(Boolean),
                        validationMessage: redact(node.validationMessage || '') };
                });
            const notifications = select('[role="alert"], [role="alertdialog"]')
                .filter(visible).slice(0, 20).map(node => ({ text: text(node), level: node.getAttribute('data-severity') || node.getAttribute('data-level') }));
            // Hosts also publish submission notices as status messages. Keep
            // them as evidence: neither a status nor an alert proves rejection.
            const statuses = select('[role="status"]').filter(visible).map(text).filter(Boolean).slice(0, 20);
            return { alerts, invalid, notifications, statuses };
        }, privateLabels);
        frames.push(redactEvidence(observed));
    }
    return { observedAt: Date.now(), captureScope: 'visible-semantic-messages', textLimit: 1600, perKindLimit: 20, frames };
}

async function readBuildReadiness(page, button, privateLabels) {
    if (await button.count() !== 1 || !await button.isVisible()) throw new UiError('BUILD_CONTROL_MISSING', 'A unique visible build button is required');
    const ui = await readUiDiagnostics(page, privateLabels);
    const invalid = ui.frames.flatMap(frame => frame.invalid);
    const enabled = await button.isEnabled();
    return { ready: enabled && !invalid.length, enabled, ui,
        reason: invalid.length ? invalid.map(field => [field.label, ...field.messages, field.validationMessage].filter(Boolean).join(': ')).join('; ')
            : !enabled ? 'Build button is disabled by the current form; no task was submitted' : undefined };
}

module.exports = { readUiDiagnostics, readBuildReadiness };
