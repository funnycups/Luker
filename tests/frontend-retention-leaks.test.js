/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import './orchestrator/lens/_mocks/luker-zh.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { createWorkbenchRegistry } from '../public/scripts/extensions/workbench/registry.js';
import { mountWorkbench } from '../public/scripts/extensions/workbench/app.js';
import { mountOrchestraLens } from '../public/scripts/extensions/orchestrator/lens/app.js';
import { createRunStore } from '../public/scripts/run-panel/store.js';
import { createRecorder, createMemoryStorage } from '../public/scripts/run-panel/recorder.js';
import { createRequestInspector } from '../public/scripts/request-inspector-core.js';
import { evictInactiveMemoryCaches } from '../public/scripts/extensions/memory-graph/cache-eviction.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadRealJQuery() {
    if (globalThis.jQuery) return;
    const jqSource = fs.readFileSync(
        path.resolve(__dirname, '../public/lib/jquery-3.5.1.min.js'),
        'utf8',
    );
    const factory = new Function('window', 'document', jqSource);
    factory.call(window, window, document);
    globalThis.jQuery = window.jQuery;
    globalThis.$ = window.$;
}

beforeAll(() => {
    loadRealJQuery();
    globalThis.structuredClone ??= (v) => JSON.parse(JSON.stringify(v));
    if (!globalThis.matchMedia) {
        globalThis.matchMedia = () => ({
            matches: false,
            addEventListener: () => {},
            removeEventListener: () => {},
        });
    }
    if (!globalThis.requestAnimationFrame) {
        globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
    }
    if (!globalThis.cancelAnimationFrame) {
        globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
    }
    if (!globalThis.ResizeObserver) {
        globalThis.ResizeObserver = class {
            observe() {}
            unobserve() {}
            disconnect() {}
        };
    }
});

beforeEach(() => {
    document.body.innerHTML = '';
});

describe('Task A3 frontend cache cleanup and UI retention fixes', () => {
    let cleanupCallbacks = [];

    afterEach(() => {
        for (const fn of cleanupCallbacks.splice(0)) {
            fn();
        }
        jest.useRealTimers();
    });

    test('Request Inspector cleanupSession clears cached detail and pending image registry on close', async () => {
        const imageB64 = 'A'.repeat(64);
        const detailPayload = {
            id: 'req-1',
            type: 'chat',
            status: 'success',
            timestamp: Date.now(),
            model: 'gpt-test',
            source: 'openai',
            fullMessages: [
                {
                    role: 'user',
                    content: [
                        { type: 'text', text: 'check image' },
                        { type: 'image_url', image_url: { url: `data:image/png;base64,${imageB64}` } },
                    ],
                },
            ],
            responseText: 'ok',
        };
        const origFetch = globalThis.fetch;
        globalThis.fetch = jest.fn(async (url) => {
            if (String(url).includes('/api/request-inspector/req-1')) {
                return { ok: true, status: 200, json: async () => detailPayload };
            }
            return { ok: true, status: 200, json: async () => ({ items: [] }) };
        });
        cleanupCallbacks.push(() => { globalThis.fetch = origFetch; });

        let popupContent = null;
        let onClose = null;
        const { openRequestInspector } = createRequestInspector({
            callGenericPopup: (content, _type, _input, opts) => {
                popupContent = content;
                onClose = opts?.onClose;
            },
            POPUP_TYPE: { TEXT: 1 },
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        });

        await openRequestInspector('req-1');
        const detailsEl = popupContent[0].querySelector('details.ri-msg[data-ri-imgkey]');
        expect(detailsEl).toBeTruthy();

        onClose();

        // After session closes, pendingImageRegistry must be cleared so toggling
        // a detached details element cannot retain or render prior base64 images.
        detailsEl.open = true;
        detailsEl.dispatchEvent(new Event('toggle'));
        expect(detailsEl.querySelector('.ri-msg-images img')).toBeNull();

        // Triggering detail search after close must not re-render a retained cachedDetail.
        const detailBody = popupContent.find('.ri-detail-body');
        detailBody.empty();
        popupContent.find('.ri-detail-search').val('check').trigger('input');
        expect(detailBody.html()).toBe('');
    });

    test('Workbench skips background snapshot loads while collapsed and forwards hide/show to active workspace', async () => {
        jest.useFakeTimers();
        const subscribers = new Set();
        const loadSnapshot = jest.fn(async () => ({ budget: { total: 100 }, chat: { label: 'Chat A' } }));
        const source = {
            readSettings: () => ({ pill: true }),
            writeSettings: () => {},
            loadSnapshot,
            subscribe: (cb) => {
                subscribers.add(cb);
                return () => subscribers.delete(cb);
            },
            runRules: () => [],
        };
        const makePage = (id) => () => {
            const el = document.createElement('div');
            el.dataset.page = id;
            return { el };
        };
        const pages = {
            home: makePage('home'),
            ask: makePage('ask'),
            ai: makePage('ai'),
            hist: makePage('hist'),
            settings: makePage('settings'),
        };
        const wsShow = jest.fn();
        const wsHide = jest.fn();
        const registry = createWorkbenchRegistry();
        registry.registerWorkspace({
            id: 'orch',
            title: 'Orchestrator',
            icon: 'flow',
            order: 10,
            mount(container) {
                const el = document.createElement('div');
                container.appendChild(el);
                return { show: wsShow, hide: wsHide, destroy() { el.remove(); } };
            },
        });

        const host = document.createElement('div');
        document.body.appendChild(host);
        const wb = mountWorkbench({
            source,
            registry,
            pages,
            container: host,
            startCollapsed: true,
        });
        cleanupCallbacks.push(() => wb.close());

        // Collapsed mount + background source events must not trigger snapshot load.
        expect(loadSnapshot).not.toHaveBeenCalled();
        for (const cb of subscribers) cb();
        jest.advanceTimersByTime(500);
        expect(loadSnapshot).not.toHaveBeenCalled();

        // Expanding triggers snapshot load.
        wb.open({ ws: 'orch' });
        await Promise.resolve();
        expect(loadSnapshot).toHaveBeenCalledTimes(1);
        expect(wsShow).toHaveBeenCalledTimes(1);

        // Collapsing notifies active workspace hide(), and background events stay deferred.
        wb.collapse();
        expect(wsHide).toHaveBeenCalledTimes(1);
        for (const cb of subscribers) cb();
        jest.advanceTimersByTime(500);
        expect(loadSnapshot).toHaveBeenCalledTimes(1);

        // Re-expanding notifies active workspace show() and loads fresh snapshot.
        wb.expand();
        await Promise.resolve();
        expect(wsShow).toHaveBeenCalledTimes(2);
        expect(loadSnapshot).toHaveBeenCalledTimes(2);
    });

    test('Orchestrator lens pauses live ticker when idle or hidden', async () => {
        jest.useFakeTimers();
        const runStore = createRunStore();
        const rec = createRecorder({ storage: createMemoryStorage() });
        rec.attach(runStore, 'orchestrator');
        const source = {
            load: async () => ({
                mode: 'spec',
                enabled: true,
                agents: {},
                stages: [],
                presetList: [],
                profiles: [],
            }),
            subscribe: () => () => {},
            listConnectionProfiles: () => [],
            listChatPresets: () => [],
            listSkills: () => [],
            listWorldBooks: () => [],
        };

        const host = document.createElement('div');
        document.body.appendChild(host);
        const setIntervalSpy = jest.spyOn(globalThis, 'setInterval');
        const clearIntervalSpy = jest.spyOn(globalThis, 'clearInterval');
        cleanupCallbacks.push(() => {
            setIntervalSpy.mockRestore();
            clearIntervalSpy.mockRestore();
        });

        const instance = mountOrchestraLens({ container: host, source, recorder: rec });
        cleanupCallbacks.push(() => instance.destroy());
        await Promise.resolve();

        // Idle lens must not spin a permanent 1s interval.
        expect(setIntervalSpy).not.toHaveBeenCalled();

        // Starting a run activates the live ticker; hiding pauses and clears it.
        const runId = runStore.startRun({ mode: 'spec', chatKey: 'c1' });
        expect(setIntervalSpy).toHaveBeenCalledTimes(1);

        instance.hide();
        expect(clearIntervalSpy).toHaveBeenCalledTimes(1);

        // Showing while still running resumes the ticker; finishing stops it.
        instance.show();
        expect(setIntervalSpy).toHaveBeenCalledTimes(2);

        runStore.finishRun({ runId, status: 'done' });
        expect(clearIntervalSpy).toHaveBeenCalledTimes(2);
    });

    test('evictInactiveMemoryCaches drops idle inactive chat entries and keeps active or busy chats', () => {
        const memoryStoreCache = new Map([
            ['chat_active', { nodes: { a: 1 } }],
            ['chat_idle', { nodes: { b: 2 } }],
            ['chat_loading', { nodes: { c: 3 } }],
            ['chat_extracting', { nodes: { d: 4 } }],
            ['chat_singleflight', { nodes: { e: 5 } }],
        ]);
        const memoryStoreTargets = new Map([
            ['chat_active', { id: 1 }],
            ['chat_idle', { id: 2 }],
            ['chat_loading', { id: 3 }],
            ['chat_extracting', { id: 4 }],
            ['chat_singleflight', { id: 5 }],
        ]);
        const rollbackHistoryCache = new Map([
            ['chat_active', []],
            ['chat_idle', [{ id: 'r1' }]],
        ]);
        const memoryLoadTasks = new Map([['chat_loading', Promise.resolve()]]);
        const extractionTimers = new Map([['chat_extracting', 123]]);
        const scheduledExtractionSingleFlightStates = new Map([['chat_singleflight', { running: true }]]);
        const clearedMeta = [];

        evictInactiveMemoryCaches({
            activeChatKey: 'chat_active',
            memoryStoreCache,
            memoryStoreTargets,
            rollbackHistoryCache,
            memoryLoadTasks,
            extractionTimers,
            scheduledExtractionSingleFlightStates,
            clearCachedMeta: (k) => clearedMeta.push(k),
        });

        expect([...memoryStoreCache.keys()].sort()).toEqual([
            'chat_active',
            'chat_extracting',
            'chat_loading',
            'chat_singleflight',
        ]);
        expect(memoryStoreTargets.has('chat_idle')).toBe(false);
        expect(rollbackHistoryCache.has('chat_idle')).toBe(false);
        expect(clearedMeta).toEqual(['chat_idle']);
    });
});
