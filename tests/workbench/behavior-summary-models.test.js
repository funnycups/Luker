/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test, expect, beforeAll, beforeEach, afterEach, jest } from '@jest/globals';
import { renderTemplateParts } from '../../public/scripts/lens-shared/behavior-summary.js';
import { BUILTIN_PRESET_REFS, CURRENT_PRESET_SENTINEL } from '../../public/scripts/lib/builtin-presets.js';
import { registerLensSharedLocaleData } from '../../public/scripts/lens-shared/locale-data.js';
import { ZH_CN as WB_ZH_CN, ZH_TW as WB_ZH_TW } from '../../public/scripts/extensions/workbench/i18n.js';
import { createSettingsPage } from '../../public/scripts/extensions/workbench/pages/settings.js';
import {
    buildWorkbenchAiSummary,
    buildWorkbenchQaSummary,
} from '../../public/scripts/extensions/workbench/model/behavior-summary-models.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CORE_LOCALES = {
    'zh-cn': JSON.parse(fs.readFileSync(path.join(ROOT, 'public/locales/zh-cn.json'), 'utf8')),
    'zh-tw': JSON.parse(fs.readFileSync(path.join(ROOT, 'public/locales/zh-tw.json'), 'utf8')),
};

function flushMicrotasks() {
    return new Promise(resolve => setTimeout(resolve, 0));
}

function renderModel(model) {
    expect(model).toBeTruthy();
    const rowTexts = (model.rows || []).map((row) => {
        const parts = renderTemplateParts(row.template, row.tokens);
        return {
            role: row.role,
            tone: row.tone || '',
            text: parts.map(p => p.textContent).join(''),
            parts,
        };
    });
    const warningTexts = (model.warnings || []).map((warn) => {
        const parts = renderTemplateParts(warn.template, warn.tokens);
        return {
            severity: warn.severity || 'warn',
            text: parts.map(p => p.textContent).join(''),
            parts,
        };
    });
    const fullText = [
        ...rowTexts.map(r => `${r.role}: ${r.text}`),
        ...warningTexts.map(w => w.text),
    ].join('\n');
    expect(fullText).not.toContain('NaN');
    expect(fullText).not.toContain('undefined');
    return {
        rowTexts,
        warningTexts,
        fullText,
        allParts: [...rowTexts.flatMap(r => r.parts), ...warningTexts.flatMap(w => w.parts)],
    };
}

function findTokenByField(model, fieldKey) {
    for (const row of model?.rows || []) {
        for (const tok of Object.values(row.tokens || {})) {
            if (tok?.field === fieldKey || (Array.isArray(tok?.field) && tok.field.includes(fieldKey))) {
                return tok;
            }
        }
    }
    return null;
}

function tokenFieldKeys(model) {
    const keys = new Set();
    for (const row of model?.rows || []) {
        for (const tok of Object.values(row.tokens || {})) {
            if (Array.isArray(tok?.field)) tok.field.forEach(k => keys.add(k));
            else if (tok?.field) keys.add(tok.field);
        }
    }
    for (const warn of model?.warnings || []) {
        for (const tok of Object.values(warn.tokens || {})) {
            if (Array.isArray(tok?.field)) tok.field.forEach(k => keys.add(k));
            else if (tok?.field) keys.add(tok.field);
        }
    }
    return keys;
}

function installLocale(locale) {
    const tables = {
        'zh-cn': { ...CORE_LOCALES['zh-cn'] },
        'zh-tw': { ...CORE_LOCALES['zh-tw'] },
    };
    registerLensSharedLocaleData((loc, data) => {
        tables[loc] = { ...(tables[loc] || {}), ...data };
    });
    tables['zh-cn'] = { ...(tables['zh-cn'] || {}), ...WB_ZH_CN };
    tables['zh-tw'] = { ...(tables['zh-tw'] || {}), ...WB_ZH_TW };
    globalThis.Luker = {
        getContext: () => ({
            getCurrentLocale: () => locale,
            translate: (text) => (locale === 'en' ? text : (tables[locale]?.[text] ?? text)),
            createScopedI18n: (scopedTables) => {
                const translate = (text, key = null) => {
                    const cur = globalThis.Luker?.getContext?.()?.getCurrentLocale?.() || 'en';
                    if (cur === 'en') return String(text ?? '');
                    const lookupKey = key || text;
                    const own = scopedTables?.[cur] && Object.hasOwn(scopedTables[cur], lookupKey) ? scopedTables[cur][lookupKey] : '';
                    if (own) return own;
                    return globalThis.Luker?.getContext?.()?.translate?.(text) ?? String(text ?? '');
                };
                const format = (template, ...values) => translate(template).replace(/\$\{(\d+)\}/g, (m, i) => (Number(i) < values.length ? String(values[Number(i)] ?? '') : m));
                const t = (strings, ...values) => {
                    const key = strings.reduce((r, s, i) => r + s + (values[i] !== undefined ? `\${${i}}` : ''), '');
                    return translate(key).replace(/\$\{(\d+)\}/g, (_m, i) => String(values[Number(i)] ?? ''));
                };
                const has = (k) => {
                    const cur = globalThis.Luker?.getContext?.()?.getCurrentLocale?.() || 'en';
                    return Boolean(scopedTables?.[cur] && Object.hasOwn(scopedTables[cur], k) && scopedTables[cur][k]);
                };
                return Object.freeze({ t, translate, format, has });
            },
        }),
    };
}

beforeAll(() => {
    if (!globalThis.requestAnimationFrame) {
        globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
    }
    if (!Element.prototype.scrollIntoView) {
        Element.prototype.scrollIntoView = () => {};
    }
});

beforeEach(() => {
    document.body.innerHTML = '';
    installLocale('en');
});

afterEach(() => {
    delete globalThis.Luker;
});

describe('buildWorkbenchAiSummary', () => {
    test('distinguishes reviewChanges modes, explicit vs fallback selections, and override counts structurally', () => {
        const previewModel = buildWorkbenchAiSummary({
            sharedConnection: 'OpenAI Main',
            sharedPreset: 'plugin-only',
            reviewChanges: true,
            targetOverrideCount: 0,
        });
        expect(previewModel.tone).toBe('active');
        expect(previewModel.warnings || []).toEqual([]);
        const previewRendered = renderModel(previewModel);
        expect(previewRendered.fullText).toContain('OpenAI Main');
        expect(previewRendered.fullText).toContain('plugin-only');
        expect(tokenFieldKeys(previewModel)).toEqual(new Set([
            'sharedConnection',
            'sharedPreset',
            'targetOverrides',
            'reviewChanges',
        ]));

        const directModel = buildWorkbenchAiSummary({
            sharedConnection: '',
            sharedPreset: '',
            reviewChanges: false,
            targetOverrideCount: 2,
        });
        expect(directModel.tone).toBe('active');
        const directRendered = renderModel(directModel);
        expect(directRendered.fullText).toContain('2');
        expect(directRendered.fullText).toContain('Default (Built-in plugin-only)');
        expect(directRendered.fullText).not.toContain('OpenAI Main');
        expect(directRendered.fullText).not.toBe(previewRendered.fullText);
        expect(findTokenByField(directModel, 'reviewChanges')?.text).not.toBe(findTokenByField(previewModel, 'reviewChanges')?.text);
    });

    test('displays Default (Built-in plugin-only) when empty and Follow active main preset for luker:current-preset without missing warnings', () => {
        const emptyModel = buildWorkbenchAiSummary({
            sharedConnection: '',
            sharedPreset: '',
            userPresets: [],
            reviewChanges: true,
            targetOverrideCount: 0,
        });
        expect(emptyModel.tone).toBe('active');
        expect(emptyModel.warnings).toEqual([]);
        expect(findTokenByField(emptyModel, 'sharedPreset')).toEqual({
            field: 'sharedPreset',
            text: 'Default (Built-in plugin-only)',
            tone: 'active',
        });

        const currentModel = buildWorkbenchAiSummary({
            sharedConnection: '',
            sharedPreset: CURRENT_PRESET_SENTINEL,
            userPresets: [],
            reviewChanges: true,
            targetOverrideCount: 0,
        });
        expect(currentModel.tone).toBe('active');
        expect(currentModel.warnings).toEqual([]);
        expect(findTokenByField(currentModel, 'sharedPreset')).toEqual({
            field: 'sharedPreset',
            text: 'Follow active main preset',
            tone: 'active',
        });

        const explicitBuiltinModel = buildWorkbenchAiSummary({
            sharedConnection: '',
            sharedPreset: BUILTIN_PRESET_REFS.pluginOnly,
            userPresets: [],
            reviewChanges: true,
            targetOverrideCount: 0,
        });
        expect(findTokenByField(explicitBuiltinModel, 'sharedPreset')).toEqual({
            field: 'sharedPreset',
            text: 'Built-in · plugin-only',
            tone: 'active',
        });

        const missingUserModel = buildWorkbenchAiSummary({
            sharedConnection: '',
            sharedPreset: 'DeletedPreset',
            userPresets: ['OtherPreset'],
            reviewChanges: true,
            targetOverrideCount: 0,
        });
        expect(findTokenByField(missingUserModel, 'sharedPreset')).toEqual({
            field: 'sharedPreset',
            text: 'DeletedPreset (missing)',
            tone: 'warn',
        });
    });

    test('renders cleanly in zh-cn and zh-tw with matching placeholders and translated output', () => {
        const enModel = buildWorkbenchAiSummary({
            sharedConnection: 'ConnA',
            sharedPreset: 'PresetA',
            reviewChanges: true,
            targetOverrideCount: 0,
        });
        const enText = renderModel(enModel).fullText;

        const m2En = buildWorkbenchAiSummary({
            sharedConnection: '',
            sharedPreset: CURRENT_PRESET_SENTINEL,
            userPresets: [],
            reviewChanges: true,
            targetOverrideCount: 0,
        });
        const enSentinelText = renderModel(m2En).fullText;

        for (const loc of ['zh-cn', 'zh-tw']) {
            installLocale(loc);
            const m0 = buildWorkbenchAiSummary({
                sharedConnection: 'ConnA',
                sharedPreset: 'PresetA',
                reviewChanges: true,
                targetOverrideCount: 0,
            });
            const r0 = renderModel(m0);
            expect(r0.fullText).toContain('ConnA');
            expect(r0.fullText).toContain('PresetA');
            expect(r0.fullText).not.toBe(enText);

            const m1 = buildWorkbenchAiSummary({
                sharedConnection: '',
                sharedPreset: '',
                userPresets: [],
                reviewChanges: false,
                targetOverrideCount: 1,
            });
            const r1 = renderModel(m1);
            expect(r1.fullText).toContain('1');
            expect(r1.fullText).toContain('plugin-only');
            expect(m1.warnings).toEqual([]);
            expect(r1.fullText).not.toBe(r0.fullText);

            const m2 = buildWorkbenchAiSummary({
                sharedConnection: '',
                sharedPreset: CURRENT_PRESET_SENTINEL,
                userPresets: [],
                reviewChanges: true,
                targetOverrideCount: 0,
            });
            const r2 = renderModel(m2);
            expect(m2.tone).toBe('active');
            expect(m2.warnings).toEqual([]);
            expect(r2.fullText).not.toBe(enSentinelText);
        }
    });
});

describe('buildWorkbenchQaSummary', () => {
    test('renders active summary for built-in default and custom system prompt override', () => {
        const defaultModel = buildWorkbenchQaSummary({ hasCustomPrompt: false });
        expect(defaultModel.tone).toBe('active');
        expect(defaultModel.warnings || []).toEqual([]);
        expect(defaultModel.dormantFields || []).toEqual([]);
        const renderedDefault = renderModel(defaultModel);
        expect(renderedDefault.fullText).toContain('built-in default prompt');
        expect(tokenFieldKeys(defaultModel)).toEqual(new Set(['qaSystemPrompt']));
        expect(findTokenByField(defaultModel, 'qaSystemPrompt')?.tone).toBe('off');

        const customModel = buildWorkbenchQaSummary({ hasCustomPrompt: true });
        expect(customModel.tone).toBe('active');
        expect(customModel.warnings || []).toEqual([]);
        const renderedCustom = renderModel(customModel);
        expect(renderedCustom.fullText).toContain('custom system prompt override');
        expect(findTokenByField(customModel, 'qaSystemPrompt')?.tone).toBe('active');
    });

    test('renders cleanly in zh-cn and zh-tw', () => {
        const enActive = renderModel(buildWorkbenchQaSummary({ hasCustomPrompt: false })).fullText;

        for (const loc of ['zh-cn', 'zh-tw']) {
            installLocale(loc);
            const active = buildWorkbenchQaSummary({ hasCustomPrompt: false });
            const rActive = renderModel(active);
            expect(rActive.fullText).not.toBe(enActive);
            expect(rActive.fullText.length).toBeGreaterThan(10);

            const custom = buildWorkbenchQaSummary({ hasCustomPrompt: true });
            const rCustom = renderModel(custom);
            expect(rCustom.fullText).not.toBe(rActive.fullText);
        }
    });
});

describe('workbench settings page behavioral summary wiring', () => {
    function makeApp(initialSettings) {
        let settings = JSON.parse(JSON.stringify(initialSettings));
        const app = {
            settings: () => settings,
            saveSettings: jest.fn((next) => { settings = next; }),
            toast: jest.fn(),
            iterateTargets: () => [
                { id: 'memory', label: 'Memory graph config', tone: 'memory' },
                { id: 'preset', label: 'Preset', tone: 'preset' },
            ],
            suggestRuleProviders: () => [],
            source: {
                listAiChoices: jest.fn(async () => ({
                    connections: ['ConnA', 'ConnB'],
                    presets: ['PresetA'],
                    errors: {},
                })),
                promptInfo: jest.fn(async () => ({ from: 'Built-in', custom: false, text: 'prompt' })),
            },
        };
        return { app, getSettings: () => settings };
    }

    test('mounts AI and Q&A summary cards, removes redundant static AI intro, and updates live on control changes', async () => {
        const { app, getSettings } = makeApp({
            ai: { default: { connection: '', preset: '' } },
            reviewChanges: true,
            ask: {
                sources: { inspector: true, frontLogs: true, serverLogs: true, content: true, plugins: true },
                floors: 2,
                previewBeforeSend: false,
                redact: true,
            },
            rules: {},
            dismissed: {},
        });

        const page = createSettingsPage(app);
        document.body.appendChild(page.el);
        page.show();
        await flushMicrotasks();

        const aiCard = page.el.querySelector('[data-bsum-id="wb-ai-settings"]');
        const qaCard = page.el.querySelector('[data-bsum-id="wb-qa-settings"]');
        expect(aiCard).toBeTruthy();
        expect(qaCard).toBeTruthy();

        const initialAiText = aiCard.textContent;
        expect(initialAiText).toContain('Default (Built-in plugin-only)');

        const presetSelect = page.el.querySelector('[data-field-key="sharedPreset"] select');
        expect(presetSelect).toBeTruthy();
        presetSelect.value = CURRENT_PRESET_SENTINEL;
        presetSelect.dispatchEvent(new Event('change'));
        expect(aiCard.textContent).toContain('Follow active main preset');
        expect(aiCard.textContent).not.toContain('(missing)');

        // Changing shared connection select updates AI summary live
        const connSelect = page.el.querySelector('[data-field-key="sharedConnection"] select');
        expect(connSelect).toBeTruthy();
        connSelect.value = 'ConnA';
        connSelect.dispatchEvent(new Event('change'));
        expect(aiCard.textContent).toContain('ConnA');

        // Toggling reviewChanges checkbox updates AI summary live without losing focus
        const reviewCheck = page.el.querySelector('[data-field-key="reviewChanges"]');
        expect(reviewCheck).toBeTruthy();
        const beforeReviewToggle = aiCard.textContent;
        reviewCheck.focus();
        reviewCheck.click();
        expect(document.activeElement).toBe(reviewCheck);
        expect(aiCard.textContent).not.toBe(beforeReviewToggle);
        expect(getSettings().reviewChanges).toBe(false);

        // Clicking targetOverrides token opens the targets <details> block
        const targetsDetails = page.el.querySelector('details[data-field-key="targetOverrides"]');
        expect(targetsDetails.open).toBe(false);
        const overrideTok = aiCard.querySelector('button[data-bsum-fields="targetOverrides"]');
        overrideTok.click();
        expect(targetsDetails.open).toBe(true);

        // Changing a per-target override updates targetOverrideCount in AI summary
        const targetSelect = targetsDetails.querySelector('tbody select');
        const beforeOverrideText = aiCard.textContent;
        targetSelect.value = 'ConnB';
        targetSelect.dispatchEvent(new Event('change'));
        expect(aiCard.textContent).not.toBe(beforeOverrideText);
        expect(aiCard.textContent).toContain('1');

        // Legacy sources checkboxes and qaRedact toggle are removed
        expect(page.el.querySelector('[data-field-key="qaRedact"]')).toBeNull();
        expect(page.el.querySelector('[data-field-key="qaSources"]')).toBeNull();

        // Editing custom system prompt override updates Q&A summary live
        const promptTextarea = page.el.querySelector('[data-field-key="qaSystemPrompt"] textarea');
        expect(promptTextarea).toBeTruthy();
        expect(qaCard.textContent).toContain('built-in default prompt');
        promptTextarea.value = 'Custom engineer prompt';
        promptTextarea.dispatchEvent(new Event('change'));
        expect(qaCard.textContent).toContain('custom system prompt override');
        expect(getSettings().ask.systemPrompt).toBe('Custom engineer prompt');

        page.destroy();
        page.el.remove();
    });
});
