/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeAll, beforeEach, afterEach, jest } from '@jest/globals';

const createCodeEditorMock = jest.fn();

const mockCtx = {
    characters: [{ avatar: 'alice.png', name: 'Alice', data: {} }],
    characterId: 0,
    getRequestHeaders: () => ({}),
    saveSettingsDebounced: () => {},
    getCharaFilename: (_chid, opts) => String(opts?.manualAvatarKey || '').replace(/\.png$/i, ''),
    extensionSettings: { character_editor_assistant: {} },
    getExtensionApi: () => null,
    getCharacterState: async () => ({ ok: true, state: { version: 1, sessions: [] } }),
    updateCharacterState: async () => ({ ok: true }),
    worldInfoEntry: { create: () => {}, delete: () => {} },
    chatWorldInfo: { getNames: () => [] },
    loadWorldInfo: async () => ({}),
    saveWorldInfo: async () => {},
    createWorldBook: async () => {},
    charUpdatePrimaryWorld: async () => {},
    getCharaAuxWorlds: () => [],
    importEmbeddedWorldInfo: async () => {},
    getCharacterEmbeddedWorld: () => null,
    SlashCommandParser: {},
    writeExtensionField: async () => true,
    uuidv4: () => 'uuid-1',
    lib: {
        DOMPurify: { sanitize: html => html },
        DiffMatchPatch: class {},
        showdown: {
            Converter: class {
                makeHtml(text) { return `<p>${text}</p>`; }
            },
        },
    },
};

globalThis.Luker = { getContext: () => mockCtx };

let openCardAppStudio;

beforeAll(async () => {
    globalThis.toastr = {
        info: jest.fn(),
        success: jest.fn(),
        warning: jest.fn(),
        error: jest.fn(),
    };
    globalThis.confirm = jest.fn(() => true);
    globalThis.fetch = jest.fn(async (url) => {
        if (String(url).endsWith('/files')) {
            return { ok: true, json: async () => ({ files: [] }) };
        }
        return { ok: true, json: async () => ({ commits: [] }) };
    });

    jest.unstable_mockModule('../../public/scripts/lib/code-editor.js', () => ({
        createCodeEditor: (...args) => createCodeEditorMock(...args),
    }));

    ({ openCardAppStudio } = await import('../../public/scripts/extensions/character-editor-assistant/studio/studio.js'));
});

beforeEach(() => {
    document.body.innerHTML = '';
    document.body.className = '';
    globalThis.localStorage.setItem('luker_cea_studio_legacy_v2_wiped', '1');
    globalThis.toastr.warning.mockClear();
    globalThis.toastr.error.mockClear();
    createCodeEditorMock.mockReset();
});

afterEach(async () => {
    const closeBtn = document.querySelector('#card-app-studio-left [data-studio-action="close"]');
    if (closeBtn) {
        closeBtn.click();
        await new Promise(r => setTimeout(r, 0));
    }
});

describe('openCardAppStudio rollback on CodeMirror load failure', () => {
    test('tears down overlay panels, body class, and open guard when createCodeEditor rejects, allowing retry', async () => {
        createCodeEditorMock
            .mockRejectedValueOnce(new Error('bundle offline'))
            .mockResolvedValueOnce({
                getValue: () => '',
                setValue: jest.fn(),
                setLanguage: jest.fn(),
                destroy: jest.fn(),
            });

        await expect(openCardAppStudio('alice')).rejects.toThrow('bundle offline');

        expect(document.getElementById('card-app-studio-left')).toBeNull();
        expect(document.getElementById('card-app-studio-right')).toBeNull();
        expect(document.getElementById('card-app-studio-mobile-tabs')).toBeNull();
        expect(document.body.classList.contains('card-app-studio-active')).toBe(false);

        // Retrying open must succeed without triggering "CardApp Studio is already open."
        await openCardAppStudio('alice');
        expect(globalThis.toastr.warning).not.toHaveBeenCalled();
        expect(document.getElementById('card-app-studio-left')).not.toBeNull();
        expect(document.getElementById('card-app-studio-right')).not.toBeNull();
        expect(document.body.classList.contains('card-app-studio-active')).toBe(true);
    });
});
