// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, jest } from '@jest/globals';

import { normalizeRequestId } from '../../public/scripts/lib/request-inspector-tools.js';
import {
    applySseRemove,
    applySseUpsert,
    buildRequestInspectorAbortUrl,
    buildRequestInspectorDetailUrl,
    buildRequestInspectorExportUrl,
    buildRequestInspectorListUrl,
    createRequestInspectorListStore,
    extractWireMessages,
    fetchRequestInspectorDetail,
    filterInspectorItems,
    formatMessage,
    formatMessageContent,
} from '../../public/scripts/lib/request-inspector-state.js';
import {
    extractMessageImages,
    imageToHtml,
} from '../../public/scripts/request-inspector-images.js';

describe('request-inspector security, URL encoding, cache state, SSE merge, and wire preview extraction', () => {
    test('rejects path-traversal, delimiter, control-char, and reserved requestIds without issuing any detail fetch', async () => {
        const badIds = [
            '',
            '   ',
            null,
            undefined,
            {},
            '../secrets',
            'foo/bar',
            'a\\b',
            'req?x=1',
            'req#hash',
            'list',
            'LIST',
            'List',
            'events',
            'EVENTS',
            '.',
            '..',
            'bad id',
            'req\nnewline',
        ];
        const fetchFn = jest.fn(async () => {
            throw new Error('fetch should not be called for invalid requestId');
        });

        for (const badId of badIds) {
            expect(normalizeRequestId(badId)).toBeNull();
            expect(buildRequestInspectorDetailUrl(badId)).toBeNull();
            expect(buildRequestInspectorExportUrl(badId)).toBeNull();
            expect(buildRequestInspectorAbortUrl(badId)).toBeNull();
            await expect(fetchRequestInspectorDetail(badId, { fetchFn })).resolves.toEqual({
                status: 'not_found',
                detail: null,
                error: '',
            });
        }
        expect(fetchFn).not.toHaveBeenCalled();
    });

    test('URL-encodes valid requestIds for detail, export, abort, and search list URLs', () => {
        const specialId = 'req:abc+1%2';
        const encodedId = encodeURIComponent(specialId);

        expect(normalizeRequestId(`  ${specialId}  `)).toBe(specialId);
        expect(buildRequestInspectorDetailUrl(specialId)).toBe(`/api/request-inspector/${encodedId}`);
        expect(buildRequestInspectorExportUrl(specialId)).toBe(`/api/request-inspector/${encodedId}/export`);
        expect(buildRequestInspectorAbortUrl(specialId)).toBe(`/api/request-inspector/${encodedId}/abort`);

        expect(buildRequestInspectorListUrl('')).toBe('/api/request-inspector/list');
        expect(buildRequestInspectorListUrl('   ')).toBe('/api/request-inspector/list');
        expect(buildRequestInspectorListUrl('moonlight & sonata')).toBe('/api/request-inspector/list?q=moonlight%20%26%20sonata');
    });

    test('classifies detail 404, non-404 HTTP errors, malformed payloads, and network errors explicitly', async () => {
        const logger = { error: jest.fn() };

        const notFound = await fetchRequestInspectorDetail('req_expired_404', {
            fetchFn: jest.fn(async () => ({ ok: false, status: 404 })),
            logger,
        });
        expect(notFound).toEqual({ status: 'not_found', detail: null, error: '' });
        expect(logger.error).not.toHaveBeenCalled();

        const serverErr = await fetchRequestInspectorDetail('req_server_err', {
            fetchFn: jest.fn(async () => ({ ok: false, status: 500 })),
            logger,
        });
        expect(serverErr).toEqual({ status: 'error', detail: null, error: 'HTTP 500' });

        const badPayload = await fetchRequestInspectorDetail('req_bad_json', {
            fetchFn: jest.fn(async () => ({ ok: true, status: 200, json: async () => ['not-an-object'] })),
            logger,
        });
        expect(badPayload).toEqual({ status: 'error', detail: null, error: 'Invalid response payload' });

        const networkErr = await fetchRequestInspectorDetail('req_net_err', {
            fetchFn: jest.fn(async () => { throw new Error('ECONNRESET'); }),
            logger,
        });
        expect(networkErr).toEqual({ status: 'error', detail: null, error: 'ECONNRESET' });

        const okDetail = { id: 'req_ok', status: 'success', model: 'gpt-4o' };
        const okRes = await fetchRequestInspectorDetail('req_ok', {
            fetchFn: jest.fn(async () => ({ ok: true, status: 200, json: async () => okDetail })),
            logger,
        });
        expect(okRes).toEqual({ status: 'ok', detail: okDetail, error: '' });
    });

    test('preserves cached list on HTTP/payload/network failures and ignores stale out-of-order responses', async () => {
        const logger = { error: jest.fn() };
        const initialItems = [
            { id: 'req_keep_1', type: 'chat', source: 'openai', model: 'gpt-4o', status: 'running', timestamp: 2000 },
        ];
        let nextHandler = async () => ({ ok: true, status: 200, json: async () => initialItems });
        const store = createRequestInspectorListStore({
            fetchFn: (url) => nextHandler(url),
            logger,
        });

        const first = await store.fetchList();
        expect(first).toEqual({ status: 'ok', items: initialItems, error: '' });
        expect(store.getCachedList()).toEqual(initialItems);

        // HTTP 503 failure must not clobber cachedList
        nextHandler = async () => ({ ok: false, status: 503 });
        const err503 = await store.fetchList();
        expect(err503).toEqual({ status: 'error', items: null, error: 'HTTP 503' });
        expect(store.getCachedList()).toEqual(initialItems);

        // Non-array payload must not clobber cachedList
        nextHandler = async () => ({ ok: true, status: 200, json: async () => ({ unexpected: true }) });
        const badShape = await store.fetchList();
        expect(badShape).toEqual({ status: 'error', items: null, error: 'Invalid response payload' });
        expect(store.getCachedList()).toEqual(initialItems);

        // Network rejection must not clobber cachedList
        nextHandler = async () => { throw new Error('socket hang up'); };
        const netFail = await store.fetchList();
        expect(netFail).toEqual({ status: 'error', items: null, error: 'socket hang up' });
        expect(store.getCachedList()).toEqual(initialItems);

        // Out-of-order stale response must be ignored without overwriting newer list results
        let resolveSlow;
        const slowPromise = new Promise((resolve) => { resolveSlow = resolve; });
        const newerItems = [
            { id: 'req_newer_2', type: 'chat', source: 'anthropic', model: 'claude', status: 'success', timestamp: 3000 },
        ];
        nextHandler = (url) => (
            String(url).includes('q=slow')
                ? slowPromise
                : Promise.resolve({ ok: true, status: 200, json: async () => newerItems })
        );

        const reqSlow = store.fetchList('slow');
        const reqFast = store.fetchList('fast');
        expect(await reqFast).toEqual({ status: 'ok', items: newerItems, error: '' });
        expect(store.getCachedList()).toEqual(newerItems);

        resolveSlow({ ok: true, status: 200, json: async () => [{ id: 'req_stale_old', timestamp: 100 }] });
        expect(await reqSlow).toEqual({ status: 'stale', items: null, error: '' });
        expect(store.getCachedList()).toEqual(newerItems);

        // reset() invalidates in-flight fetches and clears cache
        store.reset();
        expect(store.getCachedList()).toEqual([]);
    });

    test('merges SSE upsert/remove events immutably in descending timestamp order and filters by request type', () => {
        const seed = [
            { id: 'req_initial', type: 'chat', source: 'openai', model: 'gpt-4o', status: 'running', timestamp: 1000 },
        ];

        // Upsert inserts newer record at top without mutating original array
        const afterInsert = applySseUpsert(seed, {
            id: 'req_new',
            type: 'image',
            source: 'sd',
            model: 'flux',
            status: 'running',
            timestamp: 2000,
        });
        expect(seed).toHaveLength(1);
        expect(afterInsert.map(x => x.id)).toEqual(['req_new', 'req_initial']);

        // Upsert updates existing record in place and preserves descending timestamp order
        const afterUpdate = applySseUpsert(afterInsert, {
            id: 'req_initial',
            type: 'chat',
            source: 'openai',
            model: 'gpt-4o',
            status: 'success',
            durationMs: 420,
            timestamp: 1000,
        });
        expect(afterUpdate.map(x => x.id)).toEqual(['req_new', 'req_initial']);
        expect(afterUpdate[1].status).toBe('success');
        expect(afterUpdate[1].durationMs).toBe(420);

        // Invalid payloads are no-ops returning same reference
        expect(applySseUpsert(afterUpdate, null)).toBe(afterUpdate);
        expect(applySseUpsert(afterUpdate, { status: 'running' })).toBe(afterUpdate);

        // Type filtering defaults untyped items to 'chat'
        expect(filterInspectorItems(afterUpdate, 'all').map(x => x.id)).toEqual(['req_new', 'req_initial']);
        expect(filterInspectorItems(afterUpdate, 'image').map(x => x.id)).toEqual(['req_new']);
        expect(filterInspectorItems(afterUpdate, 'chat').map(x => x.id)).toEqual(['req_initial']);
        expect(filterInspectorItems(afterUpdate, 'embedding')).toEqual([]);

        // Remove drops evicted entry and returns original reference when absent
        expect(applySseRemove(afterUpdate, 'missing_id')).toBe(afterUpdate);
        const afterRemove = applySseRemove(afterUpdate, 'req_initial');
        expect(afterRemove.map(x => x.id)).toEqual(['req_new']);
        expect(afterUpdate).toHaveLength(2);

        // Store delegates upsert/remove cleanly
        const store = createRequestInspectorListStore();
        store.applyUpsert({ id: 'a', timestamp: 100 });
        store.applyUpsert({ id: 'b', timestamp: 200 });
        expect(store.getCachedList().map(x => x.id)).toEqual(['b', 'a']);
        expect(store.applyRemove('a')).toEqual({ changed: true, items: [{ id: 'b', timestamp: 200 }] });
        expect(store.applyRemove('a')).toEqual({ changed: false, items: [{ id: 'b', timestamp: 200 }] });
    });

    test('extracts Gemini functionResponse text and inlineData image preview cleanly from wireRequest', () => {
        const b64 = 'A'.repeat(64);
        const wireRequest = {
            systemInstruction: { parts: [{ text: 'System rules' }] },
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
            generationConfig: { temperature: 0.7 },
        };

        const { systemText, items, otherKeys } = extractWireMessages(wireRequest);
        expect(systemText).toBe('System rules');
        expect(otherKeys).toEqual(['generationConfig']);
        expect(items).toHaveLength(1);
        expect(items[0].role).toBe('user');

        const renderedText = formatMessage(items[0]);
        expect(renderedText).toBe(formatMessageContent(items[0].content));
        expect(renderedText).toContain('[function_response: capture]');
        expect(renderedText).toContain('captured ok');
        expect(renderedText).toContain('[image: image/png, 48B]');
        expect(renderedText).not.toContain('"functionResponse"');

        const images = extractMessageImages(items[0].content);
        expect(images).toEqual([
            {
                src: `data:image/png;base64,${b64}`,
                mime: 'image/png',
                sizeBytes: 48,
            },
        ]);
        const previewHtml = imageToHtml(images[0]);
        expect(previewHtml).toContain(`src="data:image/png;base64,${b64}"`);
        expect(previewHtml).toContain('class="ri-img"');
    });
});
