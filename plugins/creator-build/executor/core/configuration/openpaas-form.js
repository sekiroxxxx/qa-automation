'use strict';

const timeoutKeys = ['XMLHttpRequest', 'Websocket', 'uploadFile', 'downloadFile'];
const uploadTimeoutKey = 'packages.openpaas.networkTimeout.uploadFile';
const isSharedProvider = id => id === 'openpaas' || id === 'gi-openpaas';

function readLegacyOpenPaasTimeout(options, field) {
    const value = options && Object.hasOwn(options, 'networkTimeout') ? options.networkTimeout : undefined;
    if (typeof value === 'string' && value.trim() && timeoutKeys.some(key => field === 'networkTimeout.' + key)) {
        // Builder displays the legacy string as the value of each timeout input.
        return value;
    }
}

function projectOpenPaasForm(schema, view) {
    if (!view) return;
    const plugins = schema?.platformOptions?.plugins?.filter(plugin => plugin.optionsKey === 'packages.openpaas') || [];
    if (plugins.length !== 1) return;
    const [plugin] = plugins;
    if (plugin.pluginId !== 'openpaas' || plugin.builtin !== true || !plugin.views?.length) return;

    const { deviceOrientation, networkTimeout } = plugin.properties || {};
    if (deviceOrientation?.type === 'string' && deviceOrientation.enum?.length && view.deviceOrientation?.hidden === false) {
        deviceOrientation.hidden = false;
    }
    const timeoutView = view.networkTimeout;
    if (networkTimeout?.type !== 'object' || timeoutView?.hidden !== false) return;
    // Builder exposes these text children through its View, rather than the raw build schema.
    const members = timeoutKeys.flatMap(key => {
        const item = timeoutView.itemConfigs?.[key];
        const declared = networkTimeout.properties?.[key];
        if (item?.render?.ui !== 'ui-input' || item.hidden === true || typeof item.default !== 'string'
            || (declared && declared.type !== 'string')) return [];
        return [[key, declared || { type: 'string' }]];
    });
    if (!members.length) return;
    const visibleProperties = networkTimeout.hidden === true ? {} : networkTimeout.properties;
    networkTimeout.properties = { ...visibleProperties, ...Object.fromEntries(members) };
    networkTimeout.hidden = false;
}

module.exports = { projectOpenPaasForm, readLegacyOpenPaasTimeout, uploadTimeoutKey, isSharedProvider };
