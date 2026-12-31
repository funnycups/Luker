// SPDX-License-Identifier: AGPL-3.0-or-later
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';

const realFetchModule = await import('../../src/net/fetch.js');
const realFetch = realFetchModule.default;

/** @type {string} */
let upstreamBaseUrl = '';

const REWRITTEN_ORIGINS = [
    'https://api.search.brave.com',
    'https://api.tavily.com',
    'https://api.exa.ai',
    'https://google.serper.dev',
    'https://serpapi.com',
    'https://api.z.ai',
    'https://api.deepseek.com',
    'https://api.together.xyz',
    'https://api.cloudflare.com',
    'https://api.openai.com',
    'https://api-atlas.nomic.ai',
    'https://api.cohere.ai',
    'https://api.cohere.com',
    'https://api.jina.ai',
    'https://generativelanguage.googleapis.com',
];

jest.unstable_mockModule('../../src/net/fetch.js', () => ({
    ...realFetchModule,
    default: async (url, options) => {
        const rawUrl = String(url);
        for (const origin of REWRITTEN_ORIGINS) {
            if (rawUrl.startsWith(origin)) {
                const parsed = new URL(rawUrl);
                return realFetch(`${upstreamBaseUrl}${parsed.pathname}${parsed.search}`, options);
            }
        }
        if (rawUrl.startsWith('http://127.0.0.1:')) {
            return realFetch(url, options);
        }
        throw new Error(`Blocked unmocked outbound fetch in test: ${rawUrl}`);
    },
}));

const { router: searchRouter } = await import('../../src/endpoints/search.js');
const { router: sdRouter } = await import('../../src/endpoints/stable-diffusion.js');
const { router: textCompletionsRouter } = await import('../../src/endpoints/backends/text-completions.js');
const { router: vectorsRouter } = await import('../../src/endpoints/vectors.js');
const { setAdditionalHeaders, setAdditionalHeadersByType } = await import('../../src/additional-headers.js');
const { getOpenAIBatchVector } = await import('../../src/vectors/openai-vectors.js');
const { getVllmBatchVector } = await import('../../src/vectors/vllm-vectors.js');
const { getLlamaCppBatchVector } = await import('../../src/vectors/llamacpp-vectors.js');
const { getNomicAIBatchVector } = await import('../../src/vectors/nomicai-vectors.js');
const { getCohereBatchVector } = await import('../../src/vectors/cohere-vectors.js');
const { getJinaBatchVector } = await import('../../src/vectors/jina-vectors.js');
const { rerank } = await import('../../src/vectors/rerank.js');
const { listModels } = await import('../../src/vectors/model-list.js');
const { SECRET_KEYS, SecretManager, SecretResolutionError } = await import('../../src/secrets/manager.js');
const { getBufferForHandle } = await import('../../src/request-inspector.js');
const { TEXTGEN_TYPES } = await import('../../src/constants.js');
const { initStorage } = await import('../../src/storage/index.js');

function listen(server) {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.off('error', reject);
            resolve(server.address().port);
        });
    });
}

function closeServer(server) {
    return new Promise((resolve, reject) => {
        if (!server) return resolve();
        server.close(err => (err ? reject(err) : resolve()));
        server.closeAllConnections?.();
    });
}

describe('Search, SD auxiliary, additional-headers, text-completions, and vectors secret_id resolution', () => {
    const handle = 'search-sd-secret-test-user';
    let tempRoot;
    let userRoot;
    let dirs;
    /** @type {http.Server} */
    let upstreamServer;
    /** @type {Array<{ method: string, url: string, headers: http.IncomingHttpHeaders }>} */
    let upstreamHits = [];

    function makeApp() {
        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            req.user = {
                profile: { handle },
                directories: dirs,
            };
            next();
        });
        app.use('/api/search', searchRouter);
        app.use('/api/sd', sdRouter);
        app.use('/api/backends/text-completions', textCompletionsRouter);
        app.use('/api/vector', vectorsRouter);
        return app;
    }

    function clearSecrets() {
        const fp = path.join(userRoot, 'secrets.json');
        if (fs.existsSync(fp)) fs.unlinkSync(fp);
    }

    beforeAll(async () => {
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-search-sd-secret-'));
        userRoot = path.join(tempRoot, handle);
        dirs = {
            root: userRoot,
            backups: path.join(userRoot, 'backups'),
            vectors: path.join(userRoot, 'vectors'),
        };
        fs.mkdirSync(dirs.root, { recursive: true });
        fs.mkdirSync(dirs.backups, { recursive: true });
        fs.mkdirSync(dirs.vectors, { recursive: true });

        await initStorage({
            mode: 'fs',
            directoriesByHandle: (h) => {
                if (h === handle) return dirs;
                throw new Error(`Unknown handle ${h}`);
            },
        });

        upstreamServer = http.createServer((req, res) => {
            const url = String(req.url || '');
            upstreamHits.push({
                method: String(req.method || 'GET'),
                url,
                headers: req.headers,
            });
            if (url === '/api/paas/v4/videos/generations' && req.method === 'POST') {
                // Return non-2xx so the route terminates immediately without entering the 5s polling loop.
                res.writeHead(502, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ error: 'mock stop after auth check' }));
                return;
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            if (url.startsWith('/res/v1/web/search')) {
                res.end(JSON.stringify({
                    web: { results: [{ title: 'Result', url: 'https://example.com', description: 'Snippet' }] },
                }));
                return;
            }
            if (url.startsWith('/res/v1/images/search')) {
                res.end(JSON.stringify({
                    results: [{ title: 'Img', url: 'https://example.com', properties: { url: 'https://example.com/a.png' } }],
                }));
                return;
            }
            if (url === '/api/models') {
                res.end(JSON.stringify([{ id: 'img-model', type: 'image', display_name: 'Image Model' }]));
                return;
            }
            if (url.includes('/ai/models/search')) {
                res.end(JSON.stringify({ success: true, result: [{ name: '@cf/test/img' }] }));
                return;
            }
            if (url === '/health') {
                res.end(JSON.stringify({ workers: { ready: 1 } }));
                return;
            }
            if (url === '/v1/embeddings') {
                res.end(JSON.stringify({ data: [{ index: 0, embedding: [0.1, 0.2] }] }));
                return;
            }
            if (url === '/v1/models') {
                res.end(JSON.stringify({ data: [{ id: 'text-embedding-3-small' }] }));
                return;
            }
            if (url === '/v1beta/models') {
                res.end(JSON.stringify({ models: [{ name: 'models/text-embedding-005', supportedGenerationMethods: ['embedContent'] }] }));
                return;
            }
            res.end(JSON.stringify({ ok: true }));
        });

        const port = await listen(upstreamServer);
        upstreamBaseUrl = `http://127.0.0.1:${port}`;
    });

    afterAll(async () => {
        await closeServer(upstreamServer);
        fs.rmSync(tempRoot, { recursive: true, force: true });
    });

    beforeEach(() => {
        upstreamHits = [];
        clearSecrets();
    });

    test('POST /api/search/query (brave) honors non-active secret_id and rejects nonexistent or blank ids with 400', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.BRAVE_SEARCH, 'brave-key-a', 'Brave A', { activate: true });
        const idB = manager.writeSecret(SECRET_KEYS.BRAVE_SEARCH, 'brave-key-b', 'Brave B', { activate: false });

        const okRes = await request(makeApp())
            .post('/api/search/query')
            .send({ provider: 'brave', query: 'cats', secret_id: idB });
        expect(okRes.status).toBe(200);
        expect(upstreamHits).toHaveLength(1);
        expect(upstreamHits[0].headers['x-subscription-token']).toBe('brave-key-b');

        const missingRes = await request(makeApp())
            .post('/api/search/query')
            .send({ provider: 'brave', query: 'cats', secret_id: 'missing-brave-id' });
        expect(missingRes.status).toBe(400);
        expect(upstreamHits).toHaveLength(1);

        const blankRes = await request(makeApp())
            .post('/api/search/query')
            .send({ provider: 'brave', query: 'cats', secret_id: '   ' });
        expect(blankRes.status).toBe(400);
        expect(upstreamHits).toHaveLength(1);

        const activeRes = await request(makeApp())
            .post('/api/search/query')
            .send({ provider: 'brave', query: 'cats' });
        expect(activeRes.status).toBe(200);
        expect(upstreamHits).toHaveLength(2);
        expect(upstreamHits[1].headers['x-subscription-token']).toBe('brave-key-a');
    });

    test('POST /api/search/images (brave) honors non-active secret_id and rejects nonexistent id with 400', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.BRAVE_SEARCH, 'brave-img-a', 'Brave A', { activate: true });
        const idB = manager.writeSecret(SECRET_KEYS.BRAVE_SEARCH, 'brave-img-b', 'Brave B', { activate: false });

        const okRes = await request(makeApp())
            .post('/api/search/images')
            .send({ provider: 'brave', query: 'dogs', secret_id: idB });
        expect(okRes.status).toBe(200);
        expect(upstreamHits).toHaveLength(1);
        expect(upstreamHits[0].headers['x-subscription-token']).toBe('brave-img-b');

        const missingRes = await request(makeApp())
            .post('/api/search/images')
            .send({ provider: 'brave', query: 'dogs', secret_id: 'missing-brave-img-id' });
        expect(missingRes.status).toBe(400);
        expect(missingRes.body).toHaveProperty('error');
        expect(upstreamHits).toHaveLength(1);
    });

    test('POST /api/search/koboldcpp rejects nonexistent secret_id with 400 and zero upstream calls', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.OPENROUTER, 'or-key-a', 'OR A', { activate: true });

        const res = await request(makeApp())
            .post('/api/search/koboldcpp')
            .send({
                query: 'hello',
                url: upstreamBaseUrl,
                api_type: TEXTGEN_TYPES.OPENROUTER,
                secret_id: 'missing-or-id',
            });

        expect(res.status).toBe(400);
        expect(res.body).toHaveProperty('error');
        expect(upstreamHits).toHaveLength(0);
    });

    test('POST /api/sd/workersai/models, /together/models, and /comfyrunpod/ping honor secret_id and reject nonexistent id with 400', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.WORKERS_AI, 'cf-a', 'CF A', { activate: true });
        const cfB = manager.writeSecret(SECRET_KEYS.WORKERS_AI, 'cf-b', 'CF B', { activate: false });
        manager.writeSecret(SECRET_KEYS.TOGETHERAI, 'tg-a', 'TG A', { activate: true });
        const tgB = manager.writeSecret(SECRET_KEYS.TOGETHERAI, 'tg-b', 'TG B', { activate: false });
        manager.writeSecret(SECRET_KEYS.COMFY_RUNPOD, 'rp-a', 'RP A', { activate: true });
        const rpB = manager.writeSecret(SECRET_KEYS.COMFY_RUNPOD, 'rp-b', 'RP B', { activate: false });

        const workersOk = await request(makeApp())
            .post('/api/sd/workersai/models')
            .send({ account_id: 'acct-1', secret_id: cfB });
        expect(workersOk.status).toBe(200);
        expect(upstreamHits.at(-1).headers.authorization).toBe('Bearer cf-b');

        const workersMissing = await request(makeApp())
            .post('/api/sd/workersai/models')
            .send({ account_id: 'acct-1', secret_id: 'missing-cf' });
        expect(workersMissing.status).toBe(400);
        expect(workersMissing.body).toHaveProperty('error');

        const togetherOk = await request(makeApp())
            .post('/api/sd/together/models')
            .send({ secret_id: tgB });
        expect(togetherOk.status).toBe(200);
        expect(upstreamHits.at(-1).headers.authorization).toBe('Bearer tg-b');

        const togetherMissing = await request(makeApp())
            .post('/api/sd/together/models')
            .send({ secret_id: 'missing-tg' });
        expect(togetherMissing.status).toBe(400);
        expect(togetherMissing.body).toHaveProperty('error');

        const settingsPath = path.join(userRoot, 'settings.json');
        const hadSettings = fs.existsSync(settingsPath);
        const prevSettings = hadSettings ? fs.readFileSync(settingsPath, 'utf8') : null;
        fs.writeFileSync(settingsPath, JSON.stringify({
            extension_settings: {
                sd: {
                    comfy_runpod_url: upstreamBaseUrl,
                },
            },
        }), 'utf8');
        try {
            const runpodOk = await request(makeApp())
                .post('/api/sd/comfyrunpod/ping')
                .send({ url: upstreamBaseUrl, secret_id: rpB });
            expect(runpodOk.status).toBe(200);
            expect(upstreamHits.at(-1).headers.authorization).toBe('Bearer rp-b');

            const runpodMissing = await request(makeApp())
                .post('/api/sd/comfyrunpod/ping')
                .send({ url: upstreamBaseUrl, secret_id: 'missing-rp' });
            expect(runpodMissing.status).toBe(400);
            expect(runpodMissing.body).toHaveProperty('error');
        } finally {
            if (hadSettings) {
                fs.writeFileSync(settingsPath, prevSettings, 'utf8');
            } else {
                fs.rmSync(settingsPath, { force: true });
            }
        }

        expect(upstreamHits).toHaveLength(3);
    });

    test('POST /api/sd/zai/generate-video accepts a bound CUSTOM secret_id and rejects nonexistent secret_id with 400', async () => {
        const manager = new SecretManager(dirs);
        const customId = manager.writeSecret(SECRET_KEYS.CUSTOM, 'custom-zai-key', 'Custom ZAI', { activate: true });

        const withoutIdRes = await request(makeApp())
            .post('/api/sd/zai/generate-video')
            .send({ prompt: 'a wave' });
        expect(withoutIdRes.status).toBe(400);
        expect(upstreamHits).toHaveLength(0);

        const missingRes = await request(makeApp())
            .post('/api/sd/zai/generate-video')
            .send({ prompt: 'a wave', secret_id: 'missing-zai-id' });
        expect(missingRes.status).toBe(400);
        expect(missingRes.body).toHaveProperty('error');
        expect(upstreamHits).toHaveLength(0);

        const boundRes = await request(makeApp())
            .post('/api/sd/zai/generate-video')
            .send({ prompt: 'a wave', secret_id: customId });
        expect(boundRes.status).toBe(500);
        expect(upstreamHits).toHaveLength(1);
        expect(upstreamHits[0].url).toBe('/api/paas/v4/videos/generations');
        expect(upstreamHits[0].headers.authorization).toBe('Bearer custom-zai-key');
    });

    test('setAdditionalHeaders resolves non-active ids and throws SecretResolutionError(400) for nonexistent or invalid explicit ids', () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.OPENROUTER, 'or-active', 'OR Active', { activate: true });
        const orB = manager.writeSecret(SECRET_KEYS.OPENROUTER, 'or-b', 'OR B', { activate: false });

        const okArgs = { headers: {} };
        setAdditionalHeaders(
            { body: { api_type: TEXTGEN_TYPES.OPENROUTER, secret_id: orB }, user: { directories: dirs } },
            okArgs,
            upstreamBaseUrl,
        );
        expect(okArgs.headers.Authorization).toBe('Bearer or-b');

        expect(() => setAdditionalHeaders(
            { body: { api_type: TEXTGEN_TYPES.OPENROUTER, secret_id: 'missing-or' }, user: { directories: dirs } },
            { headers: {} },
            upstreamBaseUrl,
        )).toThrow(SecretResolutionError);

        expect(() => setAdditionalHeaders(
            { body: { api_type: TEXTGEN_TYPES.OPENROUTER, secretId: 'missing-or-camel' }, user: { directories: dirs } },
            { headers: {} },
            upstreamBaseUrl,
        )).toThrow(SecretResolutionError);

        expect(() => setAdditionalHeadersByType({}, TEXTGEN_TYPES.OPENROUTER, upstreamBaseUrl, dirs, '   '))
            .toThrow(SecretResolutionError);
        expect(() => setAdditionalHeadersByType({}, TEXTGEN_TYPES.OPENROUTER, upstreamBaseUrl, dirs, /** @type {any} */ (123)))
            .toThrow(SecretResolutionError);

        const nonSecretArgs = { headers: {} };
        expect(() => setAdditionalHeaders(
            { body: { api_type: TEXTGEN_TYPES.OLLAMA, secret_id: '   ' }, user: { directories: dirs } },
            nonSecretArgs,
            upstreamBaseUrl,
        )).not.toThrow();
        expect(() => setAdditionalHeaders(
            { body: { secret_id: false }, user: { directories: dirs } },
            { headers: {} },
            upstreamBaseUrl,
        )).not.toThrow();
    });

    test('text-completions /status, /props, and /tabby/download return 400 on nonexistent explicit secret_id', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.OPENROUTER, 'or-active', 'OR Active', { activate: true });
        manager.writeSecret(SECRET_KEYS.TABBY, 'tabby-active', 'Tabby Active', { activate: true });

        const statusRes = await request(makeApp())
            .post('/api/backends/text-completions/status')
            .send({ api_server: upstreamBaseUrl, api_type: TEXTGEN_TYPES.OPENROUTER, secret_id: 'missing-or' });
        expect(statusRes.status).toBe(400);
        expect(statusRes.body).toHaveProperty('error');

        const propsRes = await request(makeApp())
            .post('/api/backends/text-completions/props')
            .send({ api_server: upstreamBaseUrl, api_type: TEXTGEN_TYPES.OPENROUTER, secret_id: 'missing-or' });
        expect(propsRes.status).toBe(400);
        expect(propsRes.body).toHaveProperty('error');

        const tabbyRes = await request(makeApp())
            .post('/api/backends/text-completions/tabby/download')
            .send({ api_server: upstreamBaseUrl, api_type: TEXTGEN_TYPES.TABBY, secret_id: 'missing-tabby' });
        expect(tabbyRes.status).toBe(400);
        expect(tabbyRes.body).toHaveProperty('error');

        expect(upstreamHits).toHaveLength(0);
    });

    test('getOpenAIBatchVector honors non-active secretId and throws SecretResolutionError(400) on nonexistent or invalid explicit secretId', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.OPENAI, 'oa-a', 'OA A', { activate: true });
        const oaB = manager.writeSecret(SECRET_KEYS.OPENAI, 'oa-b', 'OA B', { activate: false });

        const vectors = await getOpenAIBatchVector(['hello'], 'openai', dirs, 'text-embedding-3-small', { secretId: oaB });
        expect(vectors).toEqual([[0.1, 0.2]]);
        expect(upstreamHits).toHaveLength(1);
        expect(upstreamHits[0].headers.authorization).toBe('Bearer oa-b');

        await expect(
            getOpenAIBatchVector(['hello'], 'openai', dirs, 'text-embedding-3-small', { secretId: 'missing-oa' }),
        ).rejects.toThrow(SecretResolutionError);

        await expect(
            getOpenAIBatchVector(['hello'], 'openai', dirs, 'text-embedding-3-small', { secretId: '   ' }),
        ).rejects.toThrow(SecretResolutionError);

        await expect(
            getOpenAIBatchVector(['hello'], 'openai', dirs, 'text-embedding-3-small', { secretId: /** @type {any} */ (123) }),
        ).rejects.toThrow(SecretResolutionError);

        expect(upstreamHits).toHaveLength(1);
    });

    test('sibling vector and rerank backends throw SecretResolutionError(400) on nonexistent explicit secretId', async () => {
        await expect(getNomicAIBatchVector(['hi'], 'nomicai', dirs, { secretId: 'missing-nomic' }))
            .rejects.toThrow(SecretResolutionError);
        await expect(getCohereBatchVector(['hi'], false, dirs, 'embed-v3', { secretId: 'missing-cohere' }))
            .rejects.toThrow(SecretResolutionError);
        await expect(getJinaBatchVector(['hi'], false, dirs, 'jina-embeddings-v3', {}, { secretId: 'missing-jina' }))
            .rejects.toThrow(SecretResolutionError);
        await expect(rerank('cohere', { model: 'rerank-v3.5', secretId: 'missing-cohere' }, 'q', [{ text: 'doc', index: 0, hash: 1 }], 1, dirs))
            .rejects.toThrow(SecretResolutionError);
        await expect(rerank('jina', { model: 'jina-reranker', secretId: 'missing-jina' }, 'q', [{ text: 'doc', index: 0, hash: 1 }], 1, dirs))
            .rejects.toThrow(SecretResolutionError);
        expect(upstreamHits).toHaveLength(0);
    });

    test('vector model-list and vector HTTP routes preserve 400 SecretResolutionError / ProbeError', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.OPENAI, 'oa-a', 'OA A', { activate: true });
        manager.writeSecret(SECRET_KEYS.MAKERSUITE, 'ms-a', 'MS A', { activate: true });
        manager.writeSecret(SECRET_KEYS.COHERE, 'co-a', 'CO A', { activate: true });

        await expect(listModels({
            source: 'openai',
            request: { body: { secret_id: 'missing-oa' }, user: { profile: { handle }, directories: dirs } },
        })).rejects.toThrow(SecretResolutionError);

        await expect(listModels({
            source: 'palm',
            request: { body: { secret_id: 'missing-ms', draft_probe: true }, user: { profile: { handle }, directories: dirs } },
        })).rejects.toMatchObject({ status: 400, code: 'secret_not_found' });

        const modelsRes = await request(makeApp())
            .post('/api/vector/models')
            .send({ source: 'openai', secret_id: 'missing-oa' });
        expect(modelsRes.status).toBe(400);
        expect(modelsRes.body).toHaveProperty('error');

        const draftModelsRes = await request(makeApp())
            .post('/api/vector/models')
            .send({ source: 'palm', secret_id: 'missing-ms', draft_probe: true });
        expect(draftModelsRes.status).toBe(400);
        expect(draftModelsRes.body).toMatchObject({ error: true, code: 'secret_not_found' });

        const rerankRes = await request(makeApp())
            .post('/api/vector/rerank')
            .send({ source: 'cohere', query: 'q', documents: [{ text: 'doc', index: 0, hash: 1 }], secret_id: 'missing-cohere' });
        expect(rerankRes.status).toBe(400);
        expect(rerankRes.body).toHaveProperty('error');

        const testRes = await request(makeApp())
            .post('/api/vector/test')
            .send({ source: 'openai', secret_id: 'missing-oa' });
        expect(testRes.status).toBe(400);
        expect(testRes.body).toHaveProperty('error');

        expect(upstreamHits).toHaveLength(0);
    });

    test.each(['   ', 123])('non-palm /api/vector/models and vector routes reject invalid secret_id (%p) with 400 without falling back to active key', async (badSecretId) => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.OPENAI, 'oa-active', 'OA Active', { activate: true });
        manager.writeSecret(SECRET_KEYS.COHERE, 'co-active', 'CO Active', { activate: true });
        manager.writeSecret(SECRET_KEYS.VLLM, 'vllm-active', 'vLLM Active', { activate: true });

        const modelsRes = await request(makeApp())
            .post('/api/vector/models')
            .send({ source: 'openai', secret_id: badSecretId });
        expect(modelsRes.status).toBe(400);
        expect(modelsRes.body).toHaveProperty('error');

        const vllmModelsRes = await request(makeApp())
            .post('/api/vector/models')
            .send({ source: 'vllm', apiUrl: upstreamBaseUrl, secret_id: badSecretId });
        expect(vllmModelsRes.status).toBe(400);
        expect(vllmModelsRes.body).toHaveProperty('error');

        const testRes = await request(makeApp())
            .post('/api/vector/test')
            .send({ source: 'openai', secret_id: badSecretId });
        expect(testRes.status).toBe(400);
        expect(testRes.body).toHaveProperty('error');

        const rerankRes = await request(makeApp())
            .post('/api/vector/rerank')
            .send({ source: 'cohere', query: 'q', documents: [{ text: 'doc', index: 0, hash: 1 }], secret_id: badSecretId });
        expect(rerankRes.status).toBe(400);
        expect(rerankRes.body).toHaveProperty('error');

        const queryRes = await request(makeApp())
            .post('/api/vector/query')
            .send({ source: 'openai', collectionId: 'col-invalid', searchText: 'q', secret_id: badSecretId });
        expect(queryRes.status).toBe(400);
        expect(queryRes.body).toHaveProperty('error');

        const queryMultiRes = await request(makeApp())
            .post('/api/vector/query-multi')
            .send({ source: 'openai', collectionIds: ['col-invalid'], searchText: 'q', secret_id: badSecretId });
        expect(queryMultiRes.status).toBe(400);
        expect(queryMultiRes.body).toHaveProperty('error');

        const insertRes = await request(makeApp())
            .post('/api/vector/insert')
            .send({ source: 'openai', collectionId: 'col-invalid', items: [{ hash: 1, text: 'hello', index: 0 }], secret_id: badSecretId });
        expect(insertRes.status).toBe(400);
        expect(insertRes.body).toHaveProperty('error');

        expect(upstreamHits).toHaveLength(0);
    });

    test('vector /query, /query-multi, and /insert return 400 and record httpStatus 400 in inspection on nonexistent secret_id', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.OPENAI, 'oa-active', 'OA Active', { activate: true });
        const beforeCount = getBufferForHandle(handle).length;

        const queryRes = await request(makeApp())
            .post('/api/vector/query')
            .send({ source: 'openai', collectionId: 'col-missing-1', searchText: 'q', secret_id: 'missing-oa' });
        expect(queryRes.status).toBe(400);
        expect(queryRes.body).toHaveProperty('error');

        const queryMultiRes = await request(makeApp())
            .post('/api/vector/query-multi')
            .send({ source: 'openai', collectionIds: ['col-missing-1'], searchText: 'q', secret_id: 'missing-oa' });
        expect(queryMultiRes.status).toBe(400);
        expect(queryMultiRes.body).toHaveProperty('error');

        const insertRes = await request(makeApp())
            .post('/api/vector/insert')
            .send({ source: 'openai', collectionId: 'col-missing-1', items: [{ hash: 1, text: 'hello', index: 0 }], secret_id: 'missing-oa' });
        expect(insertRes.status).toBe(400);
        expect(insertRes.body).toHaveProperty('error');

        const newEntries = getBufferForHandle(handle).slice(beforeCount);
        expect(newEntries).toHaveLength(3);
        expect(newEntries.map(entry => entry.httpStatus)).toEqual([400, 400, 400]);
        expect(upstreamHits).toHaveLength(0);
    });

    test('vector routes ignore stale invalid secret_id when reverse_proxy is configured', async () => {
        const testRes = await request(makeApp())
            .post('/api/vector/test')
            .send({
                source: 'openai',
                reverse_proxy: `${upstreamBaseUrl}/v1`,
                proxy_password: 'proxy-token',
                secret_id: '   ',
            });
        expect(testRes.status).toBe(200);
        expect(upstreamHits).toHaveLength(1);
        expect(upstreamHits[0].headers.authorization).toBe('Bearer proxy-token');

        const modelsRes = await request(makeApp())
            .post('/api/vector/models')
            .send({
                source: 'openai',
                reverse_proxy: `${upstreamBaseUrl}/v1`,
                proxy_password: 'proxy-token',
                secret_id: 123,
            });
        expect(modelsRes.status).toBe(200);
        expect(upstreamHits).toHaveLength(2);
        expect(upstreamHits[1].headers.authorization).toBe('Bearer proxy-token');
    });

    test('getVllmBatchVector and getLlamaCppBatchVector reject blank or non-string secretId', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.VLLM, 'vllm-active', 'vLLM Active', { activate: true });
        manager.writeSecret(SECRET_KEYS.LLAMACPP, 'llama-active', 'Llama Active', { activate: true });

        for (const badId of ['   ', 123]) {
            await expect(
                getVllmBatchVector(['hi'], upstreamBaseUrl, 'embed-model', dirs, { secretId: /** @type {any} */ (badId) }),
            ).rejects.toThrow(SecretResolutionError);
            await expect(
                getLlamaCppBatchVector(['hi'], upstreamBaseUrl, dirs, { secretId: /** @type {any} */ (badId) }),
            ).rejects.toThrow(SecretResolutionError);
        }

        expect(upstreamHits).toHaveLength(0);
    });

    test('keyless reverse_proxy isolates vllm and llamacpp vector and model-list requests from active secrets and stale secret_id', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.VLLM, 'vllm-active', 'vLLM Active', { activate: true });
        const deletedVllmId = manager.writeSecret(SECRET_KEYS.VLLM, 'vllm-deleted', 'vLLM Deleted', { activate: false });
        manager.deleteSecret(SECRET_KEYS.VLLM, deletedVllmId);

        manager.writeSecret(SECRET_KEYS.LLAMACPP, 'llama-active', 'Llama Active', { activate: true });
        const deletedLlamaId = manager.writeSecret(SECRET_KEYS.LLAMACPP, 'llama-deleted', 'Llama Deleted', { activate: false });
        manager.deleteSecret(SECRET_KEYS.LLAMACPP, deletedLlamaId);

        const vllmVectors = await getVllmBatchVector(['hi'], '', 'embed-model', dirs, {
            reverseProxy: upstreamBaseUrl,
            proxyPassword: '',
            secretId: deletedVllmId,
        });
        expect(vllmVectors).toEqual([[0.1, 0.2]]);
        expect(upstreamHits.at(-1).headers.authorization).toBeUndefined();

        const llamaVectors = await getLlamaCppBatchVector(['hi'], '', dirs, {
            reverseProxy: upstreamBaseUrl,
            proxyPassword: '',
            secretId: deletedLlamaId,
        });
        expect(llamaVectors).toEqual([[0.1, 0.2]]);
        expect(upstreamHits.at(-1).headers.authorization).toBeUndefined();

        const vllmModelsRes = await request(makeApp())
            .post('/api/vector/models')
            .send({
                source: 'vllm',
                reverse_proxy: upstreamBaseUrl,
                proxy_password: '',
                secret_id: deletedVllmId,
            });
        expect(vllmModelsRes.status).toBe(200);
        expect(upstreamHits.at(-1).headers.authorization).toBeUndefined();

        const llamaModelsRes = await request(makeApp())
            .post('/api/vector/models')
            .send({
                source: 'llamacpp',
                reverse_proxy: upstreamBaseUrl,
                proxy_password: '',
                secret_id: deletedLlamaId,
            });
        expect(llamaModelsRes.status).toBe(200);
        expect(upstreamHits.at(-1).headers.authorization).toBeUndefined();

        expect(upstreamHits).toHaveLength(4);
    });
});
