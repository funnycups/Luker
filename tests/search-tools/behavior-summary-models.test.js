/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect } from '@jest/globals';
import {
    renderTemplateParts,
} from '../../public/scripts/lens-shared/behavior-summary.js';
import {
    buildSearchToolsLorebookSummary,
    buildSearchToolsMainSummary,
} from '../../public/scripts/extensions/search-tools/behavior-summary-models.js';

const POSITIONS = {
    before: 0,
    after: 1,
    ANTop: 2,
    ANBottom: 3,
    atDepth: 4,
    EMTop: 5,
    EMBottom: 6,
};

const ROLES = {
    SYSTEM: 0,
    USER: 1,
    ASSISTANT: 2,
};

function makeState(overrides = {}) {
    return {
        enabled: false,
        preRequestEnabled: false,
        provider: 'ddg',
        hasApiKey: true,
        baseUrl: '',
        defaultMaxResults: 8,
        defaultVisitMaxChars: 4000,
        agentApiPresetName: '',
        agentPresetName: '',
        includeWorldInfoWithPreset: true,
        toolCallRetryMax: 2,
        agentSystemPrompt: 'Research prompt',
        lorebookPosition: POSITIONS.atDepth,
        lorebookDepth: 9999,
        lorebookRole: ROLES.SYSTEM,
        lorebookEntryOrder: 9800,
        positions: POSITIONS,
        roles: ROLES,
        ...overrides,
    };
}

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
    return {
        rowTexts,
        warningTexts,
        fullText,
    };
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

describe('buildSearchToolsMainSummary (2x2 matrix + warnings)', () => {
    test('quadrant 1 (both off): dormant tone, keeps provider fields active, dims agent fields', () => {
        const model = buildSearchToolsMainSummary(makeState({
            enabled: false,
            preRequestEnabled: false,
            provider: 'ddg',
            defaultMaxResults: 8,
            defaultVisitMaxChars: 4000,
        }));
        expect(model.tone).toBe('dormant');
        expect(model.warnings).toEqual([]);
        expect(model.dormantFields).toEqual(expect.arrayContaining([
            'agentApiPresetName',
            'agentPresetName',
            'includeWorldInfoWithPreset',
            'toolCallRetryMax',
            'agentSystemPrompt',
        ]));
        expect(model.dormantFields).not.toContain('provider');
        expect(model.dormantFields).not.toContain('defaultMaxResults');
        expect(model.dormantFields).not.toContain('defaultVisitMaxChars');

        const rendered = renderModel(model);
        expect(rendered.fullText).toContain('8');
        expect(rendered.fullText).toContain('4000');
        expect(rendered.rowTexts[0].tone).toBe('off');
        expect(rendered.rowTexts[1].tone).toBe('off');
        expect(tokenFieldKeys(model)).toEqual(new Set([
            'enabled',
            'preRequestEnabled',
            'provider',
            'defaultMaxResults',
            'defaultVisitMaxChars',
        ]));
    });

    test('quadrant 2 (enabled only): main model active, pre-request agent off & dimmed', () => {
        const truncated = buildSearchToolsMainSummary(makeState({
            enabled: true,
            preRequestEnabled: false,
            defaultMaxResults: 10,
            defaultVisitMaxChars: 4000,
        }));
        const model = buildSearchToolsMainSummary(makeState({
            enabled: true,
            preRequestEnabled: false,
            defaultMaxResults: 10,
            defaultVisitMaxChars: 0,
        }));
        expect(model.tone).toBe('active');
        expect(model.warnings).toEqual([]);
        expect(model.dormantFields).toEqual(expect.arrayContaining([
            'agentApiPresetName',
            'agentPresetName',
            'includeWorldInfoWithPreset',
            'toolCallRetryMax',
            'agentSystemPrompt',
        ]));

        const rendered = renderModel(model);
        expect(rendered.rowTexts[0].tone).not.toBe('off');
        expect(rendered.rowTexts[1].tone).toBe('off');
        expect(rendered.fullText).toContain('10');
        expect(rendered.rowTexts[2].text).not.toBe(renderModel(truncated).rowTexts[2].text);
    });

    test('defaults visit max chars to untruncated (off) and preserves limits above 50000', () => {
        const defaultModel = buildSearchToolsMainSummary({});
        const defaultTokens = defaultModel.rows.find(r => r.tokens?.defaultVisitMaxChars)?.tokens;
        expect(defaultTokens.defaultVisitMaxChars.tone).toBe('off');

        const largeModel = buildSearchToolsMainSummary({ defaultVisitMaxChars: 120000 });
        const largeTokens = largeModel.rows.find(r => r.tokens?.defaultVisitMaxChars)?.tokens;
        expect(largeTokens.defaultVisitMaxChars.text).toBe('120000');
    });

    test('quadrant 3 (preRequestEnabled only): main model off, pre-request agent active, no dormant fields', () => {
        const withWi = buildSearchToolsMainSummary(makeState({
            enabled: false,
            preRequestEnabled: true,
            agentApiPresetName: 'FastConn',
            agentPresetName: 'plugin-only',
            includeWorldInfoWithPreset: true,
            toolCallRetryMax: 3,
            agentSystemPrompt: 'Do research.',
        }));
        const model = buildSearchToolsMainSummary(makeState({
            enabled: false,
            preRequestEnabled: true,
            agentApiPresetName: 'FastConn',
            agentPresetName: 'plugin-only',
            includeWorldInfoWithPreset: false,
            toolCallRetryMax: 3,
            agentSystemPrompt: 'Do research.',
        }));
        expect(model.tone).toBe('active');
        expect(model.warnings).toEqual([]);
        expect(model.dormantFields).toEqual([]);

        const rendered = renderModel(model);
        expect(rendered.rowTexts[0].tone).toBe('off');
        expect(rendered.rowTexts[1].tone).not.toBe('off');
        expect(rendered.fullText).toContain('FastConn');
        expect(rendered.fullText).toContain('plugin-only');
        expect(rendered.fullText).toContain('3');
        expect(model.rows[1].tokens.includeWorldInfoWithPreset.text).not.toBe(withWi.rows[1].tokens.includeWorldInfoWithPreset.text);
        expect(tokenFieldKeys(model)).toEqual(new Set([
            'enabled',
            'preRequestEnabled',
            'agentApiPresetName',
            'agentPresetName',
            'includeWorldInfoWithPreset',
            'toolCallRetryMax',
            'provider',
            'defaultMaxResults',
            'defaultVisitMaxChars',
        ]));
    });

    test('quadrant 4 (both on): both active, shows non-empty fallback tokens when agent presets are blank', () => {
        const model = buildSearchToolsMainSummary(makeState({
            enabled: true,
            preRequestEnabled: true,
            agentApiPresetName: '',
            agentPresetName: '',
            includeWorldInfoWithPreset: true,
            toolCallRetryMax: 0,
            agentSystemPrompt: 'Valid prompt',
        }));
        expect(model.tone).toBe('active');
        expect(model.warnings).toEqual([]);
        expect(model.dormantFields).toEqual([]);

        const rendered = renderModel(model);
        expect(rendered.rowTexts[0].tone).not.toBe('off');
        expect(rendered.rowTexts[1].tone).not.toBe('off');
        expect(model.rows[1].tokens.agentApiPresetName.text.length).toBeGreaterThan(0);
        expect(model.rows[1].tokens.agentPresetName.text).toBe('Default (Built-in plugin-only)');
        expect(model.rows[1].tokens.agentPresetName.text).not.toContain('(Current preset)');
    });

    test('quadrant 4 preset display labels reflect built-in default, current-preset sentinel, and explicit override', () => {
        const emptyModel = buildSearchToolsMainSummary(makeState({
            enabled: true,
            preRequestEnabled: true,
            agentPresetName: '',
            agentSystemPrompt: 'Valid prompt',
        }));
        expect(emptyModel.rows[1].tokens.agentPresetName.text).toBe('Default (Built-in plugin-only)');

        const currentModel = buildSearchToolsMainSummary(makeState({
            enabled: true,
            preRequestEnabled: true,
            agentPresetName: 'luker:current-preset',
            agentSystemPrompt: 'Valid prompt',
        }));
        expect(currentModel.rows[1].tokens.agentPresetName.text).toBe('Follow active main preset');

        const builtinModel = buildSearchToolsMainSummary(makeState({
            enabled: true,
            preRequestEnabled: true,
            agentPresetName: 'luker:builtin:plugin-only',
            agentSystemPrompt: 'Valid prompt',
        }));
        expect(builtinModel.rows[1].tokens.agentPresetName.text).toBe('Built-in · plugin-only');
    });

    test('missing secret on keyed provider emits danger warning linking provider; configured secret clears it', () => {
        const missing = buildSearchToolsMainSummary(makeState({
            enabled: true,
            provider: 'brave',
            hasApiKey: false,
        }));
        expect(missing.tone).toBe('danger');
        expect(missing.warnings).toHaveLength(1);
        expect(missing.warnings[0].severity).toBe('danger');
        expect(tokenFieldKeys(missing).has('provider')).toBe(true);
        const renderedMissing = renderModel(missing);
        expect(renderedMissing.warningTexts[0].text.length).toBeGreaterThan(0);

        const configured = buildSearchToolsMainSummary(makeState({
            enabled: true,
            provider: 'brave',
            hasApiKey: true,
        }));
        expect(configured.tone).toBe('active');
        expect(configured.warnings).toEqual([]);

        // Keyless provider never triggers missing secret even if hasApiKey is false
        const ddg = buildSearchToolsMainSummary(makeState({
            enabled: true,
            provider: 'ddg',
            hasApiKey: false,
        }));
        expect(ddg.warnings).toEqual([]);
    });

    test('searxng with empty baseUrl emits danger warning linking provider and baseUrl; non-empty clears it', () => {
        const emptyUrl = buildSearchToolsMainSummary(makeState({
            enabled: false,
            preRequestEnabled: false,
            provider: 'searxng',
            baseUrl: '   ',
        }));
        expect(emptyUrl.tone).toBe('danger');
        expect(emptyUrl.warnings).toHaveLength(1);
        expect(emptyUrl.warnings[0].severity).toBe('danger');
        expect(tokenFieldKeys(emptyUrl).has('provider')).toBe(true);
        expect(tokenFieldKeys(emptyUrl).has('searxngBaseUrl')).toBe(true);
        renderModel(emptyUrl);

        const validUrl = buildSearchToolsMainSummary(makeState({
            enabled: false,
            preRequestEnabled: false,
            provider: 'searxng',
            baseUrl: 'https://search.example.org',
        }));
        expect(validUrl.tone).toBe('dormant');
        expect(validUrl.warnings).toEqual([]);
    });

    test('preRequestEnabled with empty agentSystemPrompt emits danger warning linking agentSystemPrompt', () => {
        const emptyPrompt = buildSearchToolsMainSummary(makeState({
            enabled: false,
            preRequestEnabled: true,
            agentSystemPrompt: '   \n  ',
        }));
        expect(emptyPrompt.tone).toBe('danger');
        expect(emptyPrompt.warnings).toHaveLength(1);
        expect(emptyPrompt.warnings[0].severity).toBe('danger');
        expect(tokenFieldKeys(emptyPrompt).has('agentSystemPrompt')).toBe(true);
        renderModel(emptyPrompt);

        // When preRequestEnabled is false, empty agentSystemPrompt does NOT emit danger warning
        const offEmptyPrompt = buildSearchToolsMainSummary(makeState({
            enabled: true,
            preRequestEnabled: false,
            agentSystemPrompt: '',
        }));
        expect(offEmptyPrompt.tone).toBe('active');
        expect(offEmptyPrompt.warnings).toEqual([]);
    });
});

describe('buildSearchToolsLorebookSummary (2x2 matrix + positions)', () => {
    test('both off: dormant tone and marks lorebook fields dormant', () => {
        const model = buildSearchToolsLorebookSummary(makeState({
            enabled: false,
            preRequestEnabled: false,
        }));
        expect(model.tone).toBe('dormant');
        expect(model.dormantFields).toEqual(expect.arrayContaining([
            'lorebookPosition',
            'lorebookDepth',
            'lorebookRole',
            'lorebookEntryOrder',
        ]));
        const rendered = renderModel(model);
        expect(rendered.rowTexts[0].tone).toBe('off');
    });

    test('enabled only: active with distinct template from preRequestEnabled', () => {
        const model = buildSearchToolsLorebookSummary(makeState({
            enabled: true,
            preRequestEnabled: false,
            lorebookPosition: POSITIONS.atDepth,
            lorebookDepth: 4,
            lorebookRole: ROLES.USER,
            lorebookEntryOrder: 9500,
        }));
        const preReqModel = buildSearchToolsLorebookSummary(makeState({
            enabled: false,
            preRequestEnabled: true,
            lorebookPosition: POSITIONS.atDepth,
            lorebookDepth: 4,
            lorebookRole: ROLES.USER,
            lorebookEntryOrder: 9500,
        }));
        expect(model.tone).toBe('active');
        expect(model.dormantFields).toEqual([]);
        const rendered = renderModel(model);
        expect(rendered.fullText).toContain('4');
        expect(rendered.fullText).toContain('9500');
        expect(rendered.fullText).not.toBe(renderModel(preReqModel).fullText);
    });

    test('preRequestEnabled active: atDepth includes depth and role tokens while non-atDepth omits them', () => {
        const atDepthModel = buildSearchToolsLorebookSummary(makeState({
            enabled: false,
            preRequestEnabled: true,
            lorebookPosition: POSITIONS.atDepth,
            lorebookDepth: 2,
            lorebookRole: ROLES.ASSISTANT,
            lorebookEntryOrder: 9800,
        }));
        expect(atDepthModel.tone).toBe('active');
        expect(atDepthModel.dormantFields).toEqual([]);
        expect(tokenFieldKeys(atDepthModel)).toEqual(new Set([
            'lorebookPosition',
            'lorebookDepth',
            'lorebookRole',
            'lorebookEntryOrder',
        ]));
        const atDepthText = renderModel(atDepthModel).fullText;
        expect(atDepthText).toContain('2');
        expect(atDepthText).toContain('9800');

        const afterModel = buildSearchToolsLorebookSummary(makeState({
            enabled: true,
            preRequestEnabled: true,
            lorebookPosition: POSITIONS.after,
            lorebookDepth: 99,
            lorebookRole: ROLES.ASSISTANT,
            lorebookEntryOrder: 777,
        }));
        expect(afterModel.tone).toBe('active');
        expect(tokenFieldKeys(afterModel)).toEqual(new Set([
            'lorebookPosition',
            'lorebookEntryOrder',
        ]));
        const afterText = renderModel(afterModel).fullText;
        expect(afterText).toContain('777');
        expect(afterText).not.toContain('99');
    });
});
