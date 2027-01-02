// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `luker-preset-pack` v1 protocol engine & server global state persistence
// (`workbench_preset_packs`). Handles bundle and single-module pack validation,
// cross-entry extraction, export with scoped `featurePresets`, transactional
// application with full atomic rollback, and ID-keyed server global state CRUD.

import {
    exceedsMaxDepth,
    hasPrototypePollution,
    isPlainObject,
} from '../../../lens-shared/model/settings-backup.js';
import { slugifyId } from '../../../lens-shared/model/pack-utils.js';
import {
    createPresetRefCollector,
    remapPresetRef,
    sanitizeFeaturePresetRef,
} from '../../../lens-shared/model/preset-refs.js';
import { saveSettingsChecked } from '../../../lens-shared/model/patch.js';
import { i18n, i18nFormat } from '../i18n.js';
import { defaultRegistry } from '../registry.js';
import { readSimpleControls, setAuxiliaryApiConfig } from '../source-luker.js';
import {
    collectFeaturePresetsForExport,
    installBundledFeaturePresets,
    rollbackInstalledFeaturePresets,
    validateFeaturePresetsMap,
} from './feature-preset-bundle.js';

export const PRESET_PACK_FORMAT = 'luker-preset-pack';
export const PRESET_PACK_SCHEMA_VERSION = 1;
export const PRESET_PACK_STATE_NAMESPACE = 'workbench_preset_packs';

function resolveLabel(raw, fallback = '') {
    if (typeof raw === 'function') {
        try {
            return String(raw() || fallback);
        } catch {
            return fallback;
        }
    }
    return String(raw || fallback);
}

function getPackDefs(registry = defaultRegistry) {
    const reg = registry || defaultRegistry;
    return typeof reg?.getSettingsDefs === 'function'
        ? reg.getSettingsDefs({ withHook: 'presetPack' })
        : [];
}

function getPackDefByKind(kind, registry = defaultRegistry) {
    const target = String(kind || '').trim();
    if (!target || target === 'bundle') return null;
    return getPackDefs(registry).find(def => def?.hooks?.presetPack?.kind === target) || null;
}

export function listModulePackKinds(registry = defaultRegistry) {
    return getPackDefs(registry).map(def => def.hooks.presetPack.kind);
}

export function listModulePackFeatures(registry = defaultRegistry) {
    return getPackDefs(registry).map(def => {
        const hook = def.hooks.presetPack;
        return {
            id: def.id,
            kind: hook.kind,
            label: resolveLabel(hook.label ?? def.title, hook.kind),
            readFeature: hook.readFeature || null,
            writeFeature: hook.writeFeature || null,
            def,
        };
    });
}

export function listPresetPackKinds(registry = defaultRegistry) {
    return ['bundle', ...listModulePackKinds(registry)];
}

export function presetPackKindLabel(kind, registry = defaultRegistry) {
    if (kind === 'bundle') return i18n('Full bundle');
    const def = getPackDefByKind(kind, registry);
    if (!def) return String(kind || '');
    return resolveLabel(def.hooks?.presetPack?.label ?? def.title, kind);
}

export function summarizePresetPack(pack, registry = defaultRegistry) {
    if (!isPlainObject(pack)) return '';
    if (pack.kind === 'bundle') {
        const modules = isPlainObject(pack.payload?.modules) ? pack.payload.modules : {};
        const parts = [];
        for (const [modKind, modPayload] of Object.entries(modules)) {
            const def = getPackDefByKind(modKind, registry);
            if (def?.hooks?.presetPack?.describe) {
                parts.push(String(def.hooks.presetPack.describe(modPayload) || presetPackKindLabel(modKind, registry)));
            } else {
                parts.push(presetPackKindLabel(modKind, registry));
            }
        }
        const presetCount = isPlainObject(pack.featurePresets) ? Object.keys(pack.featurePresets).length : 0;
        if (presetCount > 0) {
            parts.push(i18nFormat('${0} bundled presets', presetCount));
        }
        return parts.join(' · ') || i18n('Full bundle');
    }
    const def = getPackDefByKind(pack.kind, registry);
    const base = def?.hooks?.presetPack?.describe
        ? String(def.hooks.presetPack.describe(pack.payload) || presetPackKindLabel(pack.kind, registry))
        : presetPackKindLabel(pack.kind, registry);
    const presetCount = isPlainObject(pack.featurePresets) ? Object.keys(pack.featurePresets).length : 0;
    return presetCount > 0 ? `${base} · ${i18nFormat('${0} bundled presets', presetCount)}` : base;
}

function normalizeMeta(rawMeta, errors) {
    if (!isPlainObject(rawMeta)) {
        errors.push({ code: 'invalid_meta', path: 'meta', message: i18n('Preset pack metadata must be an object.') });
        return null;
    }
    const name = String(rawMeta.name || '').trim();
    if (!name) {
        errors.push({ code: 'missing_name', path: 'meta.name', message: i18n('Preset pack name is required.') });
        return null;
    }
    const id = rawMeta.id !== undefined && String(rawMeta.id).trim()
        ? slugifyId(String(rawMeta.id).trim(), 'pack')
        : `${slugifyId(name, 'pack')}-${Date.now().toString(36)}`;
    const tags = Array.isArray(rawMeta.tags)
        ? [...new Set(rawMeta.tags.map(t => String(t || '').trim()).filter(Boolean))]
        : [];
    return {
        id,
        name,
        description: String(rawMeta.description || '').trim(),
        author: String(rawMeta.author || '').trim(),
        tags,
        createdAt: typeof rawMeta.createdAt === 'string' && rawMeta.createdAt.trim()
            ? rawMeta.createdAt.trim()
            : new Date().toISOString(),
    };
}

function filterFeaturePresetsByRefs(rawFeaturePresets, refs) {
    if (!isPlainObject(rawFeaturePresets)) return {};
    const wanted = new Set((Array.isArray(refs) ? refs : []).map(r => String(r || '').trim().toLowerCase()).filter(Boolean));
    const out = {};
    for (const [key, value] of Object.entries(rawFeaturePresets)) {
        if (wanted.has(key.trim().toLowerCase())) {
            out[key] = value;
        }
    }
    return out;
}

/**
 * Validate a `luker-preset-pack` v1 JSON string or object, supporting
 * cross-entry extraction (`bundle` -> single module and single module -> top-level).
 */
export function validatePresetPack(rawInput, { expectedKind = null, registry = defaultRegistry } = {}) {
    const errors = [];
    const warnings = [];
    const stripped = [];

    let parsed = rawInput;
    if (typeof rawInput === 'string') {
        try {
            parsed = JSON.parse(rawInput);
        } catch (err) {
            errors.push({ code: 'invalid_json', path: '', message: i18nFormat('Invalid JSON: ${0}', err?.message || String(err)) });
            return { ok: false, pack: null, errors, warnings, stripped };
        }
    }

    if (!isPlainObject(parsed)) {
        errors.push({ code: 'invalid_pack', path: '', message: i18n('Preset pack must be a JSON object.') });
        return { ok: false, pack: null, errors, warnings, stripped };
    }
    if (hasPrototypePollution(parsed)) {
        errors.push({ code: 'prototype_pollution', path: '', message: i18n('Unsafe property name detected in preset pack.') });
        return { ok: false, pack: null, errors, warnings, stripped };
    }
    if (exceedsMaxDepth(parsed)) {
        errors.push({ code: 'max_depth_exceeded', path: '', message: i18n('Preset pack exceeds maximum safe nesting depth.') });
        return { ok: false, pack: null, errors, warnings, stripped };
    }

    if (parsed.format !== PRESET_PACK_FORMAT) {
        errors.push({ code: 'invalid_format', path: 'format', message: i18nFormat('Unsupported preset pack format "${0}".', String(parsed.format || '')) });
    }
    if (parsed.schemaVersion !== PRESET_PACK_SCHEMA_VERSION) {
        errors.push({ code: 'invalid_version', path: 'schemaVersion', message: i18nFormat('Unsupported preset pack schemaVersion "${0}".', String(parsed.schemaVersion ?? '')) });
    }

    const meta = normalizeMeta(parsed.meta, errors);
    const rawKind = String(parsed.kind || '').trim();
    const expected = expectedKind ? String(expectedKind).trim() : null;

    if (!rawKind) {
        errors.push({ code: 'missing_kind', path: 'kind', message: i18n('Preset pack kind is required.') });
    }
    if (errors.length > 0) {
        return { ok: false, pack: null, errors, warnings, stripped };
    }

    // Cross-entry: dropping a bundle into a single-module import entry
    if (expected && expected !== 'bundle' && rawKind === 'bundle') {
        const targetDef = getPackDefByKind(expected, registry);
        if (!targetDef) {
            errors.push({ code: 'unknown_kind', path: 'kind', message: i18nFormat('Module "${0}" is not registered.', expected) });
            return { ok: false, pack: null, errors, warnings, stripped };
        }
        const rawModPayload = isPlainObject(parsed.payload?.modules) ? parsed.payload.modules[expected] : undefined;
        if (!isPlainObject(rawModPayload)) {
            errors.push({
                code: 'module_not_in_bundle',
                path: `payload.modules.${expected}`,
                message: i18nFormat('This bundle preset pack does not contain a "${0}" module section.', presetPackKindLabel(expected, registry)),
            });
            return { ok: false, pack: null, errors, warnings, stripped };
        }
        const cleanModPayload = targetDef.hooks.presetPack.validate(rawModPayload, {
            path: `payload.modules.${expected}`,
            errors,
            warnings,
            stripped,
        });
        if (errors.length > 0 || !cleanModPayload) {
            return { ok: false, pack: null, errors, warnings, stripped };
        }
        const modRefs = targetDef.hooks.presetPack.presetRefs?.(cleanModPayload) || [];
        const filteredRawPresets = filterFeaturePresetsByRefs(parsed.featurePresets, modRefs);
        const featurePresets = validateFeaturePresetsMap(filteredRawPresets, {
            path: 'featurePresets',
            errors,
            warnings,
            stripped,
        });
        if (errors.length > 0 || !featurePresets) {
            return { ok: false, pack: null, errors, warnings, stripped };
        }
        warnings.push(i18nFormat(
            'Extracted only the "${0}" module from this full bundle preset pack.',
            presetPackKindLabel(expected, registry),
        ));
        const pack = {
            format: PRESET_PACK_FORMAT,
            schemaVersion: PRESET_PACK_SCHEMA_VERSION,
            kind: expected,
            meta,
            payload: cleanModPayload,
            ...(Object.keys(featurePresets).length > 0 ? { featurePresets } : {}),
        };
        return { ok: true, pack, errors, warnings, stripped };
    }

    // Mismatched single-module kind
    if (expected && expected !== 'bundle' && rawKind !== expected) {
        errors.push({
            code: 'kind_mismatch',
            path: 'kind',
            message: i18nFormat(
                'Expected a "${0}" preset pack, but received "${1}".',
                presetPackKindLabel(expected, registry),
                presetPackKindLabel(rawKind, registry),
            ),
        });
        return { ok: false, pack: null, errors, warnings, stripped };
    }

    if (rawKind === 'bundle') {
        if (!isPlainObject(parsed.payload)) {
            errors.push({ code: 'invalid_payload', path: 'payload', message: i18n('Bundle payload must be an object.') });
            return { ok: false, pack: null, errors, warnings, stripped };
        }
        const cleanPayload = { modules: {} };
        if (parsed.payload.modules !== undefined) {
            if (!isPlainObject(parsed.payload.modules)) {
                errors.push({ code: 'invalid_modules', path: 'payload.modules', message: i18n('Bundle modules must be an object map.') });
            } else {
                for (const [modKind, rawModPayload] of Object.entries(parsed.payload.modules)) {
                    const def = getPackDefByKind(modKind, registry);
                    if (!def) {
                        warnings.push(i18nFormat('Module "${0}" is not currently installed and will be skipped.', modKind));
                        continue;
                    }
                    const validatedMod = def.hooks.presetPack.validate(rawModPayload, {
                        path: `payload.modules.${modKind}`,
                        errors,
                        warnings,
                        stripped,
                    });
                    if (validatedMod) {
                        cleanPayload.modules[modKind] = validatedMod;
                    }
                }
            }
        }
        if (parsed.payload.auxiliaryPreset !== undefined) {
            cleanPayload.auxiliaryPreset = sanitizeFeaturePresetRef(parsed.payload.auxiliaryPreset);
        }
        if (parsed.payload.workbenchPreset !== undefined) {
            cleanPayload.workbenchPreset = sanitizeFeaturePresetRef(parsed.payload.workbenchPreset);
        }
        const featurePresets = validateFeaturePresetsMap(parsed.featurePresets, {
            path: 'featurePresets',
            errors,
            warnings,
            stripped,
        });
        if (errors.length > 0 || !featurePresets) {
            return { ok: false, pack: null, errors, warnings, stripped };
        }
        const pack = {
            format: PRESET_PACK_FORMAT,
            schemaVersion: PRESET_PACK_SCHEMA_VERSION,
            kind: 'bundle',
            meta,
            payload: cleanPayload,
            ...(Object.keys(featurePresets).length > 0 ? { featurePresets } : {}),
        };
        return { ok: true, pack, errors, warnings, stripped };
    }

    // Single-module pack (accepted both directly and when expectedKind is 'bundle' or null)
    const def = getPackDefByKind(rawKind, registry);
    if (!def) {
        errors.push({ code: 'unknown_kind', path: 'kind', message: i18nFormat('Unsupported preset pack kind "${0}".', rawKind) });
        return { ok: false, pack: null, errors, warnings, stripped };
    }
    const cleanPayload = def.hooks.presetPack.validate(parsed.payload, {
        path: 'payload',
        errors,
        warnings,
        stripped,
    });
    const featurePresets = validateFeaturePresetsMap(parsed.featurePresets, {
        path: 'featurePresets',
        errors,
        warnings,
        stripped,
    });
    if (errors.length > 0 || !cleanPayload || !featurePresets) {
        return { ok: false, pack: null, errors, warnings, stripped };
    }

    const pack = {
        format: PRESET_PACK_FORMAT,
        schemaVersion: PRESET_PACK_SCHEMA_VERSION,
        kind: rawKind,
        meta,
        payload: cleanPayload,
        ...(Object.keys(featurePresets).length > 0 ? { featurePresets } : {}),
    };
    return { ok: true, pack, errors, warnings, stripped };
}

/**
 * Export the current configuration as a sanitized `luker-preset-pack` v1 object,
 * hydrating and bundling any referenced custom global OpenAI presets when enabled.
 */
export async function buildPresetPackFromContext(ctx, {
    kind = 'bundle',
    meta = {},
    includeModules = null,
    includeFeaturePresets = true,
    registry = defaultRegistry,
} = {}) {
    const stripped = [];
    const warnings = [];
    const refCollector = createPresetRefCollector();

    const name = String(meta?.name || '').trim() || presetPackKindLabel(kind, registry);
    const cleanMeta = {
        id: meta?.id ? slugifyId(String(meta.id), 'pack') : `${slugifyId(name, 'pack')}-${Date.now().toString(36)}`,
        name,
        description: String(meta?.description || '').trim(),
        author: String(meta?.author || '').trim(),
        tags: Array.isArray(meta?.tags)
            ? [...new Set(meta.tags.map(t => String(t || '').trim()).filter(Boolean))]
            : [],
        createdAt: typeof meta?.createdAt === 'string' && meta.createdAt.trim()
            ? meta.createdAt.trim()
            : new Date().toISOString(),
    };

    let payload;
    if (kind === 'bundle') {
        const defs = getPackDefs(registry);
        const allowSet = Array.isArray(includeModules) ? new Set(includeModules) : null;
        const modules = {};
        for (const def of defs) {
            const modKind = def.hooks.presetPack.kind;
            if (allowSet && !allowSet.has(modKind)) continue;
            const extracted = def.hooks.presetPack.extract(def.store, { stripped, warnings });
            modules[modKind] = extracted;
            const refs = def.hooks.presetPack.presetRefs?.(extracted) || [];
            for (const r of refs) refCollector.add(r);
        }
        payload = { modules };
        const auxPreset = sanitizeFeaturePresetRef(readSimpleControls(ctx).auxiliaryPreset);
        if (auxPreset) {
            payload.auxiliaryPreset = auxPreset;
            refCollector.add(auxPreset);
        }
        const wbPreset = sanitizeFeaturePresetRef(ctx?.extensionSettings?.workbench?.ai?.default?.preset);
        if (wbPreset) {
            payload.workbenchPreset = wbPreset;
            refCollector.add(wbPreset);
        }
    } else {
        const def = getPackDefByKind(kind, registry);
        if (!def) {
            throw new Error(i18nFormat('Unsupported preset pack kind "${0}".', kind));
        }
        payload = def.hooks.presetPack.extract(def.store, { stripped, warnings });
        const refs = def.hooks.presetPack.presetRefs?.(payload) || [];
        for (const r of refs) refCollector.add(r);
    }

    let featurePresets = {};
    let missingRefs = [];
    if (includeFeaturePresets) {
        const bundled = await collectFeaturePresetsForExport(ctx, refCollector.list());
        featurePresets = bundled.featurePresets;
        missingRefs = bundled.missingRefs;
        stripped.push(...bundled.stripped);
        warnings.push(...bundled.warnings);
    }

    const pack = {
        format: PRESET_PACK_FORMAT,
        schemaVersion: PRESET_PACK_SCHEMA_VERSION,
        kind,
        meta: cleanMeta,
        payload,
        ...(Object.keys(featurePresets).length > 0 ? { featurePresets } : {}),
    };

    return { pack, warnings, stripped, missingRefs };
}

function sortDefsForApply(defs) {
    // Apply Memory Graph before Orchestrator so director-mode handoff sync runs
    // after Memory Graph's own settings are in place.
    const weight = (def) => {
        const k = def?.hooks?.presetPack?.kind;
        if (k === 'memory') return 10;
        if (k === 'orchestrator') return 20;
        return 30;
    };
    return [...defs].sort((a, b) => weight(a) - weight(b));
}

function readWorkbenchDefaultPreset(ctx) {
    return String(ctx?.extensionSettings?.workbench?.ai?.default?.preset || '');
}

function writeWorkbenchDefaultPreset(ctx, value) {
    const ext = ctx?.extensionSettings;
    if (!ext || typeof ext !== 'object') return;
    if (!isPlainObject(ext.workbench)) ext.workbench = {};
    if (!isPlainObject(ext.workbench.ai)) ext.workbench.ai = {};
    if (!isPlainObject(ext.workbench.ai.default)) ext.workbench.ai.default = {};
    ext.workbench.ai.default.preset = String(value || '');
}

/**
 * Transactionally apply a validated preset pack. Captures pre-apply state,
 * optionally saves an automatic backup snapshot, installs bundled
 * `featurePresets` without activating them, remaps references, applies every
 * target module, persists settings, and atomically rolls back everything if
 * any step or `saveSettings()` fails.
 */
export async function applyPresetPack(ctx, rawPack, {
    expectedKind = null,
    registry = defaultRegistry,
    backups = null,
    history = null,
    markActive = false,
} = {}) {
    const validated = validatePresetPack(rawPack, { expectedKind, registry });
    if (!validated.ok || !validated.pack) {
        const msg = validated.errors.map(e => e.message).join('; ') || i18n('Invalid preset pack.');
        throw new Error(msg);
    }
    const pack = validated.pack;
    const warnings = [...validated.warnings];

    const targetModules = [];
    if (pack.kind === 'bundle') {
        const defs = sortDefsForApply(
            Object.keys(pack.payload.modules || {})
                .map(k => getPackDefByKind(k, registry))
                .filter(Boolean),
        );
        for (const def of defs) {
            targetModules.push({ def, payload: pack.payload.modules[def.hooks.presetPack.kind] });
        }
    } else {
        const def = getPackDefByKind(pack.kind, registry);
        if (!def) throw new Error(i18nFormat('Module "${0}" is not registered.', pack.kind));
        targetModules.push({ def, payload: pack.payload });
    }

    // Automatic durable pre-change snapshot before mutating live settings
    if (typeof backups?.createAuto === 'function') {
        await backups.createAuto('auto-pack', {
            note: i18nFormat('Before applying preset pack "${0}"', pack.meta.name),
        });
    }

    // In-memory rollback capture (include Memory Graph whenever Orchestrator is touched because director handoff coordinates with it)
    const rollbackDefs = [...targetModules.map(t => t.def)];
    if (rollbackDefs.some(d => d.hooks?.presetPack?.kind === 'orchestrator')) {
        const mgDef = getPackDefByKind('memory', registry);
        if (mgDef && !rollbackDefs.includes(mgDef)) rollbackDefs.push(mgDef);
    }
    const rollbackModules = [];
    for (const def of rollbackDefs) {
        if (typeof def.hooks?.backup?.export === 'function' && typeof def.hooks?.backup?.import === 'function') {
            rollbackModules.push({
                def,
                mode: 'backup',
                snapshot: def.hooks.backup.export(def.store, { stripped: [] }),
            });
        } else if (typeof def.hooks?.presetPack?.extract === 'function') {
            rollbackModules.push({
                def,
                mode: 'pack',
                snapshot: def.hooks.presetPack.extract(def.store, { stripped: [] }),
            });
        }
    }
    const prevAuxiliaryPreset = readSimpleControls(ctx).auxiliaryPreset;
    const prevWorkbenchPreset = readWorkbenchDefaultPreset(ctx);
    let auxiliaryMutated = false;
    let workbenchPresetMutated = false;
    let installedPresets = { remap: {}, createdNames: [], reused: [], installed: [] };

    try {
        if (isPlainObject(pack.featurePresets) && Object.keys(pack.featurePresets).length > 0) {
            installedPresets = await installBundledFeaturePresets(ctx, pack.featurePresets);
        }

        const appliedModules = [];
        for (const { def, payload } of targetModules) {
            const hook = def.hooks.presetPack;
            const remapped = typeof hook.remapPresetRefs === 'function'
                ? hook.remapPresetRefs(payload, installedPresets.remap)
                : payload;
            await hook.apply(def.store, remapped, { ctx, warnings });
            appliedModules.push(hook.kind);
        }

        if (pack.kind === 'bundle') {
            if (pack.payload.auxiliaryPreset !== undefined) {
                const targetAux = remapPresetRef(pack.payload.auxiliaryPreset, installedPresets.remap);
                const auxRes = await setAuxiliaryApiConfig({ presetName: targetAux }, ctx, registry);
                if (!auxRes || auxRes.ok === false) {
                    throw new Error(auxRes?.error || i18n('Failed to update global auxiliary config'));
                }
                auxiliaryMutated = true;
            }
            if (pack.payload.workbenchPreset !== undefined) {
                const targetWb = remapPresetRef(pack.payload.workbenchPreset, installedPresets.remap);
                writeWorkbenchDefaultPreset(ctx, targetWb);
                workbenchPresetMutated = true;
            }
        }

        await saveSettingsChecked(ctx);

        if (markActive && pack.meta?.id && typeof ctx?.updateGlobalState === 'function') {
            await setActiveCustomPackId(ctx, pack.kind, pack.meta.id);
        }

        if (typeof history?.record === 'function') {
            history.record({
                ws: 'preset-pack',
                title: i18nFormat('Applied preset pack "${0}"', pack.meta.name),
                lines: appliedModules.map(k => presetPackKindLabel(k, registry)),
                from: i18n('Preset Packs'),
            });
            await history.flush?.();
        }

        registry?.notify?.();
        return {
            ok: true,
            pack,
            warnings,
            appliedModules,
            installedPresets: installedPresets.installed,
            reusedPresets: installedPresets.reused,
            remap: installedPresets.remap,
        };
    } catch (primaryErr) {
        // Atomic rollback across touched extensions, presets, and workbench/auxiliary slots
        for (let i = rollbackModules.length - 1; i >= 0; i--) {
            const entry = rollbackModules[i];
            try {
                if (entry.mode === 'backup') {
                    await entry.def.hooks.backup.import(entry.def.store, entry.snapshot, { ctx });
                } else {
                    await entry.def.hooks.presetPack.apply(entry.def.store, entry.snapshot, { ctx });
                }
            } catch (rbErr) {
                console.error(`[workbench/preset-pack] rollback failed for "${entry.def.id}":`, rbErr);
            }
        }
        if (auxiliaryMutated) {
            try {
                await setAuxiliaryApiConfig({ presetName: prevAuxiliaryPreset }, ctx, registry);
            } catch (rbErr) {
                console.error('[workbench/preset-pack] rollback failed for auxiliaryPreset:', rbErr);
            }
        }
        if (workbenchPresetMutated) {
            writeWorkbenchDefaultPreset(ctx, prevWorkbenchPreset);
        }
        await rollbackInstalledFeaturePresets(ctx, installedPresets.createdNames);
        try {
            await ctx?.saveSettings?.();
        } catch (saveErr) {
            console.error('[workbench/preset-pack] rollback saveSettings failed:', saveErr);
        }
        registry?.notify?.();
        throw primaryErr;
    }
}

// ---- Independent Server Global State CRUD (`workbench_preset_packs`) --------

function assertGlobalStateOk(res, actionLabel) {
    if (!res || res.ok !== true) {
        const detail = res?.hint || res?.reason || i18n('Global state storage error');
        throw new Error(`${actionLabel}: ${detail}`);
    }
}

function normalizePackStoreDoc(raw) {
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
    const activePackIds = isPlainObject(doc.activePackIds) ? { ...doc.activePackIds } : {};
    return { version: 1, order, items, activePackIds };
}

export async function loadCustomPresetPackState(ctx, { kind = null } = {}) {
    if (typeof ctx?.getGlobalState !== 'function') {
        throw new Error(i18n('Server global state API is unavailable.'));
    }
    const res = await ctx.getGlobalState(PRESET_PACK_STATE_NAMESPACE);
    assertGlobalStateOk(res, i18n('Failed to load custom preset packs'));
    const doc = normalizePackStoreDoc(res.state);
    const list = doc.order.map(id => doc.items[id]).filter(isPlainObject);
    return {
        packs: kind ? list.filter(p => p.kind === kind) : list,
        activePackIds: { ...doc.activePackIds },
    };
}

export async function loadCustomPresetPacks(ctx, { kind = null } = {}) {
    const { packs } = await loadCustomPresetPackState(ctx, { kind });
    return packs;
}

export async function saveCustomPresetPack(ctx, rawPack, { registry = defaultRegistry } = {}) {
    if (typeof ctx?.updateGlobalState !== 'function') {
        throw new Error(i18n('Server global state API is unavailable.'));
    }
    const validated = validatePresetPack(rawPack, { registry });
    if (!validated.ok || !validated.pack) {
        const msg = validated.errors.map(e => e.message).join('; ') || i18n('Invalid preset pack.');
        throw new Error(msg);
    }
    const pack = validated.pack;
    const id = pack.meta.id;

    const res = await ctx.updateGlobalState(PRESET_PACK_STATE_NAMESPACE, (current) => {
        const doc = normalizePackStoreDoc(current);
        doc.items[id] = pack;
        doc.order = [id, ...doc.order.filter(item => item !== id)];
        return doc;
    });
    assertGlobalStateOk(res, i18n('Failed to save custom preset pack'));
    return pack;
}

export async function deleteCustomPresetPack(ctx, packId) {
    if (typeof ctx?.updateGlobalState !== 'function') {
        throw new Error(i18n('Server global state API is unavailable.'));
    }
    const targetId = String(packId || '').trim();
    if (!targetId) return false;
    let deleted = false;
    const res = await ctx.updateGlobalState(PRESET_PACK_STATE_NAMESPACE, (current) => {
        const doc = normalizePackStoreDoc(current);
        if (Object.hasOwn(doc.items, targetId)) {
            delete doc.items[targetId];
            deleted = true;
        }
        doc.order = doc.order.filter(id => id !== targetId);
        for (const [kindKey, activeId] of Object.entries(doc.activePackIds)) {
            if (activeId === targetId) delete doc.activePackIds[kindKey];
        }
        return doc;
    });
    assertGlobalStateOk(res, i18n('Failed to delete custom preset pack'));
    return deleted;
}

export async function getActiveCustomPackId(ctx, kind) {
    if (typeof ctx?.getGlobalState !== 'function') {
        throw new Error(i18n('Server global state API is unavailable.'));
    }
    const res = await ctx.getGlobalState(PRESET_PACK_STATE_NAMESPACE);
    assertGlobalStateOk(res, i18n('Failed to read active preset pack state'));
    const doc = normalizePackStoreDoc(res.state);
    return String(doc.activePackIds[String(kind || '').trim()] || '');
}

export async function setActiveCustomPackId(ctx, kind, packId) {
    if (typeof ctx?.updateGlobalState !== 'function') {
        throw new Error(i18n('Server global state API is unavailable.'));
    }
    const k = String(kind || '').trim();
    const id = String(packId || '').trim();
    if (!k) return;
    const res = await ctx.updateGlobalState(PRESET_PACK_STATE_NAMESPACE, (current) => {
        const doc = normalizePackStoreDoc(current);
        if (id) doc.activePackIds[k] = id;
        else delete doc.activePackIds[k];
        return doc;
    });
    assertGlobalStateOk(res, i18n('Failed to save active preset pack state'));
}

export function buildPresetPackFilename(pack) {
    const nameSlug = slugifyId(pack?.meta?.name || pack?.kind || 'preset-pack', 'preset-pack');
    const kindSlug = slugifyId(pack?.kind || 'bundle', 'bundle');
    return `${nameSlug}.${kindSlug}.luker-pack.json`;
}

export function serializePresetPack(pack) {
    return `${JSON.stringify(pack, null, 2)}\n`;
}
