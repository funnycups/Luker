// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Pure live behavioral summary models for Workbench Settings (3A–3B).
// No DOM dependencies.

import { i18n, i18nFormat } from '../i18n.js';
import { formatPluginPresetDisplayName } from '../../../lens-shared/preset-selectors.js';

/**
 * 3A. Workbench AI & editing behavior summary.
 * Explicitly states Workbench AI never alters main chat replies or automatic
 * plugin tasks.
 */
export function buildWorkbenchAiSummary({
    sharedConnection = '',
    sharedPreset = '',
    userPresets = null,
    targetOverrideCount = 0,
} = {}) {
    const conn = String(sharedConnection || '').trim();
    const preset = String(sharedPreset || '').trim();
    const overrides = Math.max(0, Math.floor(Number(targetOverrideCount) || 0));
    const presetDisplay = formatPluginPresetDisplayName(preset, {
        defaultBuiltin: 'plugin-only',
        userNames: Array.isArray(userPresets) ? userPresets : null,
        translate: i18n,
    });

    const overrideTokenText = overrides === 0
        ? i18n('no per-target overrides')
        : (overrides === 1 ? i18n('1 target override') : i18nFormat('${0} target overrides', overrides));

    const scopeRow = {
        role: i18n('AI scope'),
        template: overrides === 0
            ? i18n('Workbench AI uses ${sharedConnection} + ${sharedPreset} (${targetOverrides}) and never alters main chat replies or automatic plugin tasks.')
            : i18n('Workbench AI uses ${sharedConnection} + ${sharedPreset} (${targetOverrides} set below) and never alters main chat replies or automatic plugin tasks.'),
        tokens: {
            sharedConnection: {
                field: 'sharedConnection',
                text: conn || i18n('Luker\'s current connection'),
                tone: 'active',
            },
            sharedPreset: {
                field: 'sharedPreset',
                text: presetDisplay.text,
                tone: presetDisplay.missing ? 'warn' : 'active',
            },
            targetOverrides: {
                field: 'targetOverrides',
                text: overrideTokenText,
                tone: overrides > 0 ? 'active' : 'off',
            },
        },
    };

    return {
        tone: 'active',
        rows: [scopeRow],
        warnings: [],
        dormantFields: [],
    };
}

/**
 * 3B. Unified Workbench Assistant behavior summary.
 */
export function buildWorkbenchQaSummary({
    hasCustomPrompt = false,
} = {}) {
    const isCustom = Boolean(hasCustomPrompt);

    const promptRow = {
        role: i18n('System prompt'),
        template: i18n('Workbench Assistant uses ${qaSystemPrompt} and automatically compacts long context while recording 3-way undoable diffs.'),
        tokens: {
            qaSystemPrompt: {
                field: 'qaSystemPrompt',
                text: isCustom ? i18n('custom system prompt override') : i18n('built-in default prompt'),
                tone: isCustom ? 'active' : 'off',
            },
        },
    };

    return {
        tone: 'active',
        rows: [promptRow],
        warnings: [],
        dormantFields: [],
    };
}
