// SPDX-License-Identifier: AGPL-3.0-or-later

import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import {
    createChatChangeGuard,
    getChatSessionIdentity,
} from '../../public/scripts/extensions/orchestrator/chat-change-guard.js';
import { runLoopOrchestration } from '../../public/scripts/extensions/orchestrator/loop-runtime.js';
import { clearCurrentRun, getCurrentRun } from '../../public/scripts/extensions/orchestrator/run-state/store.js';

describe('orchestrator chat-change-guard', () => {
    test('getChatSessionIdentity distinguishes solo chats, group past chats, and closed chat', () => {
        expect(getChatSessionIdentity({
            characterId: 0,
            characters: [{ avatar: 'alice.png' }],
            chatId: 'chat-1',
        })).toBe('char:alice.png:chat-1');

        expect(getChatSessionIdentity({
            characterId: 0,
            characters: [{ avatar: 'alice.png' }],
            getCurrentChatId: () => 'chat-2',
        })).toBe('char:alice.png:chat-2');

        expect(getChatSessionIdentity({
            groupId: 'grp-1',
            chatId: 'group-chat-a',
        })).toBe('group:grp-1:group-chat-a');

        expect(getChatSessionIdentity({
            groupId: 'grp-1',
            chatId: 'group-chat-b',
        })).toBe('group:grp-1:group-chat-b');

        expect(getChatSessionIdentity({
            groupId: 'grp-1',
        })).toBe('group:grp-1');

        expect(getChatSessionIdentity({})).toBe('');
        expect(getChatSessionIdentity(null)).toBe('');
    });

    test('same-chat CHAT_CHANGED during an active run does not abort', () => {
        const ctxAliceChat1 = {
            characterId: 0,
            characters: [{ avatar: 'alice.png' }],
            chatId: 'chat-1',
        };
        const guard = createChatChangeGuard(ctxAliceChat1);
        guard.noteRunStarted(ctxAliceChat1);

        const decision = guard.evaluateChatChange(ctxAliceChat1, 'chat-1');
        expect(decision.isSameChat).toBe(true);
        expect(decision.shouldAbort).toBe(false);
        expect(decision.nextSessionId).toBe('char:alice.png:chat-1');
    });

    test('same-chat CHAT_CHANGED in a group chat does not abort, while switching group past chat aborts', () => {
        const groupChatA = { groupId: 'grp-1', chatId: 'g-chat-1' };
        const groupChatB = { groupId: 'grp-1', chatId: 'g-chat-2' };
        const guard = createChatChangeGuard(groupChatA);
        guard.noteRunStarted(groupChatA);

        expect(guard.evaluateChatChange(groupChatA, 'g-chat-1')).toMatchObject({
            isSameChat: true,
            shouldAbort: false,
        });

        expect(guard.evaluateChatChange(groupChatB, 'g-chat-2')).toMatchObject({
            isSameChat: false,
            shouldAbort: true,
            previousSessionId: 'group:grp-1:g-chat-1',
            nextSessionId: 'group:grp-1:g-chat-2',
        });
    });

    test('switching to another chat, another character, or closing chat triggers abort', () => {
        const aliceChat1 = { characterId: 0, characters: [{ avatar: 'alice.png' }, { avatar: 'bob.png' }], chatId: 'chat-1' };
        const aliceChat2 = { characterId: 0, characters: [{ avatar: 'alice.png' }, { avatar: 'bob.png' }], chatId: 'chat-2' };
        const bobChat1 = { characterId: 1, characters: [{ avatar: 'alice.png' }, { avatar: 'bob.png' }], chatId: 'chat-1' };
        const closed = { characterId: undefined, characters: [{ avatar: 'alice.png' }], chatId: undefined };

        const guard = createChatChangeGuard(aliceChat1);
        guard.noteRunStarted(aliceChat1);

        // Different chat on same character
        expect(guard.evaluateChatChange(aliceChat2, 'chat-2')).toMatchObject({
            isSameChat: false,
            shouldAbort: true,
        });

        // Start a run on chat-2, then switch character
        guard.noteRunStarted(aliceChat2);
        expect(guard.evaluateChatChange(bobChat1, 'chat-1')).toMatchObject({
            isSameChat: false,
            shouldAbort: true,
        });

        // Start a run on bob, then close chat
        guard.noteRunStarted(bobChat1);
        expect(guard.evaluateChatChange(closed, undefined)).toMatchObject({
            isSameChat: false,
            shouldAbort: true,
            nextSessionId: '',
        });
    });

    test('noteRunStarted anchors session even if guard initialized before any chat was opened', () => {
        const guard = createChatChangeGuard({});
        const aliceChat1 = { characterId: 0, characters: [{ avatar: 'alice.png' }], chatId: 'chat-1' };
        guard.noteRunStarted(aliceChat1);

        expect(guard.evaluateChatChange(aliceChat1, 'chat-1')).toMatchObject({
            isSameChat: true,
            shouldAbort: false,
        });
    });
});

describe('loop-runtime unified chatKey', () => {
    beforeEach(() => {
        clearCurrentRun();
    });

    test('records canonical getChatKey(context) in RunStateStore matching director/spec/agenda', async () => {
        let observedRunChatKey = null;
        const sendLlm = jest.fn().mockImplementation(async () => {
            observedRunChatKey = getCurrentRun()?.chatKey ?? null;
            return {
                toolCalls: [{ id: 'tc1', name: 'finalize', args: { capsule_text: 'done' } }],
                assistantText: '',
            };
        });

        const context = {
            characterId: 0,
            characters: [{ avatar: 'alice.png', name: 'Alice' }],
            chatId: 'chat-loop-1',
            chat: [],
        };
        const profile = {
            mode: 'loop',
            apiPresetName: '',
            promptPresetName: '',
            system_prompt: 'Test loop.',
            tools: {
                note: { open: false, close: false },
                chat: { read_range: false, search: false },
                lorebook: { search: false, get: false },
                memory: { search: false, list_recent: false, get: false },
                finalize: true,
            },
            max_rounds: 3,
            wall_clock_budget_ms: 60000,
            capsule_inject: { position: 'atDepth', depth: 0, role: 'system', customInstruction: '' },
        };

        await runLoopOrchestration(context, { signal: new AbortController().signal, coreChat: [] }, profile, { sendLlm });

        expect(observedRunChatKey).toBe('char:alice.png:chat-loop-1');
    });
});
