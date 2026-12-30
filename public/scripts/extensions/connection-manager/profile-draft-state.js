// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure domain helpers for Connection Profile live working state and unsaved-change
 * detection. Keeps all profile Advanced controls and native API controls under one
 * unified explicit-save contract without DOM or browser boot dependencies.
 */

import {
    CHAT_PROVIDER_CONNECTION_FIELDS,
    CHAT_SOURCE_API_URL_FIELDS,
    CHAT_SOURCE_MODEL_FIELDS,
    resolveChatSourceFromAlias,
    resolveProviderConnectionSettingsOverrides,
    supportsBaseUrlOverride,
} from '../../lib/connection-field-registry.js';
import { CUSTOM_CONNECTION_FIELDS } from '../../custom-connection.js';
import {
    clampAutoContinueMaxAttempts,
    clampMaxRetries,
    clampPlainTextRetryAttempts,
    clampRequestTimeout,
    clampRpmLimit,
    formatRetryStatusWhitelist,
    parseProfileBoolean,
    parseProfilePositiveInteger,
    parseProfileStringList,
    parseRetryStatusWhitelist,
    resolveLegacyProxyEntry,
    resolveProfileAdditionalParameters,
    resolveProfileMode,
} from './profile-normalization.js';

export const PROFILE_ADVANCED_KEYS = Object.freeze([
    'rpm-limit',
    'max-request-retries',
    'retry-status-whitelist',
    'request-timeout',
    'network-proxy',
    'auto-continue-on-truncated',
    'auto-continue-on-truncated-max-attempts',
]);

const PROFILE_ADVANCED_KEY_SET = new Set(PROFILE_ADVANCED_KEYS);

const CLAUDE_CACHE_SOURCES = new Set(['claude', 'openrouter', 'electronhub', 'nanogpt']);

/**
 * @typedef {object} NormalizedProfileAdvanced
 * @property {number} rpmLimit
 * @property {number} maxRequestRetries
 * @property {string} retryStatusWhitelist
 * @property {number} requestTimeout
 * @property {string} networkProxy
 * @property {boolean} autoContinueOnTruncated
 * @property {number} autoContinueMaxAttempts
 * @property {boolean} hasLegacyRetryBlacklist
 */

function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizePromptPostProcessing(value) {
    const normalized = String(value ?? '').trim().toLowerCase();
    if (!normalized || normalized === 'none') {
        return '';
    }
    if (normalized === 'claude') {
        return 'merge';
    }
    return normalized;
}

function normalizeCachingAtDepth(value) {
    if (value === undefined || value === null || String(value).trim() === '') {
        return -1;
    }
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || !Number.isInteger(numeric)) {
        return -1;
    }
    return numeric < 0 ? -1 : numeric;
}

function normalizeStringList(value) {
    const parsed = parseProfileStringList(value);
    return parsed ?? [];
}

function normalizeCustomModelsList(value) {
    const list = Array.isArray(value) ? value : (parseProfileStringList(value) ?? []);
    const seen = new Set();
    const result = [];
    for (const raw of list) {
        const id = String(raw || '').trim();
        if (!id || seen.has(id)) {
            continue;
        }
        seen.add(id);
        result.push(id);
    }
    return result;
}

function areStringArraysEqual(left, right) {
    if (left.length !== right.length) {
        return false;
    }
    for (let i = 0; i < left.length; i++) {
        if (left[i] !== right[i]) {
            return false;
        }
    }
    return true;
}

function canonicalizeValue(value) {
    if (Array.isArray(value)) {
        return value.map(canonicalizeValue);
    }
    if (isPlainObject(value)) {
        const canonical = {};
        for (const key of Object.keys(value).sort()) {
            canonical[key] = canonicalizeValue(value[key]);
        }
        return canonical;
    }
    return value;
}

function normalizeAdvancedFieldValue(field, rawValue, mode) {
    switch (field) {
        case 'rpm-limit':
            return clampRpmLimit(rawValue);
        case 'max-request-retries':
            return clampMaxRetries(rawValue);
        case 'retry-status-whitelist':
            return formatRetryStatusWhitelist(parseRetryStatusWhitelist(rawValue));
        case 'request-timeout':
            return clampRequestTimeout(rawValue);
        case 'network-proxy':
            return mode === 'cc' ? String(rawValue ?? '').trim() : '';
        case 'auto-continue-on-truncated':
            return parseProfileBoolean(rawValue) === true;
        case 'auto-continue-on-truncated-max-attempts':
            return clampAutoContinueMaxAttempts(rawValue) || 1;
        default:
            return rawValue;
    }
}

/**
 * Extract normalized saved values for the 7 profile-scoped Advanced reliability,
 * network, and auto-continue fields.
 *
 * @param {Record<string, any> | null | undefined} profile
 * @param {string} [mode]
 * @returns {NormalizedProfileAdvanced}
 */
export function extractSavedProfileAdvanced(profile, mode = '') {
    const resolvedMode = String(mode || profile?.mode || '').trim().toLowerCase();
    const src = isPlainObject(profile) ? profile : {};
    return {
        rpmLimit: clampRpmLimit(src['rpm-limit']),
        maxRequestRetries: clampMaxRetries(src['max-request-retries']),
        retryStatusWhitelist: formatRetryStatusWhitelist(parseRetryStatusWhitelist(src['retry-status-whitelist'])),
        requestTimeout: clampRequestTimeout(src['request-timeout']),
        networkProxy: resolvedMode === 'cc' ? String(src['network-proxy'] ?? '').trim() : '',
        autoContinueOnTruncated: parseProfileBoolean(src['auto-continue-on-truncated']) === true,
        autoContinueMaxAttempts: clampAutoContinueMaxAttempts(src['auto-continue-on-truncated-max-attempts']) || 3,
        hasLegacyRetryBlacklist: Boolean(src['retry-status-blacklist'] && !src['retry-status-whitelist']),
    };
}

/**
 * Return the unsaved live Advanced override map for `profile` when `cmSettings.liveAdvanced`
 * belongs to `profile.id`, or `null` otherwise.
 *
 * @param {Record<string, any> | null | undefined} cmSettings
 * @param {Record<string, any> | null | undefined} profile
 * @returns {Record<string, any> | null}
 */
export function getMatchingLiveAdvancedValues(cmSettings, profile) {
    const profileId = String(profile?.id || '').trim();
    if (!profileId) {
        return null;
    }
    const liveAdvanced = cmSettings?.liveAdvanced;
    if (!isPlainObject(liveAdvanced)) {
        return null;
    }
    if (String(liveAdvanced.profileId || '').trim() !== profileId) {
        return null;
    }
    if (!isPlainObject(liveAdvanced.values)) {
        return null;
    }
    return liveAdvanced.values;
}

/**
 * Resolve effective live values for the 7 profile-scoped Advanced fields by overlaying
 * matching unsaved edits from `cmSettings.liveAdvanced` onto `profile`'s saved values.
 *
 * @param {Record<string, any> | null | undefined} profile
 * @param {Record<string, any> | null | undefined} cmSettings
 * @param {string} [mode]
 * @returns {NormalizedProfileAdvanced}
 */
export function resolveEffectiveProfileAdvanced(profile, cmSettings, mode = '') {
    const resolvedMode = String(mode || profile?.mode || '').trim().toLowerCase();
    const base = extractSavedProfileAdvanced(profile, resolvedMode);
    const overrides = getMatchingLiveAdvancedValues(cmSettings, profile);
    if (!overrides) {
        return base;
    }

    const effective = { ...base };
    if (Object.hasOwn(overrides, 'rpm-limit')) {
        effective.rpmLimit = clampRpmLimit(overrides['rpm-limit']);
    }
    if (Object.hasOwn(overrides, 'max-request-retries')) {
        effective.maxRequestRetries = clampMaxRetries(overrides['max-request-retries']);
    }
    if (Object.hasOwn(overrides, 'retry-status-whitelist')) {
        effective.retryStatusWhitelist = formatRetryStatusWhitelist(parseRetryStatusWhitelist(overrides['retry-status-whitelist']));
        effective.hasLegacyRetryBlacklist = false;
    }
    if (Object.hasOwn(overrides, 'request-timeout')) {
        effective.requestTimeout = clampRequestTimeout(overrides['request-timeout']);
    }
    if (Object.hasOwn(overrides, 'network-proxy')) {
        effective.networkProxy = resolvedMode === 'cc' ? String(overrides['network-proxy'] ?? '').trim() : '';
    }
    if (Object.hasOwn(overrides, 'auto-continue-on-truncated')) {
        effective.autoContinueOnTruncated = parseProfileBoolean(overrides['auto-continue-on-truncated']) === true;
    }
    if (Object.hasOwn(overrides, 'auto-continue-on-truncated-max-attempts')) {
        effective.autoContinueMaxAttempts = clampAutoContinueMaxAttempts(overrides['auto-continue-on-truncated-max-attempts']) || 1;
    }
    return effective;
}

/**
 * Build a shallow runtime view of an active profile overlaid with any matching unsaved
 * `liveAdvanced` edits so main-chat requests immediately honor unsaved Advanced edits
 * without mutating the saved profile object or bleeding into named-profile lookups.
 *
 * @param {Record<string, any> | null | undefined} profile
 * @param {Record<string, any> | null | undefined} cmSettings
 * @returns {Record<string, any> | null}
 */
export function buildEffectiveRuntimeProfile(profile, cmSettings) {
    if (!isPlainObject(profile)) {
        return null;
    }
    const overrides = getMatchingLiveAdvancedValues(cmSettings, profile);
    if (!overrides) {
        return profile;
    }
    const mode = String(profile.mode || '').trim().toLowerCase();
    const effective = resolveEffectiveProfileAdvanced(profile, cmSettings, mode);
    const runtimeProfile = { ...profile };

    if (effective.rpmLimit > 0) {
        runtimeProfile['rpm-limit'] = effective.rpmLimit;
    } else {
        delete runtimeProfile['rpm-limit'];
    }

    if (effective.maxRequestRetries > 0) {
        runtimeProfile['max-request-retries'] = effective.maxRequestRetries;
    } else {
        delete runtimeProfile['max-request-retries'];
    }

    if (effective.retryStatusWhitelist) {
        runtimeProfile['retry-status-whitelist'] = effective.retryStatusWhitelist;
    } else {
        delete runtimeProfile['retry-status-whitelist'];
    }
    if (Object.hasOwn(overrides, 'retry-status-whitelist')) {
        delete runtimeProfile['retry-status-blacklist'];
    }

    if (effective.requestTimeout > 0) {
        runtimeProfile['request-timeout'] = effective.requestTimeout;
    } else {
        delete runtimeProfile['request-timeout'];
    }

    if (mode === 'cc' && effective.networkProxy) {
        runtimeProfile['network-proxy'] = effective.networkProxy;
    } else if (Object.hasOwn(overrides, 'network-proxy')) {
        delete runtimeProfile['network-proxy'];
    }

    if (effective.autoContinueOnTruncated) {
        runtimeProfile['auto-continue-on-truncated'] = true;
        runtimeProfile['auto-continue-on-truncated-max-attempts'] = effective.autoContinueMaxAttempts || 3;
    } else {
        delete runtimeProfile['auto-continue-on-truncated'];
    }

    return runtimeProfile;
}

/**
 * Stage an unsaved edit to one of the 7 profile-scoped Advanced fields in
 * `cmSettings.liveAdvanced` without mutating the saved `profile` object.
 * Automatically prunes overrides that match the saved profile and deletes
 * `cmSettings.liveAdvanced` when no overrides remain.
 *
 * @param {Record<string, any>} cmSettings
 * @param {Record<string, any> | null | undefined} profile
 * @param {string} mode
 * @param {string} field
 * @param {unknown} rawValue
 * @returns {boolean} True if staged cleanly
 */
export function setLiveAdvancedField(cmSettings, profile, mode, field, rawValue) {
    if (!isPlainObject(cmSettings) || !isPlainObject(profile) || !PROFILE_ADVANCED_KEY_SET.has(field)) {
        return false;
    }
    const profileId = String(profile.id || '').trim();
    if (!profileId) {
        return false;
    }
    const resolvedMode = String(mode || profile.mode || '').trim().toLowerCase();
    if (resolvedMode !== 'cc' && resolvedMode !== 'tc') {
        return false;
    }
    if (field === 'network-proxy' && resolvedMode !== 'cc') {
        return false;
    }

    const saved = extractSavedProfileAdvanced(profile, resolvedMode);
    const normalized = normalizeAdvancedFieldValue(field, rawValue, resolvedMode);
    const existing = getMatchingLiveAdvancedValues(cmSettings, profile);
    const nextValues = existing ? { ...existing } : {};

    let matchesSaved = false;
    switch (field) {
        case 'rpm-limit':
            matchesSaved = normalized === saved.rpmLimit;
            break;
        case 'max-request-retries':
            matchesSaved = normalized === saved.maxRequestRetries;
            break;
        case 'retry-status-whitelist':
            // Preserve explicit edit even when empty if the saved profile still carries a legacy blacklist to drop on save.
            matchesSaved = normalized === saved.retryStatusWhitelist && !saved.hasLegacyRetryBlacklist;
            break;
        case 'request-timeout':
            matchesSaved = normalized === saved.requestTimeout;
            break;
        case 'network-proxy':
            matchesSaved = normalized === saved.networkProxy;
            break;
        case 'auto-continue-on-truncated':
            matchesSaved = normalized === saved.autoContinueOnTruncated;
            if (!normalized && !saved.autoContinueOnTruncated) {
                delete nextValues['auto-continue-on-truncated-max-attempts'];
            }
            break;
        case 'auto-continue-on-truncated-max-attempts':
            matchesSaved = normalized === saved.autoContinueMaxAttempts;
            break;
    }

    if (matchesSaved) {
        delete nextValues[field];
    } else {
        nextValues[field] = normalized;
    }

    if (Object.keys(nextValues).length === 0) {
        delete cmSettings.liveAdvanced;
    } else {
        cmSettings.liveAdvanced = {
            profileId,
            values: nextValues,
        };
    }
    return true;
}

/**
 * Clear any staged unsaved Advanced overrides.
 * @param {Record<string, any> | null | undefined} cmSettings
 */
export function clearLiveAdvanced(cmSettings) {
    if (isPlainObject(cmSettings) && Object.hasOwn(cmSettings, 'liveAdvanced')) {
        delete cmSettings.liveAdvanced;
    }
}

/**
 * Write effective live Advanced values onto a target profile during explicit
 * create or update. Removes disabled/default keys so saved profiles stay clean.
 *
 * @param {Record<string, any>} targetProfile
 * @param {NormalizedProfileAdvanced} effective
 * @param {string} mode
 * @param {{ clearLegacyBlacklist?: boolean }} [options]
 */
export function applyEffectiveAdvancedToProfile(targetProfile, effective, mode, { clearLegacyBlacklist = false } = {}) {
    if (!isPlainObject(targetProfile) || !isPlainObject(effective)) {
        return;
    }
    const resolvedMode = String(mode || targetProfile.mode || '').trim().toLowerCase();

    const rpm = clampRpmLimit(effective.rpmLimit);
    if (rpm > 0) {
        targetProfile['rpm-limit'] = rpm;
    } else {
        delete targetProfile['rpm-limit'];
    }

    const retries = clampMaxRetries(effective.maxRequestRetries);
    if (retries > 0) {
        targetProfile['max-request-retries'] = retries;
    } else {
        delete targetProfile['max-request-retries'];
    }

    const whitelist = formatRetryStatusWhitelist(parseRetryStatusWhitelist(effective.retryStatusWhitelist));
    if (whitelist) {
        targetProfile['retry-status-whitelist'] = whitelist;
        delete targetProfile['retry-status-blacklist'];
    } else {
        delete targetProfile['retry-status-whitelist'];
        if (clearLegacyBlacklist) {
            delete targetProfile['retry-status-blacklist'];
        }
    }

    const timeout = clampRequestTimeout(effective.requestTimeout);
    if (timeout > 0) {
        targetProfile['request-timeout'] = timeout;
    } else {
        delete targetProfile['request-timeout'];
    }

    const networkProxy = resolvedMode === 'cc' ? String(effective.networkProxy ?? '').trim() : '';
    if (networkProxy) {
        targetProfile['network-proxy'] = networkProxy;
    } else {
        delete targetProfile['network-proxy'];
    }

    const autoContinue = Boolean(effective.autoContinueOnTruncated);
    if (autoContinue) {
        targetProfile['auto-continue-on-truncated'] = true;
        targetProfile['auto-continue-on-truncated-max-attempts'] = clampAutoContinueMaxAttempts(effective.autoContinueMaxAttempts) || 3;
    } else {
        delete targetProfile['auto-continue-on-truncated'];
        if (!Object.hasOwn(targetProfile, 'auto-continue-on-truncated-max-attempts')) {
            delete targetProfile['auto-continue-on-truncated-max-attempts'];
        }
    }
}

/**
 * Returns true if any of the 7 profile-scoped Advanced fields have unsaved edits
 * relative to `savedProfile`.
 *
 * @param {Record<string, any> | null | undefined} savedProfile
 * @param {Record<string, any> | null | undefined} cmSettings
 * @param {string} [mode]
 * @returns {boolean}
 */
export function hasAdvancedDirtyChanges(savedProfile, cmSettings, mode = '') {
    if (!isPlainObject(savedProfile)) {
        return false;
    }
    const overrides = getMatchingLiveAdvancedValues(cmSettings, savedProfile);
    if (!overrides) {
        return false;
    }
    const resolvedMode = String(mode || savedProfile.mode || '').trim().toLowerCase();
    const saved = extractSavedProfileAdvanced(savedProfile, resolvedMode);
    const effective = resolveEffectiveProfileAdvanced(savedProfile, cmSettings, resolvedMode);

    if (effective.rpmLimit !== saved.rpmLimit) return true;
    if (effective.maxRequestRetries !== saved.maxRequestRetries) return true;
    if (effective.retryStatusWhitelist !== saved.retryStatusWhitelist) return true;
    if (Object.hasOwn(overrides, 'retry-status-whitelist') && saved.hasLegacyRetryBlacklist) return true;
    if (effective.requestTimeout !== saved.requestTimeout) return true;
    if (resolvedMode === 'cc' && effective.networkProxy !== saved.networkProxy) return true;
    if (effective.autoContinueOnTruncated !== saved.autoContinueOnTruncated) return true;
    if ((saved.autoContinueOnTruncated || effective.autoContinueOnTruncated)
        && effective.autoContinueMaxAttempts !== saved.autoContinueMaxAttempts) {
        return true;
    }
    return false;
}

function areCustomConnectionSnapshotsEqual(savedSnapshot, liveSnapshot) {
    if (!isPlainObject(savedSnapshot) || !isPlainObject(liveSnapshot)) {
        return false;
    }
    const savedProviderId = savedSnapshot.provider?.id ?? null;
    const liveProviderId = liveSnapshot.provider?.id ?? null;
    if (savedProviderId !== liveProviderId) {
        return false;
    }

    const savedSettings = isPlainObject(savedSnapshot.settings) ? savedSnapshot.settings : {};
    const liveSettings = isPlainObject(liveSnapshot.settings) ? liveSnapshot.settings : {};
    for (const field of CUSTOM_CONNECTION_FIELDS) {
        if (field === 'custom_prompt_post_processing') {
            if (normalizePromptPostProcessing(savedSettings[field]) !== normalizePromptPostProcessing(liveSettings[field])) {
                return false;
            }
        } else if (String(savedSettings[field] ?? '') !== String(liveSettings[field] ?? '')) {
            return false;
        }
    }

    if (JSON.stringify(canonicalizeValue(savedSnapshot.auth ?? null))
        !== JSON.stringify(canonicalizeValue(liveSnapshot.auth ?? null))) {
        return false;
    }

    const normalizeCredential = (cred) => {
        if (!isPlainObject(cred)) return null;
        const copy = { ...cred };
        if (copy.mode === 'legacy-custom') {
            copy.id = copy.id ? String(copy.id) : null;
        }
        return canonicalizeValue(copy);
    };
    if (JSON.stringify(normalizeCredential(savedSnapshot.credential))
        !== JSON.stringify(normalizeCredential(liveSnapshot.credential))) {
        return false;
    }

    return true;
}

/**
 * Determine whether the active live connection settings diverge from the saved
 * `profile` snapshot (covering native API controls, prompt post-processing,
 * caching, plain-text function calling, custom connections, and all 7 Advanced
 * reliability/network/auto-continue fields).
 *
 * @param {object} params
 * @param {Record<string, any> | null | undefined} params.profile
 * @param {string} [params.mainApi]
 * @param {Record<string, any> | null | undefined} [params.oaiSettings]
 * @param {Record<string, any> | null | undefined} [params.cmSettings]
 * @param {any[] | null} [params.proxies]
 * @param {Record<string, any> | null | undefined} [params.powerUser]
 * @param {string} [params.activeSecretId]
 * @param {{model: string}|null} [params.responsesPlan] Live, device-local ChatGPT choice.
 * @param {Record<string, any> | null} [params.customConnectionSnapshot]
 * @param {Record<string, any>} [params.connectApiMap]
 * @returns {boolean}
 */
export function hasUnsavedConnectionProfileChanges({
    profile,
    mainApi = '',
    oaiSettings = null,
    cmSettings = null,
    proxies = null,
    powerUser = null,
    activeSecretId = '',
    responsesPlan = null,
    customConnectionSnapshot = null,
    connectApiMap = {},
} = {}) {
    if (!isPlainObject(profile)) {
        return false;
    }

    const savedMode = resolveProfileMode(profile, { connectApiMap, mainApi });
    if (savedMode === 'embed' || savedMode === 'rerank') {
        return false;
    }

    const liveMode = mainApi === 'openai' ? 'cc' : 'tc';
    if (liveMode !== savedMode) {
        return true;
    }

    if (hasAdvancedDirtyChanges(profile, cmSettings, savedMode)) {
        return true;
    }

    if (savedMode === 'tc') {
        const apiAlias = String(profile.api || '').trim().toLowerCase();
        if (apiAlias) {
            const expectedMainApi = String(connectApiMap?.[apiAlias]?.selected || '').trim().toLowerCase();
            if (expectedMainApi && expectedMainApi !== String(mainApi || '').trim().toLowerCase()) {
                return true;
            }
        }
        return false;
    }

    const oai = isPlainObject(oaiSettings) ? oaiSettings : {};
    const liveSource = String(oai.chat_completion_source || '').trim();
    // Subscription and API-key controls share a source but not their model or
    // credentials. Hidden manual values must not mark a saved plan as dirty.
    const usesPlan = liveSource === 'openai_responses' && Boolean(responsesPlan);
    if (liveSource === 'openai_responses' && profile.api === liveSource
        && Object.hasOwn(profile, 'responses-auth') && (profile['responses-auth'] === 'chatgpt') !== usesPlan) {
        return true;
    }
    const rawCustomConn = profile['custom-connection'];
    const excludedCustom = isPlainObject(rawCustomConn)
        && rawCustomConn.version === 1
        && rawCustomConn.excluded === true;
    const hasCustomSnapshot = !excludedCustom && Object.hasOwn(profile, 'custom-connection') && isPlainObject(rawCustomConn);

    // ---- CC fields that apply regardless of custom-connection exclusion ----

    const savedPlainText = parseProfileBoolean(profile['function-calling-plain-text']) ?? false;
    const livePlainText = Boolean(oai.function_calling_plain_text);
    if (savedPlainText !== livePlainText) {
        return true;
    }
    if (savedPlainText || livePlainText) {
        const savedPlainTextRetry = parseProfileBoolean(profile['function-calling-plain-text-error-retry']) ?? false;
        const livePlainTextRetry = Boolean(oai.function_calling_plain_text_error_retry);
        if (savedPlainTextRetry !== livePlainTextRetry) {
            return true;
        }
        if (savedPlainTextRetry || livePlainTextRetry) {
            const savedAttempts = clampPlainTextRetryAttempts(profile['function-calling-plain-text-error-retry-max-attempts']);
            const liveAttempts = clampPlainTextRetryAttempts(oai.function_calling_plain_text_error_retry_max_attempts);
            if (savedAttempts !== liveAttempts) {
                return true;
            }
        }
    }

    const compareClaudeCache = CLAUDE_CACHE_SOURCES.has(liveSource)
        || Object.hasOwn(profile, 'claude-enable-system-prompt-cache')
        || Object.hasOwn(profile, 'claude-extended-ttl')
        || Object.hasOwn(profile, 'claude-caching-at-depth');
    if (compareClaudeCache) {
        const savedClaudeSys = parseProfileBoolean(profile['claude-enable-system-prompt-cache']) ?? false;
        const liveClaudeSys = Boolean(oai.claude_enable_system_prompt_cache);
        if (savedClaudeSys !== liveClaudeSys) return true;

        const savedClaudeTtl = parseProfileBoolean(profile['claude-extended-ttl']) ?? false;
        const liveClaudeTtl = Boolean(oai.claude_extended_ttl);
        if (savedClaudeTtl !== liveClaudeTtl) return true;

        const savedClaudeDepth = normalizeCachingAtDepth(profile['claude-caching-at-depth']);
        const liveClaudeDepth = normalizeCachingAtDepth(oai.claude_caching_at_depth);
        if (savedClaudeDepth !== liveClaudeDepth) return true;
    }

    const compareGeminiCache = liveSource === 'openrouter'
        || Object.hasOwn(profile, 'gemini-enable-system-prompt-cache')
        || Object.hasOwn(profile, 'gemini-enable-history-cache')
        || Object.hasOwn(profile, 'gemini-cache-keep-recent-turns');
    if (compareGeminiCache) {
        const savedGeminiSys = parseProfileBoolean(profile['gemini-enable-system-prompt-cache']) ?? false;
        const liveGeminiSys = Boolean(oai.gemini_enable_system_prompt_cache);
        if (savedGeminiSys !== liveGeminiSys) return true;

        const savedGeminiHistory = parseProfileBoolean(profile['gemini-enable-history-cache']) ?? false;
        const liveGeminiHistory = Boolean(oai.gemini_enable_history_cache);
        if (savedGeminiHistory !== liveGeminiHistory) return true;

        if (savedGeminiHistory || liveGeminiHistory) {
            const savedTurns = parseProfilePositiveInteger(profile['gemini-cache-keep-recent-turns']) ?? 2;
            const liveTurns = parseProfilePositiveInteger(oai.gemini_cache_keep_recent_turns) ?? 2;
            if (savedTurns !== liveTurns) return true;
        }
    }

    if (!usesPlan && (supportsBaseUrlOverride(liveSource) || Object.hasOwn(profile, 'base-url'))) {
        const savedBaseUrl = String(profile['base-url'] ?? '').trim();
        const liveBaseUrl = String(oai.base_url ?? '').trim();
        if (savedBaseUrl !== liveBaseUrl) return true;
    }

    const savedLegacyProxy = resolveLegacyProxyEntry(profile, proxies);
    const liveReverseProxy = String(oai.reverse_proxy ?? '').trim();
    const liveProxyPassword = String(oai.proxy_password ?? '');
    if (!usesPlan && (savedLegacyProxy.url !== liveReverseProxy || savedLegacyProxy.password !== liveProxyPassword)) {
        return true;
    }

    const savedProviderOverrides = resolveProviderConnectionSettingsOverrides(profile, liveSource);
    for (const spec of CHAT_PROVIDER_CONNECTION_FIELDS) {
        if (spec.source !== liveSource) continue;
        const savedVal = savedProviderOverrides[spec.settingKey];
        const liveVal = spec.type === 'boolean'
            ? Boolean(oai[spec.settingKey])
            : (String(oai[spec.settingKey] ?? '').trim() || String(spec.defaultValue));
        if (savedVal !== liveVal) {
            return true;
        }
    }

    const savedCustomModels = normalizeCustomModelsList(profile['custom-models']);
    const liveCustomModels = normalizeCustomModelsList(oai.chat_completion_custom_models);
    if (!usesPlan && !areStringArraysEqual(savedCustomModels, liveCustomModels)) {
        return true;
    }

    if (liveSource === 'openrouter') {
        const savedProviders = normalizeStringList(profile['openrouter-providers']);
        const liveProviders = normalizeStringList(oai.openrouter_providers);
        if (!areStringArraysEqual(savedProviders, liveProviders)) return true;

        const savedQuantizations = normalizeStringList(profile['openrouter-quantizations']);
        const liveQuantizations = normalizeStringList(oai.openrouter_quantizations);
        if (!areStringArraysEqual(savedQuantizations, liveQuantizations)) return true;

        const savedAllowFallbacks = parseProfileBoolean(profile['openrouter-allow-fallbacks']) ?? true;
        const liveAllowFallbacks = oai.openrouter_allow_fallbacks === undefined ? true : Boolean(oai.openrouter_allow_fallbacks);
        if (savedAllowFallbacks !== liveAllowFallbacks) return true;

        const savedUseFallback = parseProfileBoolean(profile['openrouter-use-fallback']) ?? false;
        const liveUseFallback = Boolean(oai.openrouter_use_fallback);
        if (savedUseFallback !== liveUseFallback) return true;

        const normalizeMiddleout = (v) => {
            const s = String(v ?? '').trim().toLowerCase();
            return ['auto', 'on', 'off'].includes(s) ? s : 'on';
        };
        if (normalizeMiddleout(profile['openrouter-middleout']) !== normalizeMiddleout(oai.openrouter_middleout)) {
            return true;
        }
    }

    if (powerUser && isPlainObject(powerUser)) {
        if (Object.hasOwn(profile, 'stop-strings')) {
            const savedStops = normalizeStringList(profile['stop-strings']);
            const liveStops = normalizeStringList(powerUser.custom_stopping_strings);
            if (!areStringArraysEqual(savedStops, liveStops)) return true;
        }
        if (Object.hasOwn(profile, 'start-reply-with')) {
            if (String(profile['start-reply-with'] ?? '') !== String(powerUser.start_reply_with ?? '')) {
                return true;
            }
        }
        if (Object.hasOwn(profile, 'reasoning-template')) {
            if (String(profile['reasoning-template'] ?? '') !== String(powerUser.reasoning?.name ?? '')) {
                return true;
            }
        }
    }

    // ---- Fields covered by custom-connection when excluded or snapshotted ----
    if (excludedCustom) {
        return false;
    }

    const savedSource = resolveChatSourceFromAlias(profile.api, { connectApiMap, fallbackSource: '' });
    if (savedSource && liveSource && savedSource !== liveSource) {
        return true;
    }

    if (hasCustomSnapshot) {
        if (liveSource !== 'custom') {
            return true;
        }
        if (!areCustomConnectionSnapshotsEqual(rawCustomConn, customConnectionSnapshot)) {
            return true;
        }
        return false;
    }

    // Standard / legacy CC profile comparison
    const effectiveSource = liveSource || savedSource;
    if (!usesPlan && Object.hasOwn(CHAT_SOURCE_API_URL_FIELDS, effectiveSource)
        && (Boolean(savedSource) || Object.hasOwn(profile, 'api-url'))) {
        const spec = CHAT_SOURCE_API_URL_FIELDS[effectiveSource];
        const savedUrl = String(profile['api-url'] ?? '').trim() || spec.defaultValue;
        const liveUrl = String(oai[spec.settingKey] ?? '').trim() || spec.defaultValue;
        if (savedUrl !== liveUrl) {
            return true;
        }
    }

    const modelField = CHAT_SOURCE_MODEL_FIELDS[effectiveSource];
    if (modelField) {
        const savedModel = String(profile.model ?? '').trim();
        const liveModel = String((usesPlan ? responsesPlan.model : oai[modelField]) ?? '').trim();
        if (savedModel !== liveModel) {
            return true;
        }
    }

    const savedPpp = normalizePromptPostProcessing(profile['prompt-post-processing']);
    const livePpp = normalizePromptPostProcessing(oai.custom_prompt_post_processing);
    if (savedPpp !== livePpp) {
        return true;
    }

    if (usesPlan) return false;

    if (effectiveSource === 'custom') {
        if (String(profile['custom-include-body'] ?? '') !== String(oai.custom_include_body ?? '')) return true;
        if (String(profile['custom-exclude-body'] ?? '') !== String(oai.custom_exclude_body ?? '')) return true;
        if (String(profile['custom-include-headers'] ?? '') !== String(oai.custom_include_headers ?? '')) return true;
    } else if (effectiveSource) {
        const savedAdditional = resolveProfileAdditionalParameters(profile);
        const liveRawAdditional = isPlainObject(oai.additional_parameters?.[effectiveSource])
            ? oai.additional_parameters[effectiveSource]
            : {};
        if (
            savedAdditional.include_body !== String(liveRawAdditional.include_body ?? '')
            || savedAdditional.exclude_body !== String(liveRawAdditional.exclude_body ?? '')
            || savedAdditional.include_headers !== String(liveRawAdditional.include_headers ?? '')
        ) {
            return true;
        }
    }

    const strictKeyless = profile['strict-secret-id'] === true || profile['strict-secret-id'] === 'true';
    if (!strictKeyless && (Object.hasOwn(profile, 'secret-id') || String(activeSecretId || '').trim())) {
        const savedSecretId = String(profile['secret-id'] ?? '').trim();
        const liveSecretId = String(activeSecretId ?? '').trim();
        if (savedSecretId !== liveSecretId) {
            return true;
        }
    }

    return false;
}
