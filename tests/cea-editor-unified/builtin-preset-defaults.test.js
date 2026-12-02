/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { renderTemplateParts } from '../../public/scripts/lens-shared/behavior-summary.js';
import {
    BUILTIN_PRESET_IDS,
    BUILTIN_PRESET_REFS,
    CURRENT_PRESET_SENTINEL,
} from '../../public/scripts/lib/builtin-presets.js';

const extensionSettings = {
    character_editor_assistant: {
        requestLlmPresetName: '',
        requestApiPresetName: '',
        toolCallRetryMax: 2,
        editorIterationSystemPrompt: 'Editor prompt',
        cardAppStudioSystemPrompt: 'Studio prompt',
    },
};

const workbenchOpenSpy = jest.fn(async () => ({ opened: true }));
const savePresetSpy = jest.fn(async () => {});
const mockPresetNames = ['CustomPreset', 'OtherPreset'];

const mockContext = {
    extensionSettings,
    saveSettingsDebounced: jest.fn(),
    translate: (s) => String(s ?? ''),
    createScopedI18n: () => ({
        t: (strings, ...values) => strings.reduce((r, s, i) => r + s + (values[i] !== undefined ? values[i] : ''), ''),
        translate: (text) => String(text ?? ''),
        format: (tpl, ...values) => String(tpl ?? '').replace(/\$\{(\d+)\}/g, (_, idx) => String(values[Number(idx)] ?? '')),
        has: () => false,
    }),
    getPresetManager: (kind) => (kind === 'openai'
        ? {
            getAllPresets: () => [...mockPresetNames],
            findPreset: (name) => mockPresetNames.includes(name),
            savePreset: savePresetSpy,
        }
        : null),
    workbench: { open: workbenchOpenSpy },
    presets: {
        builtins: {
            resolvePluginPreset: jest.fn((rawValue) => {
                const trimmed = String(rawValue ?? '').trim();
                if (!trimmed) return BUILTIN_PRESET_REFS.pluginOnly;
                if (trimmed === CURRENT_PRESET_SENTINEL) return '';
                return trimmed;
            }),
        },
    },
};

globalThis.Luker = { getContext: () => mockContext };
globalThis.toastr = {
    info: () => {},
    success: () => {},
    warning: () => {},
    error: () => {},
};

jest.unstable_mockModule('../../public/scripts/extensions/connection-manager/profile-resolver.js', () => ({
    getChatCompletionConnectionProfiles: () => [],
}));

const { buildCeaSummaryModel } = await import('../../public/scripts/extensions/character-editor-assistant/behavior-summary-model.js');
const ceaSettingsMod = await import('../../public/scripts/extensions/character-editor-assistant/settings.js');
const { createCharacterEditorUi } = await import('../../public/scripts/extensions/character-editor-assistant/editor-ui.js');
const { resolveCeaPresetRef } = await import('../../public/scripts/extensions/character-editor-assistant/preset-ref.js');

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

describe('CEA built-in plugin-only preset defaults', () => {
    beforeEach(() => {
        document.body.innerHTML = '';
        extensionSettings.character_editor_assistant.requestLlmPresetName = '';
        extensionSettings.character_editor_assistant.requestApiPresetName = '';
        jest.clearAllMocks();
    });

    afterEach(() => {
        delete globalThis.jQuery;
    });

    test('buildCeaSummaryModel displays Default (Built-in plugin-only) for empty and Follow active main preset for sentinel', () => {
        const emptyModel = buildCeaSummaryModel({
            requestApiPresetName: '',
            requestLlmPresetName: '',
            toolCallRetryMax: 2,
            i18n: (s) => s,
        });
        expect(emptyModel.rows[0].tokens.requestLlmPresetName.text).toBe('Default (Built-in plugin-only)');
        expect(emptyModel.rows[0].tokens.requestLlmPresetName.text).not.toContain('(Current preset)');
        const emptyText = renderTemplateParts(emptyModel.rows[0].template, emptyModel.rows[0].tokens)
            .map(p => p.textContent)
            .join('');
        expect(emptyText).toContain('Default (Built-in plugin-only)');

        const currentModel = buildCeaSummaryModel({
            requestApiPresetName: '',
            requestLlmPresetName: CURRENT_PRESET_SENTINEL,
            toolCallRetryMax: 2,
            i18n: (s) => s,
        });
        expect(currentModel.rows[0].tokens.requestLlmPresetName.text).toBe('Follow active main preset');

        const builtinModel = buildCeaSummaryModel({
            requestLlmPresetName: BUILTIN_PRESET_REFS.pluginOnly,
            i18n: (s) => s,
        });
        expect(builtinModel.rows[0].tokens.requestLlmPresetName.text).toBe('Built-in · plugin-only');

        const customModel = buildCeaSummaryModel({
            requestLlmPresetName: 'CustomPreset',
            presets: ['CustomPreset'],
            i18n: (s) => s,
        });
        expect(customModel.rows[0].tokens.requestLlmPresetName.text).toBe('CustomPreset');
    });

    test('CEA selector uses renderPluginOpenAIPresetOptions and exposes View built-in + Derive actions', async () => {
        installMinimalJQuery();
        const host = document.createElement('div');
        host.id = 'extensions_settings2';
        document.body.appendChild(host);

        const ui = createCharacterEditorUi({
            STYLE_ID: 'character_editor_assistant_style',
            UI_BLOCK_ID: 'character_editor_assistant_settings',
            defaultSettings: ceaSettingsMod.defaultSettings,
            escapeHtml: (s) => String(s ?? ''),
            getContext: () => mockContext,
            getSettings: ceaSettingsMod.getSettings,
            i18n: (s) => String(s ?? ''),
            openCharacterEditorPopup: async () => {},
            refreshPresetSelectors: ceaSettingsMod.refreshPresetSelectors,
            saveSettingsDebounced: mockContext.saveSettingsDebounced,
        });

        ui.ensureUi();
        await ui.refreshUiState(mockContext);

        const select = document.getElementById('cea_sync_llm_preset');
        expect(select).toBeTruthy();
        const optionValues = [...select.options].map(opt => opt.value);
        const optionLabels = [...select.options].map(opt => opt.textContent);
        expect(optionValues).toEqual(['', CURRENT_PRESET_SENTINEL, 'CustomPreset', 'OtherPreset']);
        expect(optionLabels[0]).toBe('Default (Built-in plugin-only)');
        expect(optionLabels[1]).toBe('Follow active main preset');
        expect(optionLabels.join(' ')).not.toContain('(Current preset)');

        const viewBtn = document.getElementById('cea_view_builtin_preset');
        const deriveBtn = document.getElementById('cea_derive_preset');
        expect(viewBtn).toBeTruthy();
        expect(deriveBtn).toBeTruthy();
        expect(document.getElementById('cea_import_preset_example')).toBeNull();

        deriveBtn.click();
        await new Promise(r => setTimeout(r, 0));
        expect(workbenchOpenSpy).toHaveBeenCalledWith({
            page: 'ai',
            ws: 'preset',
            launch: {
                presetMode: 'jailbreak-only',
                referencePreset: BUILTIN_PRESET_REFS.pluginOnly,
            },
        });
    });

    test('live CEA summary propagates warn tone for missing user preset and keeps empty and current-preset active', async () => {
        installMinimalJQuery();
        const host = document.createElement('div');
        host.id = 'extensions_settings2';
        document.body.appendChild(host);

        extensionSettings.character_editor_assistant.requestLlmPresetName = 'DeletedPreset';

        const ui = createCharacterEditorUi({
            STYLE_ID: 'character_editor_assistant_style',
            UI_BLOCK_ID: 'character_editor_assistant_settings',
            defaultSettings: ceaSettingsMod.defaultSettings,
            escapeHtml: (s) => String(s ?? ''),
            getContext: () => mockContext,
            getSettings: ceaSettingsMod.getSettings,
            i18n: (s) => String(s ?? ''),
            openCharacterEditorPopup: async () => {},
            refreshPresetSelectors: ceaSettingsMod.refreshPresetSelectors,
            saveSettingsDebounced: mockContext.saveSettingsDebounced,
        });

        ui.ensureUi();
        await ui.refreshUiState(mockContext);

        const summaryCard = document.querySelector('.luker-bsum[data-bsum-id="cea-settings-summary"]');
        const select = document.getElementById('cea_sync_llm_preset');
        const getPresetTok = () => summaryCard.querySelector('button[data-bsum-fields="requestLlmPresetName"]');

        expect(getPresetTok().textContent).toBe('DeletedPreset (missing)');
        expect(getPresetTok().classList.contains('is-warn')).toBe(true);

        select.value = '';
        select.dispatchEvent(new Event('change', { bubbles: true }));
        expect(getPresetTok().textContent).toBe('Default (Built-in plugin-only)');
        expect(getPresetTok().classList.contains('is-warn')).toBe(false);
        expect(getPresetTok().classList.contains('is-active')).toBe(true);

        select.value = CURRENT_PRESET_SENTINEL;
        select.dispatchEvent(new Event('change', { bubbles: true }));
        expect(getPresetTok().textContent).toBe('Follow active main preset');
        expect(getPresetTok().classList.contains('is-warn')).toBe(false);
        expect(getPresetTok().classList.contains('is-active')).toBe(true);

        select.value = 'CustomPreset';
        select.dispatchEvent(new Event('change', { bubbles: true }));
        expect(getPresetTok().textContent).toBe('CustomPreset');
        expect(getPresetTok().classList.contains('is-warn')).toBe(false);
        expect(getPresetTok().classList.contains('is-active')).toBe(true);
        expect(select.classList.contains('luker-gpselect-native')).toBe(true);
        expect(select.closest('.luker-gpselect')?.querySelector('.luker-gpselect-trigger')?.textContent.trim()).toBe('CustomPreset');
    });

    test('resolveCeaPresetRef resolves empty, current-preset sentinel, and literal preset names', () => {
        expect(resolveCeaPresetRef(mockContext, '')).toBe(BUILTIN_PRESET_REFS.pluginOnly);
        expect(mockContext.presets.builtins.resolvePluginPreset).toHaveBeenCalledWith('', {
            defaultBuiltin: BUILTIN_PRESET_IDS.pluginOnly,
        });
        expect(resolveCeaPresetRef(mockContext, CURRENT_PRESET_SENTINEL)).toBe('');
        expect(resolveCeaPresetRef(mockContext, 'CustomPreset')).toBe('CustomPreset');

        // Fallback when ctx.presets.builtins is absent
        expect(resolveCeaPresetRef(null, '')).toBe(BUILTIN_PRESET_REFS.pluginOnly);
        expect(resolveCeaPresetRef(null, CURRENT_PRESET_SENTINEL)).toBe('');
        expect(resolveCeaPresetRef(null, 'CustomPreset')).toBe('CustomPreset');
    });
});
