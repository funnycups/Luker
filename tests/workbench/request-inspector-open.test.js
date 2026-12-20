/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { createRequestInspector } from '../../public/scripts/request-inspector-core.js';

const callGenericPopupMock = jest.fn();

/** Minimal DOM-backed jQuery stand-in covering openInspectorPanel() interactions. */
function makeMiniJQuery() {
    const delegated = new WeakMap();
    function wrap(el) {
        const wrapper = {
            0: el,
            length: el ? 1 : 0,
            html(markup) {
                if (markup === undefined) return el ? el.innerHTML : '';
                if (el) el.innerHTML = markup;
                return wrapper;
            },
            on(eventName, selector, handler) {
                if (!el) return wrapper;
                const fn = typeof selector === 'function' ? selector : handler;
                const sel = typeof selector === 'function' ? null : selector;
                if (!sel) {
                    el.addEventListener(eventName, (ev) => fn.call(el, ev));
                    return wrapper;
                }
                let byEvent = delegated.get(el);
                if (!byEvent) {
                    byEvent = new Map();
                    delegated.set(el, byEvent);
                }
                let list = byEvent.get(eventName);
                if (!list) {
                    list = [];
                    byEvent.set(eventName, list);
                    el.addEventListener(eventName, (ev) => {
                        let stopped = false;
                        const origStop = ev.stopPropagation.bind(ev);
                        ev.stopPropagation = () => { stopped = true; origStop(); };
                        for (let node = ev.target; node && node !== el && !stopped; node = node.parentElement) {
                            for (const item of list) {
                                if (node.matches?.(item.sel)) {
                                    item.fn.call(node, ev);
                                    if (stopped) break;
                                }
                            }
                        }
                    });
                }
                list.push({ sel, fn });
                return wrapper;
            },
            find(selector) {
                return wrap(el ? el.querySelector(selector) : null);
            },
            closest(selector) {
                return wrap(el ? el.closest(selector) : null);
            },
            data(key) {
                return el?.getAttribute?.(`data-${key}`) ?? undefined;
            },
            attr(name) {
                return el?.getAttribute?.(name) ?? undefined;
            },
            val() {
                return el?.value ?? '';
            },
            prop() {
                return wrapper;
            },
            scrollTop() {
                return wrapper;
            },
            after() {
                return wrapper;
            },
            append() {
                return wrapper;
            },
        };
        return wrapper;
    }

    const $ = (input) => {
        if (typeof input === 'function') return; // document-ready hook
        if (typeof input === 'string') {
            const trimmed = input.trim();
            if (trimmed.startsWith('<')) {
                const tpl = document.createElement('template');
                tpl.innerHTML = trimmed;
                return wrap(tpl.content.firstElementChild);
            }
            return wrap(document.querySelector(trimmed));
        }
        return wrap(input);
    };
    return $;
}

const $stub = makeMiniJQuery();
globalThis.$ = $stub;
globalThis.jQuery = $stub;

const { openRequestInspector } = createRequestInspector({
    callGenericPopup: callGenericPopupMock,
    POPUP_TYPE: { TEXT: 1 },
    getRequestHeaders: () => ({ 'X-CSRF-Token': 'test' }),
});

describe('request-inspector openRequestInspector security & 404 fallback', () => {
    let origFetch;
    let origToastr;

    beforeEach(() => {
        origFetch = globalThis.fetch;
        origToastr = globalThis.toastr;
        callGenericPopupMock.mockClear();
        globalThis.toastr = {
            info: jest.fn(),
            success: jest.fn(),
            error: jest.fn(),
        };
        document.body.innerHTML = '';
    });

    afterEach(() => {
        globalThis.fetch = origFetch;
        globalThis.toastr = origToastr;
        jest.restoreAllMocks();
    });

    test('rejects path-traversal and reserved requestIds without issuing detail fetch and falls back to list', async () => {
        const fetchedUrls = [];
        globalThis.fetch = jest.fn(async (url) => {
            fetchedUrls.push(String(url));
            if (String(url) === '/api/request-inspector/list') {
                return {
                    ok: true,
                    json: async () => [{ id: 'req_safe_1', type: 'chat', source: 'openai', model: 'gpt-4o', status: 'success', timestamp: Date.now() }],
                };
            }
            throw new Error(`Unexpected detail fetch: ${url}`);
        });

        for (const badId of ['../secrets', 'foo/bar', 'a\\b', 'req?x=1', 'req#hash', 'list', 'LIST', 'List', 'events', 'EVENTS', '.', '..', 'bad id']) {
            fetchedUrls.length = 0;
            globalThis.toastr.info.mockClear();
            callGenericPopupMock.mockClear();

            await openRequestInspector(badId);

            expect(fetchedUrls).toEqual(['/api/request-inspector/list']);
            expect(globalThis.toastr.info).toHaveBeenCalledTimes(1);
            const content = callGenericPopupMock.mock.calls[0][0];
            expect(content[0].querySelector('.ri-filter-bar')).not.toBeNull();
            expect(content[0].innerHTML).toContain('req_safe_1');
        }
    });

    test('falls back from 404 detail response to list view with toast notice instead of empty dead-end page', async () => {
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const fetchedUrls = [];
        globalThis.fetch = jest.fn(async (url) => {
            fetchedUrls.push(String(url));
            if (String(url) === '/api/request-inspector/req_expired_404') {
                return { ok: false, status: 404 };
            }
            if (String(url) === '/api/request-inspector/list') {
                return {
                    ok: true,
                    json: async () => [{ id: 'req_recent_1', type: 'chat', source: 'openai', model: 'claude-3', status: 'success', timestamp: Date.now() }],
                };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });

        await openRequestInspector('req_expired_404');

        expect(fetchedUrls).toEqual([
            '/api/request-inspector/req_expired_404',
            '/api/request-inspector/list',
        ]);
        expect(globalThis.toastr.info).toHaveBeenCalledTimes(1);
        expect(globalThis.toastr.error).not.toHaveBeenCalled();
        const content = callGenericPopupMock.mock.calls[0][0];
        expect(content[0].querySelector('.ri-filter-bar')).not.toBeNull();
        expect(content[0].innerHTML).toContain('req_recent_1');
        expect(content[0].querySelector('.ri-empty')).toBeNull();
        errorSpy.mockRestore();
    });

    test('surfaces non-404 detail load failure with error toast instead of not-found notice', async () => {
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        globalThis.fetch = jest.fn(async (url) => {
            if (String(url) === '/api/request-inspector/req_server_err') {
                return { ok: false, status: 500 };
            }
            if (String(url) === '/api/request-inspector/list') {
                return {
                    ok: true,
                    json: async () => [{ id: 'req_recent_2', type: 'chat', source: 'openai', model: 'claude-3', status: 'success', timestamp: Date.now() }],
                };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });

        await openRequestInspector('req_server_err');

        expect(globalThis.toastr.info).not.toHaveBeenCalled();
        expect(globalThis.toastr.error).toHaveBeenCalledTimes(1);
        expect(globalThis.toastr.error.mock.calls[0][0]).toContain('HTTP 500');
        const content = callGenericPopupMock.mock.calls[0][0];
        expect(content[0].querySelector('.ri-filter-bar')).not.toBeNull();
        expect(content[0].innerHTML).toContain('req_recent_2');
        errorSpy.mockRestore();
    });

    test('URL-encodes valid requestId for both detail fetch and export link download', async () => {
        const specialId = 'req:abc+1%2';
        const encodedId = encodeURIComponent(specialId);
        const fetchedUrls = [];
        globalThis.fetch = jest.fn(async (url) => {
            fetchedUrls.push(String(url));
            if (String(url) === `/api/request-inspector/${encodedId}`) {
                return {
                    ok: true,
                    json: async () => ({
                        id: specialId,
                        type: 'chat',
                        source: 'openai',
                        model: 'gemini-2.5-pro',
                        status: 'success',
                        httpStatus: 200,
                        durationMs: 420,
                        timestamp: Date.now(),
                        fullMessages: [{ role: 'user', content: 'hi' }],
                        responseText: 'hello',
                    }),
                };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });

        await openRequestInspector(specialId);

        expect(fetchedUrls).toEqual([`/api/request-inspector/${encodedId}`]);
        expect(globalThis.toastr.info).not.toHaveBeenCalled();

        const content = callGenericPopupMock.mock.calls[0][0];
        const exportBtn = content[0].querySelector('.ri-export');
        expect(exportBtn).not.toBeNull();
        expect(content[0].querySelector('.ri-back')).not.toBeNull();

        // Intercept created anchor element to assert encoded export URL
        let clickedHref = '';
        const origCreateElement = document.createElement.bind(document);
        jest.spyOn(document, 'createElement').mockImplementation((tagName) => {
            const node = origCreateElement(tagName);
            if (String(tagName).toLowerCase() === 'a') {
                node.click = () => { clickedHref = node.getAttribute('href') || ''; };
            }
            return node;
        });

        exportBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
        expect(clickedHref).toBe(`/api/request-inspector/${encodedId}/export`);
    });

    test('reopening without initialRequestId resets cachedDetail and currentDetailSearch', async () => {
        const fetchedUrls = [];
        globalThis.fetch = jest.fn(async (url, opts) => {
            const target = String(url);
            fetchedUrls.push(`${opts?.method || 'GET'} ${target}`);
            if (target === '/api/request-inspector/req_prev_1') {
                return {
                    ok: true,
                    json: async () => ({
                        id: 'req_prev_1',
                        type: 'chat',
                        source: 'openai',
                        model: 'gpt-4o',
                        status: 'success',
                        httpStatus: 200,
                        durationMs: 300,
                        timestamp: Date.now(),
                        fullMessages: [{ role: 'user', content: 'old detail' }],
                        responseText: 'old reply',
                    }),
                };
            }
            if (target === '/api/request-inspector/list') {
                return {
                    ok: true,
                    json: async () => [{
                        id: 'req_running_2',
                        type: 'chat',
                        source: 'openai',
                        model: 'gpt-4o',
                        status: 'running',
                        abortKind: 'request',
                        timestamp: Date.now(),
                    }],
                };
            }
            if (target === '/api/request-inspector/req_running_2/abort') {
                return { ok: true, json: async () => ({ ok: true }) };
            }
            throw new Error(`Unexpected fetch: ${target}`);
        });

        await openRequestInspector('req_prev_1');
        const firstContent = callGenericPopupMock.mock.calls[0][0];
        const detailSearch = firstContent[0].querySelector('.ri-detail-search');
        if (detailSearch) {
            detailSearch.value = 'stale-query';
            detailSearch.dispatchEvent(new window.Event('input', { bubbles: true }));
        }

        // Reopen in list mode (no initialRequestId) and trigger refresh via abort button
        fetchedUrls.length = 0;
        callGenericPopupMock.mockClear();
        await openRequestInspector();
        const listContent = callGenericPopupMock.mock.calls[0][0];
        const abortBtn = listContent[0].querySelector('.ri-abort-btn');
        expect(abortBtn).not.toBeNull();
        abortBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
        await new Promise(r => setTimeout(r, 10));

        expect(fetchedUrls).toEqual([
            'GET /api/request-inspector/list',
            'POST /api/request-inspector/req_running_2/abort',
            'GET /api/request-inspector/list',
        ]);
        expect(fetchedUrls.some(u => u.includes('req_prev_1'))).toBe(false);
    });

    test('surfaces list load errors explicitly and preserves cached list and detail views on refresh/click failures', async () => {
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            // 1) Initial list fetch fails -> error toast + explicit error UI (never empty-list placeholder)
            globalThis.fetch = jest.fn(async () => ({ ok: false, status: 503 }));
            await openRequestInspector();
            expect(globalThis.toastr.error).toHaveBeenCalledTimes(1);
            expect(globalThis.toastr.error.mock.calls[0][0]).toContain('HTTP 503');
            const errContent = callGenericPopupMock.mock.calls[0][0];
            expect(errContent[0].querySelector('.ri-list-error')).not.toBeNull();
            expect(errContent[0].querySelector('.ri-list-error').textContent).toContain('HTTP 503');

            // 2) List loads cleanly, then clicking a row whose detail fetch fails preserves list view without dead-end
            globalThis.toastr.error.mockClear();
            callGenericPopupMock.mockClear();
            let listCalls = 0;
            globalThis.fetch = jest.fn(async (url) => {
                const target = String(url);
                if (target === '/api/request-inspector/list') {
                    listCalls += 1;
                    if (listCalls === 1) {
                        return {
                            ok: true,
                            json: async () => [{
                                id: 'req_keep_1',
                                type: 'chat',
                                source: 'openai',
                                model: 'gpt-4o',
                                status: 'running',
                                abortKind: 'request',
                                timestamp: Date.now(),
                            }],
                        };
                    }
                    return { ok: false, status: 500 };
                }
                if (target === '/api/request-inspector/req_keep_1') {
                    return { ok: false, status: 502 };
                }
                if (target === '/api/request-inspector/req_keep_1/abort') {
                    return { ok: true, json: async () => ({ ok: true }) };
                }
                throw new Error(`Unexpected fetch: ${target}`);
            });

            await openRequestInspector();
            const listContent = callGenericPopupMock.mock.calls[0][0];
            const row = listContent[0].querySelector('.ri-row');
            expect(row).not.toBeNull();
            row.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
            await new Promise(r => setTimeout(r, 10));

            expect(globalThis.toastr.error).toHaveBeenCalledTimes(1);
            expect(globalThis.toastr.error.mock.calls[0][0]).toContain('HTTP 502');
            // List view is restored intact instead of stranding user in an empty detail pane
            expect(listContent[0].querySelector('.ri-row')?.getAttribute('data-id')).toBe('req_keep_1');

            // 3) Refresh after abort fails -> preserves existing list DOM and cachedList instead of clobbering to []
            globalThis.toastr.error.mockClear();
            const abortBtn = listContent[0].querySelector('.ri-abort-btn');
            abortBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
            await new Promise(r => setTimeout(r, 10));

            expect(globalThis.toastr.error).toHaveBeenCalledTimes(1);
            expect(globalThis.toastr.error.mock.calls[0][0]).toContain('HTTP 500');
            expect(listContent[0].querySelector('.ri-row')?.getAttribute('data-id')).toBe('req_keep_1');
        } finally {
            errorSpy.mockRestore();
        }
    });

    test('opens popup immediately with loading placeholder before list fetch resolves', async () => {
        let resolveFetch;
        globalThis.fetch = jest.fn(() => new Promise((resolve) => {
            resolveFetch = resolve;
        }));

        const openPromise = openRequestInspector();

        expect(callGenericPopupMock).toHaveBeenCalledTimes(1);
        const content = callGenericPopupMock.mock.calls[0][0];
        expect(content[0].querySelector('.ri-loading')).not.toBeNull();

        resolveFetch({
            ok: true,
            json: async () => [{ id: 'req_async_1', type: 'chat', source: 'openai', model: 'gpt-4o', status: 'success', timestamp: Date.now() }],
        });
        await openPromise;

        expect(content[0].querySelector('.ri-loading')).toBeNull();
        expect(content[0].querySelector('.ri-row')?.getAttribute('data-id')).toBe('req_async_1');
    });

    test('searches server-side via /list?q=... without replacing search input and re-fetches list on Back', async () => {
        const fetchedUrls = [];
        globalThis.fetch = jest.fn(async (url) => {
            const target = String(url);
            fetchedUrls.push(target);
            if (target === '/api/request-inspector/list') {
                return {
                    ok: true,
                    json: async () => [
                        { id: 'req_1', type: 'chat', source: 'openai', model: 'gpt-4o', status: 'success', timestamp: 2000 },
                        { id: 'req_2', type: 'chat', source: 'anthropic', model: 'claude', status: 'success', timestamp: 1000 },
                    ],
                };
            }
            if (target === '/api/request-inspector/list?q=moonlight') {
                return {
                    ok: true,
                    json: async () => [
                        { id: 'req_2', type: 'chat', source: 'anthropic', model: 'claude', status: 'success', timestamp: 1000 },
                    ],
                };
            }
            if (target === '/api/request-inspector/req_2') {
                return {
                    ok: true,
                    json: async () => ({
                        id: 'req_2',
                        type: 'chat',
                        source: 'anthropic',
                        model: 'claude',
                        status: 'success',
                        httpStatus: 200,
                        durationMs: 120,
                        timestamp: 1000,
                        fullMessages: [{ role: 'user', content: 'moonlight sonata' }],
                        responseText: 'reply',
                    }),
                };
            }
            throw new Error(`Unexpected fetch: ${target}`);
        });

        await openRequestInspector();
        const content = callGenericPopupMock.mock.calls[0][0];
        const searchInput = content[0].querySelector('.ri-search-input');
        expect(searchInput).not.toBeNull();

        searchInput.value = 'moonlight';
        searchInput.dispatchEvent(new window.Event('input', { bubbles: true }));
        await new Promise(r => setTimeout(r, 260));

        // Same input node stays mounted so typing focus is preserved
        expect(content[0].querySelector('.ri-search-input')).toBe(searchInput);
        expect(Array.from(content[0].querySelectorAll('.ri-row')).map(r => r.getAttribute('data-id'))).toEqual(['req_2']);

        // Open detail and click Back -> re-fetches list with current query
        content[0].querySelector('.ri-row').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
        await new Promise(r => setTimeout(r, 15));
        expect(content[0].querySelector('.ri-back')).not.toBeNull();

        content[0].querySelector('.ri-back').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
        await new Promise(r => setTimeout(r, 15));

        expect(fetchedUrls).toEqual([
            '/api/request-inspector/list',
            '/api/request-inspector/list?q=moonlight',
            '/api/request-inspector/req_2',
            '/api/request-inspector/list?q=moonlight',
        ]);
    });

    test('subscribes to SSE /events for live list upserts and removals and closes on popup onClose', async () => {
        const instances = [];
        class FakeEventSource {
            constructor(url) {
                this.url = url;
                this.closed = false;
                this.listeners = new Map();
                instances.push(this);
            }
            addEventListener(type, fn) {
                if (!this.listeners.has(type)) this.listeners.set(type, []);
                this.listeners.get(type).push(fn);
            }
            emit(type, payload) {
                if (this.closed) return;
                const event = payload === undefined ? {} : { data: JSON.stringify(payload) };
                for (const fn of this.listeners.get(type) || []) fn(event);
            }
            close() {
                this.closed = true;
            }
        }

        const ssePopupMock = jest.fn();
        const sseInspector = createRequestInspector({
            callGenericPopup: ssePopupMock,
            POPUP_TYPE: { TEXT: 1 },
            getRequestHeaders: () => ({ 'X-CSRF-Token': 'test' }),
            EventSourceCtor: FakeEventSource,
        });

        const fetchedUrls = [];
        globalThis.fetch = jest.fn(async (url) => {
            const target = String(url);
            fetchedUrls.push(target);
            if (target === '/api/request-inspector/list') {
                return {
                    ok: true,
                    json: async () => [
                        { id: 'req_initial', type: 'chat', source: 'openai', model: 'gpt-4o', status: 'running', abortKind: 'job', timestamp: 1000 },
                    ],
                };
            }
            if (target === '/api/request-inspector/list?q=needle') {
                return {
                    ok: true,
                    json: async () => [
                        { id: 'req_new', type: 'chat', source: 'anthropic', model: 'claude-sonnet', status: 'success', timestamp: 2000 },
                    ],
                };
            }
            throw new Error(`Unexpected fetch: ${target}`);
        });

        await sseInspector.openRequestInspector();
        expect(instances).toHaveLength(1);
        expect(instances[0].url).toBe('/api/request-inspector/events');

        const content = ssePopupMock.mock.calls[0][0];
        const popupOpts = ssePopupMock.mock.calls[0][3];
        expect(typeof popupOpts?.onClose).toBe('function');
        const searchInput = content[0].querySelector('.ri-search-input');

        // Live upsert inserts a new entry at top and updates existing status without recreating search input
        instances[0].emit('upsert', { id: 'req_new', type: 'chat', source: 'anthropic', model: 'claude-sonnet', status: 'running', timestamp: 2000 });
        instances[0].emit('upsert', { id: 'req_initial', type: 'chat', source: 'openai', model: 'gpt-4o', status: 'success', durationMs: 420, timestamp: 1000 });

        expect(content[0].querySelector('.ri-search-input')).toBe(searchInput);
        expect(Array.from(content[0].querySelectorAll('.ri-row')).map(r => r.getAttribute('data-id'))).toEqual([
            'req_new',
            'req_initial',
        ]);
        expect(content[0].querySelector('.ri-row[data-id="req_initial"]').textContent).toContain('420ms');

        // Live remove drops evicted entry
        instances[0].emit('remove', { id: 'req_initial' });
        expect(Array.from(content[0].querySelectorAll('.ri-row')).map(r => r.getAttribute('data-id'))).toEqual([
            'req_new',
        ]);

        // When search query is active, live upsert re-queries server with ?q= (debounced)
        searchInput.value = 'needle';
        searchInput.dispatchEvent(new window.Event('input', { bubbles: true }));
        await new Promise(r => setTimeout(r, 260));
        const countAfterSearch = fetchedUrls.filter(u => u === '/api/request-inspector/list?q=needle').length;
        expect(countAfterSearch).toBe(1);

        instances[0].emit('upsert', { id: 'req_another', type: 'chat', source: 'openai', model: 'gpt-4o', status: 'success', timestamp: 3000 });
        await new Promise(r => setTimeout(r, 320));
        expect(fetchedUrls.filter(u => u === '/api/request-inspector/list?q=needle').length).toBe(2);

        // Closing popup tears down the EventSource
        popupOpts.onClose();
        expect(instances[0].closed).toBe(true);
    });

    test('renders Gemini functionResponse text and inlineData image preview inside request detail', async () => {
        const b64 = 'A'.repeat(64);
        globalThis.fetch = jest.fn(async (url) => {
            if (String(url) === '/api/request-inspector/req_gemini_fr') {
                return {
                    ok: true,
                    json: async () => ({
                        id: 'req_gemini_fr',
                        type: 'chat',
                        source: 'makersuite',
                        model: 'gemini-2.5-pro',
                        status: 'success',
                        timestamp: Date.now(),
                        wireRequest: {
                            contents: [
                                {
                                    role: 'user',
                                    parts: [
                                        {
                                            functionResponse: {
                                                name: 'capture',
                                                response: { name: 'capture', content: 'captured ok' },
                                                parts: [{ inlineData: { mimeType: 'image/png', data: b64 } }],
                                            },
                                        },
                                    ],
                                },
                            ],
                        },
                    }),
                };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });

        await openRequestInspector('req_gemini_fr');

        const content = callGenericPopupMock.mock.calls[0][0];
        const msgDetails = content[0].querySelector('.ri-messages details.ri-msg');
        expect(msgDetails).not.toBeNull();
        const msgPre = msgDetails.querySelector('.ri-msg-content');
        expect(msgPre).not.toBeNull();
        expect(msgPre.textContent).toContain('[function_response: capture]');
        expect(msgPre.textContent).toContain('captured ok');
        expect(msgPre.textContent).toContain('[image: image/png, 48B]');
        expect(msgPre.textContent).not.toContain('"functionResponse"');
        // Opening the message details lazy-mounts the inlineData preview image
        msgDetails.open = true;
        msgDetails.dispatchEvent(new window.Event('toggle'));
        const img = msgDetails.querySelector('img.ri-img');
        expect(img).not.toBeNull();
        expect(img.getAttribute('src')).toBe(`data:image/png;base64,${b64}`);
    });
});
