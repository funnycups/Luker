// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeAll, beforeEach, jest } from '@jest/globals';
import { getCharacterArrayApiProxy } from '../../public/scripts/lib/character-api-proxy.js';
import { createTestResolveTaskAi } from '../_mock-task-ai.js';

const rawCharacters = [];
let activeCharacterId = 0;
const updateCharacterDataMock = jest.fn();
const writeExtensionFieldMock = jest.fn();
const charUpdatePrimaryWorldMock = jest.fn();

const mockCtx = {
    get characters() {
        return getCharacterArrayApiProxy(rawCharacters);
    },
    get characterId() {
        return activeCharacterId;
    },
    getRequestHeaders: () => ({}),
    saveSettingsDebounced: () => {},
    getCharaFilename: (_chid, opts) => String(opts?.manualAvatarKey || '').replace(/\.png$/i, ''),
    extensionSettings: {
        card_app: {
            cardAppStudioSystemPrompt: 'Test studio prompt',
        },
    },
    getExtensionApi: () => null,
    resolveTaskAi: createTestResolveTaskAi(() => mockCtx),
    getCharacterState: async () => ({ ok: true, state: null }),
    updateCharacterState: async () => ({ ok: true }),
    updateCharacterData: (...args) => updateCharacterDataMock(...args),
    writeExtensionField: (...args) => writeExtensionFieldMock(...args),
    worldInfoEntry: { create: () => ({}), delete: () => {} },
    chatWorldInfo: { getNames: () => [], globalSelection: [] },
    getWorldInfoNames: () => [],
    loadWorldInfo: async () => ({ entries: {} }),
    saveWorldInfo: async () => {},
    createWorldBook: async () => true,
    charUpdatePrimaryWorld: (...args) => charUpdatePrimaryWorldMock(...args),
    getCharaAuxWorlds: () => [],
    importEmbeddedWorldInfo: async () => ({ imported: true, bound: true, bookName: 'Imported' }),
    getCharacterEmbeddedWorld: () => null,
    SlashCommandParser: { commands: {} },
    uuidv4: () => 'uuid-1',
    translate: (s) => String(s ?? ''),
};

globalThis.Luker = { getContext: () => mockCtx };

let executeTool;
let TOOL_NAMES;

function makeCharacter(name, avatar, description, talkativeness = 0.5, world = '') {
    return {
        name,
        avatar,
        data: {
            name,
            description,
            extensions: {
                talkativeness,
                ...(world ? { world } : {}),
            },
        },
    };
}

beforeAll(async () => {
    ({ executeTool, TOOL_NAMES } = await import('../../public/scripts/extensions/card-app/studio/ai-chat.js'));
});

beforeEach(() => {
    activeCharacterId = 0;
    rawCharacters.splice(0, rawCharacters.length,
        makeCharacter('Alice', 'alice.png', 'Alice v1', 0.4, 'AliceBook'),
        makeCharacter('Bob', 'bob.png', 'Bob v1', 0.8, 'BobBook'),
    );
    updateCharacterDataMock.mockReset();
    writeExtensionFieldMock.mockReset();
    charUpdatePrimaryWorldMock.mockReset();
    // Simulate getOneCharacter replacing the array entry with a fresh object on every save
    updateCharacterDataMock.mockImplementation(async (characterId, patch) => {
        const prev = rawCharacters[characterId];
        const next = structuredClone(prev);
        next.data = { ...next.data, ...patch };
        if (patch.name !== undefined) next.name = patch.name;
        rawCharacters[characterId] = next;
    });
    writeExtensionFieldMock.mockImplementation(async (characterId, topKey, value) => {
        const prev = rawCharacters[characterId];
        const next = structuredClone(prev);
        next.data ??= {};
        next.data.extensions ??= {};
        next.data.extensions[topKey] = typeof value === 'function'
            ? await value(structuredClone(next.data.extensions[topKey]))
            : structuredClone(value);
        rawCharacters[characterId] = next;
        return true;
    });
    charUpdatePrimaryWorldMock.mockResolvedValue(true);
});

describe('CardApp Studio live character refresh resolution', () => {
    test('executeTool resolves refreshed character by avatar after object replacement and reindexing, including multi-step updates', async () => {
        const staleAlice = mockCtx.characters[0];

        // Simulate getCharacters / getOneCharacter replacing Alice with a fresh object at a new index while Bob is active
        rawCharacters.splice(0, rawCharacters.length,
            makeCharacter('Bob', 'bob.png', 'Bob active', 0.8, 'BobBook'),
            makeCharacter('Alice', 'alice.png', 'Alice refreshed v2', 0.5, 'AliceBookV2'),
        );
        activeCharacterId = 0;

        const readRes = await executeTool('alice', TOOL_NAMES.CHARACTER_GET_FIELDS, {}, { character: staleAlice });
        expect(readRes.ok).toBe(true);
        expect(readRes.fields.name).toBe('Alice');
        expect(readRes.fields.description).toBe('Alice refreshed v2');
        expect(readRes.fields.world).toBe('AliceBookV2');

        const booksRes = await executeTool('alice', TOOL_NAMES.WORLDINFO_LIST_BOOKS, {}, { character: staleAlice });
        expect(booksRes.ok).toBe(true);
        expect(booksRes.books).toContain('AliceBookV2');
        expect(booksRes.books).not.toContain('BobBook');

        // Updating form + extension fields triggers object replacement between updateCharacterData and writeExtensionField
        const updateRes = await executeTool('alice', TOOL_NAMES.CHARACTER_UPDATE_FIELDS, {
            fields: {
                description: 'Alice v3',
                talkativeness: 0.9,
            },
        }, { character: staleAlice });
        expect(updateRes.ok).toBe(true);
        expect(updateCharacterDataMock).toHaveBeenCalledWith(1, { description: 'Alice v3' }, { immediate: true });
        expect(writeExtensionFieldMock).toHaveBeenCalledWith(1, 'talkativeness', 0.9);
        expect(rawCharacters[1].data.description).toBe('Alice v3');
        expect(rawCharacters[1].data.extensions.talkativeness).toBe(0.9);
        // Bob must remain untouched
        expect(rawCharacters[0].data.description).toBe('Bob active');
        expect(rawCharacters[0].data.extensions.talkativeness).toBe(0.8);
    });

    test('executeTool fails closed when target character is deleted instead of falling back to another active character', async () => {
        const detachedAlice = mockCtx.characters[0];

        // Remove Alice; only Bob remains and is active
        rawCharacters.splice(0, rawCharacters.length,
            makeCharacter('Bob', 'bob.png', 'Bob only', 0.8, 'BobBook'),
        );
        activeCharacterId = 0;

        const readRes = await executeTool('alice', TOOL_NAMES.CHARACTER_GET_FIELDS, {}, { character: detachedAlice });
        expect(readRes.ok).toBe(false);

        const updateRes = await executeTool('alice', TOOL_NAMES.CHARACTER_UPDATE_FIELDS, {
            fields: { description: 'Should not touch Bob' },
        }, { character: detachedAlice });
        expect(updateRes.ok).toBe(false);
        expect(updateCharacterDataMock).not.toHaveBeenCalled();
        expect(rawCharacters[0].data.description).toBe('Bob only');

        const booksRes = await executeTool('alice', TOOL_NAMES.WORLDINFO_LIST_BOOKS, {}, { character: detachedAlice });
        expect(booksRes.ok).toBe(false);
    });

    test('cardapp_set_enabled authorizes local character idempotently and triggers reloadCardApp when active', async () => {
        const allowCardAppMock = jest.fn();
        const reloadCardAppMock = jest.fn(async () => {});
        const origGetExtApi = mockCtx.getExtensionApi;
        mockCtx.getExtensionApi = (name) => (name === 'card-app'
            ? { allowCardApp: allowCardAppMock, reloadCardApp: reloadCardAppMock }
            : null);
        try {
            const enableRes = await executeTool('alice', TOOL_NAMES.CARDAPP_SET_ENABLED, { enabled: true });
            expect(enableRes).toMatchObject({ ok: true, was_enabled: false, is_enabled: true, changed: true });
            expect(rawCharacters[0].data.extensions.card_app.enabled).toBe(true);
            expect(allowCardAppMock).toHaveBeenCalledWith('alice');
            expect(reloadCardAppMock).toHaveBeenCalledTimes(1);

            // Toggling inactive character Bob updates Bob's extension and authorizes Bob without reloading Alice's active chat
            allowCardAppMock.mockClear();
            reloadCardAppMock.mockClear();
            const bobRes = await executeTool('bob', TOOL_NAMES.CARDAPP_SET_ENABLED, { enabled: true });
            expect(bobRes).toMatchObject({ ok: true, is_enabled: true });
            expect(rawCharacters[1].data.extensions.card_app.enabled).toBe(true);
            expect(allowCardAppMock).toHaveBeenCalledWith('bob');
            expect(reloadCardAppMock).not.toHaveBeenCalled();
        } finally {
            mockCtx.getExtensionApi = origGetExtApi;
        }
    });
});
