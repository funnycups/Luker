// SPDX-License-Identifier: AGPL-3.0-or-later
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { SECRET_KEYS, SecretManager } from '../../src/secrets/manager.js';

const fetchMock = jest.fn();
jest.unstable_mockModule('../../src/net/fetch.js', () => ({
    default: (...args) => fetchMock(...args),
}));

const { getOpenAIBatchVector } = await import('../../src/vectors/openai-vectors.js');
const { getCohereBatchVector } = await import('../../src/vectors/cohere-vectors.js');
const { getJinaBatchVector } = await import('../../src/vectors/jina-vectors.js');
const { getNomicAIBatchVector } = await import('../../src/vectors/nomicai-vectors.js');
const { getOllamaBatchVector } = await import('../../src/vectors/ollama-vectors.js');
const { rerank } = await import('../../src/vectors/rerank.js');
const { resolveSdSecret, stripInternalSdDispatchFields } = await import('../../src/luker-dispatch/providers/sd/sd-auth.js');
const { dispatchSdOpenaiImage } = await import('../../src/luker-dispatch/providers/sd/openai-image.js');
const { dispatchSdGoogleImage } = await import('../../src/luker-dispatch/providers/sd/google-image.js');

describe('vector and rerank base_url + secret_id resolution', () => {
    let tmpRoot;
    let directories;
    let secretIds;

    beforeAll(() => {
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-vec-baseurl-'));
        directories = { root: tmpRoot };
        const sm = new SecretManager(directories);
        const oai = sm.writeSecret(SECRET_KEYS.OPENAI, 'sk-oai-bound', { label: 'OAI GW', activate: false });
        const co = sm.writeSecret(SECRET_KEYS.COHERE, 'sk-cohere-bound', { label: 'Cohere GW', activate: false });
        const jn = sm.writeSecret(SECRET_KEYS.JINA, 'sk-jina-bound', { label: 'Jina GW', activate: false });
        secretIds = { oai: oai.id, co: co.id, jn: jn.id };
    });

    afterAll(() => {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    beforeEach(() => {
        fetchMock.mockReset();
    });

    test('getOpenAIBatchVector uses base_url + bound secret_id when reverseProxy is absent', async () => {
        fetchMock.mockResolvedValueOnce({
            ok: true,
            json: async () => ({ data: [{ index: 0, embedding: [0.1, 0.2] }] }),
        });
        const req = {
            body: { base_url: 'https://oai-gw.example/v1', secret_id: secretIds.oai },
            user: { directories },
        };
        const out = await getOpenAIBatchVector(['hello'], 'openai', directories, 'text-embedding-3-small', {}, req);
        expect(out).toEqual([[0.1, 0.2]]);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(String(fetchMock.mock.calls[0][0])).toBe('https://oai-gw.example/v1/embeddings');
        expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer sk-oai-bound');
    });

    test('getCohereBatchVector uses base_url + bound secret_id when reverseProxy is absent', async () => {
        fetchMock.mockResolvedValueOnce({
            ok: true,
            json: async () => ({ embeddings: { float: [[0.3, 0.4]] } }),
        });
        const req = {
            body: { base_url: 'https://cohere-gw.example/v2', secret_id: secretIds.co },
            user: { directories },
        };
        const out = await getCohereBatchVector(['hello'], true, directories, 'embed-v4.0', {}, req);
        expect(out).toEqual([[0.3, 0.4]]);
        expect(String(fetchMock.mock.calls[0][0])).toBe('https://cohere-gw.example/v2/embed');
        expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer sk-cohere-bound');
    });

    test('getJinaBatchVector uses base_url + bound secret_id when reverseProxy is absent', async () => {
        fetchMock.mockResolvedValueOnce({
            ok: true,
            json: async () => ({ data: [{ embedding: [0.5, 0.6] }] }),
        });
        const req = {
            body: { base_url: 'https://jina-gw.example/v1', secret_id: secretIds.jn },
            user: { directories },
        };
        const out = await getJinaBatchVector(['hello'], true, directories, 'jina-embeddings-v3', {}, {}, req);
        expect(out).toEqual([[0.5, 0.6]]);
        expect(String(fetchMock.mock.calls[0][0])).toBe('https://jina-gw.example/v1/embeddings');
        expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer sk-jina-bound');
    });

    test('rerank (cohere and jina) uses base_url + bound secret_id when reverseProxy is absent', async () => {
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => ({ results: [{ index: 0, relevance_score: 0.99 }] }),
        });
        const docs = [{ text: 'doc', index: 0, hash: 1 }];

        const coReq = {
            body: { base_url: 'https://cohere-rerank.example/v2', secret_id: secretIds.co },
            user: { directories },
        };
        await rerank('cohere', { model: 'rerank-v3.5' }, 'q', docs, 1, directories, coReq);
        expect(String(fetchMock.mock.calls[0][0])).toBe('https://cohere-rerank.example/v2/rerank');
        expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer sk-cohere-bound');

        const jnReq = {
            body: { base_url: 'https://jina-rerank.example/v1', secret_id: secretIds.jn },
            user: { directories },
        };
        await rerank('jina', { model: 'jina-reranker-v2' }, 'q', docs, 1, directories, jnReq);
        expect(String(fetchMock.mock.calls[1][0])).toBe('https://jina-rerank.example/v1/rerank');
        expect(fetchMock.mock.calls[1][1].headers.Authorization).toBe('Bearer sk-jina-bound');
    });

    test('allows keyless custom base_url across openai, cohere, jina, nomicai, and rerank without Authorization header', async () => {
        const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-vec-keyless-'));
        const emptyDirs = { root: emptyDir };
        try {
            fetchMock
                .mockResolvedValueOnce({ ok: true, json: async () => ({ data: [{ index: 0, embedding: [1] }] }) })
                .mockResolvedValueOnce({ ok: true, json: async () => ({ embeddings: { float: [[2]] } }) })
                .mockResolvedValueOnce({ ok: true, json: async () => ({ data: [{ embedding: [3] }] }) })
                .mockResolvedValueOnce({ ok: true, json: async () => ({ embeddings: [[4]] }) })
                .mockResolvedValueOnce({ ok: true, json: async () => ({ results: [{ index: 0, relevance_score: 0.9 }] }) })
                .mockResolvedValueOnce({ ok: true, json: async () => ({ results: [{ index: 0, relevance_score: 0.8 }] }) });

            await getOpenAIBatchVector(['a'], 'openai', emptyDirs, 'm', {}, { body: { base_url: 'https://keyless.local/v1' }, user: { directories: emptyDirs } });
            await getCohereBatchVector(['a'], true, emptyDirs, 'm', {}, { body: { base_url: 'https://keyless.local' }, user: { directories: emptyDirs } });
            await getJinaBatchVector(['a'], true, emptyDirs, 'm', {}, {}, { body: { base_url: 'https://keyless.local' }, user: { directories: emptyDirs } });
            await getNomicAIBatchVector(['a'], 'nomicai', emptyDirs, {}, { body: { base_url: 'https://keyless.local/v1' }, user: { directories: emptyDirs } });
            const docs = [{ text: 'doc', index: 0, hash: 1 }];
            await rerank('cohere', { model: 'r' }, 'q', docs, 1, emptyDirs, { body: { base_url: 'https://keyless.local' }, user: { directories: emptyDirs } });
            await rerank('jina', { model: 'r' }, 'q', docs, 1, emptyDirs, { body: { base_url: 'https://keyless.local' }, user: { directories: emptyDirs } });

            expect(fetchMock).toHaveBeenCalledTimes(6);
            expect(String(fetchMock.mock.calls[3][0])).toBe('https://keyless.local/v1/embedding/text');
            for (const call of fetchMock.mock.calls) {
                expect(call[1].headers.Authorization).toBeUndefined();
            }
        } finally {
            fs.rmSync(emptyDir, { recursive: true, force: true });
        }
    });

    test('ollama preserves reverse proxy subpath and vectors propagate network_proxy agent', async () => {
        fetchMock.mockResolvedValueOnce({
            ok: true,
            json: async () => ({ embeddings: [[0.5, 0.5]] }),
        });
        const req = {
            body: { network_proxy: 'http://127.0.0.1:8888' },
            user: { directories },
        };
        await getOllamaBatchVector(
            ['hello'],
            'http://proxy.local/ollama',
            'nomic-embed-text',
            false,
            directories,
            { reverseProxy: 'http://proxy.local/sub/ollama' },
            req,
        );
        expect(String(fetchMock.mock.calls[0][0])).toBe('http://proxy.local/sub/ollama/api/embed');
        expect(fetchMock.mock.calls[0][1].agent).toBeDefined();
    });
});

describe('SD reverse_proxy credential isolation', () => {
    test('resolveSdSecret never reads secret store in reverse_proxy mode and stripInternalSdDispatchFields removes proxy fields', () => {
        const readSpy = jest.fn(() => 'official-secret');
        const ctxWithPassword = {
            body: {
                reverse_proxy: 'https://sd-proxy.example/v1',
                proxy_password: 'sd-proxy-password',
                secret_id: 'sec-official-residual',
            },
            secrets: { read: readSpy },
        };
        expect(resolveSdSecret(ctxWithPassword, [SECRET_KEYS.OPENAI])).toBe('sd-proxy-password');
        expect(readSpy).not.toHaveBeenCalled();

        const ctxKeyless = {
            body: {
                reverse_proxy: 'https://sd-keyless.example/v1',
                proxy_password: '',
                secret_id: 'sec-official-residual',
            },
            secrets: { read: readSpy },
        };
        expect(resolveSdSecret(ctxKeyless, [SECRET_KEYS.OPENAI])).toBe('');
        expect(readSpy).not.toHaveBeenCalled();

        const stripped = stripInternalSdDispatchFields({
            model: 'gpt-image-1',
            prompt: 'castle',
            reverse_proxy: 'https://sd-proxy.example/v1',
            proxy_password: 'sd-proxy-password',
            base_url: 'https://base.example/v1',
            api_url: 'https://api.example/v1',
            secret_id: 'sec-1',
        });
        expect(stripped).toEqual({ model: 'gpt-image-1', prompt: 'castle' });
    });

    test('dispatchSdOpenaiImage and dispatchSdGoogleImage use reverse_proxy and omit official secrets', async () => {
        const readSpy = jest.fn(() => 'official-secret-should-never-be-read');
        const oaiFetch = jest.fn(async () => new Response(JSON.stringify({
            data: [{ b64_json: 'AAAA' }],
        }), { status: 200 }));
        const oaiEmitted = [];
        await dispatchSdOpenaiImage({
            body: {
                model: 'gpt-image-1',
                prompt: 'moon',
                reverse_proxy: 'https://oai-img-proxy.example/v1',
                proxy_password: '',
                secret_id: 'sec-leak',
            },
            user: { directories: {} },
            signal: new AbortController().signal,
            fetch: oaiFetch,
            secrets: { read: readSpy },
            inspection: { startImage: jest.fn(), attach: jest.fn(), completeImage: jest.fn(), failImage: jest.fn() },
            emit: {
                head: (d) => oaiEmitted.push({ kind: 'head', d }),
                chunk: (d) => oaiEmitted.push({ kind: 'chunk', d }),
                end: () => oaiEmitted.push({ kind: 'end' }),
                error: (e) => oaiEmitted.push({ kind: 'error', e }),
            },
        });
        expect(readSpy).not.toHaveBeenCalled();
        expect(oaiFetch).toHaveBeenCalledTimes(1);
        expect(String(oaiFetch.mock.calls[0][0])).toBe('https://oai-img-proxy.example/v1/images/generations');
        expect(oaiFetch.mock.calls[0][1].headers.Authorization).toBeUndefined();
        expect(JSON.parse(oaiFetch.mock.calls[0][1].body)).toEqual({ model: 'gpt-image-1', prompt: 'moon' });

        const googleFetch = jest.fn(async () => new Response(JSON.stringify({
            candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'BBBB' } }] } }],
        }), { status: 200 }));
        await dispatchSdGoogleImage({
            body: {
                model: 'gemini-2.5-flash-image',
                prompt: 'sun',
                api: 'makersuite',
                reverse_proxy: 'https://google-img-proxy.example',
                proxy_password: 'g-pw',
                secret_id: 'sec-google-leak',
            },
            user: { directories: {} },
            signal: new AbortController().signal,
            fetch: googleFetch,
            secrets: { read: readSpy },
            inspection: { startImage: jest.fn(), attach: jest.fn(), completeImage: jest.fn(), failImage: jest.fn() },
            emit: { head: jest.fn(), chunk: jest.fn(), end: jest.fn(), error: jest.fn() },
        });
        expect(readSpy).not.toHaveBeenCalled();
        expect(googleFetch).toHaveBeenCalledTimes(1);
        expect(String(googleFetch.mock.calls[0][0])).toContain('https://google-img-proxy.example/');
        expect(googleFetch.mock.calls[0][1].headers['x-goog-api-key']).toBe('g-pw');
    });
});
