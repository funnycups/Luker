// SPDX-License-Identifier: AGPL-3.0-or-later

import { isCurrentPresetSentinel } from './builtin-presets.js';
import { isOpenAIConnectionPresetField, settingsToUpdate } from './openai-preset-fields.js';

const CONNECTION_PROFILE_ONLY_PRESET_KEYS = new Set([
    'custom_include_body',
    'custom_exclude_body',
    'custom_include_headers',
]);

const SETTINGS_KEY_TO_PRESET_KEY = Object.entries(settingsToUpdate).reduce((acc, [presetKey, [, settingsKey]]) => {
    if (!acc[settingsKey]) {
        acc[settingsKey] = presetKey;
    }
    return acc;
}, {});

function isPlainPresetObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Normalize per-generation Chat Completion preset override inputs.
 *
 * Accepts either a saved/built-in preset name (`llmPresetName`) or an inline
 * preset body (`llmPresetOverride`). The active-main sentinel
 * (`luker:current-preset`) normalizes to an empty name (no override).
 *
 * @param {object} [options]
 * @param {string} [options.llmPresetName]
 * @param {object|null} [options.llmPresetOverride]
 * @returns {{ llmPresetName: string, llmPresetOverride: object|null, hasOverride: boolean }}
 */
export function normalizeGenerationPresetOverrideOptions({
    llmPresetName = '',
    llmPresetOverride = null,
} = {}) {
    const normalizedName = isCurrentPresetSentinel(llmPresetName)
        ? ''
        : String(llmPresetName ?? '').trim();
    const normalizedOverride = isPlainPresetObject(llmPresetOverride)
        ? llmPresetOverride
        : null;
    return {
        llmPresetName: normalizedName,
        llmPresetOverride: normalizedOverride,
        hasOverride: Boolean(normalizedOverride || normalizedName),
    };
}

/**
 * Apply preset fields onto a target OpenAI settings snapshot in place.
 *
 * @param {object} targetSettings
 * @param {object|null} presetSource
 * @param {object} [options]
 * @param {boolean} [options.includeConnectionFields=false]
 * @param {boolean} [options.includeGenerationFields=true]
 */
export function applyPresetFieldsToSettingsSnapshot(targetSettings, presetSource, {
    includeConnectionFields = false,
    includeGenerationFields = true,
} = {}) {
    if (!targetSettings || !isPlainPresetObject(presetSource)) {
        return;
    }
    for (const [presetKey, value] of Object.entries(presetSource)) {
        if (CONNECTION_PROFILE_ONLY_PRESET_KEYS.has(String(presetKey || '').trim())) {
            continue;
        }
        const mapping = settingsToUpdate[presetKey];
        if (!mapping) {
            continue;
        }
        const isConnection = isOpenAIConnectionPresetField(presetKey);
        if (isConnection && !includeConnectionFields) {
            continue;
        }
        if (!isConnection && !includeGenerationFields) {
            continue;
        }
        const [, settingsKey] = mapping;
        targetSettings[settingsKey] = structuredClone(value);
    }
}

/**
 * Extract a trimmed per-request secret ID from an override or settings object.
 * Supports `secret_id`, `secret-id`, and `secretId` keys.
 *
 * @param {object|null|undefined} source
 * @returns {string}
 */
export function extractConnectionSecretId(source) {
    if (!source || typeof source !== 'object') {
        return '';
    }
    return String(
        source.secret_id
        || source['secret-id']
        || source.secretId
        || '',
    ).trim();
}

/**
 * Resolve the active main-chat connection profile's `secret-id` when the
 * selected `cc` profile matches the current `chatCompletionSource`.
 *
 * @param {object} [params]
 * @param {object|null} [params.connectionManager]
 * @param {string} [params.chatCompletionSource]
 * @param {(apiAlias: string) => string} [params.resolveSourceFromAlias]
 * @returns {string}
 */
export function resolveActiveConnectionProfileSecretId({
    connectionManager = null,
    chatCompletionSource = '',
    resolveSourceFromAlias = null,
} = {}) {
    const selectedId = String(connectionManager?.selectedProfile || '').trim();
    const profiles = connectionManager?.profiles;
    if (!selectedId || !Array.isArray(profiles)) {
        return '';
    }
    const profile = profiles.find(p => p && p.id === selectedId);
    if (!profile || String(profile.mode || '') !== 'cc') {
        return '';
    }
    const secretId = extractConnectionSecretId(profile);
    if (!secretId) {
        return '';
    }
    const currentSource = String(chatCompletionSource || '').trim();
    if (currentSource && typeof resolveSourceFromAlias === 'function') {
        const profileSource = String(resolveSourceFromAlias(profile.api) || '').trim();
        if (profileSource && profileSource !== currentSource) {
            return '';
        }
    }
    return secretId;
}

/**
 * Determine whether a `cc` Connection Profile configures an explicit custom
 * HTTP(S) endpoint (`base-url`, HTTP(S) `api-url`, or `custom-connection` URL)
 * without binding any `secret-id`, legacy `proxy-password`, or `custom-connection`
 * credential reference.
 *
 * @param {Record<string, any> | null | undefined} profile
 * @returns {boolean}
 */
export function isKeylessCustomChatProfile(profile) {
    if (!profile || typeof profile !== 'object' || String(profile.mode || '') !== 'cc') {
        return false;
    }
    if (profile['strict-secret-id'] === true || profile['strict-secret-id'] === 'true') {
        return true;
    }
    if (extractConnectionSecretId(profile)) {
        return false;
    }
    if (String(profile['proxy-url'] || '').trim() || String(profile['proxy-password'] || '').trim()) {
        return false;
    }
    const customConn = profile['custom-connection'];
    if (customConn && typeof customConn === 'object') {
        const cred = customConn.credential;
        if (cred && typeof cred === 'object' && String(cred.id || '').trim()) {
            return false;
        }
    }
    const baseUrl = String(profile['base-url'] || '').trim();
    const apiUrl = String(profile['api-url'] || '').trim();
    const customUrl = String(customConn?.settings?.custom_url || '').trim();
    return Boolean(
        baseUrl
        || /^https?:\/\//i.test(apiUrl)
        || /^https?:\/\//i.test(customUrl),
    );
}

/**
 * Determine whether the currently selected main `cc` Connection Profile matches
 * `chatCompletionSource` and is an explicitly keyless custom-endpoint profile.
 *
 * @param {object} [params]
 * @param {object|null} [params.connectionManager]
 * @param {string} [params.chatCompletionSource]
 * @param {(apiAlias: string) => string} [params.resolveSourceFromAlias]
 * @returns {boolean}
 */
export function isActiveConnectionProfileKeylessCustom({
    connectionManager = null,
    chatCompletionSource = '',
    resolveSourceFromAlias = null,
} = {}) {
    const selectedId = String(connectionManager?.selectedProfile || '').trim();
    const profiles = connectionManager?.profiles;
    if (!selectedId || !Array.isArray(profiles)) {
        return false;
    }
    const profile = profiles.find(p => p && p.id === selectedId);
    if (!isKeylessCustomChatProfile(profile)) {
        return false;
    }
    const currentSource = String(chatCompletionSource || '').trim();
    if (currentSource && typeof resolveSourceFromAlias === 'function') {
        const profileSource = String(resolveSourceFromAlias(profile.api) || '').trim();
        if (profileSource && profileSource !== currentSource) {
            return false;
        }
    }
    return true;
}

/**
 * Apply connection-only field overrides onto a target OpenAI settings snapshot in place.
 * Also propagates per-request `secret_id` onto the transient settings snapshot without
 * adding `secret_id` to `settingsToUpdate` (so chat-completion preset exports never include it).
 *
 * @param {object} targetSettings
 * @param {object|null} overrides
 */
export function applyConnectionFieldsToSettingsSnapshot(targetSettings, overrides) {
    if (!targetSettings || !isPlainPresetObject(overrides)) {
        return;
    }
    for (const [rawKey, rawValue] of Object.entries(overrides)) {
        const presetKey = settingsToUpdate[rawKey]
            ? rawKey
            : SETTINGS_KEY_TO_PRESET_KEY[rawKey];
        if (!presetKey || !isOpenAIConnectionPresetField(presetKey)) {
            continue;
        }
        const [, settingsKey] = settingsToUpdate[presetKey];
        targetSettings[settingsKey] = structuredClone(rawValue);
    }
    if (Object.hasOwn(overrides, 'secret_id') || Object.hasOwn(overrides, 'secret-id') || Object.hasOwn(overrides, 'secretId')) {
        const secretId = extractConnectionSecretId(overrides);
        if (secretId) {
            targetSettings.secret_id = secretId;
        } else {
            delete targetSettings.secret_id;
        }
    }

    if (Object.hasOwn(overrides, 'strict_secret_id')) {
        if (overrides.strict_secret_id === true) {
            targetSettings.strict_secret_id = true;
        } else {
            delete targetSettings.strict_secret_id;
        }
    }

    if (Object.hasOwn(overrides, 'custom_connection')) {
        targetSettings.custom_connection = overrides.custom_connection === null
            ? null
            : structuredClone(overrides.custom_connection);
    }

    if (Object.hasOwn(overrides, 'custom_connection_legacy_profile')) {
        targetSettings.custom_connection_legacy_profile = overrides.custom_connection_legacy_profile
            ? structuredClone(overrides.custom_connection_legacy_profile)
            : null;
    }

    if (Object.hasOwn(overrides, 'custom_provider_state')) {
        if (isPlainPresetObject(overrides.custom_provider_state)) {
            targetSettings.custom_provider_state = structuredClone(overrides.custom_provider_state);
        } else {
            delete targetSettings.custom_provider_state;
        }
    } else if (targetSettings.chat_completion_source !== 'custom') {
        delete targetSettings.custom_provider_state;
    }

    if (Object.hasOwn(overrides, 'additional_parameters')) {
        const resolvedSource = String(overrides.chat_completion_source || targetSettings.chat_completion_source || '').trim();
        const existingMap = isPlainPresetObject(targetSettings.additional_parameters)
            ? structuredClone(targetSettings.additional_parameters)
            : {};
        const rawAdditional = overrides.additional_parameters;
        if (isPlainPresetObject(rawAdditional)) {
            if (resolvedSource && Object.hasOwn(rawAdditional, resolvedSource)) {
                existingMap[resolvedSource] = structuredClone(rawAdditional[resolvedSource]);
            } else if (resolvedSource && (
                Object.hasOwn(rawAdditional, 'include_body')
                || Object.hasOwn(rawAdditional, 'exclude_body')
                || Object.hasOwn(rawAdditional, 'include_headers')
            )) {
                existingMap[resolvedSource] = {
                    include_body: String(rawAdditional.include_body ?? ''),
                    exclude_body: String(rawAdditional.exclude_body ?? ''),
                    include_headers: String(rawAdditional.include_headers ?? ''),
                };
            } else {
                for (const [src, params] of Object.entries(rawAdditional)) {
                    existingMap[src] = structuredClone(params);
                }
            }
        } else if (typeof rawAdditional === 'string' && resolvedSource) {
            const trimmed = rawAdditional.trim();
            if (!trimmed) {
                existingMap[resolvedSource] = { include_body: '', exclude_body: '', include_headers: '' };
            } else {
                try {
                    const parsed = JSON.parse(trimmed);
                    existingMap[resolvedSource] = isPlainPresetObject(parsed)
                        ? {
                            include_body: String(parsed.include_body ?? ''),
                            exclude_body: String(parsed.exclude_body ?? ''),
                            include_headers: String(parsed.include_headers ?? ''),
                        }
                        : { include_body: '', exclude_body: '', include_headers: '' };
                } catch {
                    existingMap[resolvedSource] = { include_body: '', exclude_body: '', include_headers: '' };
                }
            }
        }
        targetSettings.additional_parameters = existingMap;
    }
}

/**
 * Determine whether a generation request should inherit main-chat custom
 * stopping strings from `power_user.custom_stopping_strings`.
 * Background/quiet and extension-internal requests must never inherit
 * roleplay stopping strings configured for the main chat.
 *
 * @param {object} [params]
 * @param {string} [params.type]
 * @param {string} [params.requestScope]
 * @returns {boolean}
 */
export function shouldUseMainChatStoppingStrings({ type = '', requestScope = 'chat' } = {}) {
    if (String(requestScope || '').trim() === 'extension_internal') {
        return false;
    }
    if (String(type || '').trim().toLowerCase() === 'quiet') {
        return false;
    }
    return true;
}

/**
 * Resolve stopping strings for a chat-completion generation pass, returning an
 * empty array for quiet or extension-internal requests.
 *
 * @param {object} [params]
 * @param {string} [params.type]
 * @param {string} [params.requestScope]
 * @param {(limit?: number) => string[]} [params.getStoppingStrings]
 * @param {number} [params.limit]
 * @returns {string[]}
 */
export function resolveRequestStoppingStrings({
    type = '',
    requestScope = 'chat',
    getStoppingStrings = null,
    limit = undefined,
} = {}) {
    if (!shouldUseMainChatStoppingStrings({ type, requestScope })) {
        return [];
    }
    if (typeof getStoppingStrings !== 'function') {
        return [];
    }
    const strings = getStoppingStrings(limit);
    return Array.isArray(strings) ? strings : [];
}

/**
 * Build an isolated OpenAI settings snapshot for a single prompt-assembly or
 * request pass without mutating `baseSettings` or the supplied preset bodies.
 *
 * `llmPresetOverride` takes precedence over `resolvedNamedPreset` when both are
 * provided. Connection fields inside a preset body are always ignored so the
 * active connection/model remains owned by `baseSettings` / `connectionOverride`.
 *
 * @param {object} params
 * @param {object} params.baseSettings Live `oai_settings` object (never mutated)
 * @param {object|null} [params.llmPresetOverride] Inline preset body override
 * @param {object|null} [params.resolvedNamedPreset] Pre-resolved named/built-in preset body
 * @param {object|null} [params.connectionOverride] Connection fields override
 * @param {(preset: object) => void} [params.migratePreset] Optional legacy preset migrator
 * @returns {{ settings: object, hasOverride: boolean }}
 */
export function buildScopedOpenAISettings({
    baseSettings,
    llmPresetOverride = null,
    resolvedNamedPreset = null,
    connectionOverride = null,
    migratePreset = null,
} = {}) {
    const rawPreset = isPlainPresetObject(llmPresetOverride)
        ? llmPresetOverride
        : (isPlainPresetObject(resolvedNamedPreset) ? resolvedNamedPreset : null);
    const hasConnectionOverride = isPlainPresetObject(connectionOverride);

    if (!rawPreset && !hasConnectionOverride) {
        return { settings: baseSettings, hasOverride: false };
    }

    const scopedSettings = structuredClone(baseSettings);
    if (rawPreset) {
        const presetClone = structuredClone(rawPreset);
        if (typeof migratePreset === 'function') {
            migratePreset(presetClone);
        }
        applyPresetFieldsToSettingsSnapshot(scopedSettings, presetClone, {
            includeConnectionFields: false,
            includeGenerationFields: true,
        });
    }
    if (hasConnectionOverride) {
        applyConnectionFieldsToSettingsSnapshot(scopedSettings, connectionOverride);
    }
    return { settings: scopedSettings, hasOverride: Boolean(rawPreset) };
}
