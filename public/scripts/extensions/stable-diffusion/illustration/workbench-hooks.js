// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Workbench `hooks.backup` and `hooks.presetPack` implementations for
// AI Illustration / Stable Diffusion. Covers modern `sd.illustration` presets,
// `ILLUSTRATION_NUMBER_RULES`, and safe legacy prompt/trigger fields while
// strictly stripping all backend URLs, auth credentials, and `apiPresetName`
// bindings.

import { translate } from '../../../i18n.js';
import {
    deepStripSecrets,
    exceedsMaxDepth,
    hasPrototypePollution,
    isPlainObject,
    restoreObjectInPlace,
} from '../../../lens-shared/model/settings-backup.js';
import { slugifyId, stableFingerprint } from '../../../lens-shared/model/pack-utils.js';
import {
    createPresetRefCollector,
    remapPresetRef,
    sanitizeFeaturePresetRef,
} from '../../../lens-shared/model/preset-refs.js';
import { ILLUSTRATION_NUMBER_RULES, normalizeIllustrationSettings } from './settings.js';

const ILLUSTRATION_SECTION = 'sd_illustration';
const SD_SECTION = 'sd';

const SAFE_SD_BACKUP_KEYS = Object.freeze([
    'prompt_prefix',
    'negative_prompt',
    'style',
    'interactive_mode',
    'function_tool',
    'wand_visible',
    'command_visible',
]);

const PACK_TO_SD_KEYS = Object.freeze([
    ['promptPrefix', 'prompt_prefix', 'string'],
    ['negativePrompt', 'negative_prompt', 'string'],
    ['style', 'style', 'string'],
    ['interactiveMode', 'interactive_mode', 'boolean'],
    ['functionTool', 'function_tool', 'boolean'],
    ['wandVisible', 'wand_visible', 'boolean'],
    ['commandVisible', 'command_visible', 'boolean'],
]);

function formatText(template, ...values) {
    return String(template ?? '').replace(/\$\{(\d+)\}/g, (_, idx) => String(values[Number(idx)] ?? ''));
}

function portablePresetShape(raw) {
    return {
        id: String(raw?.id || '').trim(),
        name: String(raw?.name || '').trim(),
        illustrationPrompt: String(raw?.illustrationPrompt ?? ''),
        studioPrompt: String(raw?.studioPrompt ?? ''),
        explorationPrompt: String(raw?.explorationPrompt ?? ''),
        llm: {
            llmPresetName: sanitizeFeaturePresetRef(raw?.llm?.llmPresetName),
        },
        explorationLlm: {
            llmPresetName: sanitizeFeaturePresetRef(raw?.explorationLlm?.llmPresetName),
        },
        visualInspection: Boolean(raw?.visualInspection),
    };
}

function portablePresetContentFingerprint(preset) {
    return stableFingerprint({
        name: String(preset?.name || '').trim(),
        illustrationPrompt: String(preset?.illustrationPrompt ?? ''),
        studioPrompt: String(preset?.studioPrompt ?? ''),
        explorationPrompt: String(preset?.explorationPrompt ?? ''),
        llmPresetName: sanitizeFeaturePresetRef(preset?.llm?.llmPresetName),
        explorationLlmPresetName: sanitizeFeaturePresetRef(preset?.explorationLlm?.llmPresetName),
        visualInspection: Boolean(preset?.visualInspection),
    });
}

function allocateSafePresetId(existingIds, preferredId, name) {
    const base = slugifyId(preferredId || name || 'preset', 'preset');
    let candidate = `${base}-pack`;
    let idx = 2;
    while (existingIds.has(candidate)) {
        candidate = `${base}-pack-${idx}`;
        idx += 1;
    }
    return candidate;
}

export function createIllustrationWorkbenchHooks({
    context,
    settings,
    onEnabledChange,
    onFunctionToolChanged,
    onChanged,
}) {
    function sdRoot(overrideCtx = null) {
        const liveCtx = overrideCtx || context;
        const ext = liveCtx?.extensionSettings;
        if (!ext || typeof ext !== 'object') return {};
        if (!isPlainObject(ext.sd)) ext.sd = {};
        return ext.sd;
    }

    function validatePackPayload(raw, { path = 'payload', errors = [], stripped = [] } = {}) {
        if (!isPlainObject(raw)) {
            errors.push({ code: 'invalid_payload', path, message: translate('Image generation payload must be an object.', 'sd_pack_invalid_payload') });
            return null;
        }
        if (hasPrototypePollution(raw)) {
            errors.push({ code: 'prototype_pollution', path, message: translate('Unsafe property name detected in image generation payload.', 'sd_pack_prototype_pollution') });
            return null;
        }
        if (exceedsMaxDepth(raw)) {
            errors.push({ code: 'max_depth_exceeded', path, message: translate('Image generation payload exceeds maximum safe nesting depth.', 'sd_pack_max_depth') });
            return null;
        }

        const safe = deepStripSecrets(raw, path, stripped, { stripLocalBindings: true, stripCustomTools: true });
        const out = {};

        for (const key of ['enabled', 'autoGenerate']) {
            if (safe[key] !== undefined) {
                if (typeof safe[key] !== 'boolean') {
                    errors.push({ code: 'invalid_boolean', path: `${path}.${key}`, message: formatText(translate('Field "${0}" must be a boolean.', 'sd_pack_invalid_boolean'), key) });
                } else {
                    out[key] = safe[key];
                }
            }
        }

        for (const [packKey, _sdKey, kind] of PACK_TO_SD_KEYS) {
            if (safe[packKey] === undefined) continue;
            if (typeof safe[packKey] !== kind) {
                const msgKey = kind === 'boolean' ? 'sd_pack_invalid_boolean' : 'sd_pack_invalid_string';
                const fallback = kind === 'boolean' ? 'Field "${0}" must be a boolean.' : 'Field "${0}" must be a string.';
                errors.push({ code: `invalid_${kind}`, path: `${path}.${packKey}`, message: formatText(translate(fallback, msgKey), packKey) });
            } else {
                out[packKey] = safe[packKey];
            }
        }

        for (const [key, rule] of Object.entries(ILLUSTRATION_NUMBER_RULES)) {
            if (safe[key] === undefined) continue;
            const num = Number(safe[key]);
            if (!Number.isFinite(num) || (rule.integer && !Number.isInteger(num)) || num < rule.min || num > rule.max) {
                errors.push({
                    code: 'out_of_range',
                    path: `${path}.${key}`,
                    message: formatText(translate('Field "${0}" must be between ${1} and ${2}.', 'sd_pack_out_of_range'), key, rule.min, rule.max),
                });
            } else {
                out[key] = num;
            }
        }

        if (safe.currentPresetId !== undefined) {
            if (typeof safe.currentPresetId !== 'string') {
                errors.push({ code: 'invalid_string', path: `${path}.currentPresetId`, message: formatText(translate('Field "${0}" must be a string.', 'sd_pack_invalid_string'), 'currentPresetId') });
            } else {
                out.currentPresetId = safe.currentPresetId.trim();
            }
        }

        if (safe.presets !== undefined) {
            if (!Array.isArray(safe.presets)) {
                errors.push({ code: 'invalid_presets', path: `${path}.presets`, message: translate('Illustration presets must be an array.', 'sd_pack_invalid_presets') });
            } else {
                const seen = new Set();
                const cleanedPresets = [];
                for (let i = 0; i < safe.presets.length; i++) {
                    const entry = safe.presets[i];
                    const entryPath = `${path}.presets[${i}]`;
                    if (!isPlainObject(entry)) {
                        errors.push({ code: 'invalid_preset_entry', path: entryPath, message: translate('Each illustration preset must be an object.', 'sd_pack_invalid_preset_entry') });
                        continue;
                    }
                    const cleaned = portablePresetShape(
                        deepStripSecrets(entry, entryPath, stripped, { stripLocalBindings: true, stripCustomTools: true }),
                    );
                    if (!cleaned.id) {
                        cleaned.id = slugifyId(cleaned.name || `preset-${i + 1}`, `preset-${i + 1}`);
                    }
                    if (seen.has(cleaned.id)) {
                        errors.push({ code: 'duplicate_preset_id', path: `${entryPath}.id`, message: formatText(translate('Duplicate illustration preset ID "${0}".', 'sd_pack_duplicate_preset_id'), cleaned.id) });
                        continue;
                    }
                    seen.add(cleaned.id);
                    cleanedPresets.push(cleaned);
                }
                out.presets = cleanedPresets;
            }
        }

        return errors.length === 0 ? out : null;
    }

    function extractPackPayload(_store, { stripped = [] } = {}) {
        const sd = sdRoot();
        const out = {
            enabled: Boolean(settings.enabled),
            autoGenerate: Boolean(settings.autoGenerate),
            currentPresetId: String(settings.currentPresetId || ''),
            presets: (Array.isArray(settings.presets) ? settings.presets : []).map((preset, i) => portablePresetShape(
                deepStripSecrets(preset, `image.presets[${i}]`, stripped, { stripLocalBindings: true, stripCustomTools: true }),
            )),
        };

        for (const key of Object.keys(ILLUSTRATION_NUMBER_RULES)) {
            if (Number.isFinite(Number(settings[key]))) {
                out[key] = Math.trunc(Number(settings[key]));
            }
        }

        for (const [packKey, sdKey, kind] of PACK_TO_SD_KEYS) {
            if (typeof sd[sdKey] === kind) {
                out[packKey] = sd[sdKey];
            }
        }

        return deepStripSecrets(out, 'image', stripped, { stripLocalBindings: true, stripCustomTools: true });
    }

    async function applyPackPayload(_store, payload, { ctx: overrideCtx = null } = {}) {
        if (!isPlainObject(payload)) return;
        const sd = sdRoot(overrideCtx);
        const prevEnabled = Boolean(settings.enabled);
        const prevFunctionTool = Boolean(sd.function_tool);

        if (typeof payload.enabled === 'boolean') settings.enabled = payload.enabled;
        if (typeof payload.autoGenerate === 'boolean') settings.autoGenerate = payload.autoGenerate;

        for (const key of Object.keys(ILLUSTRATION_NUMBER_RULES)) {
            if (payload[key] !== undefined) settings[key] = payload[key];
        }

        for (const [packKey, sdKey, kind] of PACK_TO_SD_KEYS) {
            if (typeof payload[packKey] === kind) {
                sd[sdKey] = payload[packKey];
            }
        }

        if (Array.isArray(payload.presets) && payload.presets.length > 0) {
            if (!Array.isArray(settings.presets)) settings.presets = [];
            const existingById = new Map(settings.presets.map(p => [String(p.id), p]));
            const existingIds = new Set(existingById.keys());
            const idMap = new Map();
            const now = Date.now();

            for (const rawPreset of payload.presets) {
                const incoming = portablePresetShape(rawPreset);
                const desiredId = incoming.id || slugifyId(incoming.name || 'preset', 'preset');
                const existing = existingById.get(desiredId);
                if (existing) {
                    if (portablePresetContentFingerprint(existing) === portablePresetContentFingerprint(incoming)) {
                        idMap.set(desiredId, existing.id);
                        continue;
                    }
                    const safeId = allocateSafePresetId(existingIds, desiredId, incoming.name);
                    existingIds.add(safeId);
                    idMap.set(desiredId, safeId);
                    settings.presets.push({
                        id: safeId,
                        name: incoming.name || safeId,
                        createdAt: now,
                        updatedAt: now,
                        illustrationPrompt: incoming.illustrationPrompt,
                        studioPrompt: incoming.studioPrompt,
                        explorationPrompt: incoming.explorationPrompt,
                        llm: { apiPresetName: '', llmPresetName: incoming.llm.llmPresetName },
                        explorationLlm: { apiPresetName: '', llmPresetName: incoming.explorationLlm.llmPresetName },
                        visualInspection: incoming.visualInspection,
                        promptDefaultsInitialized: true,
                    });
                } else {
                    existingIds.add(desiredId);
                    idMap.set(desiredId, desiredId);
                    settings.presets.push({
                        id: desiredId,
                        name: incoming.name || desiredId,
                        createdAt: now,
                        updatedAt: now,
                        illustrationPrompt: incoming.illustrationPrompt,
                        studioPrompt: incoming.studioPrompt,
                        explorationPrompt: incoming.explorationPrompt,
                        llm: { apiPresetName: '', llmPresetName: incoming.llm.llmPresetName },
                        explorationLlm: { apiPresetName: '', llmPresetName: incoming.explorationLlm.llmPresetName },
                        visualInspection: incoming.visualInspection,
                        promptDefaultsInitialized: true,
                    });
                }
            }

            settings.initialized = true;
            if (payload.currentPresetId && idMap.has(payload.currentPresetId)) {
                settings.currentPresetId = idMap.get(payload.currentPresetId);
            } else if (!settings.currentPresetId && settings.presets[0]) {
                settings.currentPresetId = settings.presets[0].id;
            }
        } else if (typeof payload.currentPresetId === 'string' && payload.currentPresetId) {
            if (Array.isArray(settings.presets) && settings.presets.some(p => p.id === payload.currentPresetId)) {
                settings.currentPresetId = payload.currentPresetId;
            }
        }

        if (Boolean(settings.enabled) !== prevEnabled) {
            await onEnabledChange?.(Boolean(settings.enabled));
        }
        if (Boolean(sd.function_tool) !== prevFunctionTool) {
            await onFunctionToolChanged?.(Boolean(sd.function_tool));
        }
        onChanged?.();
    }

    function collectPresetRefsFromList(presets) {
        const collector = createPresetRefCollector();
        if (Array.isArray(presets)) {
            for (const preset of presets) {
                collector.add(preset?.llm?.llmPresetName);
                collector.add(preset?.explorationLlm?.llmPresetName);
            }
        }
        return collector.list();
    }

    function remapPresetsList(presets, remap) {
        if (!Array.isArray(presets)) return presets;
        return presets.map((preset) => {
            if (!isPlainObject(preset)) return preset;
            const clone = JSON.parse(JSON.stringify(preset));
            if (isPlainObject(clone.llm) && clone.llm.llmPresetName !== undefined) {
                clone.llm.llmPresetName = remapPresetRef(clone.llm.llmPresetName, remap);
            }
            if (isPlainObject(clone.explorationLlm) && clone.explorationLlm.llmPresetName !== undefined) {
                clone.explorationLlm.llmPresetName = remapPresetRef(clone.explorationLlm.llmPresetName, remap);
            }
            return clone;
        });
    }

    function collectPackPresetRefs(payload) {
        return collectPresetRefsFromList(payload?.presets);
    }

    function remapPackPresetRefs(payload, remap) {
        if (!isPlainObject(payload)) return payload;
        const next = JSON.parse(JSON.stringify(payload));
        if (Array.isArray(next.presets)) {
            next.presets = remapPresetsList(next.presets, remap);
        }
        return next;
    }

    function describePackPayload(payload) {
        const base = translate('Image Generation', 'sd_pack_label');
        if (!isPlainObject(payload)) return base;
        const parts = [];
        if (payload.enabled === false) parts.push(translate('Off'));
        else if (payload.autoGenerate) parts.push(translate('Auto-illustrate', 'sd_quick_tier_auto_illustrate'));
        else parts.push(translate('Manual studio', 'sd_quick_tier_manual_studio'));
        if (Array.isArray(payload.presets) && payload.presets.length > 0) {
            parts.push(formatText(translate('${0} style presets', 'sd_pack_preset_count'), payload.presets.length));
        }
        return parts.join(' · ') || base;
    }

    function exportBackup(_store, { stripped = [] } = {}) {
        const sd = sdRoot();
        const safeSd = {};
        for (const key of SAFE_SD_BACKUP_KEYS) {
            if (sd[key] !== undefined) safeSd[key] = sd[key];
        }
        const safeIll = {
            enabled: Boolean(settings.enabled),
            autoGenerate: Boolean(settings.autoGenerate),
            initialized: Boolean(settings.initialized),
            currentPresetId: String(settings.currentPresetId || ''),
            presets: (Array.isArray(settings.presets) ? settings.presets : []).map((preset, i) => deepStripSecrets(
                preset,
                `${ILLUSTRATION_SECTION}.presets[${i}]`,
                stripped,
                { stripLocalBindings: true, stripCustomTools: true },
            )),
        };
        for (const key of Object.keys(ILLUSTRATION_NUMBER_RULES)) {
            if (Number.isFinite(Number(settings[key]))) {
                safeIll[key] = Math.trunc(Number(settings[key]));
            }
        }
        return {
            [ILLUSTRATION_SECTION]: deepStripSecrets(safeIll, ILLUSTRATION_SECTION, stripped, { stripLocalBindings: true, stripCustomTools: true }),
            [SD_SECTION]: deepStripSecrets(safeSd, SD_SECTION, stripped, { stripLocalBindings: true, stripCustomTools: true }),
        };
    }

    function normalizeBackup(raw, { errors = [], stripped = [] } = {}) {
        if (!isPlainObject(raw)) {
            errors.push({ code: 'invalid_backup', path: ILLUSTRATION_SECTION, message: translate('Invalid image generation backup section.', 'sd_pack_invalid_backup') });
            return null;
        }
        if (hasPrototypePollution(raw) || exceedsMaxDepth(raw)) {
            errors.push({ code: 'unsafe_backup', path: ILLUSTRATION_SECTION, message: translate('Unsafe image generation backup data.', 'sd_pack_unsafe_backup') });
            return null;
        }
        const out = {};
        if (isPlainObject(raw[ILLUSTRATION_SECTION])) {
            const cleaned = deepStripSecrets(raw[ILLUSTRATION_SECTION], ILLUSTRATION_SECTION, stripped, { stripLocalBindings: true, stripCustomTools: true });
            out[ILLUSTRATION_SECTION] = normalizeIllustrationSettings({
                ...cleaned,
                initialized: cleaned.initialized !== false,
            });
        }
        if (isPlainObject(raw[SD_SECTION])) {
            const rawSd = deepStripSecrets(raw[SD_SECTION], SD_SECTION, stripped, { stripLocalBindings: true, stripCustomTools: true });
            const filteredSd = {};
            for (const key of SAFE_SD_BACKUP_KEYS) {
                if (rawSd[key] !== undefined) filteredSd[key] = rawSd[key];
            }
            out[SD_SECTION] = filteredSd;
        }
        return out;
    }

    async function importBackup(_store, normalized, { ctx: overrideCtx = null } = {}) {
        if (!isPlainObject(normalized)) return;
        const sd = sdRoot(overrideCtx);
        const prevEnabled = Boolean(settings.enabled);
        const prevFunctionTool = Boolean(sd.function_tool);

        if (isPlainObject(normalized[ILLUSTRATION_SECTION])) {
            const preservedApiByPresetId = new Map();
            if (Array.isArray(settings.presets)) {
                for (const preset of settings.presets) {
                    if (!preset?.id) continue;
                    preservedApiByPresetId.set(String(preset.id), {
                        llm: String(preset.llm?.apiPresetName || ''),
                        explorationLlm: String(preset.explorationLlm?.apiPresetName || ''),
                    });
                }
            }

            const incomingIll = JSON.parse(JSON.stringify(normalized[ILLUSTRATION_SECTION]));
            if (Array.isArray(incomingIll.presets)) {
                for (const preset of incomingIll.presets) {
                    const saved = preservedApiByPresetId.get(String(preset?.id || ''));
                    if (!saved) continue;
                    preset.llm ||= { apiPresetName: '', llmPresetName: '' };
                    preset.explorationLlm ||= { apiPresetName: '', llmPresetName: '' };
                    if (!preset.llm.apiPresetName && saved.llm) preset.llm.apiPresetName = saved.llm;
                    if (!preset.explorationLlm.apiPresetName && saved.explorationLlm) preset.explorationLlm.apiPresetName = saved.explorationLlm;
                }
            }
            restoreObjectInPlace(settings, incomingIll, { preserveSecrets: true, preserveLocalBindings: true });
        }

        if (isPlainObject(normalized[SD_SECTION])) {
            for (const key of SAFE_SD_BACKUP_KEYS) {
                if (normalized[SD_SECTION][key] !== undefined) {
                    sd[key] = normalized[SD_SECTION][key];
                }
            }
        }

        if (Boolean(settings.enabled) !== prevEnabled) {
            await onEnabledChange?.(Boolean(settings.enabled));
        }
        if (Boolean(sd.function_tool) !== prevFunctionTool) {
            await onFunctionToolChanged?.(Boolean(sd.function_tool));
        }
        onChanged?.();
    }

    function collectBackupPresetRefs(section) {
        return collectPresetRefsFromList(section?.[ILLUSTRATION_SECTION]?.presets);
    }

    function remapBackupPresetRefs(section, remap) {
        if (!isPlainObject(section)) return section;
        const next = JSON.parse(JSON.stringify(section));
        if (isPlainObject(next[ILLUSTRATION_SECTION]) && Array.isArray(next[ILLUSTRATION_SECTION].presets)) {
            next[ILLUSTRATION_SECTION].presets = remapPresetsList(next[ILLUSTRATION_SECTION].presets, remap);
        }
        return next;
    }

    function summarizeBackup(section) {
        const label = translate('Image Generation', 'sd_pack_label');
        const ill = section?.[ILLUSTRATION_SECTION];
        if (!isPlainObject(ill)) return label;
        if (!ill.enabled) return `${label}: ${translate('Off')}`;
        return ill.autoGenerate
            ? `${label} (${translate('Auto-illustrate', 'sd_quick_tier_auto_illustrate')})`
            : `${label} (${translate('Manual studio', 'sd_quick_tier_manual_studio')})`;
    }

    return Object.freeze({
        backup: Object.freeze({
            sections: Object.freeze([ILLUSTRATION_SECTION, SD_SECTION]),
            export: exportBackup,
            normalize: normalizeBackup,
            import: importBackup,
            presetRefs: collectBackupPresetRefs,
            remapPresetRefs: remapBackupPresetRefs,
            summary: summarizeBackup,
        }),
        presetPack: Object.freeze({
            kind: 'image',
            label: () => translate('Image Generation', 'sd_pack_label'),
            validate: validatePackPayload,
            extract: extractPackPayload,
            apply: applyPackPayload,
            describe: describePackPayload,
            presetRefs: collectPackPresetRefs,
            remapPresetRefs: remapPackPresetRefs,
            readFeature: () => Boolean(settings.enabled),
            writeFeature: async (_store, enabled) => {
                const next = Boolean(enabled);
                if (Boolean(settings.enabled) === next) return;
                settings.enabled = next;
                await onEnabledChange?.(next);
                onChanged?.();
            },
        }),
    });
}
