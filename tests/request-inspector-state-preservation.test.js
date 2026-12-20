/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach, jest } from '@jest/globals';
import { createRequestInspector } from '../public/scripts/request-inspector-core.js';

/** Minimal DOM-backed jQuery stand-in supporting popup-content mounting and scroll properties. */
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
            text(value) {
                if (value === undefined) return el ? el.textContent : '';
                if (el) el.textContent = value;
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
            attr(name, value) {
                if (value === undefined) return el?.getAttribute?.(name) ?? undefined;
                if (el) el.setAttribute(name, String(value));
                return wrapper;
            },
            removeAttr(name) {
                if (el) el.removeAttribute(name);
                return wrapper;
            },
            val(value) {
                if (value === undefined) return el?.value ?? '';
                if (el) el.value = value;
                return wrapper;
            },
            prop(name, value) {
                if (value === undefined) return el?.[name];
                if (el) el[name] = value;
                return wrapper;
            },
            scrollTop(value) {
                if (value === undefined) return el ? el.scrollTop : 0;
                if (el) el.scrollTop = value;
                return wrapper;
            },
            empty() {
                if (el) el.innerHTML = '';
                return wrapper;
            },
            append(child) {
                if (el && child) {
                    el.appendChild(child[0] ?? child);
                }
                return wrapper;
            },
        };
        return wrapper;
    }

    const $ = (input) => {
        if (typeof input === 'function') return;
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

class FakeEventSource {
    static instances = [];
    constructor(url) {
        this.url = url;
        this.closed = false;
        this.listeners = new Map();
        FakeEventSource.instances.push(this);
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

const $stub = makeMiniJQuery();
let prevDollar;
let prevJQuery;

beforeAll(() => {
    prevDollar = globalThis.$;
    prevJQuery = globalThis.jQuery;
    globalThis.$ = $stub;
    globalThis.jQuery = $stub;
});

afterAll(() => {
    globalThis.$ = prevDollar;
    globalThis.jQuery = prevJQuery;
});

function mountPopupInspector() {
    const scrollHost = document.createElement('div');
    scrollHost.className = 'popup-content';
    document.body.appendChild(scrollHost);

    let mountedContent = null;
    let onClose = null;
    const inspector = createRequestInspector({
        callGenericPopup: (content, _type, _input, opts) => {
            mountedContent = content;
            onClose = opts?.onClose || null;
            scrollHost.innerHTML = '';
            scrollHost.appendChild(content[0]);
        },
        POPUP_TYPE: { TEXT: 1 },
        getRequestHeaders: () => ({ 'X-CSRF-Token': 'test' }),
        EventSourceCtor: FakeEventSource,
    });

    return {
        scrollHost,
        inspector,
        getContent: () => mountedContent,
        close: () => onClose?.(),
    };
}

function makeRect(top, height) {
    return {
        top,
        bottom: top + height,
        left: 0,
        right: 800,
        width: 800,
        height,
        x: 0,
        y: top,
        toJSON: () => ({}),
    };
}

describe('request-inspector state preservation (list and detail views)', () => {
    let origFetch;
    let origToastr;

    beforeEach(() => {
        origFetch = globalThis.fetch;
        origToastr = globalThis.toastr;
        FakeEventSource.instances = [];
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

    test('SSE list updates reconcile rows in place, preserve scrollLeft and existing tr nodes, and skip filtered no-ops', async () => {
        globalThis.fetch = jest.fn(async (url) => {
            if (String(url) === '/api/request-inspector/list') {
                return {
                    ok: true,
                    json: async () => [
                        { id: 'req_1', type: 'chat', source: 'openai', model: 'gpt-4o', status: 'success', durationMs: 200, timestamp: 2000 },
                        { id: 'req_2', type: 'chat', source: 'anthropic', model: 'claude-sonnet', status: 'running', abortKind: 'job', timestamp: 1000 },
                    ],
                };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });

        const { scrollHost, inspector, getContent, close } = mountPopupInspector();
        await inspector.openRequestInspector();

        const contentEl = getContent()[0];
        const tableWrap = contentEl.querySelector('.ri-table-wrap');
        const table = contentEl.querySelector('.ri-table');
        const row1 = contentEl.querySelector('tr.ri-row[data-id="req_1"]');
        const row2 = contentEl.querySelector('tr.ri-row[data-id="req_2"]');
        scrollHost.scrollTop = 180;
        tableWrap.scrollLeft = 145;

        const es = FakeEventSource.instances[0];

        // 1) In-place update of req_2 preserves tableWrap, scrollLeft, and both tr identities
        es.emit('upsert', { id: 'req_2', type: 'chat', source: 'anthropic', model: 'claude-sonnet', status: 'success', durationMs: 420, timestamp: 1000 });
        expect(contentEl.querySelector('.ri-table-wrap')).toBe(tableWrap);
        expect(contentEl.querySelector('.ri-table')).toBe(table);
        expect(tableWrap.scrollLeft).toBe(145);
        expect(scrollHost.scrollTop).toBe(180);
        expect(contentEl.querySelector('tr.ri-row[data-id="req_1"]')).toBe(row1);
        expect(contentEl.querySelector('tr.ri-row[data-id="req_2"]')).toBe(row2);
        expect(row2.textContent).toContain('420ms');

        // 2) Prepending a new row keeps tableWrap and existing tr DOM nodes untouched
        es.emit('upsert', { id: 'req_3', type: 'chat', source: 'openai', model: 'gpt-4.1', status: 'running', timestamp: 3000 });
        expect(contentEl.querySelector('.ri-table-wrap')).toBe(tableWrap);
        expect(tableWrap.scrollLeft).toBe(145);
        expect(contentEl.querySelector('tr.ri-row[data-id="req_1"]')).toBe(row1);
        expect(contentEl.querySelector('tr.ri-row[data-id="req_2"]')).toBe(row2);
        expect(Array.from(contentEl.querySelectorAll('tr.ri-row')).map(r => r.getAttribute('data-id'))).toEqual(['req_3', 'req_1', 'req_2']);

        // 3) Filtering to chat then receiving an embedding SSE event leaves table DOM completely untouched
        contentEl.querySelector('.ri-filter-btn[data-filter="chat"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
        const row3 = contentEl.querySelector('tr.ri-row[data-id="req_3"]');
        es.emit('upsert', { id: 'emb_1', type: 'embedding', source: 'openai', model: 'text-embedding-3', status: 'success', timestamp: 4000 });
        expect(contentEl.querySelector('.ri-table-wrap')).toBe(tableWrap);
        expect(contentEl.querySelector('tr.ri-row[data-id="req_3"]')).toBe(row3);
        expect(contentEl.querySelector('tr.ri-row[data-id="req_1"]')).toBe(row1);
        expect(contentEl.querySelector('tr.ri-row[data-id="req_2"]')).toBe(row2);
        expect(Array.from(contentEl.querySelectorAll('tr.ri-row')).map(r => r.getAttribute('data-id'))).toEqual(['req_3', 'req_1', 'req_2']);

        // 4) Removing req_1 only removes its tr
        es.emit('remove', { id: 'req_1' });
        expect(contentEl.querySelector('.ri-table-wrap')).toBe(tableWrap);
        expect(contentEl.querySelector('tr.ri-row[data-id="req_3"]')).toBe(row3);
        expect(contentEl.querySelector('tr.ri-row[data-id="req_2"]')).toBe(row2);
        expect(contentEl.querySelector('tr.ri-row[data-id="req_1"]')).toBeNull();

        close();
    });

    test('SSE prepended rows anchor the visible row when scrolled down and stay at top when scrollTop is 0', async () => {
        const initialItems = Array.from({ length: 20 }, (_, i) => ({
            id: `req_${20 - i}`,
            type: 'chat',
            source: 'openai',
            model: 'gpt-4o',
            status: 'success',
            durationMs: 100,
            timestamp: 20_000 - i * 1000,
        }));

        globalThis.fetch = jest.fn(async (url) => {
            if (String(url) === '/api/request-inspector/list') {
                return { ok: true, json: async () => initialItems };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });

        const { scrollHost, inspector, getContent, close } = mountPopupInspector();
        const ROW_HEIGHT = 32;
        const HEADER_OFFSET = 40;
        const VIEWPORT_HEIGHT = 320;
        scrollHost.getBoundingClientRect = () => makeRect(0, VIEWPORT_HEIGHT);

        await inspector.openRequestInspector();
        const contentEl = getContent()[0];
        const tbody = contentEl.querySelector('.ri-table tbody');

        // Simulate dynamic row layout geometry based on DOM child index and scrollHost.scrollTop
        const attachRowGeometry = () => {
            Array.from(tbody.children).forEach((tr) => {
                tr.getBoundingClientRect = () => {
                    const idx = Array.from(tbody.children).indexOf(tr);
                    const top = HEADER_OFFSET + idx * ROW_HEIGHT - scrollHost.scrollTop;
                    return makeRect(top, ROW_HEIGHT);
                };
            });
        };
        attachRowGeometry();

        // Scroll down so req_10 (index 10) sits near the top of the viewport
        scrollHost.scrollTop = HEADER_OFFSET + 10 * ROW_HEIGHT; // 360
        const anchoredRow = contentEl.querySelector('tr.ri-row[data-id="req_10"]');
        const beforeTop = anchoredRow.getBoundingClientRect().top; // 0

        const es = FakeEventSource.instances[0];
        es.emit('upsert', { id: 'req_21', type: 'chat', source: 'openai', model: 'gpt-4o', status: 'running', timestamp: 21_000 });
        attachRowGeometry();
        es.emit('upsert', { id: 'req_22', type: 'chat', source: 'openai', model: 'gpt-4o', status: 'running', timestamp: 22_000 });

        expect(scrollHost.scrollTop).toBe(HEADER_OFFSET + 12 * ROW_HEIGHT); // 360 + 2 * 32 = 424
        expect(anchoredRow.getBoundingClientRect().top).toBe(beforeTop);

        // When scrolled to top (scrollTop === 0), new rows stay at the top instead of pushing scrollTop down
        scrollHost.scrollTop = 0;
        es.emit('upsert', { id: 'req_23', type: 'chat', source: 'openai', model: 'gpt-4o', status: 'running', timestamp: 23_000 });
        expect(scrollHost.scrollTop).toBe(0);

        close();
    });

    test('abort refresh in list view updates in place without replacing search input or resetting scroll', async () => {
        let aborted = false;
        globalThis.fetch = jest.fn(async (url) => {
            const target = String(url);
            if (target === '/api/request-inspector/list' || target === '/api/request-inspector/list?q=alpha') {
                return {
                    ok: true,
                    json: async () => [
                        {
                            id: 'req_run',
                            type: 'chat',
                            source: 'openai',
                            model: 'alpha-1',
                            status: aborted ? 'aborted' : 'running',
                            abortKind: aborted ? '' : 'request',
                            timestamp: 2000,
                        },
                        {
                            id: 'req_old',
                            type: 'chat',
                            source: 'openai',
                            model: 'alpha-0',
                            status: 'success',
                            timestamp: 1000,
                        },
                    ],
                };
            }
            if (target === '/api/request-inspector/req_run/abort') {
                aborted = true;
                return { ok: true, json: async () => ({ aborted: true }) };
            }
            throw new Error(`Unexpected fetch: ${target}`);
        });

        const { scrollHost, inspector, getContent, close } = mountPopupInspector();
        await inspector.openRequestInspector();

        const contentEl = getContent()[0];
        const searchInput = contentEl.querySelector('.ri-search-input');
        searchInput.value = 'alpha';
        searchInput.dispatchEvent(new window.Event('input', { bubbles: true }));
        await new Promise(r => setTimeout(r, 250));

        const tableWrap = contentEl.querySelector('.ri-table-wrap');
        const oldRow = contentEl.querySelector('tr.ri-row[data-id="req_old"]');
        scrollHost.scrollTop = 210;
        tableWrap.scrollLeft = 95;

        const abortBtn = contentEl.querySelector('.ri-abort-btn');
        abortBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
        await new Promise(r => setTimeout(r, 20));

        expect(contentEl.querySelector('.ri-search-input')).toBe(searchInput);
        expect(contentEl.querySelector('.ri-table-wrap')).toBe(tableWrap);
        expect(contentEl.querySelector('tr.ri-row[data-id="req_old"]')).toBe(oldRow);
        expect(scrollHost.scrollTop).toBe(210);
        expect(tableWrap.scrollLeft).toBe(95);
        expect(contentEl.querySelector('tr.ri-row[data-id="req_run"] .ri-aborted')).not.toBeNull();

        close();
    });

    test('list scrollTop and scrollLeft survive detail error rollback and Back navigation', async () => {
        let failDetail = true;
        globalThis.fetch = jest.fn(async (url) => {
            const target = String(url);
            if (target === '/api/request-inspector/list') {
                return {
                    ok: true,
                    json: async () => [
                        { id: 'req_a', type: 'chat', source: 'openai', model: 'gpt-4o', status: 'success', timestamp: 2000 },
                        { id: 'req_b', type: 'chat', source: 'openai', model: 'gpt-4o', status: 'success', timestamp: 1000 },
                    ],
                };
            }
            if (target === '/api/request-inspector/req_b') {
                if (failDetail) return { ok: false, status: 500 };
                return {
                    ok: true,
                    json: async () => ({
                        id: 'req_b',
                        type: 'chat',
                        source: 'openai',
                        model: 'gpt-4o',
                        status: 'success',
                        httpStatus: 200,
                        durationMs: 120,
                        timestamp: 1000,
                        fullMessages: [{ role: 'user', content: 'hello' }],
                        responseText: 'world',
                    }),
                };
            }
            throw new Error(`Unexpected fetch: ${target}`);
        });

        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const { scrollHost, inspector, getContent, close } = mountPopupInspector();
        await inspector.openRequestInspector();

        const contentEl = getContent()[0];
        const tableWrap = contentEl.querySelector('.ri-table-wrap');
        const rowB = contentEl.querySelector('tr.ri-row[data-id="req_b"]');
        scrollHost.scrollTop = 260;
        tableWrap.scrollLeft = 110;

        // 1) Failed detail click rolls back with the exact same list nodes and scroll offsets
        rowB.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
        await new Promise(r => setTimeout(r, 20));
        expect(contentEl.querySelector('.ri-table-wrap')).toBe(tableWrap);
        expect(contentEl.querySelector('tr.ri-row[data-id="req_b"]')).toBe(rowB);
        expect(scrollHost.scrollTop).toBe(260);
        expect(tableWrap.scrollLeft).toBe(110);

        // 2) Successful detail click opens at top (0), then clicking Back restores list scrollTop & scrollLeft
        failDetail = false;
        rowB.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
        await new Promise(r => setTimeout(r, 20));
        expect(contentEl.querySelector('.ri-back')).not.toBeNull();
        expect(scrollHost.scrollTop).toBe(0);

        contentEl.querySelector('.ri-back').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
        await new Promise(r => setTimeout(r, 20));
        expect(scrollHost.scrollTop).toBe(260);
        expect(contentEl.querySelector('.ri-table-wrap').scrollLeft).toBe(110);

        errorSpy.mockRestore();
        close();
    });

    test('detail view live SSE update patches in place and preserves scroll anchor, open details, lazy images, raw toggle, and search input', async () => {
        const b64 = 'A'.repeat(64);
        let detailFetchCount = 0;
        let completed = false;
        const makeDetail = () => ({
            id: 'req_live_1',
            type: 'chat',
            source: 'openai',
            model: 'gpt-4o',
            status: completed ? 'success' : 'running',
            abortKind: completed ? '' : 'job',
            httpStatus: completed ? 200 : null,
            durationMs: completed ? 1450 : null,
            timestamp: 1000,
            messageCount: 2,
            promptCharLength: 42,
            usage: completed
                ? { prompt_tokens: 120, completion_tokens: 80, total_tokens: 200 }
                : { prompt_tokens: null, completion_tokens: null, total_tokens: null },
            responseText: completed ? 'Completed answer text' : '',
            responseParts: completed
                ? [
                    { type: 'reasoning', kind: 'text', text: 'Done thinking', source: 'reasoning_content' },
                    {
                        type: 'plain_text_tool_calls',
                        status: 'parsed',
                        calls: [{ name: 'lookup', args: { q: 'test' }, id: 'c1' }],
                        callRegionRaw: '<call>lookup</call>',
                    },
                    { type: 'text', text: 'Completed answer text' },
                ]
                : [
                    { type: 'reasoning', kind: 'text', text: 'Still thinking', source: 'reasoning_content' },
                    {
                        type: 'plain_text_tool_calls',
                        status: 'parsing',
                        calls: [],
                        callRegionRaw: '<call>lookup</call>',
                    },
                ],
            wireRequest: {
                messages: [
                    {
                        role: 'user',
                        content: [
                            { type: 'text', text: 'inspect image' },
                            { type: 'image_url', image_url: { url: `data:image/png;base64,${b64}` } },
                        ],
                    },
                ],
                tools: [
                    { type: 'function', function: { name: 'lookup', description: 'Lookup info', parameters: { type: 'object', properties: { q: { type: 'string' } } } } },
                ],
            },
            fullMessages: [
                { role: 'system', content: 'System prompt' },
                { role: 'user', content: 'User question' },
            ],
        });

        globalThis.fetch = jest.fn(async (url) => {
            if (String(url) === '/api/request-inspector/req_live_1') {
                detailFetchCount += 1;
                return { ok: true, json: async () => makeDetail() };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });

        const { scrollHost, inspector, getContent, close } = mountPopupInspector();
        scrollHost.getBoundingClientRect = () => makeRect(0, 400);

        await inspector.openRequestInspector('req_live_1');
        expect(detailFetchCount).toBe(1);

        const contentEl = getContent()[0];
        const detailSearch = contentEl.querySelector('.ri-detail-search');
        detailSearch.value = 'lookup';

        // Expand wire message #0 (mounts lazy image), tool #0, and source message #1
        const wireMsg0 = contentEl.querySelector('[data-ri-section="wire-request"] details.ri-msg');
        wireMsg0.open = true;
        wireMsg0.dispatchEvent(new window.Event('toggle'));
        const lazyImg = wireMsg0.querySelector('img.ri-img');
        expect(lazyImg).not.toBeNull();

        const tool0 = contentEl.querySelector('[data-ri-section="tools"] details.ri-tool');
        tool0.open = true;

        const sourceMsgs = contentEl.querySelectorAll('[data-ri-section="source-messages"] details.ri-msg');
        sourceMsgs[1].open = true;

        // Collapse reasoning block inside response section and switch plain-text call to raw mode
        const respReasoning = contentEl.querySelector('[data-ri-section="response"] details.ri-reasoning');
        respReasoning.open = false;

        const rawToggle = contentEl.querySelector('.ri-pt-raw-toggle');
        rawToggle.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
        expect(rawToggle.getAttribute('data-mode')).toBe('raw');

        // Simulate response section growing by +160px once the completed text lands in DOM
        scrollHost.scrollTop = 360;
        const wireSection = contentEl.querySelector('[data-ri-section="wire-request"]');
        const respSection = contentEl.querySelector('[data-ri-section="response"]');
        const currentResponseHeight = () => (respSection.textContent.includes('Completed answer text') ? 360 : 200);
        respSection.getBoundingClientRect = () => makeRect(100 - scrollHost.scrollTop, currentResponseHeight());
        wireSection.getBoundingClientRect = () => makeRect(100 + currentResponseHeight() - scrollHost.scrollTop, 240);
        wireMsg0.getBoundingClientRect = () => makeRect(140 + currentResponseHeight() - scrollHost.scrollTop, 180);
        const wireMsg0TopBefore = wireMsg0.getBoundingClientRect().top;

        // Also scroll inside the raw plain-text call <pre> to confirm inner scroll restoration
        const rawPre = contentEl.querySelector('.ri-pt-raw-text');
        rawPre.scrollTop = 75;

        const es = FakeEventSource.instances[0];

        // 1) Unrelated SSE upsert must NOT re-fetch detail or touch detail DOM
        es.emit('upsert', { id: 'req_other', type: 'chat', source: 'openai', model: 'gpt-4o', status: 'success', timestamp: 9999 });
        await new Promise(r => setTimeout(r, 20));
        expect(detailFetchCount).toBe(1);

        // 2) Live SSE upsert for the viewed request refreshes detail in place
        completed = true;
        es.emit('upsert', { id: 'req_live_1', type: 'chat', source: 'openai', model: 'gpt-4o', status: 'success', durationMs: 1450, timestamp: 1000 });
        await new Promise(r => setTimeout(r, 25));
        expect(detailFetchCount).toBe(2);

        // Header & search input stay physically mounted
        expect(contentEl.querySelector('.ri-detail-search')).toBe(detailSearch);
        expect(detailSearch.value).toBe('lookup');
        expect(contentEl.querySelector('.ri-abort')).toBeNull();
        expect(contentEl.querySelector('.ri-detail-grid').textContent).toContain('success');
        expect(contentEl.querySelector('[data-ri-section="response"]').textContent).toContain('Completed answer text');

        // Unchanged sections kept exact DOM nodes, open states, and mounted lazy image
        expect(contentEl.querySelector('[data-ri-section="wire-request"] details.ri-msg')).toBe(wireMsg0);
        expect(wireMsg0.open).toBe(true);
        expect(wireMsg0.querySelector('img.ri-img')).toBe(lazyImg);
        expect(contentEl.querySelector('[data-ri-section="tools"] details.ri-tool')).toBe(tool0);
        expect(tool0.open).toBe(true);
        expect(contentEl.querySelectorAll('[data-ri-section="source-messages"] details.ri-msg')[1]).toBe(sourceMsgs[1]);
        expect(sourceMsgs[1].open).toBe(true);

        // Changed response section preserved reasoning collapsed state, plain-text raw toggle mode, and inner pre scroll
        const updatedReasoning = contentEl.querySelector('[data-ri-section="response"] details.ri-reasoning');
        expect(updatedReasoning.open).toBe(false);
        const updatedToggle = contentEl.querySelector('.ri-pt-raw-toggle');
        expect(updatedToggle.getAttribute('data-mode')).toBe('raw');
        expect(contentEl.querySelector('.ri-pt-raw-view').hasAttribute('hidden')).toBe(false);
        expect(contentEl.querySelector('.ri-pt-parsed-view').hasAttribute('hidden')).toBe(true);
        expect(contentEl.querySelector('.ri-pt-raw-text').scrollTop).toBe(75);

        // Scroll anchor compensated for +160px response section growth
        expect(scrollHost.scrollTop).toBe(520);
        expect(wireMsg0.getBoundingClientRect().top).toBe(wireMsg0TopBefore);

        // 3) Eviction SSE remove for the currently viewed detail does not kick user out of detail view
        es.emit('remove', { id: 'req_live_1' });
        expect(contentEl.querySelector('.ri-detail')?.getAttribute('data-detail-id')).toBe('req_live_1');

        // 4) Detail search preserves scrollTop, search input element, and plain-text raw toggle mode
        detailSearch.value = 'Completed';
        detailSearch.dispatchEvent(new window.Event('input', { bubbles: true }));
        expect(contentEl.querySelector('.ri-detail-search')).toBe(detailSearch);
        expect(contentEl.querySelector('.ri-pt-raw-toggle').getAttribute('data-mode')).toBe('raw');
        expect(scrollHost.scrollTop).toBe(520);

        // 5) SSE reconnect while viewing an already-completed detail does not re-fetch unnecessarily
        es.emit('open');
        es.emit('open');
        await new Promise(r => setTimeout(r, 20));
        expect(detailFetchCount).toBe(2);

        close();
    });

    test('abort refresh in chat detail view and live SSE updates in embedding and image detail views preserve scroll and open details', async () => {
        let chatAborted = false;
        let embCompleted = false;
        let imgCompleted = false;

        globalThis.fetch = jest.fn(async (url) => {
            const target = String(url);
            if (target === '/api/request-inspector/req_chat_abort') {
                return {
                    ok: true,
                    json: async () => ({
                        id: 'req_chat_abort',
                        type: 'chat',
                        source: 'openai',
                        model: 'gpt-4o',
                        status: chatAborted ? 'aborted' : 'running',
                        abortKind: chatAborted ? '' : 'request',
                        messageCount: 1,
                        fullMessages: [{ role: 'user', content: 'Keep me open' }],
                        responseText: chatAborted ? 'partial' : '',
                    }),
                };
            }
            if (target === '/api/request-inspector/req_chat_abort/abort') {
                chatAborted = true;
                return { ok: true, json: async () => ({ aborted: true }) };
            }
            if (target === '/api/request-inspector/req_emb_1') {
                return {
                    ok: true,
                    json: async () => ({
                        id: 'req_emb_1',
                        type: 'embedding',
                        source: 'openai',
                        model: 'rerank-1',
                        operation: 'rerank',
                        status: embCompleted ? 'success' : 'running',
                        query: 'find needle',
                        inputCount: 1,
                        inputCharTotal: 11,
                        inputTexts: [{ index: 0, text: 'doc content' }],
                        hits: embCompleted ? [{ index: 0, score: 0.9123, text: 'doc content' }] : null,
                        resultCount: embCompleted ? 1 : null,
                    }),
                };
            }
            if (target === '/api/request-inspector/req_img_1') {
                return {
                    ok: true,
                    json: async () => ({
                        id: 'req_img_1',
                        type: 'image',
                        source: 'openai',
                        model: 'gpt-image-1',
                        status: imgCompleted ? 'success' : 'running',
                        prompt: 'silver-haired maid',
                        outputImage: imgCompleted ? { type: 'image', mime: 'image/png', data: 'AAAA' } : null,
                    }),
                };
            }
            throw new Error(`Unexpected fetch: ${target}`);
        });

        // 1) Chat detail abort preserves search input, open source message, and scrollTop
        const chatCtx = mountPopupInspector();
        await chatCtx.inspector.openRequestInspector('req_chat_abort');
        const chatEl = chatCtx.getContent()[0];
        const chatSearch = chatEl.querySelector('.ri-detail-search');
        const srcMsg0 = chatEl.querySelector('[data-ri-section="source-messages"] details.ri-msg');
        srcMsg0.open = true;
        chatCtx.scrollHost.scrollTop = 300;

        chatEl.querySelector('.ri-abort').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
        await new Promise(r => setTimeout(r, 25));

        expect(chatEl.querySelector('.ri-detail-search')).toBe(chatSearch);
        expect(chatEl.querySelector('.ri-abort')).toBeNull();
        expect(chatEl.querySelector('[data-ri-section="source-messages"] details.ri-msg')).toBe(srcMsg0);
        expect(srcMsg0.open).toBe(true);
        expect(chatCtx.scrollHost.scrollTop).toBe(300);
        chatCtx.close();

        // 2) Embedding detail live SSE update keeps open input row untouched while adding hits
        const embCtx = mountPopupInspector();
        await embCtx.inspector.openRequestInspector('req_emb_1');
        const embEl = embCtx.getContent()[0];
        const inputRow0 = embEl.querySelector('[data-ri-section="inputs"] details.ri-msg');
        inputRow0.open = true;
        embCtx.scrollHost.scrollTop = 180;

        embCompleted = true;
        FakeEventSource.instances[FakeEventSource.instances.length - 1].emit('upsert', {
            id: 'req_emb_1',
            type: 'embedding',
            source: 'openai',
            model: 'rerank-1',
            status: 'success',
            timestamp: 1000,
        });
        await new Promise(r => setTimeout(r, 25));

        expect(embEl.querySelector('[data-ri-section="inputs"] details.ri-msg')).toBe(inputRow0);
        expect(inputRow0.open).toBe(true);
        expect(embEl.querySelector('[data-ri-section="hits"]')).not.toBeNull();
        expect(embCtx.scrollHost.scrollTop).toBe(180);
        embCtx.close();

        // 3) Image detail live SSE update keeps prompt block untouched while adding output image
        const imgCtx = mountPopupInspector();
        await imgCtx.inspector.openRequestInspector('req_img_1');
        const imgEl = imgCtx.getContent()[0];
        const promptPre = imgEl.querySelector('[data-ri-section="prompt"] .ri-img-prompt');
        imgCtx.scrollHost.scrollTop = 120;

        imgCompleted = true;
        FakeEventSource.instances[FakeEventSource.instances.length - 1].emit('upsert', {
            id: 'req_img_1',
            type: 'image',
            source: 'openai',
            model: 'gpt-image-1',
            status: 'success',
            timestamp: 1000,
        });
        await new Promise(r => setTimeout(r, 25));

        expect(imgEl.querySelector('[data-ri-section="prompt"] .ri-img-prompt')).toBe(promptPre);
        expect(imgEl.querySelector('[data-ri-section="output-image"] img.ri-img')).not.toBeNull();
        expect(imgCtx.scrollHost.scrollTop).toBe(120);
        imgCtx.close();
    });

    test('guards in-flight row and back transitions against SSE clobbering and keeps scroll steady while reading growing response', async () => {
        let resolveDetailFetch = null;
        let resolveBackListFetch = null;
        let listCalls = 0;
        let respText = 'line 1\nline 2';

        globalThis.fetch = jest.fn(async (url) => {
            const target = String(url);
            if (target.startsWith('/api/request-inspector/list')) {
                listCalls += 1;
                if (listCalls === 2) {
                    await new Promise((resolve) => { resolveBackListFetch = resolve; });
                }
                return {
                    ok: true,
                    json: async () => ([
                        { id: 'req_1', type: 'chat', source: 'openai', model: 'gpt-5', status: 'running', timestamp: 2000 },
                        { id: 'req_2', type: 'chat', source: 'openai', model: 'gpt-5', status: 'success', timestamp: 1000 },
                    ]),
                };
            }
            if (target === '/api/request-inspector/req_1') {
                if (resolveDetailFetch === null) {
                    await new Promise((resolve) => { resolveDetailFetch = resolve; });
                }
                return {
                    ok: true,
                    json: async () => ({
                        id: 'req_1',
                        type: 'chat',
                        source: 'openai',
                        model: 'gpt-5',
                        status: 'running',
                        responseText: respText,
                        wireRequest: { model: 'gpt-5' },
                        fullMessages: [{ role: 'user', content: 'hello' }],
                    }),
                };
            }
            throw new Error(`Unexpected fetch: ${target}`);
        });

        const ctx = mountPopupInspector();
        await ctx.inspector.openRequestInspector();
        const rootEl = ctx.getContent()[0];
        ctx.scrollHost.scrollTop = 240;

        // Click row -> enters Loading... state; SSE upsert arriving in-flight must not overwrite Loading...
        rootEl.querySelector('tr.ri-row[data-id="req_1"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
        expect(rootEl.querySelector('.ri-loading')).not.toBeNull();
        const es = FakeEventSource.instances[FakeEventSource.instances.length - 1];
        respText = 'line 1\nline 2\nline 3 (arrived while opening)';
        es.emit('upsert', { id: 'req_1', type: 'chat', source: 'openai', model: 'gpt-5', status: 'running', timestamp: 2000 });
        expect(rootEl.querySelector('.ri-loading')).not.toBeNull();

        resolveDetailFetch();
        await new Promise(r => setTimeout(r, 20));
        expect(rootEl.querySelector('.ri-detail')).not.toBeNull();
        expect(rootEl.querySelector('.ri-response-body').textContent).toContain('arrived while opening');

        // Reading inside the top response section (bottom > host.top) while response grows must NOT shift scrollTop downward
        ctx.scrollHost.getBoundingClientRect = () => ({ top: 0, bottom: 400, height: 400 });
        ctx.scrollHost.scrollTop = 80;
        const setRects = (respBottom, wireTop) => {
            const respSec = rootEl.querySelector('[data-ri-section="response"]');
            const wireSec = rootEl.querySelector('[data-ri-section="wire-request"]');
            respSec.getBoundingClientRect = () => ({ top: -80, bottom: respBottom, height: respBottom + 80 });
            wireSec.getBoundingClientRect = () => ({ top: wireTop, bottom: wireTop + 120, height: 120 });
            const wireDet = wireSec.querySelector('details[data-ri-key]');
            if (wireDet) wireDet.getBoundingClientRect = () => ({ top: wireTop + 10, bottom: wireTop + 110, height: 100 });
        };
        setRects(300, 320);
        respText = 'line 1\nline 2\nline 3 (arrived while opening)\nline 4 (grew by +150px)';
        es.emit('upsert', { id: 'req_1', type: 'chat', source: 'openai', model: 'gpt-5', status: 'running', timestamp: 2000 });
        // Simulate wire-request pushed down by +150px while response top stays at -80
        setRects(450, 470);
        await new Promise(r => setTimeout(r, 20));
        expect(ctx.scrollHost.scrollTop).toBe(80);

        // Click Back -> SSE arriving while fetchList is in-flight must not clobber savedListScroll (240)
        rootEl.querySelector('.ri-back').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
        es.emit('upsert', { id: 'req_2', type: 'chat', source: 'openai', model: 'gpt-5', status: 'success', timestamp: 2100 });
        resolveBackListFetch();
        await new Promise(r => setTimeout(r, 20));
        expect(rootEl.querySelector('.ri-table')).not.toBeNull();
        expect(ctx.scrollHost.scrollTop).toBe(240);
        ctx.close();
    });
});
