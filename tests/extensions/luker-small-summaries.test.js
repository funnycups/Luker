/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect } from '@jest/globals';
import { renderTemplateParts } from '../../public/scripts/lens-shared/behavior-summary.js';
import {
    buildCardAppSummaryModel,
} from '../../public/scripts/extensions/card-app/behavior-summary-model.js';
import {
    buildHookOrderSummaryModel,
} from '../../public/scripts/extensions/hook-order/behavior-summary-model.js';

function renderModel(model) {
    expect(model).toBeTruthy();
    const rowTexts = (model.rows || []).map((row) => {
        const parts = renderTemplateParts(row.template, row.tokens);
        return {
            role: row.role,
            tone: row.tone || '',
            text: parts.map((p) => p.textContent).join(''),
            parts,
        };
    });
    const warningTexts = (model.warnings || []).map((warn) => {
        const parts = renderTemplateParts(warn.template, warn.tokens);
        return {
            severity: warn.severity || 'warn',
            text: parts.map((p) => p.textContent).join(''),
            parts,
        };
    });
    const fullText = [
        ...rowTexts.map((r) => `${r.role}: ${r.text}`),
        ...warningTexts.map((w) => w.text),
    ].join('\n');
    expect(fullText).not.toContain('NaN');
    expect(fullText).not.toContain('undefined');
    return { rowTexts, warningTexts, fullText };
}

function tokenFieldKeys(model) {
    const keys = new Set();
    for (const row of model?.rows || []) {
        for (const tok of Object.values(row.tokens || {})) {
            if (Array.isArray(tok?.field)) tok.field.forEach((k) => keys.add(k));
            else if (tok?.field) keys.add(tok.field);
        }
    }
    for (const warn of model?.warnings || []) {
        for (const tok of Object.values(warn.tokens || {})) {
            if (Array.isArray(tok?.field)) tok.field.forEach((k) => keys.add(k));
            else if (tok?.field) keys.add(tok.field);
        }
    }
    return keys;
}

describe('buildCardAppSummaryModel', () => {
    test('reports auto-apply state, retry count, and Workbench API & Feature Presets routing note', () => {
        const model = buildCardAppSummaryModel({
            toolCallRetryMax: 2,
            autoApprove: false,
        });

        expect(model.tone).toBe('active');
        expect(model.rows).toHaveLength(1);
        expect(model.warnings).toEqual([]);
        expect(model.dormantFields).toEqual([]);
        expect(tokenFieldKeys(model)).toEqual(new Set(['autoApprove', 'toolCallRetryMax']));

        const { fullText } = renderModel(model);
        expect(fullText).toContain('2');
        expect(fullText).toContain('Workbench → API & Feature Presets');
    });

    test('reports retry tones without upper cap and reflects auto-apply toggle', () => {
        const zeroModel = buildCardAppSummaryModel({ toolCallRetryMax: 0, autoApprove: true });
        expect(zeroModel.rows[0].tokens.toolCallRetryMax.text).toBe('0');
        expect(zeroModel.rows[0].tokens.toolCallRetryMax.tone).toBe('off');
        expect(zeroModel.rows[0].tokens.autoApprove.tone).toBe('warn');

        const uncappedModel = buildCardAppSummaryModel({ toolCallRetryMax: 99 });
        expect(uncappedModel.rows[0].tokens.toolCallRetryMax.text).toBe('99');
        expect(uncappedModel.rows[0].tokens.toolCallRetryMax.tone).toBe('active');

        const negativeModel = buildCardAppSummaryModel({ toolCallRetryMax: -5 });
        expect(negativeModel.rows[0].tokens.toolCallRetryMax.text).toBe('0');
        expect(negativeModel.rows[0].tokens.toolCallRetryMax.tone).toBe('off');
    });

    test('routes template and role labels through the provided i18n function', () => {
        const model = buildCardAppSummaryModel({
            toolCallRetryMax: 1,
            i18n: (s) => `[T]${s}`,
        });
        expect(model.rows[0].role).toMatch(/^\[T\]/);
        expect(model.rows[0].template).toMatch(/^\[T\]/);
    });
});

describe('buildHookOrderSummaryModel', () => {
    test('zero detected hooks renders dormant state', () => {
        const model = buildHookOrderSummaryModel({
            hooks: [
                { eventName: 'message_sent', discoveredPlugins: [], customOrder: [] },
                { eventName: 'message_received', discoveredPlugins: [], customOrder: [] },
            ],
        });

        expect(model.tone).toBe('dormant');
        expect(model.rows).toHaveLength(1);
        expect(model.rows[0].tone).toBe('off');
        const { fullText } = renderModel(model);
        expect(fullText).toContain('0');
        expect(model.rows[0].tokens.detectedCount.field).toBeNull();
    });

    test('detected hooks with 0 custom orders renders active state distinct from custom-ordered state', () => {
        const defaultOnly = buildHookOrderSummaryModel({
            hooks: [
                { eventName: 'message_sent', discoveredPlugins: ['ext-a', 'ext-b'], customOrder: [] },
                { eventName: 'message_received', discoveredPlugins: ['ext-c'], customOrder: [] },
                { eventName: 'chat_changed', discoveredPlugins: [], customOrder: [] },
            ],
        });

        expect(defaultOnly.tone).toBe('active');
        expect(defaultOnly.rows).toHaveLength(1);
        const { fullText } = renderModel(defaultOnly);
        expect(fullText).toContain('2');
        expect(defaultOnly.rows[0].tokens.detectedCount.text).toBe('2');
        expect(defaultOnly.rows[0].tokens.customCount).toBeUndefined();
    });

    test('detected hooks with N custom orders report custom vs detected default counts', () => {
        const model = buildHookOrderSummaryModel({
            hooks: [
                { eventName: 'message_sent', discoveredPlugins: ['ext-a', 'ext-b'], customOrder: ['ext-b', 'ext-a'] },
                { eventName: 'message_received', discoveredPlugins: ['ext-c', 'ext-d'], customOrder: ['ext-d', 'ext-c'] },
                { eventName: 'message_edited', discoveredPlugins: ['ext-e'], customOrder: [] },
            ],
        });

        expect(model.tone).toBe('active');
        expect(model.rows).toHaveLength(1);
        const { fullText } = renderModel(model);
        expect(fullText).toContain('3');
        expect(fullText).toContain('2');
        expect(fullText).toContain('1');
        expect(model.rows[0].tokens.customCount.text).toBe('2');
        expect(model.rows[0].tokens.defaultCount.text).toBe('1');
    });
});
