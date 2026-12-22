/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeAll, beforeEach, afterEach, jest } from '@jest/globals';
import {
    renderTemplateParts,
} from '../../public/scripts/lens-shared/behavior-summary.js';
import {
    buildSearchToolsLorebookSummary,
    buildSearchToolsMainSummary,
} from '../../public/scripts/extensions/search-tools/behavior-summary-models.js';
import { createSearchToolsSettingsUi } from '../../public/scripts/extensions/search-tools/settings-ui.js';
import {
    SEARCH_PROVIDERS,
    getSearchProviderDefinition,
    normalizeFieldValue,
    normalizeProviderConfig,
} from '../../public/scripts/extensions/search-tools/providers.js';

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

/**
 * Minimal jQuery subset sufficient for Search Tools `settings-ui.js` inside jsdom.
 */
function installMinimalJQuery() {
    function wrap(elements) {
        const list = Array.from(elements || []).filter(Boolean);
        const api = Object.assign(list, {
            find(selector) {
                const found = [];
                for (const el of list) {
                    if (el.querySelectorAll) {
                        for (const match of el.querySelectorAll(selector)) {
                            if (!found.includes(match)) found.push(match);
                        }
                    }
                }
                return wrap(found);
            },
            html(value) {
                if (value === undefined) return list[0]?.innerHTML ?? '';
                for (const el of list) el.innerHTML = String(value);
                return api;
            },
            append(value) {
                for (const el of list) {
                    if (typeof value === 'string') el.insertAdjacentHTML('beforeend', value);
                    else if (value) el.appendChild(value);
                }
                return api;
            },
            text(value) {
                if (value === undefined) return list[0]?.textContent ?? '';
                for (const el of list) el.textContent = String(value);
                return api;
            },
            val(value) {
                if (value === undefined) return list[0]?.value ?? '';
                for (const el of list) el.value = String(value);
                return api;
            },
            prop(name, value) {
                if (value === undefined) return list[0]?.[name];
                for (const el of list) el[name] = value;
                return api;
            },
            data(key) {
                const attr = key.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
                return list[0]?.getAttribute(`data-${attr}`) ?? undefined;
            },
            toggle(show) {
                for (const el of list) el.style.display = show ? '' : 'none';
                return api;
            },
            on(events, selectorOrHandler, maybeHandler) {
                const selector = typeof selectorOrHandler === 'string' ? selectorOrHandler : null;
                const handler = selector ? maybeHandler : selectorOrHandler;
                const eventNames = String(events).split(/\s+/).filter(Boolean);
                for (const el of list) {
                    if (!el.__jqHandlers) el.__jqHandlers = [];
                    for (const rawName of eventNames) {
                        const [type, ns = ''] = rawName.split('.');
                        const listener = (event) => {
                            if (selector) {
                                const target = event.target instanceof Element ? event.target.closest(selector) : null;
                                if (!target || !el.contains(target)) return;
                                handler.call(target, event);
                            } else {
                                handler.call(el, event);
                            }
                        };
                        el.addEventListener(type, listener);
                        el.__jqHandlers.push({ type, ns, listener });
                    }
                }
                return api;
            },
            off(namespace) {
                const ns = String(namespace || '').replace(/^\./, '');
                for (const el of list) {
                    if (!el.__jqHandlers) continue;
                    el.__jqHandlers = el.__jqHandlers.filter((entry) => {
                        if (!ns || entry.ns === ns) {
                            el.removeEventListener(entry.type, entry.listener);
                            return false;
                        }
                        return true;
                    });
                }
                return api;
            },
        });
        return api;
    }

    const jq = (input) => {
        if (!input) return wrap([]);
        if (typeof input === 'string') {
            if (input.trim().startsWith('<')) {
                const tpl = document.createElement('template');
                tpl.innerHTML = input.trim();
                return wrap(tpl.content.children);
            }
            return wrap(document.querySelectorAll(input));
        }
        if (input instanceof Element || input === document || input === window) {
            return wrap([input]);
        }
        return wrap([]);
    };
    globalThis.jQuery = jq;
    return jq;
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
});

afterEach(() => {
    delete globalThis.jQuery;
    delete globalThis.Luker;
});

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

describe('native settings UI of createSearchToolsSettingsUi (schema declaration, no Workbench)', () => {
    function baseSettings(extra = {}) {
        return {
            enabled: false,
            preRequestEnabled: false,
            provider: 'ddg',
            defaultMaxResults: 8,
            defaultVisitMaxChars: 4000,
            safeSearch: 'moderate',
            providers: {
                ddg: { safeSearch: 'moderate' },
                searxng: { baseUrl: '', safeSearch: 'moderate' },
                brave: { safeSearch: 'moderate' },
            },
            agentApiPresetName: '',
            agentPresetName: '',
            includeWorldInfoWithPreset: true,
            agentSystemPrompt: 'Default search instructions',
            toolCallRetryMax: 2,
            lorebookPosition: POSITIONS.atDepth,
            lorebookDepth: 9999,
            lorebookRole: ROLES.SYSTEM,
            lorebookEntryOrder: 9800,
            ...extra,
        };
    }

    function mountUi({ settings, secrets = {}, context = {}, getOpenAIPresetOptions = () => '', confirm = jest.fn(async () => true) }) {
        installMinimalJQuery();
        document.body.innerHTML = '<div id="extensions_settings2"></div>';
        const liveContext = {
            runPanel: {
                getRunDockPrefs: () => ({ autoOpen: true, defaultSize: 'small' }),
                subscribeRunDockPrefs: () => () => {},
            },
            ...context,
        };
        globalThis.Luker = { getContext: () => liveContext };
        const ui = createSearchToolsSettingsUi({
            DEFAULT_SETTINGS: { ...settings, agentSystemPrompt: 'Default search instructions', agentPresetName: '' },
            MODULE_NAME: 'search_tools',
            STATUS_ID: 'search_tools_status',
            STYLE_ID: 'search_tools_style',
            UI_BLOCK_ID: 'search_tools_settings',
            clampInteger: (v, min, max, fb) => {
                const n = Number.parseInt(String(v ?? ''), 10);
                return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fb;
            },
            ensureSharedLorebook: async () => null,
            escapeHtml: (x) => String(x ?? ''),
            extension_prompt_roles: ROLES,
            getAvailableSearchProviders: () => SEARCH_PROVIDERS,
            getConnectionProfileOptions: () => '<option value="">(Current API config)</option>',
            getContext: () => liveContext,
            getOpenAIPresetOptions,
            getProviderDefinition: getSearchProviderDefinition,
            getProviderSettings: (st, id) => normalizeProviderConfig(id || st.provider, st.providers?.[id || st.provider]),
            getSettings: () => settings,
            hasConfiguredSecret: (key) => Boolean(secrets[key]),
            i18n: (x) => String(x ?? ''),
            listManagedEntries: () => [],
            manuallyDeleteManagedEntries: async () => {},
            manuallyResetManagedEntries: async () => {},
            getManagedEntriesSnapshot: () => [],
            POPUP_TYPE: { DISPLAY: 1 },
            Popup: { show: { confirm } },
            normalizeFieldValue,
            normalizeLorebookPosition: (v) => Number(v),
            normalizeLorebookRole: (v) => Number(v),
            normalizeProvider: (v) => getSearchProviderDefinition(v).id,
            normalizeWhitespace: (x) => String(x ?? '').trim(),
            saveSettingsDebounced: jest.fn(),
            showRunPanel: jest.fn(),
            syncSharedLorebookForCurrentChat: async () => {},
            syncSharedLorebookForLoadedChat: async () => {},
            world_info_position: POSITIONS,
        });
        ui.ensureUi();
        const block = document.getElementById('search_tools_settings');
        const row = (key) => block.querySelector(`[data-field-key="${key}"]`);
        const button = (text) => [...block.querySelectorAll('.lns-button')].find(b => b.textContent.includes(text)) || null;
        const change = (el, value) => {
            if (el.type === 'checkbox') el.checked = value;
            else el.value = value;
            el.dispatchEvent(new Event('change', { bubbles: true }));
        };
        return { ui, block, row, button, change, confirm };
    }

    test('renders every declared field, shows the agent group only while search-before-reply is on, and writes through the store', async () => {
        const settings = baseSettings();
        const { ui, block, row, button, change, confirm } = mountUi({ settings });

        expect(block).toBeTruthy();
        // the whole configuration is available natively, not just a summary
        for (const key of ['preRequestEnabled', 'provider', 'defaultMaxResults', 'defaultVisitMaxChars', 'agentPresetName', 'agentSystemPrompt', 'lorebookPosition', 'lorebookDepth', 'lorebookEntryOrder']) {
            expect(row(key)).toBeTruthy();
        }
        expect(button('View built-in preset')).toBeTruthy();

        // pre-request agent off -> agent group is hidden
        const agentGroup = block.querySelector('[data-group-id="agent"]');
        expect(agentGroup.hidden).toBe(true);
        change(row('preRequestEnabled').querySelector('input'), true);
        expect(settings.preRequestEnabled).toBe(true);
        expect(agentGroup.hidden).toBe(false);

        // provider switch is stored
        change(row('provider').querySelector('select'), 'brave');
        expect(settings.provider).toBe('brave');

        // numbers are clamped through the existing normalizer
        change(row('defaultMaxResults').querySelector('input'), '12');
        expect(settings.defaultMaxResults).toBe(12);

        // the reset button asks first: cancel keeps the text, confirm restores the default
        change(row('agentSystemPrompt').querySelector('textarea'), '');
        expect(settings.agentSystemPrompt).toBe('');
        confirm.mockResolvedValueOnce(false);
        button('Reset agent prompt').click();
        await new Promise(r => setTimeout(r, 0));
        expect(settings.agentSystemPrompt).toBe('');
        button('Reset agent prompt').click();
        await new Promise(r => setTimeout(r, 0));
        expect(settings.agentSystemPrompt).toBe('Default search instructions');

        // depth and role only apply to "at depth" injection
        const depthRow = row('lorebookDepth');
        expect(depthRow.hidden).toBe(false);
        change(row('lorebookPosition').querySelector('select'), String(POSITIONS.before));
        expect(settings.lorebookPosition).toBe(POSITIONS.before);
        expect(depthRow.hidden).toBe(true);
        expect(row('lorebookRole').hidden).toBe(true);

        ui.destroy();
        expect(document.getElementById('search_tools_settings')).toBeNull();
    });

    test('preset field: a deleted user preset stays visible as missing, empty and luker:current-preset are valid choices', () => {
        const settings = baseSettings({ preRequestEnabled: true, agentPresetName: 'DeletedPreset' });
        const { ui, row } = mountUi({
            settings,
            secrets: { api_key_brave_search: 'x' },
            context: { getPresetManager: (kind) => (kind === 'openai' ? { getAllPresets: () => ['ExistingPreset'] } : null) },
        });
        const select = row('agentPresetName').querySelector('select');
        const label = () => select.options[select.selectedIndex]?.textContent;
        const pick = (value) => {
            select.value = value;
            select.dispatchEvent(new Event('change', { bubbles: true }));
        };

        expect(label()).toBe('DeletedPreset (missing)');

        pick('');
        expect(settings.agentPresetName).toBe('');
        expect(label()).toBe('Default (Built-in plugin-only)');

        pick('luker:current-preset');
        expect(settings.agentPresetName).toBe('luker:current-preset');
        expect(label()).toBe('Follow active main preset');

        pick('ExistingPreset');
        expect(settings.agentPresetName).toBe('ExistingPreset');
        expect(label()).toBe('ExistingPreset');

        ui.destroy();
    });
});
