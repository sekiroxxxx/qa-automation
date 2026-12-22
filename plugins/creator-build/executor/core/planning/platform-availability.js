'use strict';

// Builder Web's native category filters, also used when an older panel
// doesn't expose its own isHiddenByOS helper.
function hiddenByOS(id, os) {
    return os === 'darwin' && id === 'windows' || os === 'win32' && (id === 'ios' || id === 'mac');
}

function notApplicable(reason) {
    return ['platform-not-registered', 'platform-hidden-on-os', 'platform-internal-template', 'platform-disabled'].includes(reason);
}

module.exports = { hiddenByOS, notApplicable };
