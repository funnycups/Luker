// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Pure live behavioral summary model for Character Editor Assistant.
// No DOM dependencies.

import { normalizeToolCallRetryMax } from '../../lib/iter-tool-calling.js';
import { i18n as defaultTranslate } from './i18n.js';

/**
 * Builds the 1-row behavioral summary model for Character Editor Assistant
 * settings (tool-call retries and Workbench Settings AI routing note).
 *
 * @param {object} [state]
 * @returns {object} SummaryModel
 */
export function buildCeaSummaryModel(state = {}) {
    const i18n = typeof state.i18n === 'function' ? state.i18n : defaultTranslate;
    const retries = normalizeToolCallRetryMax(state.toolCallRetryMax, 2);

    return {
        tone: 'active',
        rows: [{
            role: i18n('Iteration AI'),
            template: i18n('Up to ${toolCallRetryMax} tool-call retries — AI connection and preset are configured in Workbench → Settings.'),
            tokens: {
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
