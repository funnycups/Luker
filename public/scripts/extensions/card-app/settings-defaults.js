// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

/**
 * Lightweight CardApp settings schema & legacy migration without eagerly
 * bundling the ~105 KB CardApp Studio system prompt string into first paint.
 * The full studio prompt remains in `defaults.js` and is loaded on demand when
 * CardApp Studio opens or when resetting the prompt to default.
 */

import { normalizeToolCallRetryMax } from '../../lib/iter-tool-calling.js';
import { sanitizeAllowedCardApps } from './trust.js';

export const MODULE_NAME = 'card_app';

export const LIGHTWEIGHT_DEFAULT_SETTINGS = Object.freeze({
    toolCallRetryMax: 2,
    autoApprove: false,
    allowedApps: Object.freeze([]),
});

function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function trimString(value) {
    return typeof value === 'string' ? value.trim() : '';
}

/**
 * Runs lightweight CardApp settings normalization and legacy AI slot migration
 * without forcing the full CardApp Studio default prompt into memory on boot.
 *
 * @param {any} extensionSettings
 * @returns {{ mutated: boolean }}
 */
export function migrateLegacyCardAppSlotsLightweight(extensionSettings) {
    if (!isPlainObject(extensionSettings)) {
        return { mutated: false };
    }
    let mutated = false;
    if (!isPlainObject(extensionSettings[MODULE_NAME])) {
        extensionSettings[MODULE_NAME] = {
            ...LIGHTWEIGHT_DEFAULT_SETTINGS,
            allowedApps: [],
        };
        mutated = true;
    }
    const target = extensionSettings[MODULE_NAME];

    const ensureWorkbenchStudioSlot = () => {
        if (!isPlainObject(extensionSettings.workbench)) {
            extensionSettings.workbench = isPlainObject(extensionSettings.luker_workbench)
                ? JSON.parse(JSON.stringify(extensionSettings.luker_workbench))
                : {};
        }
        if (!isPlainObject(extensionSettings.workbench.ai)) {
            extensionSettings.workbench.ai = {};
        }
        if (!isPlainObject(extensionSettings.workbench.ai['card-app-studio'])) {
            extensionSettings.workbench.ai['card-app-studio'] = {};
        }
        return extensionSettings.workbench.ai['card-app-studio'];
    };

    const existingStudioSlot = () => {
        const wb = isPlainObject(extensionSettings.workbench)
            ? extensionSettings.workbench
            : (isPlainObject(extensionSettings.luker_workbench) ? extensionSettings.luker_workbench : null);
        return isPlainObject(wb?.ai) && isPlainObject(wb.ai['card-app-studio']) ? wb.ai['card-app-studio'] : null;
    };

    const fillStudioSlot = (conn, preset) => {
        const current = existingStudioSlot();
        const writeConn = Boolean(conn) && !trimString(current?.connection);
        const writePreset = Boolean(preset) && !trimString(current?.preset);
        if (!writeConn && !writePreset) return;
        const slot = ensureWorkbenchStudioSlot();
        if (writeConn) slot.connection = conn;
        if (writePreset) slot.preset = preset;
        mutated = true;
    };

    const legacyCardAppConn = trimString(target.studioApiPresetName);
    const legacyCardAppPreset = trimString(target.studioLlmPresetName);
    if (legacyCardAppConn || legacyCardAppPreset) {
        fillStudioSlot(legacyCardAppConn, legacyCardAppPreset);
    }
    if (Object.hasOwn(target, 'studioApiPresetName')) {
        delete target.studioApiPresetName;
        mutated = true;
    }
    if (Object.hasOwn(target, 'studioLlmPresetName')) {
        delete target.studioLlmPresetName;
        mutated = true;
    }

    if (target.migratedFromLegacyCea === true) {
        return { mutated };
    }

    const legacyCea = isPlainObject(extensionSettings.character_editor_assistant)
        ? extensionSettings.character_editor_assistant
        : null;
    const legacyWbCard = isPlainObject(extensionSettings.workbench?.ai?.card)
        ? extensionSettings.workbench.ai.card
        : (isPlainObject(extensionSettings.luker_workbench?.ai?.card) ? extensionSettings.luker_workbench.ai.card : null);

    if (legacyCea) {
        if (typeof legacyCea.cardAppStudioSystemPrompt === 'string' && legacyCea.cardAppStudioSystemPrompt.trim()) {
            const currentPrompt = trimString(target.cardAppStudioSystemPrompt);
            if (!currentPrompt && target.cardAppStudioSystemPrompt !== legacyCea.cardAppStudioSystemPrompt) {
                target.cardAppStudioSystemPrompt = legacyCea.cardAppStudioSystemPrompt;
                mutated = true;
            }
        }
        if (typeof legacyCea.autoApprove === 'boolean' && target.autoApprove !== legacyCea.autoApprove) {
            target.autoApprove = legacyCea.autoApprove;
            mutated = true;
        }
        if (legacyCea.toolCallRetryMax !== undefined) {
            const nextRetry = normalizeToolCallRetryMax(legacyCea.toolCallRetryMax, LIGHTWEIGHT_DEFAULT_SETTINGS.toolCallRetryMax);
            if (target.toolCallRetryMax !== nextRetry) {
                target.toolCallRetryMax = nextRetry;
                mutated = true;
            }
        }
    }

    const migratedConn = trimString(legacyWbCard?.connection) || trimString(legacyCea?.requestApiPresetName);
    const migratedPreset = trimString(legacyWbCard?.preset) || trimString(legacyCea?.requestLlmPresetName);
    if (migratedConn || migratedPreset) {
        fillStudioSlot(migratedConn, migratedPreset);
    }

    if (legacyCea || legacyWbCard) {
        target.migratedFromLegacyCea = true;
        mutated = true;
    }
    if (isPlainObject(extensionSettings.workbench?.ai) && Object.prototype.hasOwnProperty.call(extensionSettings.workbench.ai, 'card')) {
        delete extensionSettings.workbench.ai.card;
        mutated = true;
    }
    if (isPlainObject(extensionSettings.luker_workbench?.ai) && Object.prototype.hasOwnProperty.call(extensionSettings.luker_workbench.ai, 'card')) {
        delete extensionSettings.luker_workbench.ai.card;
        mutated = true;
    }

    return { mutated };
}

export function ensureCardAppSettingsLightweight(ctx = globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null) {
    const extensionSettings = ctx?.extensionSettings;
    if (!isPlainObject(extensionSettings)) {
        return {
            ...LIGHTWEIGHT_DEFAULT_SETTINGS,
            allowedApps: [],
        };
    }
    const hadBucket = isPlainObject(extensionSettings[MODULE_NAME]);
    const migrated = migrateLegacyCardAppSlotsLightweight(extensionSettings);
    const settings = extensionSettings[MODULE_NAME];
    let mutated = !hadBucket || migrated.mutated;

    const normalizedRetry = normalizeToolCallRetryMax(settings.toolCallRetryMax, LIGHTWEIGHT_DEFAULT_SETTINGS.toolCallRetryMax);
    if (settings.toolCallRetryMax !== normalizedRetry) {
        settings.toolCallRetryMax = normalizedRetry;
        mutated = true;
    }
    if (typeof settings.autoApprove !== 'boolean') {
        settings.autoApprove = Boolean(LIGHTWEIGHT_DEFAULT_SETTINGS.autoApprove);
        mutated = true;
    }
    const sanitizedAllowed = sanitizeAllowedCardApps(settings.allowedApps);
    if (!Array.isArray(settings.allowedApps)
        || settings.allowedApps.length !== sanitizedAllowed.length
        || settings.allowedApps.some((item, index) => item !== sanitizedAllowed[index])) {
        settings.allowedApps = sanitizedAllowed;
        mutated = true;
    }
    if (mutated) {
        ctx?.saveSettingsDebounced?.();
    }
    return settings;
}
