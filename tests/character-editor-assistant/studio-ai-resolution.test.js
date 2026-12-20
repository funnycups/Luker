/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeAll, beforeEach, afterEach, jest } from '@jest/globals';
import { getCharacterArrayApiProxy } from '../../public/scripts/lib/character-api-proxy.js';
import {
    BUILTIN_PRESET_IDS,
    BUILTIN_PRESET_REFS,
    isCurrentPresetSentinel,
    resolvePluginPresetRef,
} from '../../public/scripts/lib/builtin-presets.js';

const rawCharacters = [];
let generateTaskMock = jest.fn();
let resolveTaskAiMock = jest.fn();
let workbenchApi = null;
let cmState = { auxiliaryProfile: '', auxiliaryPreset: '' };
let hasResolveTaskAi = true;

function realStyleResolveTaskAi({
    ownConnection = '',
    ownPreset = '',
    fallbackConnection = '',
    fallbackPreset = '',
} = {}) {
    const pick = (v) => String(v || '').trim();
    const resolvePre = (raw) => (
        isCurrentPresetSentinel(raw)
            ? ''
            : resolvePluginPresetRef(raw, { defaultBuiltin: BUILTIN_PRESET_IDS.pluginOnly })
    );
    const apiPresetName = pick(ownConnection) || pick(fallbackConnection) || pick(cmState.auxiliaryProfile);
    const rawPreset = pick(ownPreset) || pick(fallbackPreset) || pick(cmState.auxiliaryPreset);
    const llmPresetName = rawPreset
        ? resolvePre(rawPreset)
        : resolvePluginPresetRef('', { defaultBuiltin: BUILTIN_PRESET_IDS.pluginOnly });
    return { apiPresetName, llmPresetName };
}

const mockCtx = {
    get characters() {
        return getCharacterArrayApiProxy(rawCharacters);
    },
    characterId: 0,
    getRequestHeaders: () => ({}),
    saveSettingsDebounced: () => {},
    getCharaFilename: (_chid, opts) => String(opts?.manualAvatarKey || '').replace(/\.png$/i, ''),
    extensionSettings: {
        character_editor_assistant: {
            cardAppStudioSystemPrompt: 'Test studio prompt',
        },
    },
    getExtensionApi: (name) => {
        if (name === 'workbench') return workbenchApi;
        if (name === 'connection-manager') return { getState: () => cmState };
        return null;
    },
    get resolveTaskAi() {
        return hasResolveTaskAi ? resolveTaskAiMock : undefined;
    },
    getCharacterState: async () => ({ ok: true, state: null }),
    updateCharacterState: async () => ({ ok: true }),
    generateTask: (...args) => generateTaskMock(...args),
    updateCharacterData: async () => {},
    writeExtensionField: async () => true,
    worldInfoEntry: { create: () => ({}), delete: () => {} },
    chatWorldInfo: { getNames: () => [], globalSelection: [] },
    getWorldInfoNames: () => [],
    loadWorldInfo: async () => ({ entries: {} }),
    saveWorldInfo: async () => {},
    createWorldBook: async () => true,
    charUpdatePrimaryWorld: async () => true,
    getCharaAuxWorlds: () => [],
    importEmbeddedWorldInfo: async () => ({ imported: true, bound: true, bookName: 'Imported' }),
    getCharacterEmbeddedWorld: () => null,
    SlashCommandParser: { commands: {} },
    uuidv4: () => 'uuid-1',
    translate: (s) => String(s ?? ''),
    presets: {
        builtins: {
            resolvePluginPreset: (raw) => (
                isCurrentPresetSentinel(raw)
                    ? ''
                    : resolvePluginPresetRef(raw, { defaultBuiltin: BUILTIN_PRESET_IDS.pluginOnly })
            ),
        },
    },
    lib: {
        DOMPurify: { sanitize: (html) => html },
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

async function flushStudioMicrotasks(turns = 10) {
    for (let i = 0; i < turns; i++) {
        await new Promise(resolve => setTimeout(resolve, 0));
    }
}

async function openAndSend(text) {
    const origQuerySelector = document.querySelector.bind(document);
    const qsSpy = jest.spyOn(document, 'querySelector').mockImplementation((sel) => (
        sel === '[data-studio-code]' ? null : origQuerySelector(sel)
    ));
    try {
        await openCardAppStudio('alice');
    } finally {
        qsSpy.mockRestore();
    }
    const inputEl = document.querySelector('[data-studio-input]');
    inputEl.value = text;
    document.querySelector('[data-studio-action="send"]').click();
    await flushStudioMicrotasks(12);
}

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
    ({ openCardAppStudio } = await import('../../public/scripts/extensions/character-editor-assistant/studio/studio.js'));
});

beforeEach(() => {
    document.body.innerHTML = '';
    rawCharacters.splice(0, rawCharacters.length, {
        name: 'Alice',
        avatar: 'alice.png',
        data: { name: 'Alice', description: 'Alice v1', extensions: {} },
    });
    generateTaskMock = jest.fn(async () => ({ assistantText: 'Done', toolCalls: [] }));
    resolveTaskAiMock = jest.fn(realStyleResolveTaskAi);
    workbenchApi = null;
    cmState = { auxiliaryProfile: '', auxiliaryPreset: '' };
    hasResolveTaskAi = true;
});

afterEach(async () => {
    const closeBtn = document.querySelector('[data-studio-action="close"]');
    if (closeBtn) {
        closeBtn.click();
        await flushStudioMicrotasks(4);
    }
});

describe('CardApp Studio AI resolution', () => {
    test('uses Workbench card assignment over shared default and auxiliary helper', async () => {
        cmState = { auxiliaryProfile: 'AuxConn', auxiliaryPreset: 'AuxPreset' };
        workbenchApi = {
            apiVersion: 1,
            getAiAssignment: (role) => (role === 'card'
                ? { connection: 'CardConn', preset: 'CardPreset', defaultConnection: 'SharedConn', defaultPreset: 'SharedPreset' }
                : { connection: '', preset: '', defaultConnection: '', defaultPreset: '' }),
        };

        await openAndSend('Hello with card override');

        expect(resolveTaskAiMock).toHaveBeenCalledWith({
            role: 'auxiliary',
            ownConnection: 'CardConn',
            ownPreset: 'CardPreset',
            fallbackConnection: 'SharedConn',
            fallbackPreset: 'SharedPreset',
        });
        expect(generateTaskMock).toHaveBeenCalledWith(expect.objectContaining({
            apiPresetName: 'CardConn',
            llmPresetName: 'CardPreset',
        }));
    });

    test('falls back to Workbench shared default when card assignment is empty', async () => {
        cmState = { auxiliaryProfile: 'AuxConn', auxiliaryPreset: 'AuxPreset' };
        workbenchApi = {
            apiVersion: 1,
            getAiAssignment: () => ({
                connection: '',
                preset: '',
                defaultConnection: 'SharedConn',
                defaultPreset: 'SharedPreset',
            }),
        };

        await openAndSend('Hello with shared default');

        expect(resolveTaskAiMock).toHaveBeenCalledWith({
            role: 'auxiliary',
            ownConnection: '',
            ownPreset: '',
            fallbackConnection: 'SharedConn',
            fallbackPreset: 'SharedPreset',
        });
        expect(generateTaskMock).toHaveBeenCalledWith(expect.objectContaining({
            apiPresetName: 'SharedConn',
            llmPresetName: 'SharedPreset',
        }));
    });

    test('routes directly through resolveTaskAi auxiliary role when Workbench is disabled', async () => {
        cmState = { auxiliaryProfile: 'AuxConn', auxiliaryPreset: 'AuxPreset' };
        workbenchApi = null;

        await openAndSend('Hello without workbench');

        expect(resolveTaskAiMock).toHaveBeenCalledWith({
            role: 'auxiliary',
            ownConnection: '',
            ownPreset: '',
            fallbackConnection: '',
            fallbackPreset: '',
        });
        expect(generateTaskMock).toHaveBeenCalledWith(expect.objectContaining({
            apiPresetName: 'AuxConn',
            llmPresetName: 'AuxPreset',
        }));
    });

    test('falls back to connection-manager auxiliary state and built-in plugin-only when resolveTaskAi is absent', async () => {
        hasResolveTaskAi = false;
        cmState = { auxiliaryProfile: 'AuxConn', auxiliaryPreset: '' };
        workbenchApi = null;

        await openAndSend('Hello without resolveTaskAi');

        expect(generateTaskMock).toHaveBeenCalledWith(expect.objectContaining({
            apiPresetName: 'AuxConn',
            llmPresetName: BUILTIN_PRESET_REFS.pluginOnly,
        }));
    });
});
