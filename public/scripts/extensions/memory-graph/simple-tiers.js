// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Memory Graph plain-language tiers for the Workbench Simple edition
// (declared through `quickTiers` in settings-def.js), plus the
// "managed by orchestration" switch other extensions reach through the
// public `getExtensionApi('memory-graph')` API. Everything here reads and
// writes Memory Graph's own settings only.

import { getAdvancedScopeInfo, persistCharacterAdvancedOverride } from './character-overrides.js';
import { i18n, i18nFormat } from './i18n.js';
import { getSettings, setMemorySetting } from './main.js';
import { FILTER_CHANGED_EVENT } from './lens/filter/filter-runtime.js';

const LENS_KEY = 'memory_lens';
export const STATUSBAR_FILTER_BLACK = 'think, thinking, details, summary, !--, statusbar, Memory';
const THINK_ONLY_BLACK = 'think, thinking';

/** Cadence values each tier writes (assistant turns). */
export const MEMORY_TIER_CADENCE = Object.freeze({
    light: Object.freeze({ updateEvery: 3, extractBatchTurns: 3, extractExcludeRecentTurns: 0, llmVisibleRecentMessages: 0 }),
    balanced: Object.freeze({ updateEvery: 2, extractBatchTurns: 2, extractExcludeRecentTurns: 0, llmVisibleRecentMessages: 5 }),
    fine: Object.freeze({ updateEvery: 1, extractBatchTurns: 1, extractExcludeRecentTurns: 0, llmVisibleRecentMessages: 5 }),
});

const ctx = () => globalThis.Luker?.getContext?.();
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

function save() {
    ctx()?.saveSettingsDebounced?.();
}

function lensSettings(create = false) {
    const ext = ctx()?.extensionSettings;
    if (!ext) return null;
    if (!isObj(ext[LENS_KEY])) {
        if (!create) return null;
        ext[LENS_KEY] = {};
    }
    return ext[LENS_KEY];
}

function dispatchFilterChanged() {
    try {
        globalThis.dispatchEvent?.(new CustomEvent(FILTER_CHANGED_EVENT));
    } catch { /* non-browser */ }
}

// ---------------------------------------------------------------------------
// Managed by orchestration (public API for the orchestrator extension)
// ---------------------------------------------------------------------------

/** Memory is on but its three automatic tasks are paused because an orchestration director runs them. */
export function isManagedByOrchestration(mg = getSettings()) {
    return Boolean(mg?.enabled)
        && mg.autoExtractionEnabled === false
        && mg.autoCompressionEnabled === false
        && mg.recallEnabled === false;
}

/**
 * Hands memory's automatic tasks over to an orchestration director
 * (`managed = true`), or takes them back when they were handed over.
 */
export function setManagedByOrchestration(managed) {
    const mg = getSettings();
    if (managed) {
        if (!mg.enabled) setMemorySetting('enabled', true);
        setMemorySetting('autoExtractionEnabled', false);
        setMemorySetting('autoCompressionEnabled', false);
        setMemorySetting('recallEnabled', false);
        mg.llmVisibleRecentMessages = 5;
    } else if (isManagedByOrchestration(mg) || (mg.autoExtractionEnabled === false && mg.autoCompressionEnabled === false && mg.recallEnabled === false)) {
        setMemorySetting('autoExtractionEnabled', true);
        setMemorySetting('autoCompressionEnabled', true);
        setMemorySetting('recallEnabled', true);
    }
    save();
}

// ---------------------------------------------------------------------------
// Tag filter mode
// ---------------------------------------------------------------------------

/** 'think-and-ui' (status bars too), 'think-only', or 'off'. */
export function detectFilterMode() {
    const raw = lensSettings()?.tagFilter;
    if (!isObj(raw)) return 'think-only';
    if (raw.enabled === false) return 'off';
    const presets = Array.isArray(raw.presets) ? raw.presets : [];
    const cur = presets.find(p => p && p.id === raw.active) || presets[0];
    const black = String(cur?.black || '').toLowerCase();
    return black.includes('statusbar') && black.includes('details') ? 'think-and-ui' : 'think-only';
}

/** Writes the tag filter mode (keeps other profiles and the mirror flag). */
export function applyFilterMode(mode = 'think-only') {
    const lens = lensSettings(true);
    if (!lens) return;
    const raw = lens.tagFilter;
    if (!isObj(raw) || !Array.isArray(raw.presets) || raw.presets.length === 0) {
        lens.tagFilter = {
            enabled: mode !== 'off',
            active: 'default',
            presets: [{
                id: 'default',
                name: i18n('Default'),
                black: mode === 'think-and-ui' ? STATUSBAR_FILTER_BLACK : THINK_ONLY_BLACK,
                white: '',
            }],
            mirrorPrompt: true,
        };
    } else if (mode === 'off') {
        raw.enabled = false;
    } else {
        raw.enabled = true;
        const cur = raw.presets.find(p => p && p.id === raw.active) || raw.presets[0];
        if (cur) {
            cur.black = mode === 'think-and-ui' ? STATUSBAR_FILTER_BLACK : THINK_ONLY_BLACK;
            cur.white = '';
        }
        if (raw.mirrorPrompt === undefined) raw.mirrorPrompt = true;
    }
    save();
    dispatchFilterChanged();
}

/** Resets the status-bar filter written by a Simple-edition setup (never a hand-edited one). */
export function releaseBuiltInStatusbarFilter() {
    const raw = lensSettings()?.tagFilter;
    if (!isObj(raw) || !Array.isArray(raw.presets) || !raw.presets.length) return;
    const cur = raw.presets.find(p => p && p.id === raw.active) || raw.presets[0];
    if (cur && String(cur.black || '').trim() === STATUSBAR_FILTER_BLACK && !String(cur.white || '').trim()) {
        applyFilterMode('think-only');
    }
}

/** Same tag cleaning as lens/filter/tag-filter.js: Chinese tags, `</tag>` and `[time]` forms. */
export function parseExtraTagTokens(raw) {
    return String(raw || '')
        .split(/[,，\s]+/)
        .map((s) => {
            const trimmed = s.trim();
            if (!trimmed) return '';
            if (/^\[[\p{L}\p{N}_.:-]+\]$/u.test(trimmed)) return trimmed;
            return trimmed.replace(/^<\/?/, '').replace(/\/?>$/, '').trim();
        })
        .filter(s => s && (/^\[[\p{L}\p{N}_.:-]+\]$/u.test(s) || /^[\p{L}\p{N}_!:.-]+$/u.test(s)));
}

/** Adds tags to the active filter profile's ignore list (turns the filter on). */
export function appendIgnoredTags(rawTags) {
    if (detectFilterMode() === 'off' || !isObj(lensSettings()?.tagFilter)) {
        applyFilterMode('think-only');
    }
    const tf = lensSettings(true).tagFilter;
    tf.enabled = true;
    const cur = tf.presets.find(p => p && p.id === tf.active) || tf.presets[0];
    const existing = String(cur.black || '').split(/[,，\s]+/).map(s => s.trim()).filter(Boolean);
    const seen = new Set(existing.map(s => s.toLowerCase()));
    for (const token of parseExtraTagTokens(rawTags)) {
        if (!seen.has(token.toLowerCase())) {
            seen.add(token.toLowerCase());
            existing.push(token);
        }
    }
    cur.black = existing.join(', ');
    save();
    dispatchFilterChanged();
}

// ---------------------------------------------------------------------------
// Tiers
// ---------------------------------------------------------------------------

function cadenceOf(mg) {
    const updateEvery = Math.max(1, Math.floor(Number(mg.updateEvery) || 2));
    const batch = Math.max(1, Math.floor(Number(mg.extractBatchTurns) || 2));
    const excludeRaw = Number(mg.extractExcludeRecentTurns);
    const exclude = Math.max(0, Math.floor(Number.isFinite(excludeRaw) ? excludeRaw : 0));
    const visMissing = mg.llmVisibleRecentMessages === '' || mg.llmVisibleRecentMessages === null || mg.llmVisibleRecentMessages === undefined;
    const visRaw = visMissing ? 5 : Number(mg.llmVisibleRecentMessages);
    const visible = Math.max(0, Math.floor(Number.isFinite(visRaw) ? visRaw : 5));
    return { updateEvery, batch, exclude, visible };
}

/** 'off' | 'managed' | 'light' | 'balanced' | 'fine' | '' (custom cadence). */
export function detectMemoryTier(mg = getSettings()) {
    if (!mg?.enabled) return 'off';
    if (isManagedByOrchestration(mg)) return 'managed';
    const { updateEvery, batch, exclude, visible } = cadenceOf(mg);
    for (const [id, c] of Object.entries(MEMORY_TIER_CADENCE)) {
        if (updateEvery === c.updateEvery && batch === c.extractBatchTurns && exclude === c.extractExcludeRecentTurns && visible === c.llmVisibleRecentMessages) {
            return id;
        }
    }
    return '';
}

/** Keeps a per-character cadence override in step, so a tier switch is not silently shadowed. */
function syncCharacterOverride(cadence) {
    try {
        const context = ctx();
        const info = getAdvancedScopeInfo(context);
        if (info?.hasOverride && info?.hasAvatar && info?.avatar) {
            void Promise.resolve(persistCharacterAdvancedOverride(context, info.avatar, { ...(info.settings || {}), ...cadence })).catch(() => {});
        }
    } catch { /* ignore */ }
}

/** Applies one tier ('off' | 'light' | 'balanced' | 'fine' | 'managed'). */
export function applyMemoryTier(tierId) {
    const mg = getSettings();
    if (tierId === 'off') {
        setMemorySetting('enabled', false);
        if (mg.autoExtractionEnabled === false && mg.autoCompressionEnabled === false && mg.recallEnabled === false) {
            mg.autoExtractionEnabled = true;
            mg.autoCompressionEnabled = true;
            mg.recallEnabled = true;
        }
        save();
        return true;
    }
    if (tierId === 'managed') {
        setManagedByOrchestration(true);
        return true;
    }
    const cadence = MEMORY_TIER_CADENCE[tierId];
    if (!cadence) return false;
    Object.assign(mg, cadence);
    if (Array.isArray(mg.nodeTypeSchema) && mg.nodeTypeSchema.length === 0) delete mg.nodeTypeSchema;
    setMemorySetting('autoExtractionEnabled', true);
    setMemorySetting('autoCompressionEnabled', true);
    setMemorySetting('recallEnabled', true);
    if (!mg.enabled) setMemorySetting('enabled', true);
    if (!isObj(lensSettings()?.tagFilter)) applyFilterMode('think-only');
    syncCharacterOverride(cadence);
    save();
    return true;
}

// ---------------------------------------------------------------------------
// Plain-language status
// ---------------------------------------------------------------------------

function genreLabel(schema) {
    if (!Array.isArray(schema) || schema.length === 0) return i18n('General story');
    const ids = new Set(schema.map(s => String(s?.id || '').trim()).filter(Boolean));
    const eq = (expected) => expected.length === ids.size && expected.every(id => ids.has(id));
    if (eq(['event', 'character_sheet', 'location_state', 'thread'])) return i18n('General story');
    if (eq(['event', 'character_sheet', 'thread'])) return i18n('Streamlined');
    if (eq(['event', 'character_sheet', 'relationship', 'moment', 'location_state'])) return i18n('Romance & daily');
    if (eq(['event', 'character_sheet', 'location_state', 'quest', 'item', 'faction'])) return i18n('Fantasy adventure');
    if (eq(['event', 'character_sheet', 'location_state', 'clue', 'question'])) return i18n('Mystery');
    if (eq(['event', 'character_sheet', 'status', 'todo', 'belonging', 'location_state'])) return i18n('Life simulation');
    return i18n('Custom structure');
}

function strengthLabel(tier) {
    if (tier === 'light') return i18n('Light & thrifty');
    if (tier === 'balanced') return i18n('Balanced (Recommended)');
    if (tier === 'fine') return i18n('Fine tracking');
    if (tier === 'managed') return i18n('Managed by Orchestration');
    return i18n('Custom cadence');
}

/** e.g. "General story · Balanced (Recommended)"; "Not enabled" while off. */
export function describeMemoryTier(mg = getSettings()) {
    const tier = detectMemoryTier(mg);
    if (tier === 'off') return i18n('Not enabled');
    return i18nFormat('${0} · ${1}', genreLabel(mg.nodeTypeSchema), strengthLabel(tier));
}

/** One line for drawer / card headers: "On · every 2 turns" style. */
export function describeMemoryStatus(mg = getSettings()) {
    if (!mg?.enabled) return i18n('Off');
    if (isManagedByOrchestration(mg)) return i18n('Managed by Orchestration');
    const { updateEvery, visible } = cadenceOf(mg);
    const parts = [i18nFormat('Extract every ${0} turns', updateEvery)];
    parts.push(visible > 0 ? i18nFormat('Keep latest ${0} messages', visible) : i18n('Keep full history'));
    return parts.join(' · ');
}

// ---------------------------------------------------------------------------
// Capture / restore / self-check
// ---------------------------------------------------------------------------

const CAPTURE_FIELDS = Object.freeze([
    'enabled',
    'autoExtractionEnabled',
    'autoCompressionEnabled',
    'recallEnabled',
    'updateEvery',
    'extractBatchTurns',
    'extractExcludeRecentTurns',
    'llmVisibleRecentMessages',
]);

/** Everything the tiers write: switches, cadence and the tag filter. */
export function captureMemoryTiers() {
    const mg = getSettings();
    const out = {};
    for (const key of CAPTURE_FIELDS) out[key] = clone(mg[key]);
    out.tagFilter = clone(lensSettings()?.tagFilter);
    return out;
}

/** Writes back captured fields; `undefined` removes the field. */
export function restoreMemoryTiers(patch = {}) {
    const mg = getSettings();
    for (const [key, value] of Object.entries(patch)) {
        if (key === 'tagFilter') {
            const lens = lensSettings(value !== undefined);
            if (value === undefined) {
                if (lens) delete lens.tagFilter;
            } else {
                lens.tagFilter = clone(value);
            }
            dispatchFilterChanged();
            continue;
        }
        if (!CAPTURE_FIELDS.includes(key)) continue;
        if (['enabled', 'autoExtractionEnabled', 'autoCompressionEnabled', 'recallEnabled'].includes(key) && typeof value === 'boolean') {
            if (Boolean(mg[key]) !== value) setMemorySetting(key, value);
            else mg[key] = value;
            continue;
        }
        if (value === undefined) delete mg[key];
        else mg[key] = clone(value);
    }
    save();
}

const REQUIRED_SHAPES = Object.freeze([
    ['enabled', 'boolean'],
    ['autoExtractionEnabled', 'boolean'],
    ['autoCompressionEnabled', 'boolean'],
    ['recallEnabled', 'boolean'],
    ['updateEvery', 'number'],
    ['extractBatchTurns', 'number'],
    ['extractExcludeRecentTurns', 'number'],
    ['llmVisibleRecentMessages', 'number|string|null'],
]);

/** Self check for the Workbench: are the settings the tiers write still present with the expected types? */
export function checkMemoryTiers() {
    const mg = getSettings();
    const missing = [];
    for (const [key, spec] of REQUIRED_SHAPES) {
        const value = mg?.[key];
        const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
        if (value === undefined || !spec.split('|').includes(type)) missing.push(`memory_graph.${key}`);
    }
    return { ok: missing.length === 0, missing };
}
