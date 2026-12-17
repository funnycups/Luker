// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Scoped feature preset bundler for Workbench Preset Packs & Config Backups.
// Only bundles custom local-global OpenAI presets explicitly referenced by
// background features. Never auto-bundles the active main chat preset, never
// leaks card-bound presets into global packs, hydrates lazy `_summary` presets
// before reading, and installs imported presets with `{ select: false }`.

import {
    deepStripSecrets,
    exceedsMaxDepth,
    hasPrototypePollution,
    isPlainObject,
} from '../../../lens-shared/model/settings-backup.js';
import { stableFingerprint, stripExecutableCustomTools } from '../../../lens-shared/model/pack-utils.js';
import { isPortableCustomPresetRef, sanitizeFeaturePresetRef } from '../../../lens-shared/model/preset-refs.js';
import { i18n, i18nFormat } from '../i18n.js';

function sanitizePresetBody(rawBody, basePath, stripped = [], warnings = []) {
    const customToolPaths = [];
    const noTools = stripExecutableCustomTools(rawBody, basePath, customToolPaths);
    for (const p of customToolPaths) {
        if (!stripped.includes(p)) stripped.push(p);
    }
    if (customToolPaths.length > 0) {
        warnings.push(i18nFormat('Stripped executable customTools from preset: ${0}', customToolPaths.join(', ')));
    }
    const clean = deepStripSecrets(noTools, basePath, stripped, {
        stripLocalBindings: true,
        stripCustomTools: true,
    });
    if (isPlainObject(clean)) {
        delete clean._summary;
    }
    return clean;
}

async function readHydratedGlobalOpenAiPreset(ctx, rawName) {
    const name = sanitizeFeaturePresetRef(rawName);
    if (!isPortableCustomPresetRef(name)) return null;

    const ref = ctx?.presets?.resolveGlobalOnly?.(name);
    if (!ref) return null;

    let snap = ctx?.presets?.getStored?.(ref);
    let body = isPlainObject(snap?.body) ? snap.body : null;

    if (!body || body._summary) {
        if (typeof ctx?.ensurePresetHydrated === 'function') {
            const hydrated = await ctx.ensurePresetHydrated('openai', ref.name);
            snap = ctx?.presets?.getStored?.(ref);
            body = isPlainObject(snap?.body) && !snap.body._summary
                ? snap.body
                : (isPlainObject(hydrated) && !hydrated._summary ? hydrated : null);
        }
    }

    if (!isPlainObject(body) || body._summary) {
        return { canonicalName: ref.name, body: null };
    }
    return { canonicalName: ref.name, body };
}

function allocateImportedPresetName(ctx, baseName, allocated) {
    const exists = (candidate) => (
        allocated.has(candidate.toLowerCase())
        || Boolean(ctx?.presets?.resolveGlobalOnly?.(candidate))
    );
    let candidate = `${baseName} (imported)`;
    let idx = 2;
    while (exists(candidate)) {
        candidate = `${baseName} (imported ${idx})`;
        idx += 1;
    }
    return candidate;
}

/**
 * Collect sanitized bodies for custom global OpenAI presets explicitly
 * referenced by background features.
 *
 * @param {object} ctx
 * @param {string[]} refNames
 * @returns {Promise<{ featurePresets: Record<string, object>, missingRefs: string[], stripped: string[], warnings: string[] }>}
 */
export async function collectFeaturePresetsForExport(ctx, refNames = []) {
    const featurePresets = {};
    const missingRefs = [];
    const stripped = [];
    const warnings = [];
    const seenLower = new Set();

    for (const rawName of Array.isArray(refNames) ? refNames : []) {
        const name = sanitizeFeaturePresetRef(rawName);
        if (!isPortableCustomPresetRef(name)) continue;
        const lower = name.toLowerCase();
        if (seenLower.has(lower)) continue;
        seenLower.add(lower);

        const resolved = await readHydratedGlobalOpenAiPreset(ctx, name);
        if (!resolved || !resolved.body) {
            missingRefs.push(name);
            continue;
        }
        featurePresets[name] = sanitizePresetBody(resolved.body, `featurePresets.${name}`, stripped, warnings);
    }

    if (missingRefs.length > 0) {
        warnings.push(i18nFormat(
            'Referenced presets not found in the global library were not bundled: ${0}',
            missingRefs.join(', '),
        ));
    }

    return { featurePresets, missingRefs, stripped, warnings };
}

/**
 * Validate and sanitize an imported `featurePresets` map.
 *
 * @param {unknown} rawMap
 * @param {{ path?: string, errors?: object[], warnings?: string[], stripped?: string[] }} [opts]
 * @returns {Record<string, object> | null}
 */
export function validateFeaturePresetsMap(rawMap, { path = 'featurePresets', errors = [], warnings = [], stripped = [] } = {}) {
    if (rawMap === undefined || rawMap === null) return {};
    if (!isPlainObject(rawMap)) {
        errors.push({ code: 'invalid_feature_presets', path, message: i18n('Bundled feature presets must be an object map.') });
        return null;
    }
    if (hasPrototypePollution(rawMap)) {
        errors.push({ code: 'prototype_pollution', path, message: i18n('Unsafe property name detected in bundled feature presets.') });
        return null;
    }
    if (exceedsMaxDepth(rawMap)) {
        errors.push({ code: 'max_depth_exceeded', path, message: i18n('Bundled feature presets exceed maximum safe nesting depth.') });
        return null;
    }

    const out = {};
    for (const [rawKey, rawBody] of Object.entries(rawMap)) {
        const name = sanitizeFeaturePresetRef(rawKey);
        const entryPath = `${path}.${rawKey}`;
        if (!isPortableCustomPresetRef(name)) {
            errors.push({ code: 'invalid_preset_name', path: entryPath, message: i18nFormat('Invalid bundled preset name "${0}".', rawKey) });
            continue;
        }
        if (!isPlainObject(rawBody)) {
            errors.push({ code: 'invalid_preset_body', path: entryPath, message: i18nFormat('Bundled preset "${0}" must be an object.', name) });
            continue;
        }
        out[name] = sanitizePresetBody(rawBody, entryPath, stripped, warnings);
    }

    return errors.length === 0 ? out : null;
}

/**
 * Roll back newly created global OpenAI presets without switching the active
 * main chat preset.
 *
 * @param {object} ctx
 * @param {string[]} createdNames
 */
export async function rollbackInstalledFeaturePresets(ctx, createdNames = []) {
    if (!Array.isArray(createdNames) || createdNames.length === 0) return;
    const manager = ctx?.getPresetManager?.('openai');
    if (typeof manager?.deletePreset !== 'function') return;
    for (let i = createdNames.length - 1; i >= 0; i--) {
        const name = createdNames[i];
        try {
            await manager.deletePreset(name);
        } catch (err) {
            console.error(`[workbench/preset-pack] failed to roll back preset "${name}":`, err);
        }
    }
}

/**
 * Install bundled feature presets into the global OpenAI preset library with
 * `{ select: false }`. Reuses identical local presets verbatim and allocates
 * collision-safe `<name> (imported)` names when local content differs.
 *
 * @param {object} ctx
 * @param {Record<string, object>} featurePresets
 * @returns {Promise<{ remap: Record<string, string>, createdNames: string[], reused: string[], installed: string[] }>}
 */
export async function installBundledFeaturePresets(ctx, featurePresets = {}) {
    const remap = {};
    const createdNames = [];
    const reused = [];
    const installed = [];
    if (!isPlainObject(featurePresets) || Object.keys(featurePresets).length === 0) {
        return { remap, createdNames, reused, installed };
    }
    if (typeof ctx?.presets?.save !== 'function') {
        throw new Error(i18n('Preset storage API is unavailable.'));
    }

    const allocatedLower = new Set();
    try {
        for (const [rawName, rawBody] of Object.entries(featurePresets)) {
            const origName = sanitizeFeaturePresetRef(rawName);
            if (!isPortableCustomPresetRef(origName) || !isPlainObject(rawBody)) continue;

            const cleanBody = sanitizePresetBody(rawBody, `featurePresets.${origName}`);
            const incomingFp = stableFingerprint(cleanBody);
            const existing = await readHydratedGlobalOpenAiPreset(ctx, origName);

            if (existing?.body) {
                const existingFp = stableFingerprint(sanitizePresetBody(existing.body, `existing.${existing.canonicalName}`));
                if (existingFp === incomingFp) {
                    reused.push(origName);
                    allocatedLower.add(existing.canonicalName.toLowerCase());
                    if (existing.canonicalName !== origName) {
                        remap[origName] = existing.canonicalName;
                    }
                    continue;
                }
                const targetName = allocateImportedPresetName(ctx, origName, allocatedLower);
                const res = await ctx.presets.save(
                    { collection: 'openai', name: targetName, origin: { kind: 'global' } },
                    cleanBody,
                    { select: false },
                );
                if (!res || res.ok === false) {
                    throw new Error(i18nFormat('Failed to save bundled preset "${0}".', targetName));
                }
                const finalName = String(res.ref?.name || targetName);
                allocatedLower.add(finalName.toLowerCase());
                createdNames.push(finalName);
                installed.push(finalName);
                remap[origName] = finalName;
            } else {
                const targetName = allocatedLower.has(origName.toLowerCase())
                    ? allocateImportedPresetName(ctx, origName, allocatedLower)
                    : origName;
                const res = await ctx.presets.save(
                    { collection: 'openai', name: targetName, origin: { kind: 'global' } },
                    cleanBody,
                    { select: false },
                );
                if (!res || res.ok === false) {
                    throw new Error(i18nFormat('Failed to save bundled preset "${0}".', targetName));
                }
                const finalName = String(res.ref?.name || targetName);
                allocatedLower.add(finalName.toLowerCase());
                createdNames.push(finalName);
                installed.push(finalName);
                if (finalName !== origName) {
                    remap[origName] = finalName;
                }
            }
        }
    } catch (err) {
        await rollbackInstalledFeaturePresets(ctx, createdNames);
        throw err;
    }

    return { remap, createdNames, reused, installed };
}
