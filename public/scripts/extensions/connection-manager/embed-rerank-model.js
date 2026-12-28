// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Embed/Rerank profile — pure state transitions and transaction helpers.
//
// Isolates secret-id cleanup across source switches, inline profile edit
// normalization (including strict-secret-id derivation), and transactional
// delete-with-rollback logic from DOM and storage IO so both `embed-rerank.js`
// and unit tests exercise the exact same zero-DOM implementation.

import {
    EMBED_MODE,
    getEmbeddingSourceDef,
    getRerankSourceDef,
    normalizeEmbedRerankProfile,
} from './embed-rerank-core.js';

/**
 * Extract normalized secret items for a given secret key from a secret-state map.
 *
 * @param {string} secretKey
 * @param {Record<string, any> | null | undefined} secretState
 * @returns {Array<{ id: string, label: string, active: boolean }>}
 */
export function readSecretsForKey(secretKey, secretState) {
    const list = secretKey && secretState && Object.hasOwn(secretState, secretKey)
        ? secretState[secretKey]
        : null;
    if (!Array.isArray(list)) return [];
    return list
        .map(item => ({
            id: String(item?.id || ''),
            label: String(item?.label || ''),
            active: Boolean(item?.active),
        }))
        .filter(item => item.id);
}

/**
 * Resolve the secret picker options and selected value for an embed/rerank source.
 * When `allowOrphan` is false (e.g. during a source switch), stale cross-source
 * secret IDs are dropped instead of being injected as orphan options.
 *
 * @param {object} params
 * @param {'embed'|'rerank'} params.mode
 * @param {string} params.sourceId
 * @param {string} [params.currentSecretId='']
 * @param {Record<string, any> | null | undefined} [params.secretState]
 * @param {boolean} [params.allowOrphan=false]
 * @returns {{ hasSecretKey: boolean, items: Array<{ id: string, label: string, active: boolean }>, selectedValue: string, orphanValue: string | null }}
 */
export function resolveSecretSelectionForSource({
    mode,
    sourceId,
    currentSecretId = '',
    secretState = {},
    allowOrphan = false,
}) {
    const sourceDef = mode === EMBED_MODE
        ? getEmbeddingSourceDef(sourceId)
        : getRerankSourceDef(sourceId);
    if (!sourceDef?.secretKey) {
        return {
            hasSecretKey: false,
            items: [],
            selectedValue: '',
            orphanValue: null,
        };
    }

    const items = readSecretsForKey(sourceDef.secretKey, secretState);
    const currentValue = String(currentSecretId || '');
    if (currentValue && items.some(item => item.id === currentValue)) {
        return {
            hasSecretKey: true,
            items,
            selectedValue: currentValue,
            orphanValue: null,
        };
    }
    if (allowOrphan && currentValue) {
        return {
            hasSecretKey: true,
            items,
            selectedValue: currentValue,
            orphanValue: currentValue,
        };
    }
    return {
        hasSecretKey: true,
        items,
        selectedValue: '',
        orphanValue: null,
    };
}

/**
 * Compute source-view state transition and clean up stale cross-source
 * `secret-id` references on the profile when switching sources.
 *
 * @param {object} params
 * @param {'embed'|'rerank'} params.mode
 * @param {Record<string, any>} params.profile
 * @param {string} params.previousSourceId
 * @param {string} params.nextSourceId
 * @param {string} [params.currentModel='']
 * @param {Record<string, any> | null | undefined} [params.secretState]
 * @param {boolean} [params.isSourceSwitch=false]
 * @returns {{
 *   sourceId: string,
 *   sourceChanged: boolean,
 *   sourceDef: Record<string, any> | null,
 *   secretSelection: { hasSecretKey: boolean, items: Array<{ id: string, label: string, active: boolean }>, selectedValue: string, orphanValue: string | null },
 *   defaultModelToFill: string | null,
 * }}
 */
export function applySourceSwitchToProfile({
    mode,
    profile,
    previousSourceId,
    nextSourceId,
    currentModel = '',
    secretState = {},
    isSourceSwitch = false,
}) {
    const sourceId = String(nextSourceId || '');
    const sourceChanged = Boolean(isSourceSwitch && sourceId !== String(previousSourceId || ''));
    const sourceDef = mode === EMBED_MODE
        ? getEmbeddingSourceDef(sourceId)
        : getRerankSourceDef(sourceId);

    const secretSelection = resolveSecretSelectionForSource({
        mode,
        sourceId,
        currentSecretId: profile?.['secret-id'] || '',
        secretState,
        allowOrphan: !sourceChanged,
    });

    if (sourceChanged && !String(secretSelection.selectedValue || '').trim()) {
        delete profile['secret-id'];
    }

    const defaultModelToFill = sourceDef && !String(currentModel || '').trim() && sourceDef.defaultModel
        ? sourceDef.defaultModel
        : null;

    return {
        sourceId,
        sourceChanged,
        sourceDef,
        secretSelection,
        defaultModelToFill,
    };
}

/**
 * Validate name uniqueness, normalize form values (including `strict-secret-id`
 * derivation/clearing), and update the profile object in place.
 *
 * @param {object} params
 * @param {'embed'|'rerank'} params.mode
 * @param {Record<string, any>} params.profile
 * @param {Record<string, any>} params.values
 * @param {Array<Record<string, any>>} [params.existingProfiles=[]]
 * @returns {{ ok: true, oldProfile: Record<string, any>, profile: Record<string, any> } | { ok: false, reason: 'empty_name' | 'duplicate_name' }}
 */
export function applyInlineProfileChanges({
    mode,
    profile,
    values,
    existingProfiles = [],
}) {
    const newName = String(values?.name || '').trim();
    if (!newName) {
        return { ok: false, reason: 'empty_name' };
    }
    const conflict = existingProfiles.some(p => p && p.id !== profile.id && p.name === newName);
    if (conflict) {
        return { ok: false, reason: 'duplicate_name' };
    }

    const next = normalizeEmbedRerankProfile(mode, {
        ...values,
        name: newName,
        source: String(values?.source || '').trim(),
    });

    const oldProfile = structuredClone(profile);
    if (!oldProfile.mode) oldProfile.mode = mode;
    for (const key of Object.keys(profile)) {
        if (key !== 'id' && key !== 'mode' && !Object.hasOwn(next, key)) {
            delete profile[key];
        }
    }
    Object.assign(profile, next);

    return { ok: true, oldProfile, profile };
}

/**
 * Delete an embed/rerank profile with optional confirmation and atomic rollback
 * if settings persistence fails or rejects.
 *
 * @param {object} params
 * @param {() => Array<Record<string, any>>} params.getProfiles
 * @param {'embed'|'rerank'} params.mode
 * @param {string} params.profileId
 * @param {boolean} [params.skipConfirm=false]
 * @param {(profile: Record<string, any>) => Promise<boolean> | boolean} params.confirmDelete
 * @param {() => Promise<{ ok?: boolean } | null | undefined>} params.saveSettings
 * @param {(profile: Record<string, any>) => Promise<void> | void} params.onDeleted
 * @returns {Promise<boolean>}
 */
export async function deleteEmbedRerankProfileTransaction({
    getProfiles,
    mode,
    profileId,
    skipConfirm = false,
    confirmDelete,
    saveSettings,
    onDeleted,
}) {
    const profile = getProfiles().find(p => p && p.id === profileId && String(p.mode || '') === mode);
    if (!profile) return false;
    const confirmed = skipConfirm === true
        ? true
        : await confirmDelete(profile);
    const list = getProfiles();
    const idx = list.indexOf(profile);
    if (!confirmed || idx < 0) return false;

    list.splice(idx, 1);
    let saved;
    try {
        saved = await saveSettings();
    } catch {
        saved = { ok: false };
    }
    if (!saved?.ok) {
        list.splice(idx, 0, profile);
        return false;
    }
    await onDeleted(profile);
    return true;
}
