/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeAll, beforeEach, afterEach, jest } from '@jest/globals';
import { createChatScrollController } from '../../public/scripts/extensions/workbench/ui/chat-scroll.js';
import { createAskPage } from '../../public/scripts/extensions/workbench/pages/ask.js';

function createScrollableContainer({ clientHeight = 600, initialScrollHeight = 600 } = {}) {
    const body = document.createElement('div');
    let scrollHeight = initialScrollHeight;
    let scrollTop = 0;

    Object.defineProperty(body, 'clientHeight', {
        configurable: true,
        get: () => clientHeight,
    });
    Object.defineProperty(body, 'scrollHeight', {
        configurable: true,
        get: () => scrollHeight,
    });
    Object.defineProperty(body, 'scrollTop', {
        configurable: true,
        get: () => scrollTop,
        set: (value) => {
            const maxTop = Math.max(0, scrollHeight - clientHeight);
            scrollTop = Math.max(0, Math.min(Number(value) || 0, maxTop));
        },
    });

    document.body.appendChild(body);
    return {
        body,
        setScrollHeight: (next) => { scrollHeight = next; },
    };
}

describe('workbench chat-scroll & Ask live-step updates', () => {
    const origResizeObserver = globalThis.ResizeObserver;
    const origRaf = globalThis.requestAnimationFrame;
    const origCaf = globalThis.cancelAnimationFrame;

    beforeAll(() => {
        if (!globalThis.requestAnimationFrame) {
            globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
        }
        if (!globalThis.cancelAnimationFrame) {
            globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
        }
    });

    beforeEach(() => {
        document.body.innerHTML = '';
    });

    afterEach(() => {
        globalThis.ResizeObserver = origResizeObserver;
        globalThis.requestAnimationFrame = origRaf;
        globalThis.cancelAnimationFrame = origCaf;
        jest.restoreAllMocks();
    });

    test('createChatScrollController stays pinned to bottom across deferred content-visibility height expansion', () => {
        const observers = [];
        class MockResizeObserver {
            constructor(cb) {
                this.cb = cb;
                this.observed = new Set();
                this.disconnectCount = 0;
                observers.push(this);
            }
            observe(el) { this.observed.add(el); }
            disconnect() {
                this.observed.clear();
                this.disconnectCount += 1;
            }
            trigger() {
                this.cb([], this);
            }
        }
        globalThis.ResizeObserver = MockResizeObserver;

        const rafQueue = [];
        globalThis.requestAnimationFrame = (cb) => {
            const id = rafQueue.length + 1;
            rafQueue.push({ id, cb, cancelled: false });
            return id;
        };
        globalThis.cancelAnimationFrame = (id) => {
            const entry = rafQueue.find(item => item.id === id);
            if (entry) entry.cancelled = true;
        };
        const flushRaf = () => {
            const batch = rafQueue.splice(0, rafQueue.length);
            for (const entry of batch) {
                if (!entry.cancelled) entry.cb();
            }
        };

        const { body, setScrollHeight } = createScrollableContainer({ clientHeight: 600, initialScrollHeight: 600 });
        const ctrl = createChatScrollController(body);

        // Initial render collapses scrollHeight to intrinsic placeholder size (1100px)
        ctrl.paint(() => {
            body.replaceChildren();
            for (let i = 0; i < 4; i += 1) {
                const msg = document.createElement('div');
                msg.className = 'wb-msg-ai';
                body.appendChild(msg);
            }
            setScrollHeight(1100);
        }, { scroll: 'bottom' });

        expect(body.scrollTop).toBe(500);
        expect(observers).toHaveLength(1);
        expect(observers[0].observed.size).toBe(4);

        // First rAF runs while content-visibility: auto is still collapsed at 1100px
        flushRaf();
        expect(body.scrollTop).toBe(500);

        // Browser finishes layout expansion (4300px) and delivers the async scroll event
        // from the earlier programmatic write (scrollTop is still 500).
        setScrollHeight(4300);
        body.dispatchEvent(new Event('scroll'));

        // Programmatic scroll event must not drop pinnedBottom; ResizeObserver brings scrollTop to true bottom.
        observers[0].trigger();
        expect(body.scrollTop).toBe(3700);

        // Subsequent follow paint remains pinned to bottom even before another frame settles.
        ctrl.paint(() => {
            setScrollHeight(4500);
        }, { scroll: 'follow' });
        expect(body.scrollTop).toBe(3900);

        ctrl.destroy();
        expect(observers[0].observed.size).toBe(0);
    });

    test('createChatScrollController stops observing and stays put after user scrolls upward', () => {
        const observers = [];
        class MockResizeObserver {
            constructor(cb) {
                this.cb = cb;
                this.observed = new Set();
                observers.push(this);
            }
            observe(el) { this.observed.add(el); }
            disconnect() { this.observed.clear(); }
            trigger() { this.cb([], this); }
        }
        globalThis.ResizeObserver = MockResizeObserver;

        const { body, setScrollHeight } = createScrollableContainer({ clientHeight: 600, initialScrollHeight: 2000 });
        const ctrl = createChatScrollController(body);

        ctrl.paint(() => {
            body.replaceChildren();
            const msg = document.createElement('div');
            body.appendChild(msg);
            setScrollHeight(2000);
        }, { scroll: 'bottom' });
        expect(body.scrollTop).toBe(1400);
        expect(observers[0].observed.size).toBe(1);

        // User scrolls upward manually
        body.dispatchEvent(new Event('wheel'));
        body.scrollTop = 220;
        body.dispatchEvent(new Event('scroll'));

        expect(observers[0].observed.size).toBe(0);

        // Late height growth or follow paints must not pull the user back to bottom
        setScrollHeight(3000);
        observers[0].trigger();
        expect(body.scrollTop).toBe(220);

        ctrl.paint(() => {
            setScrollHeight(3200);
        }, { scroll: 'follow' });
        expect(body.scrollTop).toBe(220);

        ctrl.destroy();
    });

    test('Ask page updates live tool-step text in place without rebuilding prior message DOM nodes', async () => {
        const origFetch = globalThis.fetch;
        globalThis.fetch = jest.fn(async (url, init = {}) => {
            const payload = init.body ? JSON.parse(init.body) : {};
            if (url === '/api/ai/turns/begin') return { ok: true, status: 200, json: async () => ({ ok: true, turnId: payload.turnId }) };
            if (url === '/api/ai/turns/finalize') return { ok: true, status: 200, json: async () => ({ ok: true, turnId: payload.turnId, changes: [] }) };
            if (url === '/api/ai/vfs/bash') return { ok: true, status: 200, json: async () => ({ exitCode: 0, stdout: 'ok\n', stderr: '', totalBytes: 3, totalLines: 1 }) };
            return { ok: true, status: 200, json: async () => ({ ok: true }) };
        });

        try {
            const flush = async () => {
                for (let i = 0; i < 6; i += 1) await Promise.resolve();
                await new Promise((r) => setTimeout(r, 10));
            };
            const stored = {
                id: 'ask_inplace_1',
                kind: 'ask',
                title: 'In-place step test',
                turns: [
                    { role: 'user', text: 'First question', at: 1 },
                    { role: 'ai', answer: 'First reply body', reads: [], at: 2 },
                ],
                updatedAt: 2,
            };
            const sessions = {
                list: jest.fn(async () => [{ ...stored }]),
                get: jest.fn(async () => JSON.parse(JSON.stringify(stored))),
                create: jest.fn(async (data) => ({ ...stored, ...data })),
                update: jest.fn(async (_id, patch) => {
                    Object.assign(stored, patch);
                    return JSON.parse(JSON.stringify(stored));
                }),
            };

            let resolveCall1;
            let resolveCall2;
            let calls = 0;
            const app = {
                sessions,
                snapshot: () => ({ chat: { chatId: 'c1', label: 'Ash', floors: 2 }, card: { name: 'Ash', avatar: 'ash.png', books: [] } }),
                settings: () => ({ ask: { sources: {}, redact: true } }),
                saveSettings: jest.fn(),
                suggestions: () => [],
                askProviders: () => [],
                isOpen: () => true,
                toast: jest.fn(),
                go: jest.fn(),
                source: {
                    listRequests: async () => [],
                    frontendLogCount: async () => 0,
                    debugLoggingOn: () => true,
                    aiRequest: jest.fn(() => {
                        calls += 1;
                        if (calls === 1) return new Promise((r) => { resolveCall1 = r; });
                        return new Promise((r) => { resolveCall2 = r; });
                    }),
                },
            };

            const page = createAskPage(app);
            document.body.appendChild(page.el);
            await page.show({ sessionId: stored.id });
            await flush();

            const input = page.el.querySelector('.wb-input');
            input.value = 'Run a tool check';
            page.el.querySelector('.wb-send').click();
            await flush();

            const firstAiNodeBefore = page.el.querySelector('.wb-chat-body .wb-msg-ai');
            const livePillBefore = page.el.querySelector('.wb-chat-body .wb-reads.is-live');
            expect(firstAiNodeBefore).not.toBeNull();
            expect(livePillBefore).not.toBeNull();

            // Complete tool call #1 -> triggers onStep -> must update live status text in place
            resolveCall1({ text: '', calls: [{ id: 'c1', name: 'wb_bash', args: { command: 'ls /' } }] });
            await flush();

            const firstAiNodeAfter = page.el.querySelector('.wb-chat-body .wb-msg-ai');
            const livePillAfter = page.el.querySelector('.wb-chat-body .wb-reads.is-live');
            expect(firstAiNodeAfter).toBe(firstAiNodeBefore);
            expect(livePillAfter).toBe(livePillBefore);
            expect(livePillAfter.textContent).toContain('Run command');

            // Complete final reply -> clears live indicator and appends final answer
            resolveCall2({ text: 'All checks passed.', calls: [] });
            await flush();

            expect(page.el.querySelector('.wb-reads.is-live')).toBeNull();
            expect(page.el.textContent).toContain('All checks passed.');

            page.destroy();
        } finally {
            globalThis.fetch = origFetch;
        }
    });
});
