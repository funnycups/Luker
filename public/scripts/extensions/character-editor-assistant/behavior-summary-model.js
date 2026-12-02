// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Pure live behavioral summary model for Character Editor Assistant.
// No DOM dependencies.

import { BUILTIN_PRESET_IDS } from '../../lib/builtin-presets.js';
import { formatPluginPresetDisplayName } from '../../lens-shared/preset-selectors.js';
import { normalizeToolCallRetryMax } from '../../lib/iter-tool-calling.js';
import { i18n as defaultTranslate } from './i18n.js';

/**
 * Builds the 1-row behavioral summary model for Character Editor Assistant
 * settings (fallback connection, fallback preset, tool-call retries, and
 * Workbench Settings precedence note).
 *
 * @param {object} [state]
 * @returns {object} SummaryModel
 */
export function buildCeaSummaryModel(state = {}) {
    const i18n = typeof state.i18n === 'function' ? state.i18n : defaultTranslate;
    const apiPreset = String(state.requestApiPresetName || '').trim();
    const presetDisplay = formatPluginPresetDisplayName(state.requestLlmPresetName, {
        defaultBuiltin: BUILTIN_PRESET_IDS.pluginOnly,
        userNames: Array.isArray(state.presets) ? state.presets : null,
        translate: i18n,
    });
    const retries = normalizeToolCallRetryMax(state.toolCallRetryMax, 2);

    return {
        tone: 'active',
        rows: [{
            role: i18n('Fallback AI'),
            template: i18n('Fallback AI uses ${requestApiPresetName} + ${requestLlmPresetName} with up to ${toolCallRetryMax} tool-call retries — Workbench → Settings overrides connection and preset inside Workbench.'),
            tokens: {
                requestApiPresetName: {
                    field: 'requestApiPresetName',
                    text: apiPreset || i18n('(Current API config)'),
                    tone: 'active',
                },
                requestLlmPresetName: {
                    field: 'requestLlmPresetName',
                    text: presetDisplay.text,
                    tone: presetDisplay.missing ? 'warn' : 'active',
                },
                toolCallRetryMax: {
                    field: 'toolCallRetryMax',
                    text: String(retries),
                    tone: retries > 0 ? 'active' : 'off',
                },
            },
        }],
        warnings: [],
        dormantFields: [],
    };
}
