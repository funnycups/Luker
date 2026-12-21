// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Server-backed Config Snapshot Backups & transactional in-place restore
// (`workbench_config_backups`). Persists snapshots as an ID-keyed map through
// Luker's native `/api/state/*` global state API (`getGlobalState` /
// `updateGlobalState`), keeping `settings.json` and `localStorage` untouched.

import {
    PROTOTYPE_POLLUTION_KEYS,
    deepStripSecrets,
    exceedsMaxDepth,
    hasPrototypePollution,
    isPlainObject,
} from '../../../lens-shared/model/settings-backup.js';
import { stableFingerprint, stripExecutableCustomTools } from '../../../lens-shared/model/pack-utils.js';
import {
    createPresetRefCollector,
    remapPresetRef,
    sanitizeFeaturePresetRef,
} from '../../../lens-shared/model/preset-refs.js';
import { saveSettingsChecked } from '../../../lens-shared/model/patch.js';
import { setFunctionCalling as setCoreFunctionCalling } from './modules.js';
import { i18n, i18nFormat } from '../i18n.js';
import { defaultRegistry } from '../registry.js';
import { readSimpleControls, setAuxiliaryApiConfig } from '../source-luker.js';
import {
    collectFeaturePresetsForExport,
    installBundledFeaturePresets,
    rollbackInstalledFeaturePresets,
    validateFeaturePresetsMap,
} from '../presets/feature-preset-bundle.js';

export const BACKUP_FILE_FORMAT = 'luker-workbench-backup';
export const BACKUP_SCHEMA_VERSION = 1;
export const BACKUP_STATE_NAMESPACE = 'workbench_config_backups';

const VALID_TRIGGERS = new Set([
    'manual',
    'auto-bundle',
    'auto-pack',
    'auto-ask',
    'auto-pre-restore',
    'imported',
]);

let idSequence = 0;

function makeBackupId(prefix = 'bk') {
    idSequence += 1;
    const rand = Math.random().toString(36).slice(2, 6);
    return `${prefix}-${Date.now().toString(36)}-${idSequence.toString(36)}-${rand}`;
}

function getBackupDefs(registry = defaultRegistry) {
    const reg = registry || defaultRegistry;
    return typeof reg?.getSettingsDefs === 'function'
        ? reg.getSettingsDefs({ withHook: 'backup' })
        : [];
}

function getBackupDefById(id, registry = defaultRegistry) {
    return getBackupDefs(registry).find(def => def.id === id) || null;
}

function sortDefsForRestore(defs) {
    // Restore Memory Graph before Orchestrator so director-mode handoff sync runs cleanly.
    const weight = (def) => {
        if (def.id === 'memory-graph') return 10;
        if (def.id === 'orchestrator') return 20;
        return 30;
    };
    return [...defs].sort((a, b) => weight(a) - weight(b));
}

function readWorkbenchDefaultPreset(ctx) {
    return String(ctx?.extensionSettings?.workbench?.ai?.default?.preset || '');
}

function sanitizeWorkbenchSkills(raw) {
    if (!isPlainObject(raw)) return null;
    const cleanList = (arr) => {
        if (!Array.isArray(arr)) return null;
        const seen = new Set();
        const out = [];
        for (const item of arr) {
            if (typeof item !== 'string') continue;
            const name = item.trim();
            if (!name || seen.has(name)) continue;
            seen.add(name);
            out.push(name);
        }
        return out;
    };
    const visible = cleanList(raw.visible);
    const deny = cleanList(raw.deny);
    if (visible === null && deny === null) return null;
    return {
        visible: visible ?? ['*'],
        deny: deny ?? [],
    };
}

const ACTIVE_AI_TARGET_KEYS = new Set(['ask', 'card-app-studio']);

function readWorkbenchTargetPresets(ctx) {
    const ai = ctx?.extensionSettings?.workbench?.ai;
    if (!isPlainObject(ai)) return {};
    const out = {};
    for (const key of Object.keys(ai).sort()) {
        if (!ACTIVE_AI_TARGET_KEYS.has(key) || PROTOTYPE_POLLUTION_KEYS.has(key)) continue;
        const entry = ai[key];
        if (!isPlainObject(entry)) continue;
        const preset = sanitizeFeaturePresetRef(entry.preset);
        if (preset) out[key] = preset;
    }
    return out;
}

function sanitizeAiTargetPresets(raw) {
    if (!isPlainObject(raw)) return null;
    const out = {};
    for (const rawKey of Object.keys(raw).sort()) {
        const key = String(rawKey || '').trim();
        if (!ACTIVE_AI_TARGET_KEYS.has(key) || PROTOTYPE_POLLUTION_KEYS.has(key)) continue;
        if (typeof raw[rawKey] !== 'string') continue;
        const clean = sanitizeFeaturePresetRef(raw[rawKey]);
        if (clean) out[key] = clean;
    }
    if (!out['card-app-studio'] && typeof raw.card === 'string') {
        const legacyCard = sanitizeFeaturePresetRef(raw.card);
        if (legacyCard) out['card-app-studio'] = legacyCard;
    }
    return out;
}

function firstCleanLegacyPresetRef(section, keys) {
    if (!isPlainObject(section)) return '';
    for (const key of keys) {
        if (typeof section[key] !== 'string') continue;
        const clean = sanitizeFeaturePresetRef(section[key]);
        if (clean) return clean;
    }
    return '';
}

function extractLegacyBackupAiTargetPresets(rawExtensions) {
    if (!isPlainObject(rawExtensions)) return {};
    const out = {};

    const rawCeaExt = rawExtensions['character-editor-assistant'] ?? rawExtensions.character_editor_assistant;
    const ceaSec = isPlainObject(rawCeaExt?.character_editor_assistant) ? rawCeaExt.character_editor_assistant : rawCeaExt;
    const ceaPreset = firstCleanLegacyPresetRef(ceaSec, ['requestLlmPresetName']);
    if (ceaPreset) {
        out['card-app-studio'] = ceaPreset;
    }

    return out;
}

function captureWorkbenchTargetPresets(ctx) {
    const ai = ctx?.extensionSettings?.workbench?.ai;
    const captured = new Map();
    if (!isPlainObject(ai)) return captured;
    for (const [key, entry] of Object.entries(ai)) {
        if (key === 'default' || PROTOTYPE_POLLUTION_KEYS.has(key)) continue;
        if (!isPlainObject(entry)) continue;
        captured.set(key, {
            hadOwnPreset: Object.hasOwn(entry, 'preset'),
            preset: entry.preset,
        });
    }
    return captured;
}

function writeWorkbenchDefaultPreset(ctx, value) {
    const ext = ctx?.extensionSettings;
    if (!ext || typeof ext !== 'object') return;
    if (!isPlainObject(ext.workbench)) ext.workbench = {};
    if (!isPlainObject(ext.workbench.ai)) ext.workbench.ai = {};
    if (!isPlainObject(ext.workbench.ai.default)) ext.workbench.ai.default = {};
    ext.workbench.ai.default.preset = String(value || '');
}

function assertGlobalStateOk(res, actionLabel) {
    if (!res || res.ok !== true) {
        const detail = res?.hint || res?.reason || i18n('Global state storage error');
        throw new Error(`${actionLabel}: ${detail}`);
    }
}

function normalizeBackupStoreDoc(raw) {
    const doc = isPlainObject(raw) ? raw : {};
    const items = isPlainObject(doc.items) ? { ...doc.items } : {};
    const rawOrder = Array.isArray(doc.order) ? doc.order.map(String) : [];
    const seen = new Set();
    const order = [];
    for (const id of rawOrder) {
        if (Object.hasOwn(items, id) && !seen.has(id)) {
            seen.add(id);
            order.push(id);
        }
    }
    for (const id of Object.keys(items)) {
        if (!seen.has(id)) {
            seen.add(id);
            order.push(id);
        }
    }
    return { version: 1, order, items };
}

/**
 * Capture a sanitized configuration backup payload from the live context and
 * every registered extension exposing `hooks.backup`.
 */
export async function buildBackupPayload(ctx, {
    includeFeaturePresets = true,
    registry = defaultRegistry,
} = {}) {
    const stripped = [];
    const warnings = [];
    const extensions = {};
    const summaryParts = [];
    const refCollector = createPresetRefCollector();

    for (const def of getBackupDefs(registry)) {
        const hook = def.hooks.backup;
        const exported = hook.export(def.store, { stripped, warnings });
        if (!isPlainObject(exported)) continue;
        const noTools = stripExecutableCustomTools(exported, `extensions.${def.id}`, stripped);
        const clean = deepStripSecrets(noTools, `extensions.${def.id}`, stripped, {
            stripLocalBindings: true,
            stripCustomTools: true,
        });
        extensions[def.id] = clean;

        if (typeof hook.presetRefs === 'function') {
            for (const ref of hook.presetRefs(clean) || []) refCollector.add(ref);
        }
        if (typeof hook.summary === 'function') {
            const text = String(hook.summary(clean) || '').trim();
            if (text) summaryParts.push(text);
        }
    }

    const controls = readSimpleControls(ctx);
    const wbCustomTools = ctx?.extensionSettings?.workbench?.customTools;
    if (Array.isArray(wbCustomTools) && wbCustomTools.length > 0 && !stripped.includes('workbench.customTools')) {
        stripped.push('workbench.customTools');
    }
    const wbDefaultPreset = sanitizeFeaturePresetRef(readWorkbenchDefaultPreset(ctx));
    const wbTargetPresets = readWorkbenchTargetPresets(ctx);
    const wbSkills = sanitizeWorkbenchSkills(ctx?.extensionSettings?.workbench?.skills);
    const auxPreset = sanitizeFeaturePresetRef(controls.auxiliaryPreset);
    if (wbDefaultPreset) refCollector.add(wbDefaultPreset);
    for (const ref of Object.values(wbTargetPresets)) refCollector.add(ref);
    if (auxPreset) refCollector.add(auxPreset);

    const payload = {
        version: 1,
        extensions,
        workbench: {
            ...(ctx?.extensionSettings?.workbench?.uiMode ? { uiMode: String(ctx.extensionSettings.workbench.uiMode) } : {}),
            ...(wbDefaultPreset ? { aiDefaultPreset: wbDefaultPreset } : {}),
            aiTargetPresets: wbTargetPresets,
            ...(wbSkills ? { skills: wbSkills } : {}),
        },
        ...(auxPreset ? { auxiliaryPreset: auxPreset } : {}),
        core: {
            function_calling: Boolean(ctx?.chatCompletionSettings?.function_calling),
        },
    };

    if (includeFeaturePresets) {
        const bundled = await collectFeaturePresetsForExport(ctx, refCollector.list());
        if (Object.keys(bundled.featurePresets).length > 0) {
            payload.featurePresets = bundled.featurePresets;
        }
        stripped.push(...bundled.stripped);
        warnings.push(...bundled.warnings);
    }

    const fingerprint = stableFingerprint(payload);
    const summary = summaryParts.join(' · ') || i18n('Workbench configuration');
    return { payload, summary, fingerprint, stripped, warnings };
}

function sanitizeAndNormalizePayload(rawPayload, { registry = defaultRegistry, errors = [], warnings = [], stripped = [] } = {}) {
    if (!isPlainObject(rawPayload)) {
        errors.push({ code: 'invalid_payload', path: 'payload', message: i18n('Backup payload must be an object.') });
        return null;
    }
    if (hasPrototypePollution(rawPayload)) {
        errors.push({ code: 'prototype_pollution', path: 'payload', message: i18n('Unsafe property name detected in backup payload.') });
        return null;
    }
    if (exceedsMaxDepth(rawPayload)) {
        errors.push({ code: 'max_depth_exceeded', path: 'payload', message: i18n('Backup payload exceeds maximum safe nesting depth.') });
        return null;
    }

    const customToolPaths = [];
    const noToolsPayload = stripExecutableCustomTools(rawPayload, 'payload', customToolPaths);
    for (const p of customToolPaths) {
        if (!stripped.includes(p)) stripped.push(p);
    }
    if (customToolPaths.length > 0) {
        warnings.push(i18nFormat('Stripped executable customTools from backup for safety: ${0}', customToolPaths.join(', ')));
    }

    const out = { version: 1, extensions: {} };
    const summaryParts = [];
    const legacyTargetPresets = extractLegacyBackupAiTargetPresets(noToolsPayload.extensions);

    if (noToolsPayload.extensions !== undefined) {
        if (!isPlainObject(noToolsPayload.extensions)) {
            errors.push({ code: 'invalid_extensions', path: 'payload.extensions', message: i18n('Backup extensions section must be an object.') });
        } else {
            for (const [extId, rawSection] of Object.entries(noToolsPayload.extensions)) {
                const def = getBackupDefById(extId, registry);
                if (!def) {
                    const cleanUnknown = deepStripSecrets(rawSection, `payload.extensions.${extId}`, stripped, {
                        stripLocalBindings: true,
                        stripCustomTools: true,
                    });
                    out.extensions[extId] = cleanUnknown;
                    warnings.push(i18nFormat('Extension "${0}" is not currently installed and will be skipped during restore.', extId));
                    continue;
                }
                const normalized = def.hooks.backup.normalize(rawSection, { errors, warnings, stripped });
                if (normalized) {
                    out.extensions[extId] = deepStripSecrets(normalized, `payload.extensions.${extId}`, stripped, {
                        stripLocalBindings: true,
                        stripCustomTools: true,
                    });
                    if (typeof def.hooks.backup.summary === 'function') {
                        const s = String(def.hooks.backup.summary(out.extensions[extId]) || '').trim();
                        if (s) summaryParts.push(s);
                    }
                }
            }
        }
    }

    if (isPlainObject(noToolsPayload.workbench) || Object.keys(legacyTargetPresets).length > 0) {
        const wb = {};
        if (isPlainObject(noToolsPayload.workbench)) {
            if (typeof noToolsPayload.workbench.uiMode === 'string' && noToolsPayload.workbench.uiMode.trim()) {
                wb.uiMode = noToolsPayload.workbench.uiMode.trim();
            }
            if (typeof noToolsPayload.workbench.aiDefaultPreset === 'string') {
                wb.aiDefaultPreset = sanitizeFeaturePresetRef(noToolsPayload.workbench.aiDefaultPreset);
            }
            // Untrusted backups must never inject executable customTools or reset seeding hygiene.
            if (noToolsPayload.workbench.seededDefaultCustomTools === true || customToolPaths.some(p => p.startsWith('payload.workbench.'))) {
                wb.seededDefaultCustomTools = true;
            }
            const cleanWbSkills = sanitizeWorkbenchSkills(noToolsPayload.workbench.skills);
            if (cleanWbSkills) {
                wb.skills = cleanWbSkills;
            }
        }
        if (isPlainObject(noToolsPayload.workbench?.aiTargetPresets)) {
            wb.aiTargetPresets = {
                ...legacyTargetPresets,
                ...sanitizeAiTargetPresets(noToolsPayload.workbench.aiTargetPresets),
            };
        } else if (Object.keys(legacyTargetPresets).length > 0) {
            wb.aiTargetPresets = legacyTargetPresets;
        }
        if (Object.keys(wb).length > 0) out.workbench = wb;
    }

    if (typeof noToolsPayload.auxiliaryPreset === 'string') {
        out.auxiliaryPreset = sanitizeFeaturePresetRef(noToolsPayload.auxiliaryPreset);
    }

    if (isPlainObject(noToolsPayload.bindings) && Object.keys(noToolsPayload.bindings).length > 0) {
        const bindings = {};
        if (typeof noToolsPayload.bindings.auxiliaryPreset === 'string') {
            bindings.auxiliaryPreset = sanitizeFeaturePresetRef(noToolsPayload.bindings.auxiliaryPreset);
        }
        if (typeof noToolsPayload.bindings.aiDefaultPreset === 'string') {
            bindings.aiDefaultPreset = sanitizeFeaturePresetRef(noToolsPayload.bindings.aiDefaultPreset);
        }
        if (Object.keys(bindings).length > 0) out.bindings = bindings;
    }

    if (isPlainObject(noToolsPayload.core) && typeof noToolsPayload.core.function_calling === 'boolean') {
        out.core = { function_calling: noToolsPayload.core.function_calling };
    }

    if (noToolsPayload.featurePresets !== undefined) {
        const cleanPresets = validateFeaturePresetsMap(noToolsPayload.featurePresets, {
            path: 'payload.featurePresets',
            errors,
            warnings,
            stripped,
        });
        if (cleanPresets && Object.keys(cleanPresets).length > 0) {
            out.featurePresets = cleanPresets;
        }
    }

    if (errors.length > 0) return null;
    return { payload: out, summary: summaryParts.join(' · ') || i18n('Workbench configuration') };
}

/**
 * Validate a serialized or object `luker-workbench-backup` v1 envelope.
 */
export function validateBackupEnvelope(rawInput, { registry = defaultRegistry } = {}) {
    const errors = [];
    const warnings = [];
    const stripped = [];

    let parsed = rawInput;
    if (typeof rawInput === 'string') {
        try {
            parsed = JSON.parse(rawInput);
        } catch (err) {
            errors.push({ code: 'invalid_json', path: '', message: i18nFormat('Invalid JSON: ${0}', err?.message || String(err)) });
            return { ok: false, snapshot: null, errors, warnings, stripped };
        }
    }

    if (!isPlainObject(parsed)) {
        errors.push({ code: 'invalid_backup', path: '', message: i18n('Backup file must be a JSON object.') });
        return { ok: false, snapshot: null, errors, warnings, stripped };
    }
    if (hasPrototypePollution(parsed)) {
        errors.push({ code: 'prototype_pollution', path: '', message: i18n('Unsafe property name detected in backup file.') });
        return { ok: false, snapshot: null, errors, warnings, stripped };
    }
    if (exceedsMaxDepth(parsed)) {
        errors.push({ code: 'max_depth_exceeded', path: '', message: i18n('Backup file exceeds maximum safe nesting depth.') });
        return { ok: false, snapshot: null, errors, warnings, stripped };
    }

    if (parsed.format !== BACKUP_FILE_FORMAT) {
        errors.push({ code: 'invalid_format', path: 'format', message: i18nFormat('Unsupported backup format "${0}".', String(parsed.format || '')) });
    }
    if (parsed.schemaVersion !== BACKUP_SCHEMA_VERSION) {
        errors.push({ code: 'invalid_version', path: 'schemaVersion', message: i18nFormat('Unsupported backup schemaVersion "${0}".', String(parsed.schemaVersion ?? '')) });
    }
    if (errors.length > 0) {
        return { ok: false, snapshot: null, errors, warnings, stripped };
    }

    const normalized = sanitizeAndNormalizePayload(parsed.payload, { registry, errors, warnings, stripped });
    if (errors.length > 0 || !normalized) {
        return { ok: false, snapshot: null, errors, warnings, stripped };
    }

    const trigger = VALID_TRIGGERS.has(String(parsed.trigger || '')) ? String(parsed.trigger) : 'imported';
    const snapshot = {
        format: BACKUP_FILE_FORMAT,
        schemaVersion: BACKUP_SCHEMA_VERSION,
        id: typeof parsed.id === 'string' && parsed.id.trim() ? parsed.id.trim() : makeBackupId(),
        createdAt: typeof parsed.createdAt === 'string' && parsed.createdAt.trim()
            ? parsed.createdAt.trim()
            : new Date().toISOString(),
        trigger,
        note: String(parsed.note || '').trim(),
        summary: String(parsed.summary || '').trim() || normalized.summary,
        fingerprint: stableFingerprint(normalized.payload),
        payload: normalized.payload,
    };

    return { ok: true, snapshot, errors, warnings, stripped };
}

/**
 * Transactionally restore a backup payload in place, preserving live object
 * references and local secrets/endpoints/bindings, with full atomic rollback
 * on any extension or persistence failure.
 */
export async function applyBackupPayload(ctx, rawPayload, { registry = defaultRegistry } = {}) {
    const errors = [];
    const warnings = [];
    const stripped = [];
    const normalized = sanitizeAndNormalizePayload(rawPayload, { registry, errors, warnings, stripped });
    if (errors.length > 0 || !normalized) {
        const msg = errors.map(e => e.message).join('; ') || i18n('Invalid backup payload.');
        throw new Error(msg);
    }
    const payload = normalized.payload;

    const targetDefs = sortDefsForRestore(
        Object.keys(payload.extensions || {})
            .map(extId => getBackupDefById(extId, registry))
            .filter(Boolean),
    );

    // Capture full pre-restore state for atomic rollback (include memory-graph when orchestrator is touched)
    const rollbackDefs = [...targetDefs];
    if (rollbackDefs.some(d => d.id === 'orchestrator')) {
        const mgDef = getBackupDefById('memory-graph', registry);
        if (mgDef && !rollbackDefs.includes(mgDef)) rollbackDefs.push(mgDef);
    }
    const preRestoreExtensions = rollbackDefs.map(def => ({
        def,
        snapshot: def.hooks.backup.export(def.store, { stripped: [] }),
    }));
    const prevFunctionCalling = Boolean(ctx?.chatCompletionSettings?.function_calling);
    const prevAuxPreset = readSimpleControls(ctx).auxiliaryPreset;
    const prevWbPreset = readWorkbenchDefaultPreset(ctx);
    const prevHadWbSection = Boolean(ctx?.extensionSettings && Object.hasOwn(ctx.extensionSettings, 'workbench'));
    const prevWbSection = prevHadWbSection && isPlainObject(ctx.extensionSettings.workbench)
        ? { ...ctx.extensionSettings.workbench }
        : null;
    const prevHadWbAi = Boolean(
        prevWbSection
        && Object.hasOwn(prevWbSection, 'ai')
        && isPlainObject(prevWbSection.ai),
    );
    const prevWbTargetPresets = captureWorkbenchTargetPresets(ctx);
    const createdWbTargetKeys = [];
    const prevHadExplicitUiMode = Boolean(
        prevWbSection
        && Object.hasOwn(prevWbSection, 'uiMode')
        && (prevWbSection.uiMode === 'simple' || prevWbSection.uiMode === 'advanced'),
    );
    const prevUiMode = typeof registry?.getUiMode === 'function'
        ? registry.getUiMode(ctx)
        : (prevHadExplicitUiMode ? prevWbSection.uiMode : 'advanced');

    let functionCallingMutated = false;
    let auxMutated = false;
    let wbPresetMutated = false;
    let wbTargetPresetsMutated = false;
    let wbSeededMutated = false;
    const prevHadSeededFlag = Boolean(prevWbSection && Object.hasOwn(prevWbSection, 'seededDefaultCustomTools'));
    const prevSeededFlag = prevHadSeededFlag ? prevWbSection.seededDefaultCustomTools : undefined;
    let wbSkillsMutated = false;
    const prevHadWbSkills = Boolean(prevWbSection && Object.hasOwn(prevWbSection, 'skills'));
    const prevWbSkills = prevHadWbSkills ? JSON.parse(JSON.stringify(prevWbSection.skills)) : undefined;
    let uiModeMutated = false;
    let installedPresets = { remap: {}, createdNames: [], reused: [], installed: [] };

    try {
        if (isPlainObject(payload.featurePresets) && Object.keys(payload.featurePresets).length > 0) {
            installedPresets = await installBundledFeaturePresets(ctx, payload.featurePresets);
        }

        const restoredExtensions = [];
        for (const def of targetDefs) {
            const rawSec = payload.extensions[def.id];
            const remapped = typeof def.hooks.backup.remapPresetRefs === 'function'
                ? def.hooks.backup.remapPresetRefs(rawSec, installedPresets.remap)
                : rawSec;
            await def.hooks.backup.import(def.store, remapped, { ctx, warnings });
            restoredExtensions.push(def.id);
        }

        if (isPlainObject(payload.core) && typeof payload.core.function_calling === 'boolean') {
            setCoreFunctionCalling(ctx, payload.core.function_calling);
            functionCallingMutated = true;
        }

        const nextAux = typeof payload.auxiliaryPreset === 'string'
            ? payload.auxiliaryPreset
            : (typeof payload.bindings?.auxiliaryPreset === 'string' ? payload.bindings.auxiliaryPreset : undefined);
        if (nextAux !== undefined) {
            const remappedAux = remapPresetRef(nextAux, installedPresets.remap);
            const res = await setAuxiliaryApiConfig({ presetName: remappedAux }, ctx, registry);
            if (!res || res.ok === false) {
                throw new Error(res?.error || i18n('Failed to update global auxiliary config'));
            }
            auxMutated = true;
        }

        const nextWbPreset = typeof payload.workbench?.aiDefaultPreset === 'string'
            ? payload.workbench.aiDefaultPreset
            : (typeof payload.bindings?.aiDefaultPreset === 'string' ? payload.bindings.aiDefaultPreset : undefined);
        if (nextWbPreset !== undefined) {
            writeWorkbenchDefaultPreset(ctx, remapPresetRef(nextWbPreset, installedPresets.remap));
            wbPresetMutated = true;
        }

        if (isPlainObject(payload.workbench?.aiTargetPresets)) {
            const clearUnlistedAiTargets = isPlainObject(rawPayload?.workbench?.aiTargetPresets);
            const nextTargets = payload.workbench.aiTargetPresets;
            const nextKeys = Object.keys(nextTargets);
            const ext = ctx?.extensionSettings;
            if (ext && typeof ext === 'object') {
                if (nextKeys.length > 0) {
                    if (!isPlainObject(ext.workbench)) ext.workbench = {};
                    if (!isPlainObject(ext.workbench.ai)) ext.workbench.ai = {};
                }
                if (isPlainObject(ext.workbench?.ai)) {
                    const ai = ext.workbench.ai;
                    if (clearUnlistedAiTargets) {
                        for (const [key, entry] of Object.entries(ai)) {
                            if (key === 'default' || PROTOTYPE_POLLUTION_KEYS.has(key)) continue;
                            if (!isPlainObject(entry) || Object.hasOwn(nextTargets, key)) continue;
                            if (Object.hasOwn(entry, 'preset') && entry.preset !== '') {
                                entry.preset = '';
                                wbTargetPresetsMutated = true;
                            }
                        }
                    }
                    for (const key of nextKeys) {
                        if (!Object.hasOwn(ai, key)) {
                            ai[key] = {};
                            createdWbTargetKeys.push(key);
                        } else if (!isPlainObject(ai[key])) {
                            continue;
                        }
                        ai[key].preset = remapPresetRef(nextTargets[key], installedPresets.remap);
                        wbTargetPresetsMutated = true;
                    }
                }
            }
        }

        if (payload.workbench?.seededDefaultCustomTools === true && ctx?.extensionSettings && typeof ctx.extensionSettings === 'object') {
            if (!isPlainObject(ctx.extensionSettings.workbench)) ctx.extensionSettings.workbench = {};
            if (ctx.extensionSettings.workbench.seededDefaultCustomTools !== true) {
                ctx.extensionSettings.workbench.seededDefaultCustomTools = true;
                wbSeededMutated = true;
            }
        }

        if (isPlainObject(payload.workbench?.skills) && ctx?.extensionSettings && typeof ctx.extensionSettings === 'object') {
            if (!isPlainObject(ctx.extensionSettings.workbench)) ctx.extensionSettings.workbench = {};
            ctx.extensionSettings.workbench.skills = {
                visible: [...payload.workbench.skills.visible],
                deny: [...payload.workbench.skills.deny],
            };
            wbSkillsMutated = true;
        }

        await saveSettingsChecked(ctx);

        const nextUiMode = payload.workbench?.uiMode === 'simple' || payload.workbench?.uiMode === 'advanced'
            ? payload.workbench.uiMode
            : undefined;
        if (nextUiMode !== undefined) {
            if (typeof registry?.setUiMode === 'function') {
                await registry.setUiMode(nextUiMode, ctx);
                uiModeMutated = true;
            } else if (ctx?.extensionSettings && typeof ctx.extensionSettings === 'object') {
                if (!isPlainObject(ctx.extensionSettings.workbench)) {
                    ctx.extensionSettings.workbench = {};
                }
                ctx.extensionSettings.workbench.uiMode = nextUiMode;
                uiModeMutated = true;
                await saveSettingsChecked(ctx);
            }
        }

        registry?.notify?.();

        return {
            ok: true,
            warnings,
            restoredExtensions,
            installedPresets: installedPresets.installed,
            reusedPresets: installedPresets.reused,
        };
    } catch (primaryErr) {
        for (let i = preRestoreExtensions.length - 1; i >= 0; i--) {
            const entry = preRestoreExtensions[i];
            try {
                await entry.def.hooks.backup.import(entry.def.store, entry.snapshot, { ctx });
            } catch (rbErr) {
                console.error(`[workbench/backups] rollback failed for "${entry.def.id}":`, rbErr);
            }
        }
        if (functionCallingMutated) {
            try {
                setCoreFunctionCalling(ctx, prevFunctionCalling);
            } catch (rbErr) {
                console.error('[workbench/backups] rollback failed for function_calling:', rbErr);
            }
        }
        if (auxMutated) {
            try {
                await setAuxiliaryApiConfig({ presetName: prevAuxPreset }, ctx, registry);
            } catch (rbErr) {
                console.error('[workbench/backups] rollback failed for auxiliaryPreset:', rbErr);
            }
        }
        if (wbPresetMutated) {
            writeWorkbenchDefaultPreset(ctx, prevWbPreset);
        }
        if (wbSeededMutated && isPlainObject(ctx?.extensionSettings?.workbench)) {
            if (prevHadSeededFlag) ctx.extensionSettings.workbench.seededDefaultCustomTools = prevSeededFlag;
            else delete ctx.extensionSettings.workbench.seededDefaultCustomTools;
            if (!prevHadWbSection && !wbPresetMutated && !wbTargetPresetsMutated && !wbSkillsMutated && !uiModeMutated && Object.keys(ctx.extensionSettings.workbench).length === 0) {
                delete ctx.extensionSettings.workbench;
            }
        }
        if (wbSkillsMutated && isPlainObject(ctx?.extensionSettings?.workbench)) {
            if (prevHadWbSkills) ctx.extensionSettings.workbench.skills = prevWbSkills;
            else delete ctx.extensionSettings.workbench.skills;
            if (!prevHadWbSection && !wbPresetMutated && !wbTargetPresetsMutated && !wbSeededMutated && !uiModeMutated && Object.keys(ctx.extensionSettings.workbench).length === 0) {
                delete ctx.extensionSettings.workbench;
            }
        }
        if (wbTargetPresetsMutated && isPlainObject(ctx?.extensionSettings?.workbench?.ai)) {
            const ai = ctx.extensionSettings.workbench.ai;
            for (const [key, saved] of prevWbTargetPresets.entries()) {
                if (!isPlainObject(ai[key])) continue;
                if (saved.hadOwnPreset) ai[key].preset = saved.preset;
                else delete ai[key].preset;
            }
            for (const key of createdWbTargetKeys) {
                delete ai[key];
            }
            if (!prevHadWbAi && !wbPresetMutated && Object.keys(ai).length === 0) {
                delete ctx.extensionSettings.workbench.ai;
                if (!prevHadWbSection && !uiModeMutated && Object.keys(ctx.extensionSettings.workbench).length === 0) {
                    delete ctx.extensionSettings.workbench;
                }
            }
        }
        if (uiModeMutated) {
            try {
                if (typeof registry?.setUiMode === 'function') {
                    await registry.setUiMode(prevUiMode, ctx);
                }
            } catch (rbErr) {
                console.error('[workbench/backups] rollback failed for uiMode:', rbErr);
            }
            if (ctx?.extensionSettings && isPlainObject(ctx.extensionSettings.workbench)) {
                if (!prevHadWbSection && !wbPresetMutated && Object.keys(ctx.extensionSettings.workbench).every(k => k === 'uiMode')) {
                    delete ctx.extensionSettings.workbench;
                } else if (!prevHadExplicitUiMode) {
                    delete ctx.extensionSettings.workbench.uiMode;
                } else {
                    ctx.extensionSettings.workbench.uiMode = prevWbSection.uiMode;
                }
            }
        }
        if (
            wbSeededMutated
            && !prevHadWbSection
            && !wbPresetMutated
            && isPlainObject(ctx?.extensionSettings?.workbench)
            && Object.keys(ctx.extensionSettings.workbench).length === 0
        ) {
            delete ctx.extensionSettings.workbench;
        }
        await rollbackInstalledFeaturePresets(ctx, installedPresets.createdNames);
        try {
            await ctx?.saveSettings?.();
        } catch (saveErr) {
            console.error('[workbench/backups] rollback saveSettings failed:', saveErr);
        }
        registry?.notify?.();
        throw primaryErr;
    }
}

/**
 * Create a server-backed Config Snapshot Backup manager bound to Luker's
 * `/api/state/*` global state storage (`workbench_config_backups`).
 */
export function createConfigBackupManager({ getContext, registry = defaultRegistry } = {}) {
    const resolveCtx = () => (typeof getContext === 'function' ? getContext() : (globalThis.Luker?.getContext?.() ?? null));
    const listeners = new Set();

    function notify() {
        for (const fn of listeners) {
            try {
                fn();
            } catch (err) {
                console.error('[workbench/backups] listener failed:', err);
            }
        }
    }

    async function readDoc(ctx) {
        if (typeof ctx?.getGlobalState !== 'function') {
            throw new Error(i18n('Server global state API is unavailable.'));
        }
        const res = await ctx.getGlobalState(BACKUP_STATE_NAMESPACE);
        assertGlobalStateOk(res, i18n('Failed to load config snapshot backups'));
        return normalizeBackupStoreDoc(res.state);
    }

    async function list() {
        const ctx = resolveCtx();
        const doc = await readDoc(ctx);
        return doc.order.map(id => doc.items[id]).filter(isPlainObject);
    }

    async function insertSnapshot(ctx, snapshot) {
        if (typeof ctx?.updateGlobalState !== 'function') {
            throw new Error(i18n('Server global state API is unavailable.'));
        }
        const res = await ctx.updateGlobalState(BACKUP_STATE_NAMESPACE, (current) => {
            const doc = normalizeBackupStoreDoc(current);
            doc.items[snapshot.id] = snapshot;
            doc.order = [snapshot.id, ...doc.order.filter(id => id !== snapshot.id)];
            return doc;
        });
        assertGlobalStateOk(res, i18n('Failed to save config snapshot backup'));
        notify();
        return snapshot;
    }

    async function createManual(note = '') {
        const ctx = resolveCtx();
        const built = await buildBackupPayload(ctx, { includeFeaturePresets: true, registry });
        const snapshot = {
            format: BACKUP_FILE_FORMAT,
            schemaVersion: BACKUP_SCHEMA_VERSION,
            id: makeBackupId('bk'),
            createdAt: new Date().toISOString(),
            trigger: 'manual',
            note: String(note || '').trim(),
            summary: built.summary,
            fingerprint: built.fingerprint,
            payload: built.payload,
        };
        return insertSnapshot(ctx, snapshot);
    }

    async function createAuto(trigger = 'auto-pack', noteOrOpts = '') {
        const ctx = resolveCtx();
        const safeTrigger = VALID_TRIGGERS.has(String(trigger || '')) ? String(trigger) : 'auto-pack';
        const note = typeof noteOrOpts === 'string'
            ? noteOrOpts.trim()
            : String(noteOrOpts?.note || '').trim();

        const built = await buildBackupPayload(ctx, { includeFeaturePresets: true, registry });
        const existingDoc = await readDoc(ctx);
        const latestId = existingDoc.order[0];
        const latest = latestId ? existingDoc.items[latestId] : null;
        if (latest && latest.fingerprint === built.fingerprint) {
            return { created: false, snapshot: latest };
        }

        const snapshot = {
            format: BACKUP_FILE_FORMAT,
            schemaVersion: BACKUP_SCHEMA_VERSION,
            id: makeBackupId('bk'),
            createdAt: new Date().toISOString(),
            trigger: safeTrigger,
            note,
            summary: built.summary,
            fingerprint: built.fingerprint,
            payload: built.payload,
        };
        await insertSnapshot(ctx, snapshot);
        return { created: true, snapshot };
    }

    async function remove(id) {
        const ctx = resolveCtx();
        if (typeof ctx?.updateGlobalState !== 'function') {
            throw new Error(i18n('Server global state API is unavailable.'));
        }
        const targetId = String(id || '').trim();
        if (!targetId) return false;
        let removed = false;
        const res = await ctx.updateGlobalState(BACKUP_STATE_NAMESPACE, (current) => {
            const doc = normalizeBackupStoreDoc(current);
            if (Object.hasOwn(doc.items, targetId)) {
                delete doc.items[targetId];
                removed = true;
            }
            doc.order = doc.order.filter(itemId => itemId !== targetId);
            return doc;
        });
        assertGlobalStateOk(res, i18n('Failed to delete config snapshot backup'));
        if (removed) notify();
        return removed;
    }

    async function resolveSnapshot(ctx, snapshotOrId) {
        if (isPlainObject(snapshotOrId) && isPlainObject(snapshotOrId.payload)) {
            return snapshotOrId;
        }
        const id = String(snapshotOrId || '').trim();
        if (!id) throw new Error(i18n('Backup snapshot ID is required.'));
        const doc = await readDoc(ctx);
        const found = doc.items[id];
        if (!found) throw new Error(i18nFormat('Backup snapshot "${0}" was not found.', id));
        return found;
    }

    async function restore(snapshotOrId) {
        const ctx = resolveCtx();
        const target = await resolveSnapshot(ctx, snapshotOrId);
        await createAuto('auto-pre-restore', i18nFormat('Before restoring "${0}"', target.note || target.summary || target.id));
        const outcome = await applyBackupPayload(ctx, target.payload, { registry });
        notify();
        return { ...outcome, snapshot: target };
    }

    async function exportJson(snapshotOrId) {
        const ctx = resolveCtx();
        const target = await resolveSnapshot(ctx, snapshotOrId);
        const validated = validateBackupEnvelope(target, { registry });
        if (!validated.ok || !validated.snapshot) {
            throw new Error(validated.errors.map(e => e.message).join('; ') || i18n('Failed to export backup snapshot.'));
        }
        return `${JSON.stringify(validated.snapshot, null, 2)}\n`;
    }

    async function importJson(rawText) {
        const ctx = resolveCtx();
        const validated = validateBackupEnvelope(rawText, { registry });
        if (!validated.ok || !validated.snapshot) {
            throw new Error(validated.errors.map(e => e.message).join('; ') || i18n('Invalid backup file.'));
        }
        const snapshot = {
            ...validated.snapshot,
            id: makeBackupId('bk'),
            trigger: 'imported',
        };
        await insertSnapshot(ctx, snapshot);
        return { snapshot, warnings: validated.warnings, stripped: validated.stripped };
    }

    function subscribe(listener) {
        if (typeof listener !== 'function') return () => {};
        listeners.add(listener);
        return () => listeners.delete(listener);
    }

    return Object.freeze({
        list,
        createManual,
        createAuto,
        remove,
        restore,
        exportJson,
        importJson,
        subscribe,
    });
}
