// SPDX-License-Identifier: AGPL-3.0-or-later
// Pure domain helpers for ChatGPT plan access on OpenAI Responses.
// Zero DOM or browser-boot dependencies so core, Connection Manager, Workbench,
// and unit tests all consume one source of truth.

export const CHATGPT_USAGE_URL = 'https://chatgpt.com/settings/usage';

export const RESPONSES_AUTH_MODES = Object.freeze({
    API_KEY: 'api_key',
    CHATGPT: 'chatgpt',
});

export const DEFAULT_RESPONSES_AUTH_MODE = RESPONSES_AUTH_MODES.API_KEY;

/**
 * Connection-profile keys that belong exclusively to manual OpenAI Responses
 * (API key / custom URL / custom headers / network proxy) and must be stripped
 * whenever a profile uses ChatGPT plan access.
 * @type {ReadonlySet<string>}
 */
export const MANUAL_RESPONSES_PROFILE_FIELDS = Object.freeze(new Set([
    'strict-secret-id',
    'custom-connection',
    'api-url',
    'base-url',
    'proxy',
    'proxy-url',
    'proxy-password',
    'network-proxy',
    'secret-id',
    'custom-models',
    'additional-parameters',
    'custom-include-body',
    'custom-exclude-body',
    'custom-include-headers',
]));

const MANUAL_RESPONSES_REQUEST_FIELDS = Object.freeze([
    'strict_secret_id',
    'custom_connection',
    'custom_provider_state',
    'custom_auth',
    'responses_url',
    'base_url',
    'custom_url',
    'reverse_proxy',
    'proxy_password',
    'network_proxy',
    'additional_parameters',
    'custom_include_body',
    'custom_include_headers',
    'custom_exclude_body',
    'secret_id',
    'api_key',
    'vertexai_region',
    'vertexai_auth_mode',
    'vertexai_express_project_id',
    'zai_endpoint',
    'siliconflow_endpoint',
    'minimax_endpoint',
    'pollinations_endpoint',
]);

const CONNECTION_OVERRIDE_FIELDS = Object.freeze([
    'responses_auth',
    'chat_completion_source',
    'responses_url',
    'base_url',
    'reverse_proxy',
    'proxy_password',
    'secret_id',
    'secret-id',
    'secretId',
    'custom_connection',
    'custom_provider_state',
    'custom_url',
    'custom_auth',
]);

const LOCAL_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/**
 * Normalize an arbitrary value into a valid OpenAI Responses auth mode.
 * @param {unknown} value
 * @returns {'api_key' | 'chatgpt'}
 */
export function normalizeResponsesAuthMode(value) {
    return String(value ?? '').trim().toLowerCase() === RESPONSES_AUTH_MODES.CHATGPT
        ? RESPONSES_AUTH_MODES.CHATGPT
        : RESPONSES_AUTH_MODES.API_KEY;
}

/**
 * Return true when the active browser location targets the same machine over
 * HTTP(S) loopback.
 * @param {{ protocol?: string, hostname?: string } | null | undefined} [loc]
 * @returns {boolean}
 */
export function isLocalChatGPTPlanOrigin(loc = globalThis.window?.location) {
    const protocol = String(loc?.protocol || '').toLowerCase();
    const hostname = String(loc?.hostname || '').toLowerCase();
    return (protocol === 'http:' || protocol === 'https:') && LOCAL_HOSTNAMES.has(hostname);
}

/**
 * Return true when a saved connection profile is configured for ChatGPT plan access.
 * @param {Record<string, any> | null | undefined} profile
 * @returns {boolean}
 */
export function isChatGPTPlanProfile(profile) {
    return profile?.api === 'openai_responses'
        && normalizeResponsesAuthMode(profile?.['responses-auth']) === RESPONSES_AUTH_MODES.CHATGPT;
}

/**
 * Return true when OpenAI settings currently select ChatGPT plan access.
 * @param {Record<string, any> | null | undefined} settings
 * @returns {boolean}
 */
export function isChatGPTPlanSettings(settings) {
    return settings?.chat_completion_source === 'openai_responses'
        && normalizeResponsesAuthMode(settings?.responses_auth) === RESPONSES_AUTH_MODES.CHATGPT;
}

/**
 * Set or clear `responses-auth` on a connection profile and strip all manual
 * credentials/endpoints when ChatGPT plan mode is selected.
 * @param {Record<string, any>} profile
 * @param {unknown} auth
 */
export function setProfileResponsesAuth(profile, auth) {
    if (!profile || typeof profile !== 'object') return;
    if (profile.mode !== 'cc' || profile.api !== 'openai_responses') {
        delete profile['responses-auth'];
        return;
    }
    const normalized = normalizeResponsesAuthMode(auth);
    profile['responses-auth'] = normalized;
    if (normalized === RESPONSES_AUTH_MODES.CHATGPT) {
        for (const field of MANUAL_RESPONSES_PROFILE_FIELDS) {
            delete profile[field];
        }
    }
}

/**
 * Enforce credential and endpoint isolation on an outbound request body bound
 * for ChatGPT plan inference.
 * @template {Record<string, any>} T
 * @param {T} body
 * @returns {T}
 */
export function applyChatGPTPlanRequestIsolation(body) {
    if (!body || typeof body !== 'object') return body;
    body.responses_auth = RESPONSES_AUTH_MODES.CHATGPT;
    for (const field of MANUAL_RESPONSES_REQUEST_FIELDS) {
        delete body[field];
    }
    return body;
}

/**
 * Validate an OAuth authorization URL returned by the local Luker server before
 * handing it to the browser or native shell.
 * @param {string} value
 * @returns {string}
 */
export function validateChatGPTAuthorizationUrl(value) {
    const url = new URL(value);
    const redirectValues = url.searchParams.getAll('redirect_uri');
    if (redirectValues.length !== 1) {
        throw new Error('Invalid ChatGPT authorization destination');
    }
    const callback = new URL(redirectValues[0]);
    if (
        url.origin !== 'https://auth.openai.com'
        || url.pathname !== '/api/accounts/authorize'
        || url.username
        || url.password
        || url.hash
        || callback.protocol !== 'http:'
        || callback.hostname !== '127.0.0.1'
        || !callback.port
        || callback.pathname !== '/auth/callback'
        || callback.username
        || callback.password
        || callback.search
        || callback.hash
    ) {
        throw new Error('Invalid ChatGPT authorization destination');
    }
    return url.href;
}

/**
 * Determine how to open the external OAuth URL for the current client shell:
 * - iOS / HarmonyOS: use the native `openExternalUrl` JS bridge directly.
 * - Desktop Electron: call `window.open(url, '_blank', 'noopener,noreferrer')`
 *   after obtaining the URL so `setWindowOpenHandler` forwards directly to the
 *   system browser without spawning a blank Electron BrowserWindow.
 * - Web browsers & Android WebView: synchronously open `about:blank` during
 *   the click gesture and replace its location once the server responds.
 *
 * @param {any} [win]
 * @returns {'ios_bridge' | 'harmony_bridge' | 'desktop_window_open' | 'preopen_popup'}
 */
export function resolveExternalAuthTransport(win = globalThis.window) {
    if (typeof win?.LukerIOS?.openExternalUrl === 'function') {
        return 'ios_bridge';
    }
    if (typeof win?.LukerHarmony?.openExternalUrl === 'function') {
        return 'harmony_bridge';
    }
    if (win?.LukerDesktop && typeof win.LukerDesktop === 'object') {
        return 'desktop_window_open';
    }
    return 'preopen_popup';
}

/**
 * Return true when an `apiSettingsOverride` object explicitly supplies any
 * connection-switching field rather than merely tweaking non-connection options.
 * @param {Record<string, any> | null | undefined} override
 * @returns {boolean}
 */
export function hasConnectionOverrideField(override) {
    if (!override || typeof override !== 'object') return false;
    return CONNECTION_OVERRIDE_FIELDS.some(field => Object.hasOwn(override, field) && override[field] !== undefined);
}

/**
 * Reconcile `settings.responses_auth` across the live main form, an optional
 * `apiPresetName` profile, and an optional direct `apiSettingsOverride`:
 * - Non-`openai_responses` requests never carry `responses_auth: 'chatgpt'`.
 * - A resolved `apiPresetName` plan profile keeps `chatgpt` even when a caller
 *   also passes a non-connection `apiSettingsOverride` (preventing silent
 *   fallback to a billed API key).
 * - An independent `apiSettingsOverride` that switches connection fields without
 *   explicitly opting into `chatgpt` never inherits the foreground chat's plan.
 *
 * @param {Record<string, any>} settings
 * @param {{
 *   hasApiPresetName?: boolean,
 *   resolvedProfileAuth?: string | null,
 *   apiSettingsOverride?: Record<string, any> | null,
 * }} [context]
 * @returns {'api_key' | 'chatgpt'}
 */
export function reconcileResponsesAuthSettings(settings, {
    hasApiPresetName = false,
    resolvedProfileAuth = null,
    apiSettingsOverride = null,
} = {}) {
    if (!settings || typeof settings !== 'object') {
        return RESPONSES_AUTH_MODES.API_KEY;
    }

    if (settings.chat_completion_source !== 'openai_responses') {
        settings.responses_auth = RESPONSES_AUTH_MODES.API_KEY;
        return RESPONSES_AUTH_MODES.API_KEY;
    }

    const overrideHasExplicitAuth = Boolean(
        apiSettingsOverride
        && typeof apiSettingsOverride === 'object'
        && Object.hasOwn(apiSettingsOverride, 'responses_auth')
        && apiSettingsOverride.responses_auth !== undefined,
    );

    let effectiveAuth;
    if (overrideHasExplicitAuth) {
        effectiveAuth = normalizeResponsesAuthMode(apiSettingsOverride.responses_auth);
    } else if (hasConnectionOverrideField(apiSettingsOverride)) {
        // Explicit connection-field override without `responses_auth: 'chatgpt'`
        // must never inherit the foreground chat's subscription.
        effectiveAuth = RESPONSES_AUTH_MODES.API_KEY;
    } else if (hasApiPresetName) {
        effectiveAuth = normalizeResponsesAuthMode(resolvedProfileAuth);
    } else {
        effectiveAuth = normalizeResponsesAuthMode(settings.responses_auth);
    }

    settings.responses_auth = effectiveAuth;
    return effectiveAuth;
}
