// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups

/**
 * Advanced-settings defaults and normalization.
 *
 * Built-in prompt text is stored verbatim. Legacy blank defaults are
 * initialized once; normalization preserves subsequent edits.
 */

import { CONFIG_FIELDS } from './settings-fields.js';
import { initializePromptDefaults } from '../../lib/prompt-values.js';

const PROMPT_DEFAULTS = Object.fromEntries(Object.values(CONFIG_FIELDS)
    .filter(def => def.kind === 'text')
    .map(def => [def.key, def.defaultValue]));

/** Settings keys seeded into `defaultSettings` with their code defaults. */
export const ADVANCED_SETTING_DEFAULTS = Object.freeze(Object.fromEntries(
    Object.values(CONFIG_FIELDS)
        .filter(def => def.key !== 'extractConcurrent')
        .map(def => [def.key, def.defaultValue]),
));

/** Initialize legacy prompt values, keeping character overrides sparse. */
export function migrateAdvancedPromptSettings(settings, { sparse = false } = {}) {
    return initializePromptDefaults(settings, PROMPT_DEFAULTS, { sparse });
}

/**
 * One-shot migration splitting the legacy `includeWorldInfoWithPreset` toggle
 * into `extractIncludeWorldInfo` and `recallIncludeWorldInfo` and deleting the
 * legacy key. Mutates `settings` in place and returns whether it changed.
 */
export function migrateLegacyWorldInfoToggle(settings) {
    if (!settings || typeof settings !== 'object') {
        return false;
    }
    if (!Object.prototype.hasOwnProperty.call(settings, 'includeWorldInfoWithPreset')) {
        return false;
    }
    const legacy = settings.includeWorldInfoWithPreset;
    if (typeof legacy === 'boolean') {
        if (settings.extractIncludeWorldInfo === undefined) {
            settings.extractIncludeWorldInfo = legacy;
        }
        if (settings.recallIncludeWorldInfo === undefined) {
            settings.recallIncludeWorldInfo = legacy;
        }
    }
    delete settings.includeWorldInfoWithPreset;
    return true;
}

function pickBase(fallbackSource) {
    return fallbackSource && typeof fallbackSource === 'object'
        ? fallbackSource
        : ADVANCED_SETTING_DEFAULTS;
}

function normalizeInt(def, input, base) {
    const rawValue = input[def.key];
    const raw = (rawValue === '' || rawValue === null || rawValue === undefined || typeof rawValue === 'boolean')
        ? NaN
        : Number(rawValue);
    const fallback = Number(base[def.key] ?? def.defaultValue);
    let value = Math.floor(Number.isFinite(raw) ? raw : fallback);
    if (Number.isFinite(def.min)) {
        value = Math.max(def.min, value);
    }
    if (Number.isFinite(def.max)) {
        value = Math.min(def.max, value);
    }
    return value;
}

function normalizeBool(def, input, base) {
    if (typeof input[def.key] === 'boolean') {
        return input[def.key];
    }
    if (typeof base[def.key] === 'boolean') {
        return base[def.key];
    }
    return def.defaultValue;
}

function normalizeEnum(def, input, base) {
    const candidate = String(input[def.key] ?? '').trim().toLowerCase();
    if (def.values.includes(candidate)) {
        return candidate;
    }
    const baseCandidate = String(base[def.key] ?? '').trim().toLowerCase();
    return def.values.includes(baseCandidate) ? baseCandidate : def.defaultValue;
}

function normalizeText(def, input, base) {
    return String(input[def.key] ?? base[def.key] ?? def.defaultValue);
}

/**
 * Normalize the crawl candidate limit. 0 means unlimited; positive values
 * clamp to the registry bounds. Empty, non-numeric, and negative values fall
 * back instead of silently turning into the unlimited sentinel.
 */
export function normalizeCrawlCandidateLimit(value, fallback = 40) {
    const def = CONFIG_FIELDS['settings.extractCrawlCandidateLimit'];
    const rawText = value === null || value === undefined ? '' : String(value).trim();
    const raw = rawText === '' ? NaN : Number(rawText);
    const fallbackNum = Number(fallback);
    const candidate = Number.isFinite(raw) && raw >= 0
        ? raw
        : (Number.isFinite(fallbackNum) && fallbackNum >= 0 ? fallbackNum : def.defaultValue);
    return Math.max(def.min, Math.min(def.max, Math.floor(candidate)));
}

/**
 * Normalize the max follow-up rounds per extraction setting. Returns `fallback`
 * for null, undefined, boolean, blank strings, and non-finite inputs; floors
 * finite numbers and clamps at 0 with no upper cap.
 */
export function normalizeExtractMaxContinuations(value, fallback = CONFIG_FIELDS['settings.extractMaxContinuations'].defaultValue) {
    if (value === null || value === undefined || typeof value === 'boolean') return fallback;
    if (typeof value === 'string' && value.trim() === '') return fallback;
    const n = Number(value);
    return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : fallback;
}

/**
 * Normalize a settings snapshot against a fallback source. Returns every
 * registered key, preserving stored prompt text including empty edits.
 */
export function normalizeAdvancedSettings(source = null, fallbackSource = null) {
    const input = source && typeof source === 'object' ? source : {};
    const base = pickBase(fallbackSource);
    const normalized = {};
    for (const def of Object.values(CONFIG_FIELDS)) {
        switch (def.kind) {
            case 'int':
                if (def.key === 'extractCrawlCandidateLimit') {
                    normalized[def.key] = normalizeCrawlCandidateLimit(input[def.key], base[def.key] ?? def.defaultValue);
                } else if (def.key === 'extractMaxContinuations') {
                    normalized[def.key] = normalizeExtractMaxContinuations(
                        input[def.key],
                        normalizeExtractMaxContinuations(base[def.key], def.defaultValue),
                    );
                } else {
                    normalized[def.key] = normalizeInt(def, input, base);
                }
                break;
            case 'bool':
                normalized[def.key] = normalizeBool(def, input, base);
                break;
            case 'enum':
                normalized[def.key] = normalizeEnum(def, input, base);
                break;
            case 'text':
                normalized[def.key] = normalizeText(def, input, base);
                break;
            default:
                normalized[def.key] = def.defaultValue;
        }
    }
    return normalized;
}

/**
 * Normalize `values` against `target` and write all 26 keys back. Mutates
 * `target` in place.
 */
export function applyAdvancedSettings(target, values) {
    if (!target || typeof target !== 'object') {
        return;
    }
    const normalized = normalizeAdvancedSettings(values, target);
    for (const def of Object.values(CONFIG_FIELDS)) {
        target[def.key] = normalized[def.key];
    }
}

/** Floor and clamp the extraction exclusion window at zero. */
export function normalizeExtractExcludeRecentTurns(value) {
    return Math.max(0, Math.floor(Number(value) || 0));
}

/** Clamp the recall query window to the registry bounds, falling back when unparsable. */
export function sanitizeRecallQueryMessages(rawValue, fallback = 2) {
    const num = Number(rawValue);
    const fallbackNum = Number(fallback);
    const effective = Number.isFinite(num)
        ? num
        : (Number.isFinite(fallbackNum) ? fallbackNum : 2);
    const { min, max } = CONFIG_FIELDS['settings.recallQueryMessages'];
    return Math.max(min, Math.min(max, Math.floor(effective)));
}
