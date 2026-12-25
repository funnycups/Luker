// SPDX-License-Identifier: AGPL-3.0-or-later

import { resolveChatSourceFromAlias } from '../../lib/connection-field-registry.js';
import { getProfileCustomConnection } from '../../custom-providers.js';
import { resolveLegacyProxyEntry } from '../connection-manager/profile-normalization.js';

const COMPATIBLE_PROFILE_APIS_BY_SOURCE = Object.freeze({
    google: new Set(['makersuite', 'vertexai']),
    openai: new Set(['openai', 'openai_responses', 'custom']),
    openrouter: new Set(['openrouter']),
    xai: new Set(['xai', 'custom']),
    zai: new Set(['zai', 'custom']),
    nanogpt: new Set(['nanogpt', 'custom']),
    chutes: new Set(['chutes', 'custom']),
    electronhub: new Set(['electronhub', 'custom']),
    aimlapi: new Set(['aimlapi', 'custom']),
    pollinations: new Set(['pollinations', 'custom']),
    custom: new Set(['custom', 'openai', 'openai_responses']),
    minimax: new Set(['minimax', 'custom']),
    workersai: new Set(['workers_ai']),
    chat_image: new Set([
        'openai',
        'openai_responses',
        'custom',
        'openrouter',
        'makersuite',
        'vertexai',
        'xai',
        'zai',
        'nanogpt',
        'chutes',
        'electronhub',
        'aimlapi',
        'pollinations',
        'minimax',
        'siliconflow',
        'fireworks',
        'groq',
        'mistralai',
        'deepseek',
        'moonshot',
        'perplexity',
    ]),
});

export const CONNECTION_PROFILE_CAPABLE_SOURCES = Object.freeze(
    new Set(Object.keys(COMPATIBLE_PROFILE_APIS_BY_SOURCE)),
);

export function DIRECT_SECRET_KEY_BY_SOURCE(source, sd = {}) {
    const normalized = String(source || '').trim();
    switch (normalized) {
        case 'google':
            return String(sd?.google_api || 'makersuite') === 'vertexai'
                ? 'api_key_vertexai'
                : 'api_key_makersuite';
        case 'openai':
            return 'api_key_openai';
        case 'openrouter':
            return 'api_key_openrouter';
        case 'xai':
            return 'api_key_xai';
        case 'zai':
            return 'api_key_zai';
        case 'nanogpt':
            return 'api_key_nanogpt';
        case 'chutes':
            return 'api_key_chutes';
        case 'electronhub':
            return 'api_key_electronhub';
        case 'aimlapi':
            return 'api_key_aimlapi';
        case 'pollinations':
            return 'api_key_pollinations';
        case 'chat_image':
            return 'api_key_custom';
        case 'novel':
            return 'api_key_novel';
        case 'huggingface':
            return 'api_key_huggingface';
        case 'horde':
            return 'api_key_horde';
        case 'togetherai':
            return 'api_key_togetherai';
        case 'stability':
            return 'api_key_stability';
        case 'bfl':
            return 'api_key_bfl';
        case 'falai':
            return 'api_key_falai';
        case 'workersai':
            return 'api_key_workers_ai';
        case 'minimax':
            return 'api_key_minimax';
        case 'custom':
            return 'api_key_custom_openai_sd';
        case 'comfy':
            return 'api_key_comfy_runpod';
        default:
            return '';
    }
}

function normalizeProfileApi(rawApi) {
    const fallback = String(rawApi || '').trim().toLowerCase();
    return resolveChatSourceFromAlias(fallback, { fallbackSource: fallback }).toLowerCase();
}

export function isProfileCompatibleWithSource(source, profile) {
    const allowed = COMPATIBLE_PROFILE_APIS_BY_SOURCE[String(source || '').trim()];
    if (!allowed || !profile || typeof profile !== 'object') {
        return false;
    }
    const mode = String(profile.mode || 'cc').trim();
    if (mode !== 'cc') {
        return false;
    }
    const api = normalizeProfileApi(profile.api);
    return allowed.has(api);
}

export function listCompatibleConnectionProfiles(source, profiles = []) {
    if (!Array.isArray(profiles)) {
        return [];
    }
    return profiles
        .filter(profile => isProfileCompatibleWithSource(source, profile) && String(profile?.name || '').trim())
        .slice()
        .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
}

const URL_API_URL_SOURCES = new Set(['custom', 'openai_responses']);
const NON_URL_API_URL_SOURCES = new Set(['zai', 'siliconflow', 'minimax', 'vertexai', 'pollinations']);

function isHttpUrl(value) {
    return /^https?:\/\//i.test(String(value || '').trim());
}

function extractProfileEndpointUrl(profile, customConnection = undefined) {
    const profileApi = normalizeProfileApi(profile?.api);
    if (profileApi === 'custom') {
        const snapshotUrl = String(customConnection?.settings?.custom_url || '').trim();
        if (snapshotUrl) {
            return snapshotUrl;
        }
    }
    const apiUrl = String(profile?.['api-url'] || '').trim();
    const baseUrl = String(profile?.['base-url'] || '').trim();

    if (URL_API_URL_SOURCES.has(profileApi)) {
        return apiUrl || baseUrl;
    }
    if (NON_URL_API_URL_SOURCES.has(profileApi)) {
        return baseUrl;
    }
    return baseUrl || (isHttpUrl(apiUrl) ? apiUrl : '');
}

function extractProfileCredential(profile, customConnection = undefined) {
    if (customConnection === null) {
        return { secretId: '', secretKey: '' };
    }
    const cred = customConnection?.credential;
    if (cred && typeof cred === 'object') {
        if (cred.mode === 'reference') {
            return {
                secretId: String(cred.id || '').trim(),
                secretKey: String(cred.key || '').trim(),
            };
        }
        if (cred.mode === 'legacy-custom') {
            return {
                secretId: String(cred.id || profile?.['secret-id'] || '').trim(),
                secretKey: '',
            };
        }
        if (cred.mode === 'none' || cred.mode === 'unbound') {
            return { secretId: '', secretKey: '' };
        }
    }
    return {
        secretId: String(profile?.['secret-id'] || '').trim(),
        secretKey: '',
    };
}

/**
 * Resolves credentials, endpoint URL, and network proxy for an SD settings object.
 * Never mutates `sd.model` and never falls back to global keys when a named profile is broken.
 */
export function resolveSdConnectionBinding(sd = {}, context = null) {
    const source = String(sd?.source || '').trim();
    const profileName = CONNECTION_PROFILE_CAPABLE_SOURCES.has(source)
        ? String(sd?.connection_profile || '').trim()
        : '';

    if (!profileName) {
        return {
            mode: 'direct',
            profileName: '',
            secretId: '',
            apiUrl: '',
            reverseProxy: '',
            proxyPassword: '',
            networkProxy: '',
            googleApi: '',
        };
    }

    const profiles = context?.connectionProfiles?.list?.() || [];
    const found = Array.isArray(profiles)
        ? profiles.find(profile => String(profile?.name || '').trim() === profileName)
        : null;

    if (!found) {
        throw new Error(`Connection profile "${profileName}" does not exist. Select a valid profile or switch to direct API key mode.`);
    }

    if (!isProfileCompatibleWithSource(source, found)) {
        throw new Error(`Connection profile "${profileName}" (api: ${found.api || 'unknown'}) is not compatible with image source "${source}".`);
    }

    const profileApi = normalizeProfileApi(found.api);
    const customConnection = profileApi === 'custom'
        ? getProfileCustomConnection(found.api === 'custom' ? found : { ...found, api: 'custom' })
        : undefined;
    if (customConnection === null) {
        throw new Error(`Connection profile "${profileName}" excludes its Custom connection and cannot be used for image generation.`);
    }
    const proxyPresets = Array.isArray(context?.proxies) ? context.proxies : null;
    const legacyProxy = resolveLegacyProxyEntry(found, proxyPresets);
    const reverseProxy = String(legacyProxy.url || '').trim();
    const useLegacyReverseProxy = Boolean(reverseProxy);
    const proxyPassword = useLegacyReverseProxy ? String(legacyProxy.password || '') : '';
    const customAuth = !useLegacyReverseProxy && customConnection?.auth
        ? structuredClone(customConnection.auth)
        : null;
    if (!useLegacyReverseProxy && customConnection) {
        const cred = customConnection.credential;
        const auth = customConnection.auth;
        if (
            cred?.mode === 'unbound'
            || (auth?.mode !== 'none' && auth?.required && cred?.mode === 'none')
        ) {
            throw new Error(`Connection profile "${profileName}" has no bound API key. Choose a stored key before generating.`);
        }
    }
    const resolvedCred = useLegacyReverseProxy
        ? { secretId: '', secretKey: '' }
        : extractProfileCredential(found, customConnection);
    const secretId = resolvedCred.secretId;
    const secretKey = resolvedCred.secretKey;
    const apiUrl = useLegacyReverseProxy ? '' : extractProfileEndpointUrl(found, customConnection);
    const allowsKeyless = useLegacyReverseProxy || Boolean(apiUrl) || source === 'pollinations' || source === 'custom';

    if (!allowsKeyless && !secretId) {
        throw new Error(`Connection profile "${profileName}" has no saved API key (secret_id is empty).`);
    }

    const googleApi = source === 'google' && (profileApi === 'makersuite' || profileApi === 'vertexai')
        ? profileApi
        : '';

    return {
        mode: 'profile',
        profileName,
        secretId,
        ...(secretKey ? { secretKey } : {}),
        ...(customAuth ? { customAuth } : {}),
        apiUrl,
        reverseProxy,
        proxyPassword,
        networkProxy: String(found['network-proxy'] || '').trim(),
        googleApi,
    };
}

/**
 * Builds request transport fields from a resolved SD connection binding.
 * Sets `strict_secret_id: true` whenever a non-legacy-proxy Connection Profile
 * is bound so keyless custom or public profiles never silently fall back to
 * a globally active Direct API key.
 *
 * @param {ReturnType<typeof resolveSdConnectionBinding>} binding
 * @returns {Record<string, any>}
 */
export function buildSdBindingTransportFields(binding) {
    const strictSecretId = binding?.mode === 'profile' && !binding.reverseProxy;
    return {
        api_url: binding?.apiUrl || undefined,
        reverse_proxy: binding?.reverseProxy || undefined,
        proxy_password: binding?.reverseProxy ? binding.proxyPassword : undefined,
        secret_id: binding?.secretId || undefined,
        ...(binding?.secretKey ? { secret_key: binding.secretKey } : {}),
        ...(binding?.customAuth ? { custom_auth_policy: binding.customAuth } : {}),
        strict_secret_id: strictSecretId ? true : undefined,
        network_proxy: binding?.networkProxy || undefined,
    };
}

/**
 * Resolve Vertex AI parameters for Google image/video generation.
 * When bound to a Vertex AI connection profile, reads that profile's
 * `vertexai-*` fields (and `api-url` region) instead of global `oai_settings`.
 */
export function resolveSdVertexAiFields(sd = {}, context = null, oaiSettings = {}) {
    const source = String(sd?.source || '').trim();
    const profileName = source === 'google' ? String(sd?.connection_profile || '').trim() : '';
    if (!profileName) {
        return {
            vertexai_auth_mode: oaiSettings?.vertexai_auth_mode,
            vertexai_region: oaiSettings?.vertexai_region,
            vertexai_express_project_id: oaiSettings?.vertexai_express_project_id,
        };
    }

    const profiles = context?.connectionProfiles?.list?.() || [];
    const found = Array.isArray(profiles)
        ? profiles.find(profile => String(profile?.name || '').trim() === profileName)
        : null;
    const isVertexProfile = String(found?.api || '').trim().toLowerCase() === 'vertexai';
    const region = String(
        found?.['vertexai-region']
        ?? (isVertexProfile ? found?.['api-url'] : '')
        ?? '',
    ).trim();

    return {
        vertexai_auth_mode: String(found?.['vertexai-auth-mode'] ?? '').trim() || 'express',
        vertexai_region: region || 'us-central1',
        vertexai_express_project_id: String(found?.['vertexai-express-project-id'] ?? '').trim(),
    };
}

/**
 * Resolve Cloudflare Workers AI account ID from a bound connection profile
 * when present, falling back to global `oai_settings.workers_ai_account_id`.
 */
export function resolveSdWorkersAiAccountId(sd = {}, context = null, oaiSettings = {}) {
    const source = String(sd?.source || '').trim();
    const profileName = source === 'workersai' ? String(sd?.connection_profile || '').trim() : '';
    if (profileName) {
        const profiles = context?.connectionProfiles?.list?.() || [];
        const found = Array.isArray(profiles)
            ? profiles.find(profile => String(profile?.name || '').trim() === profileName)
            : null;
        const fromProfile = String(found?.['workers-ai-account-id'] ?? '').trim();
        if (fromProfile) {
            return fromProfile;
        }
    }
    return String(oaiSettings?.workers_ai_account_id ?? '').trim();
}

/**
 * Resolve MiniMax regional endpoint ('cn' | 'global') from a bound MiniMax
 * connection profile when present, falling back to `sd.minimax_endpoint`.
 */
export function resolveSdMinimaxEndpoint(sd = {}, context = null) {
    const source = String(sd?.source || '').trim();
    const profileName = source === 'minimax' ? String(sd?.connection_profile || '').trim() : '';
    if (profileName) {
        const profiles = context?.connectionProfiles?.list?.() || [];
        const found = Array.isArray(profiles)
            ? profiles.find(profile => String(profile?.name || '').trim() === profileName)
            : null;
        const profileApi = normalizeProfileApi(found?.api);
        if (profileApi === 'minimax') {
            const fromProfile = String(found?.['api-url'] ?? '').trim().toLowerCase();
            if (fromProfile === 'cn' || fromProfile === 'global') {
                return fromProfile;
            }
        }
    }
    const fallback = String(sd?.minimax_endpoint || '').trim().toLowerCase();
    return fallback === 'cn' ? 'cn' : 'global';
}

/**
 * Validates any bound connection_profile when refreshing model lists, including sources
 * whose model catalogs are static client lists (google, openai, xai, zai).
 */
export function validateBoundProfileForModelRefresh(sd = {}, context = null) {
    const source = String(sd?.source || '').trim();
    if (!CONNECTION_PROFILE_CAPABLE_SOURCES.has(source)) {
        return null;
    }
    if (!String(sd?.connection_profile || '').trim()) {
        return null;
    }
    return resolveSdConnectionBinding(sd, context);
}
