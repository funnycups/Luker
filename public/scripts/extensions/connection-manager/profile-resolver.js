import { CONNECT_API_MAP } from '../../../script.js';
import { extension_settings } from '../../extensions.js';
import { proxies } from '../../openai.js';
import { getProfileCustomConnection } from '../../custom-providers.js';
import {
    CHAT_SOURCE_MODEL_FIELDS,
    resolveApiUrlSettingsOverrides,
    resolveChatSourceFromAlias,
    resolveProviderConnectionSettingsOverrides,
} from '../../lib/connection-field-registry.js';
import { resolveChatProfileKnobs, resolveLegacyProxyEntry } from './profile-normalization.js';

function parseProfileAdditionalParameters(profile) {
    const empty = { include_body: '', exclude_body: '', include_headers: '' };
    const saved = profile?.['additional-parameters'];
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
        return {
            include_body: String(saved.include_body ?? ''),
            exclude_body: String(saved.exclude_body ?? ''),
            include_headers: String(saved.include_headers ?? ''),
        };
    }
    if (typeof saved !== 'string' || !saved.trim()) {
        return empty;
    }
    try {
        const parsed = JSON.parse(saved);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return {
                include_body: String(parsed.include_body ?? ''),
                exclude_body: String(parsed.exclude_body ?? ''),
                include_headers: String(parsed.include_headers ?? ''),
            };
        }
    } catch {
        return empty;
    }
    return empty;
}

export function getChatCompletionConnectionProfiles() {
    const profiles = extension_settings?.connectionManager?.profiles;
    if (!Array.isArray(profiles)) {
        return [];
    }

    return profiles
        .filter(profile => profile && typeof profile === 'object' && String(profile.mode || '') === 'cc')
        .map(profile => ({ ...profile, name: String(profile.name || '').trim() }))
        .filter(profile => profile.name)
        .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
}

export function getChatCompletionConnectionProfileByName(name = '') {
    const target = String(name || '').trim();
    if (!target) {
        return null;
    }
    return getChatCompletionConnectionProfiles().find(profile => profile.name === target) || null;
}

export function resolveChatSourceFromApiAlias(value, fallbackSource = '') {
    return resolveChatSourceFromAlias(value, {
        connectApiMap: CONNECT_API_MAP,
        fallbackSource,
    });
}

function resolveRequestApiFromProfile(defaultApi, profile) {
    if (!profile) {
        return defaultApi;
    }

    const alias = String(profile.api || '').trim().toLowerCase();
    if (!alias) {
        return defaultApi;
    }

    const mapEntry = CONNECT_API_MAP?.[alias];
    const selectedApi = String(mapEntry?.selected || '').trim();
    if (selectedApi) {
        return selectedApi;
    }

    if (alias === 'koboldhorde') {
        return 'kobold';
    }
    return defaultApi;
}

function buildApiSettingsOverrideFromProfile(profile, fallbackSource = '') {
    if (!profile) {
        return null;
    }

    const overrides = {};
    const source = resolveChatSourceFromApiAlias(profile.api, fallbackSource);
    if (source) {
        overrides.chat_completion_source = source;
    }

    const resolvedSource = String(source || fallbackSource || '').trim();
    const modelField = CHAT_SOURCE_MODEL_FIELDS[resolvedSource];
    const modelValue = String(profile.model || '').trim();
    if (modelField && modelValue) {
        overrides[modelField] = modelValue;
    }

    // Reset all provider api-url and provider-specific connection fields to their
    // canonical defaults before applying the target profile's explicit values so
    // an official profile (e.g. openai_responses without api-url) never inherits
    // a stale relay URL or foreign provider credential field from active oai_settings.
    Object.assign(overrides, resolveApiUrlSettingsOverrides(resolvedSource, profile['api-url']));
    Object.assign(overrides, resolveProviderConnectionSettingsOverrides(profile, resolvedSource));

    // Always overwrite per-profile connection and behavior fields with explicit
    // values (falling back to canonical defaults from CC_PROFILE_DEFAULTS) so
    // getSettingsForRequest's structuredClone(oai_settings) never leaks the
    // active main connection's switches into an isolated profile request.
    overrides.base_url = String(profile['base-url'] || '');

    const knobs = resolveChatProfileKnobs(profile);
    overrides.custom_prompt_post_processing = knobs.customPromptPostProcessing;
    overrides.function_calling_plain_text = knobs.plainTextFunctionCalling;
    overrides.function_calling_plain_text_error_retry = knobs.plainTextFunctionCallingErrorRetry;
    overrides.function_calling_plain_text_error_retry_max_attempts = knobs.plainTextFunctionCallingErrorRetryMaxAttempts;
    overrides.claude_enable_system_prompt_cache = knobs.claudeEnableSystemPromptCache;
    overrides.claude_extended_ttl = knobs.claudeExtendedTtl;
    overrides.claude_caching_at_depth = knobs.claudeCachingAtDepth;
    overrides.gemini_enable_system_prompt_cache = knobs.geminiEnableSystemPromptCache;
    overrides.gemini_enable_history_cache = knobs.geminiEnableHistoryCache;
    overrides.gemini_cache_keep_recent_turns = knobs.geminiCacheKeepRecentTurns;
    overrides.openrouter_providers = knobs.openrouterProviders;
    overrides.openrouter_quantizations = knobs.openrouterQuantizations;
    overrides.openrouter_allow_fallbacks = knobs.openrouterAllowFallbacks;
    overrides.openrouter_use_fallback = knobs.openrouterUseFallback;
    overrides.openrouter_middleout = knobs.openrouterMiddleout;
    overrides.custom_include_body = knobs.customIncludeBody;
    overrides.custom_exclude_body = knobs.customExcludeBody;
    overrides.custom_include_headers = knobs.customIncludeHeaders;

    const secretId = String(profile['secret-id'] || '').trim();
    overrides.secret_id = secretId || '';

    const legacyProxy = resolveLegacyProxyEntry(profile, proxies);
    overrides.reverse_proxy = legacyProxy.url;
    overrides.proxy_password = legacyProxy.password;

    let hasCustomSnapshotSecret = false;
    let customSnapshotUrl = '';
    if (resolvedSource === 'custom') {
        const customConnection = getProfileCustomConnection(profile);
        if (customConnection === null) {
            overrides.custom_connection = null;
        } else if (customConnection) {
            overrides.custom_connection = customConnection;
            Object.assign(overrides, customConnection.settings);
            hasCustomSnapshotSecret = Boolean(String(customConnection.credential?.id || '').trim());
            customSnapshotUrl = String(customConnection.settings?.custom_url || '').trim();
        } else {
            overrides.custom_connection_legacy_profile = structuredClone(profile);
        }
    } else {
        overrides.custom_provider_state = null;
        if (resolvedSource) {
            overrides.additional_parameters = {
                [resolvedSource]: parseProfileAdditionalParameters(profile),
            };
        }
    }

    const hasCustomHttpUrl = Boolean(
        String(profile['base-url'] || '').trim()
        || /^https?:\/\//i.test(String(profile['api-url'] || '').trim())
        || /^https?:\/\//i.test(customSnapshotUrl),
    );
    overrides.strict_secret_id = Boolean(
        profile['strict-secret-id'] === true
        || profile['strict-secret-id'] === 'true'
        || (!secretId && !legacyProxy.url && !hasCustomSnapshotSecret && hasCustomHttpUrl),
    );

    return Object.keys(overrides).length > 0 ? overrides : null;
}

export function resolveChatCompletionRequestProfile({
    profileName = '',
    defaultSource = '',
    defaultApi = 'openai',
} = {}) {
    const trimmedName = String(profileName || '').trim();
    const profile = getChatCompletionConnectionProfileByName(trimmedName);
    let notFoundReason = null;
    let matchedMode = '';
    if (trimmedName && !profile) {
        const allProfiles = extension_settings?.connectionManager?.profiles;
        const nonCcMatch = Array.isArray(allProfiles)
            ? allProfiles.find(p => p && typeof p === 'object' && String(p.name || '').trim() === trimmedName)
            : null;
        if (nonCcMatch) {
            notFoundReason = 'unsupported_mode';
            matchedMode = String(nonCcMatch.mode || '').trim() || 'unknown';
        } else {
            notFoundReason = 'not_found';
        }
    }
    const requestApi = resolveRequestApiFromProfile(String(defaultApi || 'openai').trim() || 'openai', profile);
    const apiSettingsOverride = buildApiSettingsOverrideFromProfile(profile, defaultSource);
    return {
        profile,
        requestApi,
        apiSettingsOverride,
        notFoundReason,
        matchedMode,
    };
}
