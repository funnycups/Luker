// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterAll, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { updateCharacterFields } from '../public/scripts/character/update-fields.js';

const origLuker = globalThis.Luker;
let currentContextProvider = () => ({
    swipe: { right: () => {} },
    worldInfoEntry: { create: () => ({}), delete: () => {} },
    chatWorldInfo: { getNames: () => [], setSelection: () => {} },
    presets: { listDocuments: () => [], readDocument: async () => null },
    uuidv4: () => 'test-uuid',
});
let buildContext;

beforeAll(async () => {
    globalThis.Luker = {
        getContext: () => currentContextProvider(),
    };
    const origProvider = currentContextProvider;
    currentContextProvider = () => {
        const base = origProvider();
        return {
            ...base,
            updateCharacterData: (...a) => currentContextProvider().updateCharacterData?.(...a),
            writeExtensionField: (...a) => currentContextProvider().writeExtensionField?.(...a),
            character: { updateFields: (...a) => currentContextProvider().character?.updateFields?.(...a) },
            getCharacterState: (...a) => currentContextProvider().getCharacterState?.(...a),
            setCharacterState: (...a) => currentContextProvider().setCharacterState?.(...a),
            updateCharacterState: (...a) => currentContextProvider().updateCharacterState?.(...a),
            deleteCharacterState: (...a) => currentContextProvider().deleteCharacterState?.(...a),
            deleteCharacterChat: (...a) => currentContextProvider().deleteCharacterChat?.(...a),
            getPastCharacterChats: (...a) => currentContextProvider().getPastCharacterChats?.(...a),
            getCharaFilename: (...a) => currentContextProvider().getCharaFilename?.(...a),
        };
    };
    ({ buildContext } = await import('../public/scripts/extensions/card-app/context.js'));
});

afterAll(() => {
    if (origLuker === undefined) {
        delete globalThis.Luker;
    } else {
        globalThis.Luker = origLuker;
    }
});

describe('CardApp context editMessage and stopGeneration', () => {
    let chat;
    let chatMetadata;
    let updateMessagesMock;
    let updateMessageBlockCalls;
    let patchOperationsCalls;
    let saveChatMock;
    let stopGenerationMock;
    let isGeneratingMock;
    let chatInputSendMock;
    let generateQuietPromptMock;
    let emittedEvents;

    beforeAll(() => {
        chat = [];
        chatMetadata = { tainted: false };
        updateMessageBlockCalls = [];
        patchOperationsCalls = [];
        emittedEvents = [];
        saveChatMock = jest.fn(async () => {});
        stopGenerationMock = jest.fn(() => true);
        isGeneratingMock = jest.fn(() => false);
        chatInputSendMock = jest.fn(async () => {});
        generateQuietPromptMock = jest.fn(async ({ quietPrompt }) => `quiet:${quietPrompt}`);

        // Mirrors public/scripts/messages.js updateMessages({ index, patch }) 1:1
        updateMessagesMock = jest.fn(async (updates, options = {}) => {
            const { rerender = true } = options;
            const updateList = Array.isArray(updates) ? updates : [updates];
            if (updateList.length === 0) return;
            const operations = [];
            for (const { index, patch } of updateList) {
                if (index < 0 || index >= chat.length || !chat[index]) continue;
                Object.assign(chat[index], patch);
                chatMetadata.tainted = true;
                if (rerender) {
                    updateMessageBlockCalls.push({ index, message: structuredClone(chat[index]) });
                }
                operations.push({ op: 'replace', path: `/${index}`, value: structuredClone(chat[index]) });
            }
            if (operations.length > 0) {
                patchOperationsCalls.push(operations);
            }
        });
    });

    beforeEach(() => {
        const eventSource = {
            on() {},
            removeListener() {},
            async emit(event, ...args) {
                emittedEvents.push({ event, args });
            },
        };

        currentContextProvider = () => ({
            chat,
            chatMetadata,
            characterId: 0,
            characters: [{ name: 'Char 1', avatar: 'char-1.png', data: { extensions: {} } }],
            extensionSettings: {},
            eventSource,
            eventTypes: {
                MESSAGE_EDITED: 'message_edited',
            },
            updateMessages: updateMessagesMock,
            saveChat: saveChatMock,
            stopGeneration: stopGenerationMock,
            isGenerating: isGeneratingMock,
            chatInput: { send: chatInputSendMock },
            generateQuietPrompt: generateQuietPromptMock,
            swipe: { right: () => {} },
            worldInfoEntry: { create: () => ({}), delete: () => {} },
            chatWorldInfo: { getNames: () => [], setSelection: () => {} },
            presets: { listDocuments: () => [], readDocument: async () => null },
            uuidv4: () => 'test-uuid',
        });

        chat.length = 0;
        chatMetadata.tainted = false;
        updateMessageBlockCalls.length = 0;
        patchOperationsCalls.length = 0;
        emittedEvents.length = 0;
        updateMessagesMock.mockClear();
        saveChatMock.mockClear();
        stopGenerationMock.mockClear();
        isGeneratingMock.mockReset().mockReturnValue(false);
        chatInputSendMock.mockClear();
        generateQuietPromptMock.mockClear();
    });

    test('stopGeneration delegates directly to getContext().stopGeneration() and returns its result', () => {
        const ctx = buildContext({}, 'char-1', {});
        const result = ctx.stopGeneration();
        expect(stopGenerationMock).toHaveBeenCalledTimes(1);
        expect(result).toBe(true);
    });

    test('isGenerating mirrors getContext().isGenerating() and sendMessage delegates to chatInput.send or generateQuietPrompt', async () => {
        const ctx = buildContext({}, 'char-1', {});
        expect(ctx.isGenerating()).toBe(false);
        isGeneratingMock.mockReturnValue(true);
        expect(ctx.isGenerating()).toBe(true);

        await ctx.sendMessage('Hello world');
        expect(chatInputSendMock).toHaveBeenCalledTimes(1);
        expect(chatInputSendMock).toHaveBeenCalledWith('Hello world');
        expect(generateQuietPromptMock).not.toHaveBeenCalled();

        const quietResult = await ctx.sendMessage('Inspect state', { silent: true });
        expect(generateQuietPromptMock).toHaveBeenCalledTimes(1);
        expect(generateQuietPromptMock).toHaveBeenCalledWith({ quietPrompt: 'Inspect state' });
        expect(quietResult).toBe('quiet:Inspect state');
    });

    test('editMessage delegates to context.updateMessages with { index, patch }, syncs active swipe, and emits MESSAGE_EDITED', async () => {
        chat.push(
            { name: 'User', is_user: true, mes: 'Hello' },
            {
                name: 'Hero',
                is_user: false,
                mes: 'Swipe B old',
                swipe_id: 1,
                swipes: ['Swipe A untouched', 'Swipe B old'],
            },
        );
        const ctx = buildContext({}, 'char-1', {});

        await ctx.editMessage(1, 'Swipe B edited');

        expect(saveChatMock).not.toHaveBeenCalled();
        expect(updateMessagesMock).toHaveBeenCalledTimes(1);
        expect(updateMessagesMock).toHaveBeenCalledWith([
            {
                index: 1,
                patch: {
                    mes: 'Swipe B edited',
                    swipes: ['Swipe A untouched', 'Swipe B edited'],
                },
            },
        ]);
        expect(chat[1].mes).toBe('Swipe B edited');
        expect(chat[1].swipes).toEqual(['Swipe A untouched', 'Swipe B edited']);
        expect(updateMessageBlockCalls).toHaveLength(1);
        expect(patchOperationsCalls).toEqual([[
            {
                op: 'replace',
                path: '/1',
                value: expect.objectContaining({
                    mes: 'Swipe B edited',
                    swipes: ['Swipe A untouched', 'Swipe B edited'],
                }),
            },
        ]]);
        expect(emittedEvents).toEqual([
            { event: 'message_edited', args: [1] },
        ]);
    });

    test('editMessage updates user messages without swipes and ignores out-of-bounds or non-integer indices', async () => {
        chat.push({ name: 'User', is_user: true, mes: 'Initial user text' });
        const ctx = buildContext({}, 'char-1', {});

        await ctx.editMessage(0, 'Updated user text');
        expect(updateMessagesMock).toHaveBeenCalledWith([
            { index: 0, patch: { mes: 'Updated user text' } },
        ]);
        expect(chat[0].mes).toBe('Updated user text');
        expect(chat[0].swipes).toBeUndefined();
        expect(emittedEvents).toEqual([{ event: 'message_edited', args: [0] }]);

        updateMessagesMock.mockClear();
        emittedEvents.length = 0;

        for (const badId of [-1, 1, 99, null, undefined, Number.NaN, 0.5]) {
            await ctx.editMessage(badId, 'Should not apply');
        }
        expect(updateMessagesMock).not.toHaveBeenCalled();
        expect(saveChatMock).not.toHaveBeenCalled();
        expect(emittedEvents).toEqual([]);
        expect(chat[0].mes).toBe('Updated user text');
    });
});

describe('CardApp regex helpers plugin lanes', () => {
    const store = [];

    function getPluginLanes(script) {
        if (Array.isArray(script?.pluginLanes)) {
            return [...new Set(script.pluginLanes.filter(lane => lane === 'request' || lane === 'reply'))];
        }
        return script?.pluginOnly ? ['request', 'reply'] : [];
    }

    function omitLegacyPluginScope(script) {
        if (!script || typeof script !== 'object') {
            return script;
        }
        const rest = { ...script };
        delete rest.pluginOnly;
        return rest;
    }

    function normalizePluginScriptRecord(script) {
        if (!script || typeof script !== 'object') {
            return script;
        }
        return { ...omitLegacyPluginScope(script), pluginLanes: getPluginLanes(script) };
    }

    beforeEach(() => {
        store.length = 0;
        currentContextProvider = () => ({
            characterId: 0,
            characters: [{ name: 'Char 1', avatar: 'char-1.png', data: { extensions: {} } }],
            uuidv4: () => 'generated-id',
            extensionSettings: { regex: [] },
            swipe: { right: () => {} },
            worldInfoEntry: { create: () => ({}), delete: () => {} },
            chatWorldInfo: { getNames: () => [], setSelection: () => {} },
            presets: { listDocuments: () => [], readDocument: async () => null },
            regex: {
                SCRIPT_TYPES: { SCOPED: 'scoped', GLOBAL: 'global', PRESET: 'preset' },
                getScriptsByType: () => store,
                saveScriptsByType: async (scripts) => {
                    store.splice(0, store.length, ...scripts);
                },
                getPluginLanes,
                omitLegacyPluginScope,
                normalizePluginScriptRecord,
            },
        });
    });

    test('getRegexScripts normalizes legacy records and omits the old field', () => {
        store.push({ id: 'legacy', scriptName: 'Legacy rule', pluginOnly: true, placement: [1] });
        const ctx = buildContext({}, 'char-1', {});

        const scripts = ctx.getRegexScripts('character');

        expect(scripts[0]).toEqual({
            id: 'legacy',
            scriptName: 'Legacy rule',
            placement: [1],
            pluginLanes: ['request', 'reply'],
        });
        expect(scripts[0]).not.toHaveProperty('pluginOnly');
    });

    test('createRegexScript drops a caller-supplied old field and writes pluginLanes', async () => {
        const ctx = buildContext({}, 'char-1', {});

        await ctx.createRegexScript({ scriptName: 'New rule', placement: [1], pluginOnly: true });

        expect(store).toHaveLength(1);
        expect(store[0]).toMatchObject({ scriptName: 'New rule', placement: [1], pluginLanes: [] });
        expect(store[0]).not.toHaveProperty('pluginOnly');
    });

    test('updateRegexScript migrates a legacy record and drops the old field', async () => {
        store.push({ id: 'legacy', scriptName: 'Old name', pluginOnly: true, placement: [1] });
        const ctx = buildContext({}, 'char-1', {});

        await ctx.updateRegexScript('legacy', { scriptName: 'Renamed', pluginOnly: true });

        expect(store[0]).toMatchObject({
            id: 'legacy',
            scriptName: 'Renamed',
            placement: [1],
            pluginLanes: ['request', 'reply'],
        });
        expect(store[0]).not.toHaveProperty('pluginOnly');
    });
});

describe('CardApp context character-switch binding and disposal isolation', () => {
    let characters;
    let activeCharacterId;
    let updateCharacterDataMock;
    let writeExtensionFieldMock;
    let setCharacterStateMock;
    let updateCharacterStateMock;
    let deleteCharacterStateMock;
    let deleteCharacterChatMock;

    beforeEach(() => {
        characters = [
            {
                name: 'Alice',
                avatar: 'alice.png',
                data: { name: 'Alice', description: 'Alice original', extensions: {} },
            },
            {
                name: 'Bob',
                avatar: 'bob.png',
                data: { name: 'Bob', description: 'Bob original', extensions: {} },
            },
        ];
        activeCharacterId = 0;
        updateCharacterDataMock = jest.fn(async () => {});
        writeExtensionFieldMock = jest.fn(async () => true);
        setCharacterStateMock = jest.fn(async () => ({ ok: true, state: {} }));
        updateCharacterStateMock = jest.fn(async () => ({ ok: true, state: {}, updated: true }));
        deleteCharacterStateMock = jest.fn(async () => ({ ok: true }));
        deleteCharacterChatMock = jest.fn(async () => {});

        currentContextProvider = () => ({
            get characterId() { return activeCharacterId; },
            characters,
            chat: [],
            chatMetadata: {},
            extensionSettings: {},
            eventSource: { on() {}, removeListener() {}, async emit() {} },
            eventTypes: {},
            updateCharacterData: updateCharacterDataMock,
            writeExtensionField: writeExtensionFieldMock,
            character: { updateFields: updateCharacterFields },
            getCharacterState: async () => ({ ok: true, state: null }),
            setCharacterState: setCharacterStateMock,
            updateCharacterState: updateCharacterStateMock,
            deleteCharacterState: deleteCharacterStateMock,
            deleteCharacterChat: deleteCharacterChatMock,
            getPastCharacterChats: async () => [],
            swipe: { right: () => {} },
            worldInfoEntry: { create: () => ({}), delete: () => {} },
            chatWorldInfo: { getNames: () => [], setSelection: () => {} },
            presets: { listDocuments: () => [], readDocument: async () => null },
            uuidv4: () => 'test-uuid',
            getCharaFilename: (chid) => String(characters[chid]?.avatar || '').replace(/\.png$/i, ''),
        });
    });

    test('character-scoped helpers stay bound to charId after active character switches', async () => {
        const ctxAlice = buildContext({}, 'alice', {});
        activeCharacterId = 1;

        expect(ctxAlice.getCharacterData()?.avatar).toBe('alice.png');
        await ctxAlice.updateCharacterFields({
            description: 'Alice updated description',
            talkativeness: 0.8,
        });

        expect(updateCharacterDataMock).toHaveBeenCalledTimes(1);
        expect(updateCharacterDataMock).toHaveBeenCalledWith(0, { description: 'Alice updated description' }, { immediate: true });
        expect(writeExtensionFieldMock).toHaveBeenCalledTimes(1);
        expect(writeExtensionFieldMock).toHaveBeenCalledWith(0, 'talkativeness', 0.8);

        await ctxAlice.setCharacterState('ns', { a: 1 });
        expect(setCharacterStateMock).toHaveBeenCalledWith('alice.png', 'ns', { a: 1 });

        await ctxAlice.updateCharacterState('ns', () => ({ a: 2 }));
        expect(updateCharacterStateMock).toHaveBeenCalledWith('alice.png', 'ns', expect.any(Function), {});

        await ctxAlice.deleteCharacterState('ns');
        expect(deleteCharacterStateMock).toHaveBeenCalledWith('alice.png', 'ns');

        await ctxAlice.deleteChat('chat-1');
        expect(deleteCharacterChatMock).toHaveBeenCalledWith('0', 'chat-1');

        ctxAlice._dispose();
    });

    test('disposed CardApp ctx rejects character writes without mutating any character', async () => {
        const ctxAlice = buildContext({}, 'alice', {});
        ctxAlice._dispose();
        activeCharacterId = 1;

        await expect(ctxAlice.updateCharacterFields({ description: 'stale write' })).rejects.toThrow(/disposed/i);
        await expect(ctxAlice.setCharacterState('ns', { stale: true })).rejects.toThrow(/disposed/i);
        await expect(ctxAlice.updateCharacterState('ns', () => ({ stale: true }))).rejects.toThrow(/disposed/i);
        await expect(ctxAlice.deleteCharacterState('ns')).rejects.toThrow(/disposed/i);
        await expect(ctxAlice.deleteChat('chat-1')).rejects.toThrow(/disposed/i);

        expect(updateCharacterDataMock).not.toHaveBeenCalled();
        expect(writeExtensionFieldMock).not.toHaveBeenCalled();
        expect(setCharacterStateMock).not.toHaveBeenCalled();
        expect(updateCharacterStateMock).not.toHaveBeenCalled();
        expect(deleteCharacterStateMock).not.toHaveBeenCalled();
        expect(deleteCharacterChatMock).not.toHaveBeenCalled();
    });
});
