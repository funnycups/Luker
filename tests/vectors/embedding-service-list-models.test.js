// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

jest.unstable_mockModule('../../public/script.js', () => ({
    getRequestHeaders: jest.fn(() => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'test' })),
}));

jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({
    extension_settings: { connectionManager: { profiles: [] } },
}));

const { EmbeddingService } = await import('../../public/scripts/embedding-service.js');

describe('EmbeddingService.listModels draft probe forwarding', () => {
    let prevFetch;
    let fetchCalls;

    beforeEach(() => {
        prevFetch = globalThis.fetch;
        fetchCalls = [];
    });

    afterEach(() => {
        globalThis.fetch = prevFetch;
        jest.restoreAllMocks();
    });

    test('forwards draft_probe and draft_api_key without setTimeout wall-clock kill switch', async () => {
        const setTimeoutSpy = jest.spyOn(globalThis, 'setTimeout');
        globalThis.fetch = jest.fn(async (url, init) => {
            fetchCalls.push({ url, init });
            return {
                ok: true,
                status: 200,
                headers: new Headers({ 'content-type': 'application/json' }),
                json: async () => [{ id: 'embed-draft-1' }],
            };
        });

        const controller = new AbortController();
        const models = await EmbeddingService.listModels({
            profile: {
                source: 'openai',
                'api-url': 'http://127.0.0.1:9999/v1',
                draft_probe: true,
                draft_api_key: 'sk-draft-embed',
            },
            mode: 'embed',
            signal: controller.signal,
        });

        expect(models).toEqual([{ id: 'embed-draft-1' }]);
        expect(fetchCalls).toHaveLength(1);
        expect(fetchCalls[0].url).toBe('/api/vector/models');
        expect(JSON.parse(fetchCalls[0].init.body)).toEqual({
            source: 'openai',
            base_url: 'http://127.0.0.1:9999/v1',
            mode: 'embed',
            draft_probe: true,
            draft_api_key: 'sk-draft-embed',
        });
        expect(fetchCalls[0].init.signal).toBeDefined();
        expect(setTimeoutSpy).not.toHaveBeenCalled();
    });

    test('forwards draft_probe when profile.draft_probe is true without draft_api_key and preserves structured ProbeError metadata', async () => {
        globalThis.fetch = jest.fn(async (url, init) => {
            fetchCalls.push({ url, init });
            return {
                ok: false,
                status: 502,
                statusText: 'Bad Gateway',
                text: async () => JSON.stringify({
                    error: true,
                    code: 'auth_failed',
                    status: 401,
                    message: 'Authentication failed at upstream model endpoint.',
                }),
            };
        });

        let caught;
        try {
            await EmbeddingService.listModels({
                profile: {
                    source: 'custom',
                    'api-url': 'http://127.0.0.1:9999/v1/rerank',
                    draft_probe: true,
                },
                mode: 'rerank',
            });
        } catch (err) {
            caught = err;
        }

        expect(caught).toBeInstanceOf(Error);
        expect(caught.status).toBe(502);
        expect(caught.code).toBe('auth_failed');
        expect(caught.detail).toBe('Authentication failed at upstream model endpoint.');
        expect(JSON.parse(fetchCalls[0].init.body)).toEqual({
            source: 'custom',
            reverse_proxy: 'http://127.0.0.1:9999/v1/rerank',
            apiUrl: 'http://127.0.0.1:9999/v1/rerank',
            mode: 'rerank',
            draft_probe: true,
        });
    });

    test('aborting caller signal aborts draft probe immediately', async () => {
        const controller = new AbortController();
        globalThis.fetch = jest.fn((_url, init) => new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => {
                reject(new DOMException('Aborted', 'AbortError'));
            }, { once: true });
        }));

        const promise = EmbeddingService.listModels({
            profile: {
                source: 'openai',
                draft_probe: true,
                draft_api_key: 'sk-test',
            },
            mode: 'embed',
            signal: controller.signal,
        });

        controller.abort();
        await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    });

    test('forwards draft_no_auth: true when present on draft profile', async () => {
        globalThis.fetch = jest.fn(async (url, init) => {
            fetchCalls.push({ url, init });
            return {
                ok: true,
                status: 200,
                headers: new Headers({ 'content-type': 'application/json' }),
                json: async () => [{ id: 'mxbai-embed-large' }],
            };
        });

        const models = await EmbeddingService.listModels({
            profile: {
                source: 'ollama',
                'api-url': 'http://127.0.0.1:11434',
                draft_probe: true,
                draft_no_auth: true,
            },
            mode: 'embed',
        });

        expect(models).toEqual([{ id: 'mxbai-embed-large' }]);
        expect(JSON.parse(fetchCalls[0].init.body)).toEqual({
            source: 'ollama',
            reverse_proxy: 'http://127.0.0.1:11434',
            apiUrl: 'http://127.0.0.1:11434',
            mode: 'embed',
            draft_probe: true,
            draft_no_auth: true,
        });
    });

    test('passes caller AbortSignal straight through on insert, query, rerank, and listModels without any setTimeout timer', async () => {
        const setTimeoutSpy = jest.spyOn(globalThis, 'setTimeout');
        globalThis.fetch = jest.fn(async (url, init) => {
            fetchCalls.push({ url, init });
            return {
                ok: true,
                status: 200,
                headers: new Headers({ 'content-type': 'application/json' }),
                json: async () => (url.endsWith('/models') || url.endsWith('/rerank') ? [] : { metadata: [], hashes: [] }),
            };
        });

        const controller = new AbortController();
        const embedProfile = { source: 'ollama', 'api-url': 'http://127.0.0.1:11434', model: 'bge-m3' };
        const rerankProfile = { source: 'custom', 'api-url': 'http://127.0.0.1:11434/rerank', model: 'bge-reranker' };

        await EmbeddingService.insert({
            profile: embedProfile,
            collectionId: 'col-1',
            items: [{ hash: 1, text: 'hello', index: 0 }],
            signal: controller.signal,
        });
        await EmbeddingService.query({
            profile: embedProfile,
            collectionId: 'col-1',
            searchText: 'hello',
            signal: controller.signal,
        });
        await EmbeddingService.rerank({
            profile: rerankProfile,
            query: 'hello',
            documents: [{ text: 'hello' }],
            signal: controller.signal,
        });
        await EmbeddingService.listModels({
            profile: embedProfile,
            mode: 'embed',
            signal: controller.signal,
        });

        expect(fetchCalls).toHaveLength(4);
        for (const call of fetchCalls) {
            expect(call.init.signal === controller.signal).toBe(true);
        }
        expect(setTimeoutSpy).not.toHaveBeenCalled();
    });
});
