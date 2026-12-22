// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Pure live behavioral summary model for CardApp Studio settings.
// No DOM dependencies.

import { normalizeToolCallRetryMax } from '../../lib/iter-tool-calling.js';
import { i18n as defaultTranslate } from './i18n.js';

/**
 * Builds the 1-row behavioral summary model for CardApp Studio settings
 * (auto-apply mode, tool-call retries, and AI slot routing note).
 *
 * @param {object} [state]
 * @returns {object} SummaryModel
 */
export function buildCardAppSummaryModel(state = {}) {
    const i18n = typeof state.i18n === 'function' ? state.i18n : defaultTranslate;
    const retries = normalizeToolCallRetryMax(state.toolCallRetryMax, 2);
    const autoApprove = Boolean(state.autoApprove);
    const workbenchAvailable = state.workbenchAvailable !== false;

    return {
        tone: 'active',
        rows: [{
            role: i18n('CardApp Studio'),
            template: workbenchAvailable
                ? i18n('${autoApprove} — up to ${toolCallRetryMax} tool-call retries, with AI connection and preset configured in Workbench → API & Feature Presets.')
                : i18n('${autoApprove} — up to ${toolCallRetryMax} tool-call retries, with AI connection and preset configured below.'),
            tokens: {
                autoApprove: {
                    field: 'autoApprove',
                    text: autoApprove ? i18n('Auto-apply enabled') : i18n('Manual approval'),
                    tone: autoApprove ? 'warn' : 'active',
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
