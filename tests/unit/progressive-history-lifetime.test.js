/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import '../../public/lib/jquery-3.5.1.min.js';
import { eventSource, event_types } from '../../public/scripts/events.js';
import { INITIAL_RENDER_WINDOW } from '../../public/scripts/lib/chat-render-scheduler.js';
import { createMessageRenderer } from '../../public/scripts/messages/renderer.js';
import { chat } from '../../public/scripts/state/chat-session-store.js';

describe('progressive history listener lifetime', () => {
    let renderer, root, release, listener;

    beforeEach(() => {
        jest.useFakeTimers();
        let tick = 0;
        // Deterministically render one older row per frame.
        jest.spyOn(performance, 'now').mockImplementation(() => tick += 15);
        document.body.innerHTML = '<div id="chat"></div>';
        root = document.getElementById('chat');
        chat.push(...Array.from({ length: INITIAL_RENDER_WINDOW + 3 }, () => ({ is_user: true, mes: '', name: 'user' })));
        const noop = () => {};
        renderer = createMessageRenderer({
            getChatElement: () => $(root),
            getPowerUser: () => ({}),
            getMessageTemplate: () => $('<div class="mes"><div class="mes_text"></div></div>'),
            getItemizedPrompts: () => [],
            timestampToMoment: () => ({ isValid: () => false }),
            getThumbnailUrl: noop,
            getUserAvatar: noop,
            updateReasoningUI: noop,
            renderMessageCitations: noop,
            appendMediaToMessage: noop,
            addCopyToCodeBlocks: noop,
            applyCharacterTagsToMessageDivs: noop,
            refreshSwipeButtons: noop,
            applyStylePins: noop,
            updateEditArrowClasses: noop,
            isElementInViewport: () => false,
            lodash: { range: noop },
            delay: () => Promise.resolve(),
        });
        const pending = new Promise(resolve => { release = resolve; });
        listener = jest.fn().mockReturnValueOnce(pending);
        eventSource.on(event_types.MORE_MESSAGES_LOADED, listener);
    });

    afterEach(() => {
        release();
        eventSource.removeListener(event_types.MORE_MESSAGES_LOADED, listener);
        chat.length = 0;
        document.body.replaceChildren();
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    test('manual prepend waits for its listener before resuming the remaining range', async () => {
        await renderer.redisplayChat();
        const manual = renderer.showMoreMessages(1);
        await jest.advanceTimersByTimeAsync(100);
        expect(listener).toHaveBeenCalledTimes(1);
        expect(root.children.length).toBe(INITIAL_RENDER_WINDOW + 1);
        release();
        await manual;
        await jest.advanceTimersByTimeAsync(100);
        expect(listener).toHaveBeenCalledTimes(3);
        expect([...root.children].map(el => Number(el.getAttribute('mesid')))).toEqual(chat.map((_, i) => i));
    });

    test('a nested show-more takes ownership of the unfinished range exactly once', async () => {
        await renderer.redisplayChat();
        listener.mockReset().mockImplementationOnce(() => renderer.showMoreMessages(1));
        await renderer.showMoreMessages(1);
        await jest.advanceTimersByTimeAsync(100);
        expect(listener).toHaveBeenCalledTimes(3);
        expect([...root.children].map(el => Number(el.getAttribute('mesid')))).toEqual(chat.map((_, i) => i));
    });

    test.each(['manual', 'automatic'])('switching chats during a %s prepend listener never resumes the old task', async mode => {
        await renderer.redisplayChat();
        const manual = mode === 'manual' ? renderer.showMoreMessages(1) : null;
        await jest.advanceTimersByTimeAsync(100);
        expect(listener).toHaveBeenCalledTimes(1);
        chat.splice(0, chat.length, { is_user: true, mes: '', name: 'second' });
        await renderer.redisplayChat();
        root.scrollTop = 42;
        const request = jest.spyOn(window, 'requestAnimationFrame');
        release();
        await manual;
        await jest.advanceTimersByTimeAsync(100);
        expect(request).not.toHaveBeenCalled();
        expect(root.scrollTop).toBe(42);
        expect(root.children.length).toBe(1);
        expect(listener).toHaveBeenCalledTimes(1);
    });
});
