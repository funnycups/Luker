/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeAll, beforeEach, afterEach, jest } from '@jest/globals';
import { getCharacterArrayApiProxy } from '../../public/scripts/lib/character-api-proxy.js';
import { createTestResolveTaskAi } from '../_mock-task-ai.js';

const rawCharacters = [];
let activeCharacterId = 0;
const generateTaskMock = jest.fn();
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
        character_editor_assistant: {
            cardAppStudioSystemPrompt: 'Test studio prompt',
        },
    },
    getExtensionApi: () => null,
    resolveTaskAi: createTestResolveTaskAi(() => mockCtx),
    getCharacterState: async () => ({ ok: true, state: null }),
    updateCharacterState: async () => ({ ok: true }),
    generateTask: (...args) => generateTaskMock(...args),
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
    edits: {
        applyEdits: () => ({ clean: [], conflicts: [], newLive: {} }),
        showConflictResolution: async () => null,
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

async function flushStudioMicrotasks(turns = 8) {
    for (let i = 0; i < turns; i++) {
        await new Promise(resolve => setTimeout(resolve, 0));
    }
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
    ({ executeTool, TOOL_NAMES } = await import('../../public/scripts/extensions/character-editor-assistant/studio/ai-chat.js'));
});

beforeEach(() => {
    document.body.innerHTML = '';
    activeCharacterId = 0;
    rawCharacters.splice(0, rawCharacters.length,
        makeCharacter('Alice', 'alice.png', 'Alice v1', 0.4, 'AliceBook'),
        makeCharacter('Bob', 'bob.png', 'Bob v1', 0.8, 'BobBook'),
    );
    generateTaskMock.mockReset();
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

afterEach(async () => {
    const closeBtn = document.querySelector('[data-studio-action="close"]');
    if (closeBtn) {
        closeBtn.click();
        await flushStudioMicrotasks(4);
    }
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

    test('openCardAppStudio keeps character-scoped AI tools working after character refresh and fails closed after deletion', async () => {
        const origQuerySelector = document.querySelector.bind(document);
        const qsSpy = jest.spyOn(document, 'querySelector').mockImplementation((sel) => (
            sel === '[data-studio-code]' ? null : origQuerySelector(sel)
        ));
        try {
            await openCardAppStudio('alice');
        } finally {
            qsSpy.mockRestore();
        }

        // Replace Alice object in place & move to index 1 while Bob becomes active at index 0
        rawCharacters.splice(0, rawCharacters.length,
            makeCharacter('Bob', 'bob.png', 'Bob active', 0.8, 'BobBook'),
            makeCharacter('Alice', 'alice.png', 'Alice after refresh', 0.6, 'AliceBook'),
        );
        activeCharacterId = 0;

        const toolPayloads = [];
        generateTaskMock
            .mockImplementationOnce(async () => ({
                assistantText: 'Reading and updating Alice',
                toolCalls: [
                    { name: TOOL_NAMES.CHARACTER_GET_FIELDS, args: {}, raw: { id: 'call-1' } },
                    { name: TOOL_NAMES.CHARACTER_UPDATE_FIELDS, args: { fields: { description: 'Alice updated in studio', talkativeness: 0.75 } }, raw: { id: 'call-2' } },
                ],
            }))
            .mockImplementationOnce(async (opts) => {
                const toolMsgs = opts.taskMessages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
                toolPayloads.push(...toolMsgs);
                return {
                    assistantText: 'Re-reading Alice after save refresh',
                    toolCalls: [
                        { name: TOOL_NAMES.CHARACTER_GET_FIELDS, args: {}, raw: { id: 'call-3' } },
                    ],
                };
            })
            .mockImplementationOnce(async (opts) => {
                const toolMsgs = opts.taskMessages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
                toolPayloads.push(toolMsgs[toolMsgs.length - 1]);
                return { assistantText: 'All done', toolCalls: [] };
            });

        const inputEl = document.querySelector('[data-studio-input]');
        inputEl.value = 'Update Alice';
        document.querySelector('[data-studio-action="send"]').click();
        await flushStudioMicrotasks(12);

        expect(toolPayloads).toHaveLength(3);
        expect(toolPayloads[0].ok).toBe(true);
        expect(toolPayloads[0].fields.description).toBe('Alice after refresh');
        expect(toolPayloads[1].ok).toBe(true);
        expect(toolPayloads[2].ok).toBe(true);
        expect(toolPayloads[2].fields.description).toBe('Alice updated in studio');
        expect(toolPayloads[2].fields.talkativeness).toBe(0.75);
        expect(rawCharacters[0].data.description).toBe('Bob active');

        // Now delete Alice from characters; next turn must fail closed and never touch Bob
        rawCharacters.splice(1, 1);
        const deletedTurnPayloads = [];
        generateTaskMock
            .mockImplementationOnce(async () => ({
                assistantText: 'Attempting update after deletion',
                toolCalls: [
                    { name: TOOL_NAMES.CHARACTER_GET_FIELDS, args: {}, raw: { id: 'call-4' } },
                    { name: TOOL_NAMES.CHARACTER_UPDATE_FIELDS, args: { fields: { description: 'Hacked Bob' } }, raw: { id: 'call-5' } },
                ],
            }))
            .mockImplementationOnce(async (opts) => {
                const toolMsgs = opts.taskMessages.filter(m => m.role === 'tool').slice(-2).map(m => JSON.parse(m.content));
                deletedTurnPayloads.push(...toolMsgs);
                return { assistantText: 'Failed safely', toolCalls: [] };
            });

        inputEl.value = 'Check Alice again';
        document.querySelector('[data-studio-action="send"]').click();
        await flushStudioMicrotasks(12);

        expect(deletedTurnPayloads).toHaveLength(2);
        expect(deletedTurnPayloads[0].ok).toBe(false);
        expect(deletedTurnPayloads[1].ok).toBe(false);
        expect(rawCharacters[0].data.description).toBe('Bob active');
    });
});
