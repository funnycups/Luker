// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect } from '@jest/globals';
import {
    createChatTransitionCoordinator,
    loadSoloCharacterAndChat,
} from '../public/scripts/lib/chat-transition-coordinator.js';

function createDeferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function makeCoordinator() {
    return createChatTransitionCoordinator({
        isGenerating: () => false,
        hasActiveMessageEdit: () => false,
        getStreamingProcessor: () => null,
        clearStreamingProcessorIfSame: () => {},
        stopGeneration: () => {},
        confirmPopup: async () => true,
        escapeHtml: (s) => String(s),
        t: (strings, ...values) => String.raw({ raw: strings }, ...values),
        translate: (s) => s,
    });
}

describe('chatTransitionCoordinator solo chat load guards', () => {
    test('newer solo chat load invalidates an earlier in-flight load and protects chatTransitionInProgress', () => {
        const coordinator = makeCoordinator();

        coordinator.beginChatTransition();
        let activeAvatar = 'alice.png';
        const loadA = coordinator.beginSoloChatLoad(() => activeAvatar === 'alice.png');
        expect(loadA.isCurrent()).toBe(true);
        expect(coordinator.isChatTransitionInProgress()).toBe(true);

        // User switches to Bob before Alice finishes loading
        coordinator.beginChatTransition();
        activeAvatar = 'bob.png';
        const loadB = coordinator.beginSoloChatLoad(() => activeAvatar === 'bob.png');

        expect(loadA.isCurrent()).toBe(false);
        expect(loadB.isCurrent()).toBe(true);

        // Late failure or completion from Alice must NOT clear Bob's transition flag
        expect(loadA.endTransition()).toBe(false);
        expect(coordinator.isChatTransitionInProgress()).toBe(true);

        // Bob finishing clears the transition flag
        expect(loadB.endTransition()).toBe(true);
        expect(coordinator.isChatTransitionInProgress()).toBe(false);
    });

    test('starting a second solo load without an intervening epoch bump still invalidates the first', () => {
        const coordinator = makeCoordinator();
        const first = coordinator.beginSoloChatLoad();
        const second = coordinator.beginSoloChatLoad();

        expect(first.isCurrent()).toBe(false);
        expect(second.isCurrent()).toBe(true);
    });

    test('bumping chat transition epoch (e.g. group switch or close chat) invalidates an active solo load', () => {
        const coordinator = makeCoordinator();
        coordinator.beginChatTransition();
        const soloLoad = coordinator.beginSoloChatLoad();
        expect(soloLoad.isCurrent()).toBe(true);

        coordinator.bumpChatTransitionEpoch();
        expect(soloLoad.isCurrent()).toBe(false);
        expect(soloLoad.endTransition()).toBe(false);
        expect(coordinator.isChatTransitionInProgress()).toBe(true);
    });

    test('endChatTransition with a stale expectedEpoch does not clear a newer transition', () => {
        const coordinator = makeCoordinator();
        coordinator.beginChatTransition();
        const epochA = coordinator.getChatTransitionEpoch();

        coordinator.beginChatTransition();
        const epochB = coordinator.getChatTransitionEpoch();

        expect(coordinator.endChatTransition(epochA)).toBe(false);
        expect(coordinator.isChatTransitionInProgress()).toBe(true);

        expect(coordinator.endChatTransition(epochB)).toBe(true);
        expect(coordinator.isChatTransitionInProgress()).toBe(false);
    });

    test('ensureChatTransition starts a transition when idle and preserves epoch when already active', () => {
        const coordinator = makeCoordinator();
        expect(coordinator.isChatTransitionInProgress()).toBe(false);

        // Direct reload/load without prior clearChat enters transition once.
        const firstEpoch = coordinator.ensureChatTransition();
        expect(coordinator.isChatTransitionInProgress()).toBe(true);
        expect(firstEpoch).toBe(1);

        // Calling ensureChatTransition again (e.g. getChat after clearChat) must not bump epoch.
        const sameEpoch = coordinator.ensureChatTransition();
        expect(sameEpoch).toBe(firstEpoch);
        expect(coordinator.isChatTransitionInProgress()).toBe(true);

        // Ending the transition with the matching epoch restores idle state.
        expect(coordinator.endChatTransition(firstEpoch)).toBe(true);
        expect(coordinator.isChatTransitionInProgress()).toBe(false);
    });
});

describe('loadSoloCharacterAndChat', () => {
    test('runs unshallowCharacter and fetchChatData in parallel when initialChat is non-empty and waits for both', async () => {
        const unshallow = createDeferred();
        const chatFetch = createDeferred();
        const events = [];
        let expectedChat = null;

        const resultPromise = loadSoloCharacterAndChat({
            initialChat: 'Alice - 2026-12-02',
            unshallowCharacter: () => {
                events.push('unshallow:start');
                return unshallow.promise;
            },
            resolveChatName: () => {
                throw new Error('resolveChatName should not run when initialChat is already known');
            },
            onExpectedChatResolved: (chatName) => {
                expectedChat = chatName;
                events.push(`expected:${chatName}`);
            },
            fetchChatData: (chatName) => {
                events.push(`chat:start:${chatName}`);
                return chatFetch.promise;
            },
            isCurrent: () => true,
        });

        expect(expectedChat).toBe('Alice - 2026-12-02');
        expect(events).toEqual([
            'expected:Alice - 2026-12-02',
            'unshallow:start',
            'chat:start:Alice - 2026-12-02',
        ]);

        // Chat finishes first, but load must wait until unshallowing also completes.
        chatFetch.resolve([{ chat_metadata: {} }, { mes: 'hi' }]);
        let settled = false;
        resultPromise.then(() => {
            settled = true;
        });
        await Promise.resolve();
        await Promise.resolve();
        expect(settled).toBe(false);

        unshallow.resolve();
        const result = await resultPromise;
        expect(result).toEqual({
            stale: false,
            data: [{ chat_metadata: {} }, { mes: 'hi' }],
        });
    });

    test('falls back to serial unshallow before fetching chat when initialChat is empty', async () => {
        const unshallow = createDeferred();
        const events = [];
        let cardChat = '';

        const resultPromise = loadSoloCharacterAndChat({
            initialChat: '',
            unshallowCharacter: () => {
                events.push('unshallow:start');
                return unshallow.promise;
            },
            resolveChatName: () => {
                events.push(`resolve:${cardChat}`);
                return cardChat;
            },
            onExpectedChatResolved: (chatName) => {
                events.push(`expected:${chatName}`);
            },
            fetchChatData: async (chatName) => {
                events.push(`chat:start:${chatName}`);
                return [{ chat_metadata: {} }];
            },
            isCurrent: () => true,
        });

        await Promise.resolve();
        expect(events).toEqual(['unshallow:start']);

        cardChat = 'Persisted - 2026-12-02';
        unshallow.resolve();
        const result = await resultPromise;

        expect(events).toEqual([
            'unshallow:start',
            'resolve:Persisted - 2026-12-02',
            'expected:Persisted - 2026-12-02',
            'chat:start:Persisted - 2026-12-02',
        ]);
        expect(result).toEqual({
            stale: false,
            data: [{ chat_metadata: {} }],
        });
    });

    test('returns stale without exposing data when load becomes stale during parallel fetch', async () => {
        const unshallow = createDeferred();
        const chatFetch = createDeferred();
        let current = true;

        const resultPromise = loadSoloCharacterAndChat({
            initialChat: 'Alice - 2026-12-02',
            unshallowCharacter: () => unshallow.promise,
            resolveChatName: () => 'Alice - 2026-12-02',
            onExpectedChatResolved: () => {},
            fetchChatData: () => chatFetch.promise,
            isCurrent: () => current,
        });

        current = false;
        chatFetch.resolve([{ chat_metadata: {} }]);
        unshallow.resolve();

        expect(await resultPromise).toEqual({ stale: true });
    });

    test('propagates fetch failure without leaking unhandled rejection from sibling branch', async () => {
        const unshallow = createDeferred();
        const chatFetch = createDeferred();
        const unhandled = [];
        const onUnhandled = (reason) => unhandled.push(reason);
        process.on('unhandledRejection', onUnhandled);

        try {
            const resultPromise = loadSoloCharacterAndChat({
                initialChat: 'Alice - 2026-12-02',
                unshallowCharacter: () => unshallow.promise,
                resolveChatName: () => 'Alice - 2026-12-02',
                onExpectedChatResolved: () => {},
                fetchChatData: () => chatFetch.promise,
                isCurrent: () => true,
            });

            chatFetch.reject(new Error('Chat could not be loaded'));
            await expect(resultPromise).rejects.toThrow('Chat could not be loaded');

            unshallow.reject(new Error('Character load aborted'));
            await new Promise((r) => setTimeout(r, 0));
            expect(unhandled).toEqual([]);
        } finally {
            process.off('unhandledRejection', onUnhandled);
        }
    });
});
