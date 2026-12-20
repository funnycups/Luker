/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { createToastEngine } from '../../public/scripts/luker-toast.js';
import { createCharacterPresetsApi } from '../../public/scripts/character/presets-core.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadRealJQuery() {
    const jqSource = fs.readFileSync(
        path.resolve(__dirname, '../../public/lib/jquery-3.5.1.min.js'),
        'utf8',
    );
    const factory = new Function('window', 'document', jqSource);
    factory.call(window, window, document);
    globalThis.jQuery = window.jQuery;
    globalThis.$ = window.$;
}

loadRealJQuery();

const mockCharacters = [];
const mockGlobalPresets = new Map();
const maybeApplyCharacterBoundPresetMock = jest.fn(async () => {});
let nextConfirmResult = 1;
let activeDisplayPopup = null;
let onConfirmOpenHook = null;

const realPresetsApi = createCharacterPresetsApi({
    getContext: () => ({
        characters: mockCharacters,
        writeExtensionField: async (id, namespace, updater) => {
            const char = mockCharacters[id];
            if (!char) return false;
            char.data ??= {};
            char.data.extensions ??= {};
            const prev = char.data.extensions[namespace] ?? {};
            const next = typeof updater === 'function' ? updater(prev) : updater;
            char.data.extensions[namespace] = next;
            return true;
        },
        getPresetManager: () => ({
            select: document.createElement('select'),
            getPresetListRaw: () => ({ presets: [], preset_names: {}, settings: {} }),
            savePreset: async (name, body) => {
                mockGlobalPresets.set(name, JSON.parse(JSON.stringify(body)));
            },
        }),
    }),
});

jest.unstable_mockModule('../../public/script.js', () => ({
    getCharacterName: (char) => String(char?.data?.name ?? char?.name ?? ''),
}));

jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    t: (strings, ...vals) => Array.isArray(strings) ? strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), '') : String(strings),
    translate: (s) => s,
}));

jest.unstable_mockModule('../../public/scripts/popup.js', () => {
    class MockPopup {
        constructor(html, type) {
            this.type = type;
            this.dlg = document.createElement('dialog');
            this.dlg.innerHTML = html;
            document.body.appendChild(this.dlg);
            this._resolve = null;
        }
        async show() {
            if (this.type === 2) {
                if (typeof onConfirmOpenHook === 'function') {
                    await onConfirmOpenHook(this.dlg);
                }
                const res = nextConfirmResult;
                this.dlg.remove();
                return res;
            }
            activeDisplayPopup = this;
            return await new Promise((resolve) => {
                this._resolve = resolve;
            });
        }
        close(result = 0) {
            this.dlg.remove();
            this._resolve?.(result);
        }
    }
    MockPopup.show = {
        confirm: jest.fn(async () => nextConfirmResult),
        input: jest.fn(async (_title, _text, defaultVal) => defaultVal),
    };
    return {
        Popup: MockPopup,
        POPUP_TYPE: { TEXT: 1, CONFIRM: 2, INPUT: 3, DISPLAY: 4 },
        POPUP_RESULT: { CANCELLED: null, NEGATIVE: 0, AFFIRMATIVE: 1, CUSTOM1: 1001 },
    };
});

jest.unstable_mockModule('../../public/scripts/st-context.js', () => ({
    getContext: () => ({
        characters: mockCharacters,
        getPresetManager: () => ({
            select: document.createElement('select'),
            ensurePresetHydrated: async () => {},
            getPresetListRaw: () => ({ presets: [], preset_names: {}, settings: {} }),
            savePreset: async (name, body) => {
                mockGlobalPresets.set(name, JSON.parse(JSON.stringify(body)));
            },
        }),
    }),
}));

jest.unstable_mockModule('../../public/scripts/character/presets.js', () => ({
    ...realPresetsApi,
}));

jest.unstable_mockModule('../../public/scripts/openai.js', () => ({
    getCurrentPresetBodyForBinding: () => ({ temperature: 1.0 }),
    maybeApplyCharacterBoundPreset: (...args) => maybeApplyCharacterBoundPresetMock(...args),
}));

jest.unstable_mockModule('../../public/scripts/lens-shared/preset-selectors.js', () => ({
    buildGroupedPresetModel: () => ({ pinned: [], groups: [], ungrouped: [] }),
    getOpenAIPresetGroups: () => [],
}));

jest.unstable_mockModule('../../public/scripts/lens-shared/grouped-preset-select.js', () => ({
    enhanceGroupedPresetSelect: () => {},
    destroyGroupedPresetSelect: () => {},
}));

let openManageBoundPresetsDialog;
let openClearWithSalvageDialog;
let POPUP_RESULT;
let engine;

function flushAsync() {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

beforeAll(async () => {
    ({ POPUP_RESULT } = await import('../../public/scripts/popup.js'));
    ({
        openManageBoundPresetsDialog,
        openClearWithSalvageDialog,
    } = await import('../../public/scripts/character/manage-bound-presets-dialog.js'));
});

beforeEach(() => {
    document.body.innerHTML = '';
    mockCharacters.length = 0;
    mockGlobalPresets.clear();
    maybeApplyCharacterBoundPresetMock.mockClear();
    nextConfirmResult = 1;
    activeDisplayPopup = null;
    onConfirmOpenHook = null;
    engine = createToastEngine();
    globalThis.toastr = engine.toastr;
    window.toastr = engine.toastr;
});

afterEach(() => {
    if (activeDisplayPopup) {
        activeDisplayPopup.close();
        activeDisplayPopup = null;
    }
    engine.toastr.remove();
    document.body.innerHTML = '';
});

describe('manage-bound-presets-dialog showUndoToast on discard', () => {
    test('discarding a default card-bound preset shows Undo toast and restores preset body, default badge, and dialog row on Undo', async () => {
        const character = {
            avatar: 'Seraphina.png',
            name: 'Seraphina',
            data: {
                name: 'Seraphina',
                extensions: {
                    luker: {
                        chat_completion_preset: {
                            presets: [
                                { name: 'NoirTone', preset: { temperature: 0.85, top_p: 0.92 } },
                                { name: 'AltTone', preset: { temperature: 0.4 } },
                            ],
                            defaultPresetName: 'NoirTone',
                        },
                    },
                },
            },
        };
        mockCharacters.push(character);

        const dialogPromise = openManageBoundPresetsDialog(character);
        await flushAsync();

        expect(activeDisplayPopup).not.toBeNull();
        expect(activeDisplayPopup.dlg.querySelectorAll('.luker-mbp-row')).toHaveLength(2);

        // User chooses Discard (POPUP_RESULT.CUSTOM1) on NoirTone
        nextConfirmResult = POPUP_RESULT.CUSTOM1;
        const removeBtn = activeDisplayPopup.dlg.querySelector('.luker-mbp-row[data-preset-name="NoirTone"] .luker-mbp-remove');
        removeBtn.click();
        await flushAsync();
        await flushAsync();

        expect(realPresetsApi.listCharacterBoundPresets(character).map(p => p.name)).toEqual(['AltTone']);
        expect(activeDisplayPopup.dlg.querySelectorAll('.luker-mbp-row')).toHaveLength(1);

        const undoBtn = document.querySelector('#toast-container .prompt-manager-toggle-undo-button');
        expect(undoBtn).not.toBeNull();

        maybeApplyCharacterBoundPresetMock.mockClear();
        undoBtn.click();
        await flushAsync();
        await flushAsync();

        const restored = realPresetsApi.listCharacterBoundPresets(character);
        expect(restored.map(p => p.name)).toEqual(['AltTone', 'NoirTone']);
        const restoredNoir = restored.find(p => p.name === 'NoirTone');
        expect(restoredNoir?.preset).toEqual({ temperature: 0.85, top_p: 0.92 });
        expect(restoredNoir?.isDefault).toBe(true);
        expect(maybeApplyCharacterBoundPresetMock).toHaveBeenCalledTimes(1);

        // Open dialog re-rendered with NoirTone and Default badge restored
        expect(activeDisplayPopup.dlg.querySelectorAll('.luker-mbp-row')).toHaveLength(2);
        const noirRow = activeDisplayPopup.dlg.querySelector('.luker-mbp-row[data-preset-name="NoirTone"]');
        expect(noirRow?.querySelector('.luker-mbp-default-badge')).not.toBeNull();

        activeDisplayPopup.close();
        await dialogPromise;
    });

    test('undoing a non-default sole preset preserves non-default status and blocks overwrite on name collision', async () => {
        const character = {
            avatar: 'Seraphina.png',
            name: 'Seraphina',
            data: {
                name: 'Seraphina',
                extensions: {
                    luker: {
                        chat_completion_preset: {
                            presets: [
                                { name: 'OptionalSlot', preset: { temperature: 0.65 } },
                            ],
                            defaultPresetName: null,
                        },
                    },
                },
            },
        };
        mockCharacters.push(character);

        const dialogPromise = openManageBoundPresetsDialog(character);
        await flushAsync();

        nextConfirmResult = POPUP_RESULT.CUSTOM1;
        activeDisplayPopup.dlg.querySelector('.luker-mbp-row[data-preset-name="OptionalSlot"] .luker-mbp-remove').click();
        await flushAsync();
        await flushAsync();

        expect(realPresetsApi.listCharacterBoundPresets(character)).toEqual([]);
        const undoBtn = document.querySelector('#toast-container .prompt-manager-toggle-undo-button');
        expect(undoBtn).not.toBeNull();

        undoBtn.click();
        await flushAsync();
        await flushAsync();

        const afterUndo = realPresetsApi.listCharacterBoundPresets(character);
        expect(afterUndo).toEqual([
            { name: 'OptionalSlot', preset: { temperature: 0.65 }, isDefault: false },
        ]);

        // Delete again, then add a new preset with the same name before clicking Undo -> surfaces collision error
        nextConfirmResult = POPUP_RESULT.CUSTOM1;
        activeDisplayPopup.dlg.querySelector('.luker-mbp-row[data-preset-name="OptionalSlot"] .luker-mbp-remove').click();
        await flushAsync();
        await flushAsync();

        await realPresetsApi.addCharacterBoundPreset(character, 'OptionalSlot', { temperature: 1.25 });
        const secondUndoBtn = document.querySelector('#toast-container .prompt-manager-toggle-undo-button');
        expect(secondUndoBtn).not.toBeNull();

        secondUndoBtn.click();
        await flushAsync();
        await flushAsync();

        expect(realPresetsApi.getCharacterBoundPreset(character, 'OptionalSlot')?.preset).toEqual({ temperature: 1.25 });
        expect(document.querySelector('#toast-container .toast-error')?.textContent).toContain('OptionalSlot');

        activeDisplayPopup.close();
        await dialogPromise;
    });

    test('openClearWithSalvageDialog shows Undo toast when slots are discarded and restores discarded slots on Undo', async () => {
        const character = {
            avatar: 'Seraphina.png',
            name: 'Seraphina',
            data: {
                name: 'Seraphina',
                extensions: {
                    luker: {
                        chat_completion_preset: {
                            presets: [
                                { name: 'KeepGlobal', preset: { temperature: 0.5 } },
                                { name: 'DropCard', preset: { temperature: 0.95 } },
                            ],
                            defaultPresetName: 'DropCard',
                        },
                    },
                },
            },
        };
        mockCharacters.push(character);

        onConfirmOpenHook = async (dlg) => {
            const dropRadio = dlg.querySelector('.luker-cbp-row[data-slot-name="DropCard"] input.luker-cbp-action[value="discard"]');
            dropRadio.checked = true;
            window.jQuery(dropRadio).trigger('change');
        };
        nextConfirmResult = POPUP_RESULT.AFFIRMATIVE;

        const ok = await openClearWithSalvageDialog(character);
        expect(ok).toBe(true);
        expect(mockGlobalPresets.get('KeepGlobal')).toEqual({ temperature: 0.5 });
        expect(mockGlobalPresets.has('DropCard')).toBe(false);
        expect(realPresetsApi.listCharacterBoundPresets(character)).toEqual([]);

        const undoBtn = document.querySelector('#toast-container .prompt-manager-toggle-undo-button');
        expect(undoBtn).not.toBeNull();

        undoBtn.click();
        await flushAsync();
        await flushAsync();

        expect(realPresetsApi.listCharacterBoundPresets(character)).toEqual([
            { name: 'DropCard', preset: { temperature: 0.95 }, isDefault: true },
        ]);
    });
});
