// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterAll, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';

describe('CardApp context editMessage and stopGeneration', () => {
    const origLuker = globalThis.Luker;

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
    let buildContext;

    beforeAll(async () => {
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

        const eventSource = {
            on() {},
            removeListener() {},
            async emit(event, ...args) {
                emittedEvents.push({ event, args });
            },
        };

        globalThis.Luker = {
            getContext: () => ({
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
            }),
        };

        ({ buildContext } = await import('../public/scripts/extensions/card-app/context.js'));
    });

    beforeEach(() => {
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

    afterAll(() => {
        if (origLuker === undefined) {
            delete globalThis.Luker;
        } else {
            globalThis.Luker = origLuker;
        }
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
