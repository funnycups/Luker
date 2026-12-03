const APP_BRIDGES = [
    { name: 'LukerAndroid', kind: 'android' },
    { name: 'LukerHarmony', kind: 'harmony' },
    { name: 'LukerIOS', kind: 'ios' },
    { name: 'LukerDesktop', kind: 'desktop' },
];

const boundEndpointButtons = new WeakMap();

/**
 * Finds the native app bridge exposed on the window object.
 * @param {Window|object} win Window-like object to inspect.
 * @returns {{ kind: string, bridge: object } | null} Detected bridge, or null when running in a plain browser.
 */
export function detectAppBridge(win = window) {
    for (const { name, kind } of APP_BRIDGES) {
        const bridge = win?.[name];
        if (bridge && typeof bridge === 'object') {
            return { kind, bridge };
        }
    }
    return null;
}

/**
 * Returns the mobile/native shell bridge when it supports in-app server address configuration.
 * @param {Window|object} win Window-like object to inspect.
 * @returns {object|null}
 */
export function getNativeEndpointBridge(win = window) {
    const detected = detectAppBridge(win);
    if (!detected || detected.kind === 'desktop') {
        return null;
    }
    return typeof detected.bridge.openEndpointSettings === 'function' ? detected.bridge : null;
}

/**
 * Reads normalized endpoint metadata from the native shell when supported.
 * @param {Window|object} win Window-like object to inspect.
 * @returns {Promise<{ baseUrl: string, usesLocalRuntime: boolean, isLiteBuild: boolean } | null>}
 */
export async function readNativeEndpointInfo(win = window) {
    const detected = detectAppBridge(win);
    if (!detected || detected.kind === 'desktop' || typeof detected.bridge.getEndpoint !== 'function') {
        return null;
    }
    const info = await detected.bridge.getEndpoint();
    if (!info || typeof info !== 'object') {
        return null;
    }
    return {
        baseUrl: typeof info.baseUrl === 'string' ? info.baseUrl : '',
        usesLocalRuntime: Boolean(info.usesLocalRuntime),
        isLiteBuild: Boolean(info.isLiteBuild),
    };
}

/**
 * Shows or hides the compact "Server Address" row under UI Theme and wires its click handler.
 * @param {{ win?: Window|object, doc?: Document }} options Window and document to operate on.
 * @returns {boolean} Whether the endpoint settings button is visible.
 */
export function syncEndpointSettingsUi({ win = window, doc = document } = {}) {
    const bridge = getNativeEndpointBridge(win);
    const row = doc?.getElementById?.('luker_endpoint_settings_row') ?? null;
    const button = doc?.getElementById?.('luker_endpoint_settings_button') ?? null;
    const target = row || button;
    if (target) {
        target.style.display = bridge ? '' : 'none';
    }
    if (button) {
        const hadBinding = boundEndpointButtons.has(button);
        boundEndpointButtons.set(button, win);
        if (!hadBinding) {
            button.addEventListener('click', () => {
                const activeWin = boundEndpointButtons.get(button) || win;
                getNativeEndpointBridge(activeWin)?.openEndpointSettings();
            });
        }
    }
    return Boolean(bridge);
}

/**
 * Shows the app-only refresh and endpoint entries in the user settings drawer.
 * @param {{ win?: Window|object, doc?: Document }} options Window and document to operate on.
 * @returns {{ kind: string, bridge: object } | null} Detected bridge, or null when running in a plain browser.
 */
export function initAppEndpointControls({ win = window, doc = document } = {}) {
    syncEndpointSettingsUi({ win, doc });

    const detected = detectAppBridge(win);
    if (!detected) {
        return null;
    }

    const { kind, bridge } = detected;

    const reloadButton = doc.getElementById('app_reload_button');
    if (reloadButton) {
        reloadButton.style.display = '';
        reloadButton.addEventListener('click', () => {
            if (typeof bridge.reloadWebView === 'function') {
                bridge.reloadWebView();
            } else {
                win.location.reload();
            }
        });
    }

    if (kind !== 'desktop' && typeof bridge.openEndpointSettings === 'function') {
        const endpointButton = doc.getElementById('app_endpoint_button');
        if (endpointButton) {
            endpointButton.style.display = '';
            endpointButton.addEventListener('click', () => {
                bridge.openEndpointSettings();
            });
        }
    }

    return detected;
}
