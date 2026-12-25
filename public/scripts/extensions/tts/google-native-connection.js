// SPDX-License-Identifier: AGPL-3.0-or-later

import { resolveLegacyProxyEntry } from '../connection-manager/profile-normalization.js';
import { isActiveConnectionProfileKeylessCustom } from '../../lib/openai-prompt-override.js';

export const MAKERSUITE_PROFILE_APIS = Object.freeze(new Set(['makersuite', 'google']));

/**
 * Normalize a Google provider API alias to canonical `'makersuite'` or `'vertexai'`,
 * or empty string for non-Google sources.
 * @param {unknown} api
 * @returns {'makersuite' | 'vertexai' | ''}
 */
function resolveGoogleTtsSource(api) {
    const normalized = String(api ?? '').trim().toLowerCase();
    if (MAKERSUITE_PROFILE_APIS.has(normalized)) {
        return 'makersuite';
    }
    if (normalized === 'vertexai') {
        return 'vertexai';
    }
    return '';
}

/**
 * Fallback URL validator for environments without browser utils (e.g. unit tests).
 * @param {unknown} value
 * @returns {boolean}
 */
function defaultIsValidUrl(value) {
    if (typeof value !== 'string' || !value.trim()) {
        return false;
    }
    try {
        const parsed = new URL(value.trim());
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
        return false;
    }
}

/**
 * Whether a Connection Manager profile targets Google AI Studio (MakerSuite).
 * @param {any} profile
 * @returns {boolean}
 */
export function isMakerSuiteConnectionProfile(profile) {
    if (!profile || typeof profile !== 'object') {
        return false;
    }
    const mode = String(profile.mode || 'cc').trim();
    if (mode !== 'cc') {
        return false;
    }
    const api = String(profile.api || '').trim().toLowerCase();
    return MAKERSUITE_PROFILE_APIS.has(api);
}

/**
 * List sorted Google AI Studio (MakerSuite) connection profiles.
 * @param {any[]} [profiles=[]]
 * @returns {any[]}
 */
export function listGoogleNativeTtsConnectionProfiles(profiles = []) {
    if (!Array.isArray(profiles)) {
        return [];
    }
    return profiles
        .filter(profile => isMakerSuiteConnectionProfile(profile) && String(profile?.name || '').trim())
        .map(profile => ({ ...profile, name: String(profile.name).trim() }))
        .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Extract a display-safe hostname from an endpoint URL.
 * Never returns credentials, paths, query strings, or full URLs.
 * @param {unknown} rawUrl
 * @returns {string}
 */
export function extractEndpointHost(rawUrl) {
    const trimmed = String(rawUrl ?? '').trim();
    if (!trimmed) {
        return '';
    }
    try {
        return new URL(trimmed).hostname || 'configured';
    } catch {
        return 'configured';
    }
}

/**
 * Create a typed connection-binding error.
 * @param {'profile_not_found' | 'profile_incompatible' | 'profile_missing_secret'} code
 * @param {string} profileName
 * @param {string} message
 * @returns {Error & { code: string, profileName: string }}
 */
function createConnectionError(code, profileName, message) {
    const error = /** @type {Error & { code: string, profileName: string }} */ (new Error(message));
    error.code = code;
    error.profileName = profileName;
    return error;
}

/**
 * Resolve connection fields for `/api/google/generate-native-tts`.
 *
 * - Empty `profileName`: follows the active global chat connection.
 * - Named `profileName`: resolves that Google AI Studio (MakerSuite) connection profile
 *   and sets `strict_secret_id: true` so the backend never silently falls back to the
 *   globally active API key. Missing, incompatible, or keyless direct profiles throw.
 *
 * @param {object} [options]
 * @param {string} [options.profileName='']
 * @param {any[]} [options.profiles=[]]
 * @param {any[]} [options.proxies=[]]
 * @param {Record<string, any>} [options.oaiSettings={}]
 * @param {(url: string) => boolean} [options.isValidUrl]
 * @returns {{
 *   mode: 'global' | 'profile',
 *   profileName: string,
 *   hasBoundSecret: boolean,
 *   endpointHost: string,
 *   requestFields: {
 *     reverse_proxy: string,
 *     proxy_password: string,
 *     base_url: string,
 *     secret_id: string,
 *     strict_secret_id: boolean,
 *   },
 * }}
 */
export function resolveGoogleNativeTtsConnection({
    profileName = '',
    profiles = [],
    proxies = [],
    oaiSettings = {},
    apiType = 'makersuite',
    selectedProfile = '',
    isValidUrl = defaultIsValidUrl,
} = {}) {
    const name = String(profileName ?? '').trim();
    if (!name) {
        const targetSource = String(apiType ?? '').trim().toLowerCase() === 'vertexai' ? 'vertexai' : 'makersuite';
        const mainSource = resolveGoogleTtsSource(oaiSettings?.chat_completion_source);
        const isGlobalSourceMatch = Boolean(mainSource && mainSource === targetSource);
        const useReverseProxy = isGlobalSourceMatch && Boolean(oaiSettings?.reverse_proxy) && isValidUrl(oaiSettings.reverse_proxy);
        const useBaseUrl = !useReverseProxy && isGlobalSourceMatch && Boolean(oaiSettings?.base_url) && isValidUrl(oaiSettings.base_url);

        let activeSecretId = '';
        if (isGlobalSourceMatch && !useReverseProxy) {
            const activeId = String(selectedProfile ?? '').trim();
            const list = Array.isArray(profiles) ? profiles : [];
            const activeProfile = activeId
                ? list.find(item => item && typeof item === 'object' && String(item.id || '').trim() === activeId)
                : null;
            if (activeProfile
                && String(activeProfile.mode || 'cc').trim() === 'cc'
                && resolveGoogleTtsSource(activeProfile.api) === targetSource) {
                activeSecretId = String(activeProfile['secret-id'] ?? '').trim();
            }
        }

        const isKeylessCustomActive = Boolean(
            useBaseUrl
            && !activeSecretId
            && isActiveConnectionProfileKeylessCustom({
                connectionManager: {
                    selectedProfile,
                    profiles,
                },
                chatCompletionSource: targetSource,
                resolveSourceFromAlias: resolveGoogleTtsSource,
            }),
        );

        return {
            mode: 'global',
            profileName: '',
            hasBoundSecret: Boolean(activeSecretId),
            endpointHost: '',
            requestFields: {
                reverse_proxy: useReverseProxy ? String(oaiSettings.reverse_proxy) : '',
                proxy_password: useReverseProxy ? String(oaiSettings.proxy_password || '') : '',
                base_url: useBaseUrl ? String(oaiSettings.base_url) : '',
                secret_id: activeSecretId,
                strict_secret_id: Boolean(activeSecretId || isKeylessCustomActive),
            },
        };
    }

    const list = Array.isArray(profiles) ? profiles : [];
    const profile = list.find(item => item && typeof item === 'object' && String(item.name || '').trim() === name) || null;
    if (!profile) {
        throw createConnectionError(
            'profile_not_found',
            name,
            `Connection profile "${name}" was not found. TTS request aborted.`,
        );
    }
    if (!isMakerSuiteConnectionProfile(profile)) {
        throw createConnectionError(
            'profile_incompatible',
            name,
            `Connection profile "${name}" is not Google AI Studio (MakerSuite). TTS request aborted.`,
        );
    }

    const legacyProxy = resolveLegacyProxyEntry(profile, proxies);
    const reverseProxy = String(legacyProxy.url || '').trim();
    const useReverseProxy = Boolean(reverseProxy);
    const proxyPassword = useReverseProxy ? String(legacyProxy.password || '') : '';
    const baseUrl = useReverseProxy ? '' : String(profile['base-url'] ?? '').trim();
    const secretId = useReverseProxy ? '' : String(profile['secret-id'] ?? '').trim();

    if (!secretId && !proxyPassword && !baseUrl && !reverseProxy) {
        throw createConnectionError(
            'profile_missing_secret',
            name,
            `Connection profile "${name}" has no saved API key. TTS request aborted.`,
        );
    }

    const effectiveEndpoint = reverseProxy || baseUrl;

    return {
        mode: 'profile',
        profileName: name,
        hasBoundSecret: useReverseProxy ? Boolean(proxyPassword) : Boolean(secretId),
        endpointHost: extractEndpointHost(effectiveEndpoint),
        requestFields: {
            reverse_proxy: reverseProxy,
            proxy_password: proxyPassword,
            base_url: baseUrl,
            secret_id: secretId,
            strict_secret_id: true,
        },
    };
}

/**
 * Resolve Vertex AI parameters for `/api/google/generate-native-tts`.
 * When an explicit `profileName` is bound, read `vertexai-*` fields from the
 * bound profile rather than unconditionally falling back to global `oai_settings`.
 *
 * @param {object} [options]
 * @param {string} [options.profileName='']
 * @param {any[]} [options.profiles=[]]
 * @param {Record<string, any>} [options.oaiSettings={}]
 * @returns {{ vertexai_auth_mode: any, vertexai_region: any, vertexai_express_project_id: any }}
 */
export function resolveGoogleNativeTtsVertexFields({
    profileName = '',
    profiles = [],
    oaiSettings = {},
} = {}) {
    const name = String(profileName ?? '').trim();
    if (!name) {
        return {
            vertexai_auth_mode: oaiSettings?.vertexai_auth_mode,
            vertexai_region: oaiSettings?.vertexai_region,
            vertexai_express_project_id: oaiSettings?.vertexai_express_project_id,
        };
    }

    const list = Array.isArray(profiles) ? profiles : [];
    const profile = list.find(item => item && typeof item === 'object' && String(item.name || '').trim() === name) || null;
    const isVertexProfile = resolveGoogleTtsSource(profile?.api) === 'vertexai';
    const region = String(
        profile?.['vertexai-region']
        ?? (isVertexProfile ? profile?.['api-url'] : '')
        ?? '',
    ).trim();

    return {
        vertexai_auth_mode: String(profile?.['vertexai-auth-mode'] ?? '').trim() || 'express',
        vertexai_region: region || 'us-central1',
        vertexai_express_project_id: String(profile?.['vertexai-express-project-id'] ?? '').trim(),
    };
}
