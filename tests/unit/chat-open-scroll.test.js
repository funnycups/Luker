/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import {
    INITIAL_RENDER_WINDOW,
} from '../../public/scripts/lib/chat-render-scheduler.js';
import { createMessageRenderer } from '../../public/scripts/messages/renderer.js';
import {
    appRuntimeState,
    resetAllRuntimeStores,
    setChat,
    setConverter,
    setScrollLock,
} from '../../public/scripts/state/index.js';

const MESSAGE_HEIGHT_PX = 100;
const VIEWPORT_HEIGHT_PX = 400;

/**
 * Minimal DOM-backed jQuery shim covering only the methods exercised by
 * `createMessageRenderer` during `printMessages` / `redisplayChat` / `scrollOnMediaLoad`.
 */
function createJQueryShim() {
    function wrap(input) {
        let elements;
        if (!input) {
            elements = [];
        } else if (input._isJq) {
            elements = [...input._els];
        } else if (typeof input === 'string') {
            if (input.trim().startsWith('<')) {
                const tpl = document.createElement('template');
                tpl.innerHTML = input.trim();
                elements = Array.from(tpl.content.children);
            } else {
                elements = Array.from(document.querySelectorAll(input));
            }
        } else if (input instanceof Element) {
            elements = [input];
        } else if (Array.isArray(input)) {
            elements = input.flatMap((item) => (item?._isJq ? item._els : (item instanceof Element ? [item] : [])));
        } else {
            elements = [];
        }

        const api = {
            _isJq: true,
            _els: elements,
            get length() { return this._els.length; },
            get(index) { return index === undefined ? [...this._els] : this._els[index]; },
            toArray() { return [...this._els]; },
            clone() { return wrap(this._els.map((el) => el.cloneNode(true))); },
            find(selector) {
                const found = [];
                for (const el of this._els) {
                    found.push(...el.querySelectorAll(selector));
                }
                return wrap(found);
            },
            children(selector) {
                const found = [];
                for (const el of this._els) {
                    for (const child of el.children) {
                        if (!selector || child.matches(selector)) {
                            found.push(child);
                        }
                    }
                }
                return wrap(found);
            },
            filter(predicate) {
                if (typeof predicate === 'function') {
                    return wrap(this._els.filter((el, idx) => predicate(idx, el)));
                }
                return wrap(this._els.filter((el) => el.matches(predicate)));
            },
            first() { return wrap(this._els[0] ? [this._els[0]] : []); },
            last() { return wrap(this._els.length ? [this._els[this._els.length - 1]] : []); },
            addClass(cls) {
                for (const el of this._els) el.classList.add(...String(cls).split(/\s+/).filter(Boolean));
                return api;
            },
            removeClass(cls) {
                for (const el of this._els) el.classList.remove(...String(cls).split(/\s+/).filter(Boolean));
                return api;
            },
            attr(name, value) {
                if (name && typeof name === 'object') {
                    for (const [k, v] of Object.entries(name)) {
                        for (const el of this._els) el.setAttribute(k, String(v ?? ''));
                    }
                    return api;
                }
                if (value === undefined) return this._els[0]?.getAttribute(name) ?? undefined;
                for (const el of this._els) el.setAttribute(name, String(value ?? ''));
                return api;
            },
            text(value) {
                if (value === undefined) return this._els[0]?.textContent ?? '';
                for (const el of this._els) el.textContent = String(value ?? '');
                return api;
            },
            html(value) {
                if (value === undefined) return this._els[0]?.innerHTML ?? '';
                for (const el of this._els) el.innerHTML = String(value ?? '');
                return api;
            },
            append(content) {
                const hostEl = this._els[0];
                if (!hostEl) return api;
                if (typeof content === 'string') {
                    const tpl = document.createElement('template');
                    tpl.innerHTML = content;
                    hostEl.appendChild(tpl.content);
                } else if (Array.isArray(content)) {
                    for (const item of content) {
                        if (item instanceof Node) hostEl.appendChild(item);
                    }
                } else if (content?._isJq) {
                    for (const item of content._els) hostEl.appendChild(item);
                } else if (content instanceof Node) {
                    hostEl.appendChild(content);
                }
                return api;
            },
            prepend(content) {
                const hostEl = this._els[0];
                if (!hostEl) return api;
                const nodes = typeof content === 'string'
                    ? (() => { const t = document.createElement('template'); t.innerHTML = content; return Array.from(t.content.childNodes); })()
                    : (content?._isJq ? content._els : (Array.isArray(content) ? content : [content]));
                for (let i = nodes.length - 1; i >= 0; i--) {
                    if (nodes[i] instanceof Node) hostEl.insertBefore(nodes[i], hostEl.firstChild);
                }
                return api;
            },
            remove() {
                for (const el of this._els) el.remove();
                return api;
            },
            show() { return api; },
            hide() { return api; },
            on() { return api; },
            off() { return api; },
            empty() {
                for (const el of this._els) el.innerHTML = '';
                return api;
            },
        };

        for (let i = 0; i < elements.length; i++) {
            api[i] = elements[i];
        }
        return api;
    }

    return wrap;
}

function createHarness({
    messageCount = 30,
    powerUserOverrides = {},
    messageHeightPx = MESSAGE_HEIGHT_PX,
    viewportHeightPx = VIEWPORT_HEIGHT_PX,
    extraBottomHeight = () => 0,
    messageHtmlBuilder = (index) => `<p>Message #${index}</p>`,
} = {}) {
    const jq = createJQueryShim();
    globalThis.$ = jq;

    const chatContainer = document.createElement('div');
    chatContainer.id = 'chat';
    document.body.appendChild(chatContainer);

    let scrollTopValue = 0;
    const computeScrollHeight = () => {
        const count = chatContainer.querySelectorAll('.mes').length;
        return count * messageHeightPx + extraBottomHeight();
    };
    const clampScrollTop = (next) => {
        const maxTop = Math.max(0, computeScrollHeight() - viewportHeightPx);
        return Math.max(0, Math.min(Number(next) || 0, maxTop));
    };

    Object.defineProperties(chatContainer, {
        clientHeight: { configurable: true, get: () => viewportHeightPx },
        scrollHeight: { configurable: true, get: computeScrollHeight },
        scrollTop: {
            configurable: true,
            get: () => {
                scrollTopValue = clampScrollTop(scrollTopValue);
                return scrollTopValue;
            },
            set: (val) => { scrollTopValue = clampScrollTop(val); },
        },
    });
    // Dynamically measure each .mes top offset relative to chatContainer's scrolled viewport.
    const origGetBoundingClientRect = Element.prototype.getBoundingClientRect;
    jest.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function () {
        if (this === chatContainer) {
            return { top: 0, bottom: viewportHeightPx, left: 0, right: 800, width: 800, height: viewportHeightPx };
        }
        if (this.classList?.contains('mes') && this.parentNode === chatContainer) {
            const allMes = Array.from(chatContainer.querySelectorAll('.mes'));
            const idx = allMes.indexOf(this);
            const docTop = idx >= 0 ? idx * messageHeightPx : 0;
            const top = docTop - clampScrollTop(scrollTopValue);
            return { top, bottom: top + messageHeightPx, left: 0, right: 800, width: 800, height: messageHeightPx };
        }
        return origGetBoundingClientRect.call(this);
    });

    const template = jq(`
        <div class="mes">
            <div class="avatar"><img src="" /></div>
            <div class="mes_block">
                <div class="ch_name"><span class="name_text"></span><span class="timestamp"></span></div>
                <div class="mes_text"></div>
                <div class="mes_bias"></div>
                <div class="mes_timer"></div>
                <div class="tokenCounterDisplay"></div>
                <div class="mes_bookmark"></div>
                <div class="mes_prompt"></div>
            </div>
        </div>
    `);

    const messages = Array.from({ length: messageCount }, (_, i) => ({
        name: i % 2 === 0 ? 'User' : 'Bot',
        is_user: i % 2 === 0,
        is_system: false,
        send_date: 1700000000000 + i * 1000,
        mes: messageHtmlBuilder(i),
        extra: {},
    }));
    setChat(messages);
    setConverter({ makeHtml: (s) => String(s ?? '') });

    const powerUser = {
        auto_scroll_chat_to_bottom: false,
        auto_scroll_to_new_message_top: false,
        waifuMode: false,
        chat_truncation: 100,
        show_user_prompt_bias: false,
        allow_name2_display: true,
        timestamp_model_icon: false,
        reasoning: { prefix: '', suffix: '' },
        ...powerUserOverrides,
    };

    // Deterministic animation frame queue so tests can step frame-by-frame.
    let nextRafId = 1;
    /** @type {Map<number, () => void>} */
    const rafQueue = new Map();
    const origRaf = globalThis.requestAnimationFrame;
    const origCaf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = (cb) => {
        const id = nextRafId++;
        rafQueue.set(id, cb);
        return id;
    };
    globalThis.cancelAnimationFrame = (id) => {
        rafQueue.delete(id);
    };

    /** @type {Array<() => void>} */
    const pendingDelays = [];
    const flushDelayTimers = async () => {
        const resolvers = pendingDelays.splice(0, pendingDelays.length);
        for (const resolve of resolvers) {
            resolve();
        }
        await Promise.resolve();
        await Promise.resolve();
    };

    const flushOneFrame = async () => {
        const batch = Array.from(rafQueue.entries());
        rafQueue.clear();
        for (const [, cb] of batch) {
            await cb();
        }
        await Promise.resolve();
    };

    const flushAllFrames = async () => {
        // Drain every queued rAF until progressive render and scrolls settle.
        while (rafQueue.size > 0) {
            await flushOneFrame();
        }
    };

    const renderer = createMessageRenderer({
        DOMPurify: { sanitize: (html) => String(html ?? '') },
        MessageFormatter: { stage: { BEFORE_MACRO: 0, BEFORE_MARKDOWN: 1, AFTER_MARKDOWN: 2 }, runStage: (_s, text) => text },
        SVGInject: () => {},
        ToolManager: { getToolCalls: () => [] },
        addCopyToCodeBlocks: () => {},
        appendMediaToMessage: () => {},
        applyCharacterTagsToMessageDivs: () => {},
        applyStylePins: () => {},
        canUseNegativeLookbehind: () => true,
        clamp: (v, lo, hi) => Math.max(lo, Math.min(hi, v)),
        decodeStyleTags: (s) => s,
        delay: () => new Promise((resolve) => { pendingDelays.push(resolve); }),
        encodeStyleTags: (s) => s,
        escapeHtml: (s) => String(s ?? ''),
        escapeRegex: (s) => String(s ?? ''),
        extractMathPlaceholders: (s) => ({ text: s, placeholders: [] }),
        fixMarkdown: (s) => s,
        getChatElement: () => jq(chatContainer),
        getItemizedPrompts: () => [],
        getLastMessageId: () => appRuntimeState.chatSession.chat.length - 1,
        getMessageTemplate: () => template.clone(),
        getPowerUser: () => powerUser,
        getRegexedString: (s) => s,
        getThumbnailUrl: () => '',
        getUserAvatar: () => '',
        isElementInViewport: () => false,
        lodash: { range: (start, end) => Array.from({ length: Math.max(0, end - start) }, (_, i) => start + i) },
        moment: (ts) => ({ isValid: () => true, format: () => String(ts) }),
        regex_placement: { AI_OUTPUT: 2, USER_INPUT: 1 },
        refreshSwipeButtons: () => {},
        renderMessageCitations: () => {},
        restoreMathPlaceholders: (s) => s,
        substituteParams: (s) => s,
        timestampToMoment: (ts) => ({ isValid: () => true, format: () => String(ts) }),
        updateEditArrowClasses: () => {},
        updateReasoningUI: () => {},
        updateSwipeCounter: () => {},
    });

    const cleanup = () => {
        globalThis.requestAnimationFrame = origRaf;
        globalThis.cancelAnimationFrame = origCaf;
        delete globalThis.$;
        chatContainer.remove();
    };

    return {
        chatContainer,
        powerUser,
        renderer,
        flushOneFrame,
        flushAllFrames,
        flushDelayTimers,
        cleanup,
    };
}

let activeCleanup = null;

beforeEach(() => {
    resetAllRuntimeStores();
});

afterEach(() => {
    activeCleanup?.();
    activeCleanup = null;
    document.body.innerHTML = '';
    resetAllRuntimeStores();
    jest.restoreAllMocks();
});

describe('chat open scroll positioning when auto_scroll_chat_to_bottom is disabled', () => {
    test('long chat (> INITIAL_RENDER_WINDOW) lands on the latest message and stays pinned through progressive prepends', async () => {
        const total = INITIAL_RENDER_WINDOW + 14; // 30 messages
        const harness = createHarness({ messageCount: total, powerUserOverrides: { auto_scroll_chat_to_bottom: false } });
        activeCleanup = harness.cleanup;

        // Simulate a stale scrollLock left behind by a previously closed chat.
        setScrollLock(true);

        await harness.renderer.printMessages();

        // Frame 0 only mounted the latest window; scrollLock must already be cleared.
        expect(appRuntimeState.chatSession.scrollLock).toBe(false);
        expect(harness.chatContainer.querySelectorAll('.mes')).toHaveLength(INITIAL_RENDER_WINDOW);

        // Frame 1 settles the initial scroll onto the bottom of the latest window.
        await harness.flushOneFrame();
        expect(harness.chatContainer.scrollTop).toBe(INITIAL_RENDER_WINDOW * MESSAGE_HEIGHT_PX - VIEWPORT_HEIGHT_PX);

        // Subsequent frames progressively prepend earlier messages while keeping the viewport at the latest message.
        await harness.flushAllFrames();
        expect(harness.chatContainer.querySelectorAll('.mes')).toHaveLength(total);
        expect(harness.chatContainer.scrollTop).toBe(total * MESSAGE_HEIGHT_PX - VIEWPORT_HEIGHT_PX);
    });

    test('short chat (<= INITIAL_RENDER_WINDOW) still scrolls to the latest message on reopen', async () => {
        const total = 8;
        const harness = createHarness({ messageCount: total, powerUserOverrides: { auto_scroll_chat_to_bottom: false } });
        activeCleanup = harness.cleanup;

        await harness.renderer.printMessages();
        await harness.flushAllFrames();

        expect(harness.chatContainer.querySelectorAll('.mes')).toHaveLength(total);
        expect(harness.chatContainer.scrollTop).toBe(total * MESSAGE_HEIGHT_PX - VIEWPORT_HEIGHT_PX);
    });

    test('respects user scroll-up during progressive prepending instead of pulling back to bottom', async () => {
        let clock = 0;
        // Advance monotonic clock past the 10ms frame budget on each message so prepending spans multiple frames.
        jest.spyOn(performance, 'now').mockImplementation(() => {
            clock += 15;
            return clock;
        });

        const total = INITIAL_RENDER_WINDOW + 4; // 20 messages: 4 earlier messages prepended one per frame
        const harness = createHarness({ messageCount: total, powerUserOverrides: { auto_scroll_chat_to_bottom: false } });
        activeCleanup = harness.cleanup;

        await harness.renderer.printMessages();
        // Frame 1: initial scroll lands at bottom of the 16-message tail (1200px).
        await harness.flushOneFrame();
        expect(harness.chatContainer.scrollTop).toBe(1200);

        // Frame 2: first earlier message prepended; user has not scrolled so viewport stays at new bottom (1300px).
        await harness.flushOneFrame();
        expect(harness.chatContainer.querySelectorAll('.mes')).toHaveLength(INITIAL_RENDER_WINDOW + 1);
        expect(harness.chatContainer.scrollTop).toBe(1300);

        // User scrolls up into history mid-load.
        harness.chatContainer.scrollTop = 700;
        setScrollLock(true);

        // Remaining 3 earlier messages prepend (+300px); scrollTop compensates to keep the user's reading spot (1000px), not bottom (1600px).
        await harness.flushAllFrames();
        expect(harness.chatContainer.querySelectorAll('.mes')).toHaveLength(total);
        expect(harness.chatContainer.scrollTop).toBe(1000);
    });

    test('streaming and normal scrollChatToBottom calls still respect auto_scroll_chat_to_bottom=false', async () => {
        const harness = createHarness({ messageCount: 10, powerUserOverrides: { auto_scroll_chat_to_bottom: false } });
        activeCleanup = harness.cleanup;

        await harness.renderer.printMessages();
        await harness.flushAllFrames();
        expect(harness.chatContainer.scrollTop).toBe(600);

        // User scrolls up while reading, then a streaming frame invokes scrollChatToBottom without force.
        harness.chatContainer.scrollTop = 200;
        harness.renderer.scrollChatToBottom({ waitForFrame: true });
        await harness.flushAllFrames();

        expect(harness.chatContainer.scrollTop).toBe(200);
    });

    test('ignores disabled auto_scroll_to_new_message_top when auto_scroll_chat_to_bottom is off, but still honors waifuMode', async () => {
        const nonWaifu = createHarness({
            messageCount: 10,
            messageHeightPx: 600,
            viewportHeightPx: 400,
            powerUserOverrides: {
                auto_scroll_chat_to_bottom: false,
                auto_scroll_to_new_message_top: true,
                waifuMode: false,
            },
        });
        activeCleanup = nonWaifu.cleanup;

        await nonWaifu.renderer.printMessages();
        await nonWaifu.flushAllFrames();
        // Bottom of 10 * 600px chat with 400px viewport is 5600px (not last-message top 5400px).
        expect(nonWaifu.chatContainer.scrollTop).toBe(5600);

        nonWaifu.cleanup();
        activeCleanup = null;
        resetAllRuntimeStores();

        const waifu = createHarness({
            messageCount: 10,
            messageHeightPx: 600,
            viewportHeightPx: 400,
            powerUserOverrides: {
                auto_scroll_chat_to_bottom: false,
                auto_scroll_to_new_message_top: false,
                waifuMode: true,
            },
        });
        activeCleanup = waifu.cleanup;

        await waifu.renderer.printMessages();
        await waifu.flushAllFrames();
        // Last message (index 9) starts at 9 * 600 = 5400px.
        expect(waifu.chatContainer.scrollTop).toBe(5400);
    });

    test('late media load after printMessages follows the bottom unless the user scrolled up or switched chats', async () => {
        let imageHeight = 0;
        const harness = createHarness({
            messageCount: 6,
            powerUserOverrides: { auto_scroll_chat_to_bottom: false },
            extraBottomHeight: () => imageHeight,
            messageHtmlBuilder: (index) => (index === 5 ? '<img src="https://example.test/art.png" />' : `<p>Message #${index}</p>`),
        });
        activeCleanup = harness.cleanup;

        await harness.renderer.printMessages();
        await harness.flushAllFrames();
        expect(harness.chatContainer.scrollTop).toBe(200);

        const img = harness.chatContainer.querySelector('.mes_block img');
        expect(img).not.toBeNull();
        Object.defineProperty(img, 'complete', { configurable: true, value: false });

        // Trigger the delayed scrollOnMediaLoad({ force: true }) from printMessages().
        await harness.flushDelayTimers();

        // Image finishes loading and expands the latest message by 300px.
        imageHeight = 300;
        img.dispatchEvent(new Event('load'));
        await harness.flushAllFrames();
        expect(harness.chatContainer.scrollTop).toBe(500);

        // Now verify that if the user scrolled up before the media loads, scrollOnMediaLoad does not hijack scrollTop.
        harness.chatContainer.scrollTop = 100;
        setScrollLock(true);
        imageHeight = 500;
        harness.renderer.scrollOnMediaLoad({ force: true });
        img.dispatchEvent(new Event('load'));
        await harness.flushAllFrames();
        expect(harness.chatContainer.scrollTop).toBe(100);
    });

    test('stale delayed scrollOnMediaLoad is cancelled when chat is closed or a new message arrives', async () => {
        let imageHeight = 0;
        const harness = createHarness({
            messageCount: 6,
            powerUserOverrides: { auto_scroll_chat_to_bottom: false },
            extraBottomHeight: () => imageHeight,
            messageHtmlBuilder: (index) => (index === 5 ? '<img src="https://example.test/art.png" />' : `<p>Message #${index}</p>`),
        });
        activeCleanup = harness.cleanup;

        await harness.renderer.printMessages();
        await harness.flushAllFrames();

        // A new message arrives before the delayed scrollOnMediaLoad runs; user stays where they were.
        harness.chatContainer.scrollTop = 50;
        appRuntimeState.chatSession.chat.push({
            name: 'Bot',
            is_user: false,
            is_system: false,
            send_date: 1700000999000,
            mes: '<p>Streaming reply</p>',
            extra: {},
        });
        imageHeight = 300;
        await harness.flushDelayTimers();
        await harness.flushAllFrames();
        expect(harness.chatContainer.scrollTop).toBe(50);

        // User closes the chat before a subsequent delayed scrollOnMediaLoad runs.
        await harness.renderer.printMessages();
        await harness.flushAllFrames();
        harness.chatContainer.innerHTML = '';
        setChat([]);
        imageHeight = 400;

        await harness.flushDelayTimers();
        await harness.flushAllFrames();
        expect(harness.chatContainer.scrollTop).toBe(0);
    });

    test('direct redisplayChat without pinInitialBottom keeps existing non-auto-scroll behavior', async () => {
        const total = INITIAL_RENDER_WINDOW + 4;
        const harness = createHarness({ messageCount: total, powerUserOverrides: { auto_scroll_chat_to_bottom: false } });
        activeCleanup = harness.cleanup;

        await harness.renderer.redisplayChat({ startIndex: 0, fade: false });
        await harness.flushAllFrames();

        // Without printMessages() forcing initial bottom alignment, redisplayChat preserves viewport offset across prepends.
        expect(harness.chatContainer.scrollTop).toBe(4 * MESSAGE_HEIGHT_PX);
    });
});
