// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Workbench `hooks.backup` and `hooks.presetPack` implementations for
// Search Tools. Validates against live `SEARCH_PROVIDERS`, strips local API
// bindings, instance URLs, and credentials, and routes writes through Search
// Tools' batched settings & shared lorebook sync helpers.

import {
    deepStripSecrets,
    exceedsMaxDepth,
    hasPrototypePollution,
    isLocalBindingKey,
    isPlainObject,
    isSecretKey,
    restoreObjectInPlace,
} from '../../lens-shared/model/settings-backup.js';
import {
    createPresetRefCollector,
    remapPresetRef,
    sanitizeFeaturePresetRef,
} from '../../lens-shared/model/preset-refs.js';
import { SEARCH_PROVIDERS, getSearchProviderDefinition } from './providers.js';

const MODULE_NAME = 'search_tools';
const VALID_PROVIDERS = new Set(SEARCH_PROVIDERS.map(p => p.id));
const VALID_SAFE_SEARCH = new Set(['off', 'moderate', 'strict']);

const INT_RULES = Object.freeze({
    defaultMaxResults: { min: 1 },
    defaultVisitMaxChars: { min: 0 },
    toolCallRetryMax: { min: 0 },
    lorebookDepth: { min: 0 },
    lorebookRole: { min: 0 },
    lorebookEntryOrder: { min: 0 },
});

function sanitizeProviderFlags(providerId, rawConfig, normalizeFieldValue, path, stripped) {
    if (!isPlainObject(rawConfig)) return {};
    const def = getSearchProviderDefinition(providerId);
    const out = {};
    const allowedFields = new Map((def?.fields || []).map(f => [f.key, f]));
    for (const [key, value] of Object.entries(rawConfig)) {
        const fieldPath = `${path}.${key}`;
        if (key === 'baseUrl' || isSecretKey(key) || isLocalBindingKey(key)) {
            stripped.push(fieldPath);
            continue;
        }
        const fieldDef = allowedFields.get(key);
        if (!fieldDef) continue;
        out[key] = typeof normalizeFieldValue === 'function'
            ? normalizeFieldValue(fieldDef, value)
            : value;
    }
    return out;
}

export function createSearchToolsWorkbenchHooks({
    DEFAULT_SETTINGS,
    getContext,
    getSettings,
    i18n,
    i18nFormat,
    normalizeFieldValue,
    runSettingsBatch,
    syncSharedLorebookForCurrentChat,
    onChanged,
    world_info_position,
}) {
    const validPositions = new Set(
        Object.values(world_info_position || {}).filter(v => Number.isInteger(v)),
    );

    function validatePackPayload(raw, { path = 'payload', errors = [], stripped = [] } = {}) {
        if (!isPlainObject(raw)) {
            errors.push({ code: 'invalid_payload', path, message: i18n('Search settings payload must be an object.') });
            return null;
        }
        if (hasPrototypePollution(raw)) {
            errors.push({ code: 'prototype_pollution', path, message: i18n('Unsafe property name detected in search payload.') });
            return null;
        }
        if (exceedsMaxDepth(raw)) {
            errors.push({ code: 'max_depth_exceeded', path, message: i18n('Search payload exceeds maximum safe nesting depth.') });
            return null;
        }

        const safe = deepStripSecrets(raw, path, stripped, { stripLocalBindings: true, stripCustomTools: true });
        const out = {};

        for (const key of ['enabled', 'preRequestEnabled', 'includeWorldInfoWithPreset']) {
            if (safe[key] !== undefined) {
                if (typeof safe[key] !== 'boolean') {
                    errors.push({ code: 'invalid_boolean', path: `${path}.${key}`, message: i18nFormat('Field "${0}" must be a boolean.', key) });
                } else {
                    out[key] = safe[key];
                }
            }
        }

        if (safe.provider !== undefined) {
            const id = String(safe.provider || '').trim().toLowerCase();
            if (!VALID_PROVIDERS.has(id)) {
                errors.push({ code: 'invalid_provider', path: `${path}.provider`, message: i18nFormat('Unsupported search provider "${0}".', id) });
            } else {
                out.provider = id;
            }
        }

        if (safe.safeSearch !== undefined) {
            const level = String(safe.safeSearch || '').trim().toLowerCase();
            if (!VALID_SAFE_SEARCH.has(level)) {
                errors.push({ code: 'invalid_enum', path: `${path}.safeSearch`, message: i18nFormat('Unsupported safe search level "${0}".', level) });
            } else {
                out.safeSearch = level;
            }
        }

        if (safe.lorebookPosition !== undefined) {
            const pos = Number(safe.lorebookPosition);
            if (!Number.isInteger(pos) || (validPositions.size > 0 && !validPositions.has(pos))) {
                errors.push({ code: 'invalid_position', path: `${path}.lorebookPosition`, message: i18n('Unsupported lorebook injection position.') });
            } else {
                out.lorebookPosition = pos;
            }
        }

        for (const [key, rule] of Object.entries(INT_RULES)) {
            if (safe[key] === undefined) continue;
            const num = Number(safe[key]);
            if (!Number.isFinite(num) || !Number.isInteger(num) || num < rule.min) {
                errors.push({ code: 'out_of_range', path: `${path}.${key}`, message: i18nFormat('Field "${0}" must be an integer >= ${1}.', key, rule.min) });
            } else {
                out[key] = num;
            }
        }

        if (safe.agentSystemPrompt !== undefined) {
            if (typeof safe.agentSystemPrompt !== 'string') {
                errors.push({ code: 'invalid_string', path: `${path}.agentSystemPrompt`, message: i18nFormat('Field "${0}" must be a string.', 'agentSystemPrompt') });
            } else {
                out.agentSystemPrompt = safe.agentSystemPrompt;
            }
        }

        if (safe.providers !== undefined) {
            if (!isPlainObject(safe.providers)) {
                errors.push({ code: 'invalid_providers', path: `${path}.providers`, message: i18n('Provider options must be an object.') });
            } else {
                out.providers = {};
                for (const [pid, cfg] of Object.entries(safe.providers)) {
                    const normalizedId = String(pid || '').trim().toLowerCase();
                    if (!VALID_PROVIDERS.has(normalizedId)) continue;
                    const cleanCfg = sanitizeProviderFlags(normalizedId, cfg, normalizeFieldValue, `${path}.providers.${normalizedId}`, stripped);
                    if (Object.keys(cleanCfg).length > 0) {
                        out.providers[normalizedId] = cleanCfg;
                    }
                }
            }
        }

        if (safe.presetBindings !== undefined) {
            if (!isPlainObject(safe.presetBindings)) {
                errors.push({ code: 'invalid_preset_bindings', path: `${path}.presetBindings`, message: i18n('Preset bindings must be an object.') });
            } else if (safe.presetBindings.agent !== undefined) {
                out.presetBindings = {
                    agent: sanitizeFeaturePresetRef(safe.presetBindings.agent),
                };
            }
        }

        return errors.length === 0 ? out : null;
    }

    function extractPackPayload(_store, { stripped = [] } = {}) {
        const s = getSettings();
        const out = {
            enabled: Boolean(s.enabled),
            preRequestEnabled: Boolean(s.preRequestEnabled),
            provider: VALID_PROVIDERS.has(String(s.provider || '')) ? String(s.provider) : 'ddg',
            safeSearch: VALID_SAFE_SEARCH.has(String(s.safeSearch || '')) ? String(s.safeSearch) : 'moderate',
            includeWorldInfoWithPreset: s.includeWorldInfoWithPreset !== false,
            providers: {},
        };

        for (const key of Object.keys(INT_RULES)) {
            if (Number.isFinite(Number(s[key]))) {
                out[key] = Math.trunc(Number(s[key]));
            }
        }
        if (Number.isInteger(Number(s.lorebookPosition))) {
            out.lorebookPosition = Number(s.lorebookPosition);
        }
        if (typeof s.agentSystemPrompt === 'string' && s.agentSystemPrompt !== DEFAULT_SETTINGS?.agentSystemPrompt) {
            out.agentSystemPrompt = s.agentSystemPrompt;
        }
        if (isPlainObject(s.providers)) {
            for (const [pid, cfg] of Object.entries(s.providers)) {
                if (!VALID_PROVIDERS.has(pid)) continue;
                const cleanCfg = sanitizeProviderFlags(pid, cfg, normalizeFieldValue, `search.providers.${pid}`, stripped);
                if (Object.keys(cleanCfg).length > 0) {
                    out.providers[pid] = cleanCfg;
                }
            }
        }
        if (Object.keys(out.providers).length === 0) delete out.providers;

        const agentRef = sanitizeFeaturePresetRef(s.agentPresetName);
        if (agentRef) {
            out.presetBindings = { agent: agentRef };
        }

        return deepStripSecrets(out, 'search', stripped, { stripLocalBindings: true, stripCustomTools: true });
    }

    async function applyPackPayload(_store, payload, { ctx: overrideCtx = null } = {}) {
        if (!isPlainObject(payload)) return;
        const liveCtx = overrideCtx || getContext();
        const s = getSettings();

        await runSettingsBatch(async () => {
            for (const key of ['enabled', 'preRequestEnabled', 'includeWorldInfoWithPreset', 'provider', 'safeSearch', 'lorebookPosition', 'agentSystemPrompt', ...Object.keys(INT_RULES)]) {
                if (payload[key] !== undefined) s[key] = payload[key];
            }
            if (isPlainObject(payload.providers)) {
                if (!isPlainObject(s.providers)) s.providers = {};
                for (const [pid, cfg] of Object.entries(payload.providers)) {
                    if (!VALID_PROVIDERS.has(pid) || !isPlainObject(cfg)) continue;
                    const existing = isPlainObject(s.providers[pid]) ? s.providers[pid] : {};
                    const cleanCfg = sanitizeProviderFlags(pid, cfg, normalizeFieldValue, `search.providers.${pid}`, []);
                    s.providers[pid] = { ...existing, ...cleanCfg };
                }
            }
            if (isPlainObject(payload.presetBindings) && payload.presetBindings.agent !== undefined) {
                s.agentPresetName = sanitizeFeaturePresetRef(payload.presetBindings.agent);
            }
        });

        await syncSharedLorebookForCurrentChat(liveCtx);
        onChanged?.();
    }

    function collectPackPresetRefs(payload) {
        const collector = createPresetRefCollector();
        collector.add(payload?.presetBindings?.agent);
        return collector.list();
    }

    function remapPackPresetRefs(payload, remap) {
        if (!isPlainObject(payload)) return payload;
        const next = JSON.parse(JSON.stringify(payload));
        if (isPlainObject(next.presetBindings) && next.presetBindings.agent !== undefined) {
            next.presetBindings.agent = remapPresetRef(next.presetBindings.agent, remap);
        }
        return next;
    }

    function describePackPayload(payload) {
        if (!isPlainObject(payload)) return i18n('Web Search');
        const parts = [];
        if (payload.enabled === false && payload.preRequestEnabled === false) {
            parts.push(i18n('Off'));
        }
        if (payload.provider) {
            const def = getSearchProviderDefinition(payload.provider);
            parts.push(def?.label || def?.name || payload.provider);
        }
        if (payload.preRequestEnabled) {
            parts.push(i18n('Pre-request agent'));
        }
        return parts.join(' · ') || i18n('Web Search');
    }

    function exportBackup(_store, { stripped = [] } = {}) {
        const s = getSettings();
        return {
            [MODULE_NAME]: deepStripSecrets(s, MODULE_NAME, stripped, { stripLocalBindings: true, stripCustomTools: true }),
        };
    }

    function normalizeBackup(raw, { errors = [], stripped = [] } = {}) {
        if (!isPlainObject(raw)) {
            errors.push({ code: 'invalid_backup', path: MODULE_NAME, message: i18n('Invalid search backup section.') });
            return null;
        }
        if (hasPrototypePollution(raw) || exceedsMaxDepth(raw)) {
            errors.push({ code: 'unsafe_backup', path: MODULE_NAME, message: i18n('Unsafe search backup data.') });
            return null;
        }
        const incoming = isPlainObject(raw[MODULE_NAME]) ? raw[MODULE_NAME] : raw;
        return {
            [MODULE_NAME]: deepStripSecrets(incoming, MODULE_NAME, stripped, { stripLocalBindings: true, stripCustomTools: true }),
        };
    }

    async function importBackup(_store, normalized, { ctx: overrideCtx = null } = {}) {
        if (!isPlainObject(normalized)) return;
        const liveCtx = overrideCtx || getContext();
        const s = getSettings();
        const incoming = isPlainObject(normalized[MODULE_NAME]) ? normalized[MODULE_NAME] : normalized;
        await runSettingsBatch(async () => {
            restoreObjectInPlace(s, incoming, { preserveSecrets: true, preserveLocalBindings: true });
        });
        await syncSharedLorebookForCurrentChat(liveCtx);
        onChanged?.();
    }

    function collectBackupPresetRefs(section) {
        const collector = createPresetRefCollector();
        const s = isPlainObject(section?.[MODULE_NAME]) ? section[MODULE_NAME] : section;
        collector.add(s?.agentPresetName);
        return collector.list();
    }

    function remapBackupPresetRefs(section, remap) {
        if (!isPlainObject(section)) return section;
        const next = JSON.parse(JSON.stringify(section));
        const s = isPlainObject(next[MODULE_NAME]) ? next[MODULE_NAME] : next;
        if (isPlainObject(s) && s.agentPresetName !== undefined) {
            s.agentPresetName = remapPresetRef(s.agentPresetName, remap);
        }
        return next;
    }

    function summarizeBackup(section) {
        const s = isPlainObject(section?.[MODULE_NAME]) ? section[MODULE_NAME] : section;
        if (!isPlainObject(s)) return i18n('Web Search');
        if (!s.enabled && !s.preRequestEnabled) return `${i18n('Web Search')}: ${i18n('Off')}`;
        const def = getSearchProviderDefinition(s.provider);
        const providerLabel = def?.label || def?.name || '';
        return providerLabel ? `${i18n('Web Search')} (${providerLabel})` : i18n('Web Search');
    }

    return Object.freeze({
        backup: Object.freeze({
            sections: Object.freeze([MODULE_NAME]),
            export: exportBackup,
            normalize: normalizeBackup,
            import: importBackup,
            presetRefs: collectBackupPresetRefs,
            remapPresetRefs: remapBackupPresetRefs,
            summary: summarizeBackup,
        }),
        presetPack: Object.freeze({
            kind: 'search',
            label: () => i18n('Web Search'),
            validate: validatePackPayload,
            extract: extractPackPayload,
            apply: applyPackPayload,
            describe: describePackPayload,
            presetRefs: collectPackPresetRefs,
            remapPresetRefs: remapPackPresetRefs,
            readFeature: () => Boolean(getSettings().enabled || getSettings().preRequestEnabled),
            writeFeature: async (_store, enabled) => {
                const s = getSettings();
                await runSettingsBatch(async () => {
                    s.enabled = Boolean(enabled);
                });
                await syncSharedLorebookForCurrentChat(getContext());
                onChanged?.();
            },
        }),
    });
}
