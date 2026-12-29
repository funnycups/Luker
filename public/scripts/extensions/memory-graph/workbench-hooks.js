// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Workbench `hooks.backup` and `hooks.presetPack` implementations for
// Memory Graph. Aligned strictly with Memory Graph's live schema
// (`tableColumns`, `CONFIG_FIELDS`, `normalizeNodeTypeSchema`, `memory_lens.tagFilter`)
// and zero arbitrary count/length ceilings.

import {
    deepStripSecrets,
    exceedsMaxDepth,
    hasPrototypePollution,
    isPlainObject,
    restoreObjectInPlace,
} from '../../lens-shared/model/settings-backup.js';
import {
    createPresetRefCollector,
    remapPresetRef,
    sanitizeFeaturePresetRef,
} from '../../lens-shared/model/preset-refs.js';
import { CONFIG_FIELDS } from './settings-fields.js';
import { defaultSettings } from './defaults.js';
import { i18n, i18nFormat } from './i18n.js';
import { FILTER_CHANGED_EVENT, readFilterSettings } from './lens/filter/filter-runtime.js';
import {
    getSettings,
    invalidateLatestRecallSnapshot,
    normalizeNodeTypeSchema,
    setMemorySetting,
    syncMemoryAfterExternalImport,
} from './main.js';
import { notifyMemorySettingsChanged } from './settings-events.js';

const MODULE_NAME = 'memory_graph';
const LENS_MODULE_NAME = 'memory_lens';
const NODE_TYPE_ID_RE = /^[a-zA-Z0-9_-]+$/;
const RECALL_METHODS = new Set(['llm', 'rag']);
const CADENCE_KEYS = Object.freeze([
    'updateEvery',
    'extractBatchTurns',
    'extractContextTurns',
    'extractExcludeRecentTurns',
    'llmVisibleRecentMessages',
]);
const PROMPT_KEYS = Object.freeze([
    'extractTemplate',
    'extractEdgeRules',
    'extractCrawlSystemPrompt',
    'recallRouteSystemPrompt',
    'recallFinalizeSystemPrompt',
    'ragRewriteSystemPrompt',
]);
const PRESET_BINDING_MAP = Object.freeze({
    extract: 'extractPresetName',
    recall: 'recallPresetName',
    ragRewrite: 'ragRewriteLlmPresetName',
});
const LEGACY_ITERATION_AI_KEYS = Object.freeze([
    'requestApiPresetName',
    'requestLlmPresetName',
    'schemaIterationApiPresetName',
    'schemaIterationPresetName',
]);

function stripLegacyIterationAiKeys(target) {
    if (!isPlainObject(target)) return target;
    for (const key of LEGACY_ITERATION_AI_KEYS) {
        if (Object.hasOwn(target, key)) delete target[key];
    }
    return target;
}

function writeWorkbenchTargetPreset(liveCtx, targetKey, presetValue) {
    const ext = liveCtx?.extensionSettings;
    if (!isPlainObject(ext)) return;
    if (!isPlainObject(ext.workbench)) ext.workbench = {};
    if (!isPlainObject(ext.workbench.ai)) ext.workbench.ai = {};
    if (!isPlainObject(ext.workbench.ai[targetKey])) ext.workbench.ai[targetKey] = {};
    ext.workbench.ai[targetKey].preset = sanitizeFeaturePresetRef(presetValue);
}
const TOP_LEVEL_NUMERIC_RULES = Object.freeze({
    recallInjectPosition: { min: 0 },
    recallInjectDepth: { min: 0 },
    recallInjectRole: { min: 0 },
    lorebookEntryOrderBase: { min: 0 },
    vectorTopK: { min: 1 },
    hybridMaxResults: { min: 1 },
    ragDefaultPerTypeK: { min: 0 },
});
const TOP_LEVEL_FLOAT_RULES = Object.freeze({
    ragScoreThreshold: { min: 0, max: 1 },
});

const ctx = () => globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;

function ensureExtensionObject(liveCtx, key) {
    if (!liveCtx) return null;
    const ext = liveCtx.extensionSettings;
    if (!ext || typeof ext !== 'object') return null;
    if (!isPlainObject(ext[key])) {
        ext[key] = {};
    }
    return ext[key];
}

function normalizeTagFilterPresets(rawPresets) {
    if (!Array.isArray(rawPresets)) return [];
    const seen = new Set();
    const out = [];
    for (let i = 0; i < rawPresets.length; i++) {
        const entry = rawPresets[i];
        if (!isPlainObject(entry)) continue;
        const id = String(entry.id || `preset-${i + 1}`).trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        out.push({
            id,
            name: String(entry.name || id).trim() || id,
            black: String(entry.black || ''),
            white: String(entry.white || ''),
        });
    }
    return out;
}

function readTagFilter(liveCtx) {
    const rawTf = liveCtx?.extensionSettings?.[LENS_MODULE_NAME]?.tagFilter;
    if (!isPlainObject(rawTf)) return null;
    const normalized = readFilterSettings(liveCtx);
    const presets = normalizeTagFilterPresets(normalized.presets);
    const active = presets.some(p => p.id === normalized.active) ? normalized.active : (presets[0]?.id || 'default');
    const activePreset = presets.find(p => p.id === active) || presets[0] || { id: 'default', name: 'Default', black: '', white: '' };
    return {
        enabled: Boolean(normalized.enabled),
        mirrorPrompt: normalized.mirrorPrompt !== false,
        active,
        presets,
        black: activePreset.black,
        white: activePreset.white,
    };
}

function dispatchTagFilterChanged() {
    if (typeof globalThis.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
        globalThis.dispatchEvent(new CustomEvent(FILTER_CHANGED_EVENT));
    }
}

function writeTagFilter(liveCtx, tf) {
    if (!liveCtx || !isPlainObject(tf)) return;
    const lens = ensureExtensionObject(liveCtx, LENS_MODULE_NAME);
    if (!lens) return;
    const existing = readFilterSettings(liveCtx);
    let presets = normalizeTagFilterPresets(tf.presets);
    let active = typeof tf.active === 'string' && tf.active.trim() ? tf.active.trim() : '';

    if (presets.length === 0) {
        presets = normalizeTagFilterPresets(existing.presets);
        if (presets.length === 0) {
            presets = [{ id: 'default', name: String(tf.profileName || 'Default'), black: '', white: '' }];
        }
        active = presets.some(p => p.id === existing.active) ? existing.active : presets[0].id;
        const target = presets.find(p => p.id === active) || presets[0];
        if (typeof tf.black === 'string') target.black = tf.black;
        if (typeof tf.white === 'string') target.white = tf.white;
        if (typeof tf.profileName === 'string' && tf.profileName.trim()) target.name = tf.profileName.trim();
    } else if (!presets.some(p => p.id === active)) {
        active = presets[0].id;
    }

    lens.tagFilter = {
        enabled: typeof tf.enabled === 'boolean' ? tf.enabled : Boolean(existing.enabled),
        active,
        presets,
        mirrorPrompt: typeof tf.mirrorPrompt === 'boolean' ? tf.mirrorPrompt : existing.mirrorPrompt !== false,
    };
    dispatchTagFilterChanged();
}

function validateConfigInt(key, rawValue, path, errors) {
    const def = CONFIG_FIELDS[`settings.${key}`] || TOP_LEVEL_NUMERIC_RULES[key] || null;
    const num = Number(rawValue);
    if (!Number.isFinite(num) || !Number.isInteger(num)) {
        errors.push({ code: 'invalid_number', path, message: i18nFormat('Field "${0}" must be an integer.', key) });
        return undefined;
    }
    if (def && Number.isFinite(def.min) && num < def.min) {
        errors.push({ code: 'out_of_range', path, message: i18nFormat('Field "${0}" must be at least ${1}.', key, def.min) });
        return undefined;
    }
    if (def && Number.isFinite(def.max) && num > def.max) {
        errors.push({ code: 'out_of_range', path, message: i18nFormat('Field "${0}" must be at most ${1}.', key, def.max) });
        return undefined;
    }
    return num;
}

function validateConfigFloat(key, rawValue, path, errors) {
    const def = TOP_LEVEL_FLOAT_RULES[key] || null;
    const num = Number(rawValue);
    if (rawValue === '' || rawValue === null || typeof rawValue === 'boolean' || !Number.isFinite(num)) {
        errors.push({ code: 'invalid_number', path, message: i18nFormat('Field "${0}" must be a number.', key) });
        return undefined;
    }
    if (def && Number.isFinite(def.min) && num < def.min) {
        errors.push({ code: 'out_of_range', path, message: i18nFormat('Field "${0}" must be at least ${1}.', key, def.min) });
        return undefined;
    }
    if (def && Number.isFinite(def.max) && num > def.max) {
        errors.push({ code: 'out_of_range', path, message: i18nFormat('Field "${0}" must be at most ${1}.', key, def.max) });
        return undefined;
    }
    return Math.round(num * 10000) / 10000;
}

function validateNodeTypeSchema(rawSchema, path, errors, stripped) {
    if (!Array.isArray(rawSchema)) {
        errors.push({ code: 'invalid_schema', path, message: i18n('Memory graph schema must be an array.') });
        return null;
    }
    const seenIds = new Set();
    const cleaned = [];
    for (let i = 0; i < rawSchema.length; i++) {
        const entry = rawSchema[i];
        const entryPath = `${path}[${i}]`;
        if (!isPlainObject(entry)) {
            errors.push({ code: 'invalid_schema_entry', path: entryPath, message: i18n('Each memory node type must be an object.') });
            continue;
        }
        const id = String(entry.id || '').trim();
        if (!id || !NODE_TYPE_ID_RE.test(id)) {
            errors.push({ code: 'invalid_schema_id', path: `${entryPath}.id`, message: i18nFormat('Invalid memory node type ID "${0}".', id) });
            continue;
        }
        if (seenIds.has(id)) {
            errors.push({ code: 'duplicate_schema_id', path: `${entryPath}.id`, message: i18nFormat('Duplicate memory node type ID "${0}".', id) });
            continue;
        }
        seenIds.add(id);
        const safeEntry = deepStripSecrets(entry, entryPath, stripped, { stripLocalBindings: true, stripCustomTools: true });
        if (!Array.isArray(safeEntry.tableColumns) && Array.isArray(safeEntry.columns)) {
            safeEntry.tableColumns = safeEntry.columns;
            delete safeEntry.columns;
        }
        if (safeEntry.tableColumns !== undefined && !Array.isArray(safeEntry.tableColumns)) {
            errors.push({ code: 'invalid_schema_columns', path: `${entryPath}.tableColumns`, message: i18nFormat('Node type "${0}" tableColumns must be an array.', id) });
            continue;
        }
        cleaned.push(safeEntry);
    }
    if (errors.length > 0) return null;
    return normalizeNodeTypeSchema(cleaned);
}

function validateMemoryPackPayload(raw, { path = 'payload', errors = [], warnings = [], stripped = [] } = {}) {
    if (!isPlainObject(raw)) {
        errors.push({ code: 'invalid_payload', path, message: i18n('Memory graph payload must be an object.') });
        return null;
    }
    if (hasPrototypePollution(raw)) {
        errors.push({ code: 'prototype_pollution', path, message: i18n('Unsafe property name detected in memory graph payload.') });
        return null;
    }
    if (exceedsMaxDepth(raw)) {
        errors.push({ code: 'max_depth_exceeded', path, message: i18n('Memory graph payload exceeds maximum safe nesting depth.') });
        return null;
    }

    const safe = deepStripSecrets(raw, path, stripped, { stripLocalBindings: true, stripCustomTools: true });
    const out = {};

    for (const key of ['enabled', 'autoExtractionEnabled', 'autoCompressionEnabled', 'recallEnabled', 'extractConcurrent', 'extractIncludeWorldInfo', 'recallIncludeWorldInfo', 'ragUseRerank', 'ragUseQueryRewrite']) {
        if (safe[key] !== undefined) {
            if (typeof safe[key] !== 'boolean') {
                errors.push({ code: 'invalid_boolean', path: `${path}.${key}`, message: i18nFormat('Field "${0}" must be a boolean.', key) });
            } else {
                out[key] = safe[key];
            }
        }
    }

    if (safe.extractMode !== undefined) {
        const mode = String(safe.extractMode || '').trim();
        const allowed = CONFIG_FIELDS['settings.extractMode']?.values || ['oneshot', 'crawl'];
        if (!allowed.includes(mode)) {
            errors.push({ code: 'invalid_enum', path: `${path}.extractMode`, message: i18nFormat('Unsupported extraction mode "${0}".', mode) });
        } else {
            out.extractMode = mode;
        }
    }

    if (safe.recallMethod !== undefined) {
        const rawMethod = String(safe.recallMethod || '').trim().toLowerCase();
        const method = rawMethod === 'hybrid' ? 'rag' : rawMethod;
        if (!RECALL_METHODS.has(method)) {
            errors.push({ code: 'invalid_enum', path: `${path}.recallMethod`, message: i18nFormat('Unsupported recall method "${0}".', rawMethod) });
        } else {
            if (rawMethod === 'hybrid') {
                warnings.push(i18n('Legacy "hybrid" recall method was normalized to "rag".'));
            }
            out.recallMethod = method;
        }
    }

    if (safe.cadence !== undefined) {
        if (!isPlainObject(safe.cadence)) {
            errors.push({ code: 'invalid_cadence', path: `${path}.cadence`, message: i18n('Memory graph cadence must be an object.') });
        } else {
            out.cadence = {};
            for (const key of CADENCE_KEYS) {
                if (safe.cadence[key] !== undefined) {
                    const num = validateConfigInt(key, safe.cadence[key], `${path}.cadence.${key}`, errors);
                    if (num !== undefined) out.cadence[key] = num;
                }
            }
            if (
                Number.isFinite(out.cadence.llmVisibleRecentMessages)
                && out.cadence.llmVisibleRecentMessages > 0
                && Number.isFinite(out.cadence.updateEvery)
                && out.cadence.llmVisibleRecentMessages < out.cadence.updateEvery
            ) {
                warnings.push(i18n('Visible recent turns are fewer than the extraction cadence — recent context may be hidden before extraction runs.'));
            }
        }
    }

    const intKeys = [
        'extractMaxContinuations',
        'extractCrawlMaxRounds',
        'extractCrawlCandidateLimit',
        'extractCrawlMaxReads',
        'recallMaxIterations',
        'recallQueryMessages',
        'persistentInjectionMaxSeqDistance',
        'toolCallRetryMax',
        'rpmLimit',
        ...Object.keys(TOP_LEVEL_NUMERIC_RULES),
    ];
    for (const key of intKeys) {
        if (safe[key] !== undefined) {
            const num = validateConfigInt(key, safe[key], `${path}.${key}`, errors);
            if (num !== undefined) out[key] = num;
        }
    }
    for (const key of Object.keys(TOP_LEVEL_FLOAT_RULES)) {
        if (safe[key] !== undefined) {
            const num = validateConfigFloat(key, safe[key], `${path}.${key}`, errors);
            if (num !== undefined) out[key] = num;
        }
    }

    if (safe.schema !== undefined) {
        const schema = validateNodeTypeSchema(safe.schema, `${path}.schema`, errors, stripped);
        if (schema) out.schema = schema;
    }

    if (safe.tagFilter !== undefined) {
        if (!isPlainObject(safe.tagFilter)) {
            errors.push({ code: 'invalid_tag_filter', path: `${path}.tagFilter`, message: i18n('Tag filter must be an object.') });
        } else {
            const presets = normalizeTagFilterPresets(safe.tagFilter.presets);
            if (presets.length > 0) {
                const active = presets.some(p => p.id === safe.tagFilter.active)
                    ? String(safe.tagFilter.active)
                    : presets[0].id;
                const activePreset = presets.find(p => p.id === active) || presets[0];
                out.tagFilter = {
                    enabled: Boolean(safe.tagFilter.enabled),
                    mirrorPrompt: safe.tagFilter.mirrorPrompt !== false,
                    active,
                    presets,
                    black: activePreset.black,
                    white: activePreset.white,
                };
            } else {
                out.tagFilter = {
                    enabled: Boolean(safe.tagFilter.enabled),
                    mirrorPrompt: safe.tagFilter.mirrorPrompt !== false,
                    active: 'default',
                    presets: [{
                        id: 'default',
                        name: String(safe.tagFilter.profileName || 'Default'),
                        black: String(safe.tagFilter.black || ''),
                        white: String(safe.tagFilter.white || ''),
                    }],
                    black: String(safe.tagFilter.black || ''),
                    white: String(safe.tagFilter.white || ''),
                };
            }
        }
    }

    if (safe.prompts !== undefined) {
        if (!isPlainObject(safe.prompts)) {
            errors.push({ code: 'invalid_prompts', path: `${path}.prompts`, message: i18n('Memory graph prompts must be an object.') });
        } else {
            out.prompts = {};
            for (const key of PROMPT_KEYS) {
                if (safe.prompts[key] === undefined) continue;
                if (typeof safe.prompts[key] !== 'string') {
                    errors.push({ code: 'invalid_prompt', path: `${path}.prompts.${key}`, message: i18nFormat('Prompt "${0}" must be a string.', key) });
                    continue;
                }
                const text = safe.prompts[key];
                const markers = CONFIG_FIELDS[`settings.${key}`]?.markers;
                if (Array.isArray(markers) && text.trim()) {
                    const missing = markers.filter(m => !text.includes(m));
                    if (missing.length > 0) {
                        errors.push({
                            code: 'missing_template_markers',
                            path: `${path}.prompts.${key}`,
                            message: i18nFormat('Prompt "${0}" is missing required markers: ${1}.', key, missing.join(', ')),
                        });
                        continue;
                    }
                }
                out.prompts[key] = text;
            }
        }
    }

    if (safe.presetBindings !== undefined) {
        if (!isPlainObject(safe.presetBindings)) {
            errors.push({ code: 'invalid_preset_bindings', path: `${path}.presetBindings`, message: i18n('Preset bindings must be an object.') });
        } else {
            out.presetBindings = {};
            for (const alias of Object.keys(PRESET_BINDING_MAP)) {
                if (safe.presetBindings[alias] !== undefined) {
                    out.presetBindings[alias] = sanitizeFeaturePresetRef(safe.presetBindings[alias]);
                }
            }
            if (safe.presetBindings.request !== undefined) {
                out.presetBindings.request = sanitizeFeaturePresetRef(safe.presetBindings.request);
            }
        }
    }

    return errors.length === 0 ? out : null;
}

function extractMemoryPackPayload(_store, { stripped = [] } = {}) {
    const liveCtx = ctx();
    const mg = getSettings();
    const out = {
        enabled: Boolean(mg.enabled),
        autoExtractionEnabled: mg.autoExtractionEnabled !== false,
        autoCompressionEnabled: mg.autoCompressionEnabled !== false,
        recallEnabled: mg.recallEnabled !== false,
        extractMode: String(mg.extractMode || defaultSettings.extractMode || 'oneshot'),
        extractConcurrent: Boolean(mg.extractConcurrent),
        extractIncludeWorldInfo: mg.extractIncludeWorldInfo !== false,
        recallMethod: String(mg.recallMethod || 'llm') === 'hybrid' ? 'rag' : String(mg.recallMethod || 'llm'),
        recallIncludeWorldInfo: mg.recallIncludeWorldInfo !== false,
        ragUseRerank: Boolean(mg.ragUseRerank),
        ragUseQueryRewrite: Boolean(mg.ragUseQueryRewrite),
        cadence: {},
        schema: normalizeNodeTypeSchema(deepStripSecrets(mg.nodeTypeSchema || [], 'memory.schema', stripped, { stripLocalBindings: true, stripCustomTools: true })),
        prompts: {},
        presetBindings: {},
    };

    for (const key of CADENCE_KEYS) {
        if (Number.isFinite(Number(mg[key]))) out.cadence[key] = Math.trunc(Number(mg[key]));
    }
    const intKeys = [
        'extractMaxContinuations',
        'extractCrawlMaxRounds',
        'extractCrawlCandidateLimit',
        'extractCrawlMaxReads',
        'recallMaxIterations',
        'recallQueryMessages',
        'persistentInjectionMaxSeqDistance',
        'toolCallRetryMax',
        'rpmLimit',
        ...Object.keys(TOP_LEVEL_NUMERIC_RULES),
    ];
    for (const key of intKeys) {
        if (Number.isFinite(Number(mg[key]))) out[key] = Math.trunc(Number(mg[key]));
    }
    for (const key of Object.keys(TOP_LEVEL_FLOAT_RULES)) {
        const val = Number(mg[key]);
        if (Number.isFinite(val)) out[key] = Math.round(val * 10000) / 10000;
    }
    for (const key of PROMPT_KEYS) {
        if (typeof mg[key] === 'string' && mg[key] !== defaultSettings[key]) {
            out.prompts[key] = mg[key];
        }
    }
    if (Object.keys(out.prompts).length === 0) delete out.prompts;

    for (const [alias, settingKey] of Object.entries(PRESET_BINDING_MAP)) {
        const ref = sanitizeFeaturePresetRef(mg[settingKey]);
        if (ref) out.presetBindings[alias] = ref;
    }
    if (Object.keys(out.presetBindings).length === 0) delete out.presetBindings;

    const tf = readTagFilter(liveCtx);
    if (tf) out.tagFilter = tf;

    return deepStripSecrets(out, 'memory', stripped, { stripLocalBindings: true, stripCustomTools: true });
}

async function applyMemoryPackPayload(_store, payload, { ctx: overrideCtx = null } = {}) {
    if (!isPlainObject(payload)) return;
    const liveCtx = overrideCtx || ctx();
    const mg = getSettings();

    for (const key of ['enabled', 'autoExtractionEnabled', 'autoCompressionEnabled', 'recallEnabled']) {
        if (typeof payload[key] === 'boolean') {
            setMemorySetting(key, payload[key]);
        }
    }
    for (const key of ['extractConcurrent', 'extractIncludeWorldInfo', 'recallIncludeWorldInfo', 'ragUseRerank', 'ragUseQueryRewrite', 'extractMode', 'recallMethod']) {
        if (payload[key] !== undefined) mg[key] = payload[key];
    }
    if (isPlainObject(payload.cadence)) {
        for (const key of CADENCE_KEYS) {
            if (payload.cadence[key] !== undefined) mg[key] = payload.cadence[key];
        }
    }
    const intKeys = [
        'extractMaxContinuations',
        'extractCrawlMaxRounds',
        'extractCrawlCandidateLimit',
        'extractCrawlMaxReads',
        'recallMaxIterations',
        'recallQueryMessages',
        'persistentInjectionMaxSeqDistance',
        'toolCallRetryMax',
        'rpmLimit',
        ...Object.keys(TOP_LEVEL_NUMERIC_RULES),
    ];
    for (const key of intKeys) {
        if (payload[key] !== undefined) mg[key] = payload[key];
    }
    for (const key of Object.keys(TOP_LEVEL_FLOAT_RULES)) {
        if (payload[key] !== undefined) mg[key] = payload[key];
    }
    if (Array.isArray(payload.schema)) {
        mg.nodeTypeSchema = normalizeNodeTypeSchema(JSON.parse(JSON.stringify(payload.schema)));
    }
    if (isPlainObject(payload.prompts)) {
        for (const key of PROMPT_KEYS) {
            if (typeof payload.prompts[key] === 'string') mg[key] = payload.prompts[key];
        }
    }
    if (isPlainObject(payload.presetBindings)) {
        for (const [alias, settingKey] of Object.entries(PRESET_BINDING_MAP)) {
            if (payload.presetBindings[alias] !== undefined) {
                mg[settingKey] = sanitizeFeaturePresetRef(payload.presetBindings[alias]);
            }
        }
        if (payload.presetBindings.request !== undefined) {
            const iterRef = sanitizeFeaturePresetRef(payload.presetBindings.request);
            if (iterRef) {
                writeWorkbenchTargetPreset(liveCtx, 'memory', iterRef);
                writeWorkbenchTargetPreset(liveCtx, 'memory_graph', iterRef);
            }
        }
    }
    if (isPlainObject(payload.tagFilter)) {
        writeTagFilter(liveCtx, payload.tagFilter);
    }

    invalidateLatestRecallSnapshot();
    syncMemoryAfterExternalImport(liveCtx);
    notifyMemorySettingsChanged();
}

function collectMemoryPackPresetRefs(payload) {
    const collector = createPresetRefCollector();
    if (isPlainObject(payload?.presetBindings)) {
        for (const alias of Object.keys(PRESET_BINDING_MAP)) {
            collector.add(payload.presetBindings[alias]);
        }
        collector.add(payload.presetBindings.request);
    }
    return collector.list();
}

function remapMemoryPackPresetRefs(payload, remap) {
    if (!isPlainObject(payload)) return payload;
    const next = JSON.parse(JSON.stringify(payload));
    if (isPlainObject(next.presetBindings)) {
        for (const alias of Object.keys(PRESET_BINDING_MAP)) {
            if (next.presetBindings[alias] !== undefined) {
                next.presetBindings[alias] = remapPresetRef(next.presetBindings[alias], remap);
            }
        }
        if (next.presetBindings.request !== undefined) {
            next.presetBindings.request = remapPresetRef(next.presetBindings.request, remap);
        }
    }
    return next;
}

function describeMemoryPackPayload(payload) {
    if (!isPlainObject(payload)) return i18n('Memory Graph');
    const parts = [];
    if (payload.enabled === false) parts.push(i18n('Off'));
    if (isPlainObject(payload.cadence) && Number.isFinite(payload.cadence.updateEvery)) {
        parts.push(i18nFormat('Every ${0} turns', payload.cadence.updateEvery));
    }
    if (payload.recallMethod) {
        parts.push(payload.recallMethod === 'rag' ? i18n('Vector recall') : i18n('LLM recall'));
    }
    if (Array.isArray(payload.schema)) {
        parts.push(i18nFormat('${0} memory types', payload.schema.length));
    }
    return parts.join(' · ') || i18n('Memory Graph');
}

function exportMemoryBackup(_store, { stripped = [] } = {}) {
    const liveCtx = ctx();
    const mg = getSettings();
    const lens = liveCtx?.extensionSettings?.[LENS_MODULE_NAME];
    const out = {
        [MODULE_NAME]: deepStripSecrets(mg, MODULE_NAME, stripped, { stripLocalBindings: true, stripCustomTools: true }),
    };
    if (isPlainObject(lens)) {
        out[LENS_MODULE_NAME] = deepStripSecrets(lens, LENS_MODULE_NAME, stripped, { stripLocalBindings: true, stripCustomTools: true });
    }
    return out;
}

function normalizeMemoryBackup(raw, { errors = [], stripped = [] } = {}) {
    if (!isPlainObject(raw)) {
        errors.push({ code: 'invalid_backup', path: MODULE_NAME, message: i18n('Invalid memory graph backup section.') });
        return null;
    }
    if (hasPrototypePollution(raw) || exceedsMaxDepth(raw)) {
        errors.push({ code: 'unsafe_backup', path: MODULE_NAME, message: i18n('Unsafe memory graph backup data.') });
        return null;
    }
    const mgRaw = isPlainObject(raw[MODULE_NAME]) ? raw[MODULE_NAME] : raw;
    const cleanMg = stripLegacyIterationAiKeys(
        deepStripSecrets(mgRaw, MODULE_NAME, stripped, { stripLocalBindings: true, stripCustomTools: true }),
    );
    if (Array.isArray(cleanMg.nodeTypeSchema)) {
        cleanMg.nodeTypeSchema = normalizeNodeTypeSchema(cleanMg.nodeTypeSchema);
    }
    const out = { [MODULE_NAME]: cleanMg };
    if (isPlainObject(raw[LENS_MODULE_NAME])) {
        out[LENS_MODULE_NAME] = deepStripSecrets(raw[LENS_MODULE_NAME], LENS_MODULE_NAME, stripped, { stripLocalBindings: true, stripCustomTools: true });
    }
    return out;
}

async function importMemoryBackup(_store, normalized, { ctx: overrideCtx = null } = {}) {
    if (!isPlainObject(normalized)) return;
    const liveCtx = overrideCtx || ctx();
    const mg = getSettings();
    const incomingMg = isPlainObject(normalized[MODULE_NAME]) ? normalized[MODULE_NAME] : null;
    if (incomingMg) {
        const sanitizedMg = stripLegacyIterationAiKeys({ ...incomingMg });
        restoreObjectInPlace(mg, sanitizedMg, { preserveSecrets: true, preserveLocalBindings: true });
        stripLegacyIterationAiKeys(mg);
        if (Array.isArray(mg.nodeTypeSchema)) {
            mg.nodeTypeSchema = normalizeNodeTypeSchema(mg.nodeTypeSchema);
        }
    }
    if (isPlainObject(normalized[LENS_MODULE_NAME])) {
        const lens = ensureExtensionObject(liveCtx, LENS_MODULE_NAME);
        if (lens) {
            restoreObjectInPlace(lens, normalized[LENS_MODULE_NAME], { preserveSecrets: true, preserveLocalBindings: true });
            dispatchTagFilterChanged();
        }
    }
    invalidateLatestRecallSnapshot();
    syncMemoryAfterExternalImport(liveCtx);
    notifyMemorySettingsChanged();
}

function collectMemoryBackupPresetRefs(section) {
    const collector = createPresetRefCollector();
    const mg = isPlainObject(section?.[MODULE_NAME]) ? section[MODULE_NAME] : section;
    if (isPlainObject(mg)) {
        for (const key of Object.values(PRESET_BINDING_MAP)) {
            collector.add(mg[key]);
        }
    }
    return collector.list();
}

function remapMemoryBackupPresetRefs(section, remap) {
    if (!isPlainObject(section)) return section;
    const next = JSON.parse(JSON.stringify(section));
    const mg = isPlainObject(next[MODULE_NAME]) ? next[MODULE_NAME] : next;
    if (isPlainObject(mg)) {
        for (const key of Object.values(PRESET_BINDING_MAP)) {
            if (mg[key] !== undefined) mg[key] = remapPresetRef(mg[key], remap);
        }
    }
    return next;
}

function summarizeMemoryBackup(section) {
    const mg = isPlainObject(section?.[MODULE_NAME]) ? section[MODULE_NAME] : section;
    if (!isPlainObject(mg)) return i18n('Memory Graph');
    if (!mg.enabled) return `${i18n('Memory Graph')}: ${i18n('Off')}`;
    const typeCount = Array.isArray(mg.nodeTypeSchema) ? mg.nodeTypeSchema.length : 0;
    return typeCount > 0
        ? `${i18n('Memory Graph')} (${i18nFormat('${0} memory types', typeCount)})`
        : i18n('Memory Graph');
}

export const MEMORY_BACKUP_HOOK = Object.freeze({
    sections: Object.freeze([MODULE_NAME, LENS_MODULE_NAME]),
    export: exportMemoryBackup,
    normalize: normalizeMemoryBackup,
    import: importMemoryBackup,
    presetRefs: collectMemoryBackupPresetRefs,
    remapPresetRefs: remapMemoryBackupPresetRefs,
    summary: summarizeMemoryBackup,
});

export const MEMORY_PRESET_PACK_HOOK = Object.freeze({
    kind: 'memory',
    label: () => i18n('Memory Graph'),
    validate: validateMemoryPackPayload,
    extract: extractMemoryPackPayload,
    apply: applyMemoryPackPayload,
    describe: describeMemoryPackPayload,
    presetRefs: collectMemoryPackPresetRefs,
    remapPresetRefs: remapMemoryPackPresetRefs,
    readFeature: () => Boolean(getSettings().enabled),
    writeFeature: (_store, enabled) => {
        setMemorySetting('enabled', Boolean(enabled));
        notifyMemorySettingsChanged();
    },
});
