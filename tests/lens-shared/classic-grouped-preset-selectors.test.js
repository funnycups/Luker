/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import {
    destroyGroupedPresetSelect,
    isGroupedPresetSelectActive,
} from '../../public/scripts/lens-shared/grouped-preset-select.js';

const listeners = new Map();
const mockEventSource = {
    on: jest.fn((evt, fn) => {
        if (!listeners.has(evt)) listeners.set(evt, []);
        listeners.get(evt).push(fn);
    }),
    emit: (evt, payload) => {
        for (const fn of listeners.get(evt) || []) fn(payload);
    },
};

const mockEventTypes = {
    APP_READY: 'app_ready',
    PRESET_CHANGED: 'preset_changed',
    PRESET_DELETED: 'preset_deleted',
    PRESET_RENAMED: 'preset_renamed',
    PRESET_GROUPS_CHANGED: 'preset_groups_changed',
    OAI_PRESET_CHANGED_AFTER: 'oai_preset_changed_after',
    SETTINGS_UPDATED: 'settings_updated',
};

const state = {
    openaiPresets: ['LoosePreset', 'NestedPreset'],
    openaiGroups: [
        { id: 'g1', name: 'Story', parentId: null, presets: ['NestedPreset'] },
    ],
    koboldPresets: ['KoboldOne'],
    koboldGroups: [
        { id: 'g1', name: 'Classic', parentId: null, presets: ['KoboldOne'] },
    ],
};

function makeContext() {
    return {
        characters: [],
        eventSource: mockEventSource,
        eventTypes: mockEventTypes,
        translate: (s) => String(s ?? ''),
        connectionProfiles: { list: () => [] },
        presets: {
            getGroups: (api = 'openai') => {
                if (api === 'openai') return structuredClone(state.openaiGroups);
                if (api === 'kobold') return structuredClone(state.koboldGroups);
                return [];
            },
        },
        getPresetManager: (api = 'openai') => {
            if (api === 'openai') {
                return {
                    getAllPresets: () => [...state.openaiPresets],
                    getSelectedPresetName: () => state.openaiPresets[0] || '',
                };
            }
            if (api === 'kobold') {
                return {
                    getAllPresets: () => [...state.koboldPresets],
                    getSelectedPresetName: () => state.koboldPresets[0] || '',
                };
            }
            return null;
        },
    };
}

globalThis.structuredClone ??= (v) => JSON.parse(JSON.stringify(v));

jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    t: (strings, ...vals) => Array.isArray(strings)
        ? strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), '')
        : String(strings),
    translate: (s) => String(s ?? ''),
}));

const { initImpersonateSettingsUi } = await import('../../public/scripts/impersonate.js');
const { pickTargetScope } = await import('../../public/scripts/skills/scope-picker.js');

describe('classic grouped preset selectors wiring', () => {
    beforeEach(() => {
        document.body.innerHTML = '';
        listeners.clear();
        mockEventSource.on.mockClear();
        state.openaiPresets = ['LoosePreset', 'NestedPreset'];
        state.openaiGroups = [{ id: 'g1', name: 'Story', parentId: null, presets: ['NestedPreset'] }];
        state.koboldPresets = ['KoboldOne'];
        state.koboldGroups = [{ id: 'g1', name: 'Classic', parentId: null, presets: ['KoboldOne'] }];
        window.matchMedia = jest.fn(() => ({ matches: false }));
    });

    afterEach(() => {
        for (const sel of document.querySelectorAll('select.luker-gpselect-native')) {
            destroyGroupedPresetSelect(sel);
        }
        document.body.innerHTML = '';
    });

    test('impersonate settings enhances #impersonate_llm_preset, shows nested groups, and refreshes on PRESET_GROUPS_CHANGED without closing active picker', () => {
        document.body.innerHTML = `
            <div id="impersonate_settings_block">
                <input id="quick_impersonate" type="checkbox" />
                <select id="impersonate_api_preset"></select>
                <select id="impersonate_llm_preset"></select>
                <textarea id="impersonate_prompt"></textarea>
            </div>
        `;
        const powerUser = { impersonate: { api_preset: '', llm_preset: '', prompt: '' } };
        const ctx = makeContext();

        initImpersonateSettingsUi({
            getContextFn: () => ctx,
            powerUser,
            saveSettingsDebounced: jest.fn(),
            eventSource: mockEventSource,
            eventTypes: mockEventTypes,
        });

        const select = document.getElementById('impersonate_llm_preset');
        expect(select.classList.contains('luker-gpselect-native')).toBe(true);
        expect(mockEventSource.on).toHaveBeenCalledWith(mockEventTypes.PRESET_GROUPS_CHANGED, expect.any(Function));

        const trigger = select.closest('.luker-gpselect').querySelector('.luker-gpselect-trigger');
        trigger.click();

        expect(isGroupedPresetSelectActive(select)).toBe(true);
        const groupBtn = document.querySelector('.luker-gpselect-group[data-group-id="g1"]');
        expect(groupBtn).not.toBeNull();
        expect(groupBtn.textContent).toContain('Story');

        // Emitting PRESET_GROUPS_CHANGED while picker is open must not wipe or close it
        mockEventSource.emit(mockEventTypes.PRESET_GROUPS_CHANGED, { apiId: 'openai' });
        expect(document.querySelector('.luker-gpselect-panel')).not.toBeNull();

        // Expand Story and click NestedPreset
        groupBtn.click();
        document.querySelector('.luker-gpselect-option[data-value="NestedPreset"]').click();
        expect(powerUser.impersonate.llm_preset).toBe('NestedPreset');
        expect(select.value).toBe('NestedPreset');
    });

    test('skills scope-picker enhances [data-skill-scope-preset] with multi-API groups inside dialog', async () => {
        let popupInstance;
        class DomPopup {
            constructor(html, _type, _title, opts) {
                this.opts = opts || {};
                this.dlg = document.createElement('dialog');
                this.dlg.setAttribute('open', '');
                this.dlg.innerHTML = html;
                document.body.appendChild(this.dlg);
                popupInstance = this;
            }
            show() {
                return new Promise((resolve) => { this._resolve = resolve; });
            }
        }

        const ctx = {
            ...makeContext(),
            Popup: DomPopup,
            POPUP_TYPE: { CONFIRM: 2 },
            POPUP_RESULT: { AFFIRMATIVE: 1, NEGATIVE: 0 },
        };

        const promise = pickTargetScope(ctx, (s) => s, 'Move skill', { kind: 'preset', name: 'LoosePreset' });

        const select = popupInstance.dlg.querySelector('[data-skill-scope-preset]');
        expect(select.classList.contains('luker-gpselect-native')).toBe(true);

        const trigger = select.closest('.luker-gpselect').querySelector('.luker-gpselect-trigger');
        trigger.click();

        // Panel mounts inside <dialog> and disambiguates multi-API root groups
        const panel = popupInstance.dlg.querySelector('.luker-gpselect-panel');
        expect(panel).not.toBeNull();
        expect(panel.querySelector('.luker-gpselect-group[data-group-id="openai:g1"]')?.textContent).toContain('Story (openai)');
        expect(panel.querySelector('.luker-gpselect-group[data-group-id="kobold:g1"]')?.textContent).toContain('Classic (kobold)');

        // Select KoboldOne from kobold:g1 group
        panel.querySelector('.luker-gpselect-group[data-group-id="kobold:g1"]').click();
        panel.querySelector('.luker-gpselect-option[data-value="KoboldOne"]').click();
        expect(select.value).toBe('KoboldOne');

        expect(popupInstance.opts.onClosing({ result: 1, dlg: popupInstance.dlg })).toBe(true);
        popupInstance._resolve(1);
        await expect(promise).resolves.toEqual({ kind: 'preset', name: 'KoboldOne' });
    });
});
