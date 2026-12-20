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
import { attachWorkbench } from '../_wb-ctx.js';

const extensionSettings = {
    character_editor_assistant: {
        toolCallRetryMax: 2,
        editorIterationSystemPrompt: 'Editor prompt',
        cardAppStudioSystemPrompt: 'Studio prompt',
    },
};

const workbenchOpenSpy = jest.fn(async () => ({ opened: true }));
const savePresetSpy = jest.fn(async () => {});
const mockPresetNames = ['CustomPreset', 'OtherPreset'];

const mockContext = attachWorkbench({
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
});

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

describe('CEA settings summary and preset resolver', () => {
    beforeEach(() => {
        document.body.innerHTML = '';
        extensionSettings.character_editor_assistant.toolCallRetryMax = 2;
        jest.clearAllMocks();
    });

    afterEach(() => {
        delete globalThis.jQuery;
    });

    test('buildCeaSummaryModel reports retry count and Workbench Settings note', () => {
        const model = buildCeaSummaryModel({
            toolCallRetryMax: 2,
            i18n: (s) => s,
        });
        expect(model.rows[0].tokens.toolCallRetryMax.text).toBe('2');
        expect(model.rows[0].tokens.toolCallRetryMax.tone).toBe('active');
        const text = renderTemplateParts(model.rows[0].template, model.rows[0].tokens)
            .map(p => p.textContent)
            .join('');
        expect(text).toContain('Workbench → Settings');
    });

    function mountCeaNativeUi() {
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
            saveSettingsDebounced: mockContext.saveSettingsDebounced,
        });
        ui.ensureUi();
        return document.getElementById('character_editor_assistant_settings');
    }

    test('CEA native settings renders retry control and Workbench AI routing note', () => {
        const block = mountCeaNativeUi();
        expect(block).toBeTruthy();
        expect(block.querySelector('[data-field-key="toolCallRetryMax"] input')).toBeTruthy();
        expect(block.textContent).toContain('Workbench → Settings');
        expect(block.querySelector('.lns-status')?.textContent).toContain('2 retries');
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
