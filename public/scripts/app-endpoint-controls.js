import { translate } from './i18n.js';

const APP_BRIDGES = [
    { name: 'LukerAndroid', kind: 'android' },
    { name: 'LukerHarmony', kind: 'harmony' },
    { name: 'LukerIOS', kind: 'ios' },
    { name: 'LukerDesktop', kind: 'desktop' },
];

const DEFAULT_ENDPOINT_TOOLTIP_KEY = 'Switch between the local service and a remote Luker server.';
const LITE_ENDPOINT_TOOLTIP_KEY = 'Change the remote Luker server address.';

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
 * Returns the mobile shell bridge when it supports in-app server address configuration.
 * @param {Window|object} win Window-like object to inspect.
 * @returns {object|null} Mobile bridge exposing openEndpointSettings, or null.
 */
export function getNativeEndpointBridge(win = window) {
    const detected = detectAppBridge(win);
    if (!detected || detected.kind === 'desktop') {
        return null;
    }
    return typeof detected.bridge.openEndpointSettings === 'function' ? detected.bridge : null;
}

/**
 * Normalizes a raw `getEndpoint()` payload returned as an object or JSON string.
 * @param {unknown} raw Raw payload from a native bridge.
 * @returns {{ baseUrl: string, usesLocalRuntime: boolean, isLiteBuild: boolean } | null} Normalized endpoint metadata, or null if absent.
 */
function normalizeEndpointInfo(raw) {
    let parsed = raw;
    if (typeof parsed === 'string') {
        const trimmed = parsed.trim();
        if (!trimmed) {
            return null;
        }
        parsed = JSON.parse(trimmed);
    }
    if (!parsed || typeof parsed !== 'object') {
        return null;
    }
    return {
        baseUrl: typeof parsed.baseUrl === 'string' ? parsed.baseUrl : '',
        usesLocalRuntime: Boolean(parsed.usesLocalRuntime),
        isLiteBuild: Boolean(parsed.isLiteBuild),
    };
}

/**
 * Reads normalized endpoint metadata from the native shell when supported.
 * Handles synchronous objects, JSON strings, and Promises from any mobile bridge.
 * @param {Window|object} win Window-like object to inspect.
 * @returns {Promise<{ baseUrl: string, usesLocalRuntime: boolean, isLiteBuild: boolean } | null>} Normalized endpoint metadata, or null.
 */
export async function readNativeEndpointInfo(win = window) {
    const detected = detectAppBridge(win);
    if (!detected || detected.kind === 'desktop' || typeof detected.bridge.getEndpoint !== 'function') {
        return null;
    }
    const raw = await detected.bridge.getEndpoint();
    return normalizeEndpointInfo(raw);
}

/**
 * Updates the Server Address button's tooltip, visible row subtitle, and `data-i18n` attributes for Full vs Lite builds.
 * @param {Element} button Target endpoint settings button.
 * @param {boolean} isLiteBuild Whether the native shell is a Lite build.
 * @param {Document | null | undefined} [doc] Document to fall back to when resolving the row subtitle.
 */
function applyEndpointButtonTooltip(button, isLiteBuild, doc = button?.ownerDocument) {
    const key = isLiteBuild ? LITE_ENDPOINT_TOOLTIP_KEY : DEFAULT_ENDPOINT_TOOLTIP_KEY;
    button.setAttribute('data-i18n', `[title]${key}`);
    button.title = translate(key);

    const row = button.closest?.('#luker_endpoint_settings_row') ?? null;
    const desc = row?.querySelector?.('#luker_endpoint_settings_desc')
        ?? doc?.getElementById?.('luker_endpoint_settings_desc')
        ?? null;
    if (desc) {
        desc.setAttribute('data-i18n', key);
        desc.textContent = translate(key);
    }
}

/**
 * Shows or hides the compact "Server Address" entry under UI Theme, wires its click
 * handler, and adapts its tooltip for Lite builds when `getEndpoint()` is exposed.
 * @param {{ win?: Window|object, doc?: Document }} options Window and document to operate on.
 * @returns {boolean} Whether the endpoint settings button is visible.
 */
export function syncEndpointSettingsUi({ win = window, doc = document } = {}) {
    const bridge = getNativeEndpointBridge(win);
    const row = doc?.getElementById?.('luker_endpoint_settings_row') ?? null;
    const button = doc?.getElementById?.('luker_endpoint_settings_button') ?? null;
    const displayValue = bridge ? '' : 'none';

    if (row) {
        row.style.display = displayValue;
    }
    if (button) {
        button.style.display = displayValue;
        const hadBinding = boundEndpointButtons.has(button);
        boundEndpointButtons.set(button, win);
        if (!hadBinding) {
            button.addEventListener('click', () => {
                const activeWin = boundEndpointButtons.get(button) || win;
                getNativeEndpointBridge(activeWin)?.openEndpointSettings();
            });
        }
        if (bridge && typeof bridge.getEndpoint === 'function') {
            try {
                const raw = bridge.getEndpoint();
                if (raw && typeof raw.then === 'function') {
                    raw.then((resolved) => {
                        if (boundEndpointButtons.get(button) !== win) {
                            return;
                        }
                        const info = normalizeEndpointInfo(resolved);
                        if (info) {
                            applyEndpointButtonTooltip(button, info.isLiteBuild, doc);
                        }
                    }).catch((error) => {
                        console.error('[app-endpoint-controls] Failed to read native endpoint info:', error);
                    });
                } else {
                    const info = normalizeEndpointInfo(raw);
                    if (info) {
                        applyEndpointButtonTooltip(button, info.isLiteBuild, doc);
                    }
                }
            } catch (error) {
                console.error('[app-endpoint-controls] Failed to read native endpoint info:', error);
            }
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
