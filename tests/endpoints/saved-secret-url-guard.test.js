// SPDX-License-Identifier: AGPL-3.0-or-later
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';

import { router as vectorsRouter } from '../../src/endpoints/vectors.js';
import { router as chatCompletionsRouter } from '../../src/endpoints/backends/chat-completions.js';
import { router as textCompletionsRouter } from '../../src/endpoints/backends/text-completions.js';
import { router as koboldRouter } from '../../src/endpoints/backends/kobold.js';
import { router as sdRouter } from '../../src/endpoints/stable-diffusion.js';
import { router as openaiRouter } from '../../src/endpoints/openai.js';
import { router as googleRouter } from '../../src/endpoints/google.js';
import { router as openrouterRouter } from '../../src/endpoints/openrouter.js';
import { router as novelaiRouter } from '../../src/endpoints/novelai.js';
import { router as tokenizersRouter } from '../../src/endpoints/tokenizers.js';
import { router as searchRouter } from '../../src/endpoints/search.js';
import { SECRET_KEYS, SecretManager } from '../../src/secrets/manager.js';
import { TEXTGEN_TYPES } from '../../src/constants.js';
import { initStorage } from '../../src/storage/index.js';
import { reloadConfigCache } from '../../src/util.js';
import { getGoogleApiConfig } from '../../src/google/api-config.js';
import { resolveSdSecret } from '../../src/luker-dispatch/providers/sd/sd-auth.js';
import { getCohereBatchVector } from '../../src/vectors/cohere-vectors.js';
import { getJinaBatchVector } from '../../src/vectors/jina-vectors.js';
import { getNomicAIBatchVector } from '../../src/vectors/nomicai-vectors.js';
import { getOpenAIBatchVector } from '../../src/vectors/openai-vectors.js';
import { getLlamaCppBatchVector } from '../../src/vectors/llamacpp-vectors.js';
import { getVllmBatchVector } from '../../src/vectors/vllm-vectors.js';
import { rerank } from '../../src/vectors/rerank.js';
import { assertSavedSecretAllowedForUrl } from '../../src/endpoints/backends/model-list-probe-utils.js';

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

describe('Express HTTP route saved-secret URL guard (allowKeysExposure=false)', () => {
    const handle = 'saved-secret-guard-user';
    let tempRoot;
    let userRoot;
    let dirs;

    /** @type {http.Server} */
    let upstreamServer;
    let upstreamBaseUrl;
    /** @type {Array<{ method: string, url: string, headers: http.IncomingHttpHeaders }>} */
    let upstreamHits = [];
    /** @type {Array<{ match: (url: string) => boolean, resolve: (hit: any) => void }>} */
    let hitWaiters = [];

    function waitForUpstreamHit(substring) {
        const existing = upstreamHits.find(h => h.url.includes(substring));
        if (existing) return Promise.resolve(existing);
        return new Promise((resolve) => {
            hitWaiters.push({ match: (url) => url.includes(substring), resolve });
        });
    }

    let prevAllowKeysEnv;

    function makeApp() {
        const app = express();
        app.use(express.json({ limit: '10mb' }));
        app.use((req, _res, next) => {
            req.user = {
                profile: { handle },
                directories: dirs,
            };
            next();
        });
        app.use('/api/vector', vectorsRouter);
        app.use('/api/backends/chat-completions', chatCompletionsRouter);
        app.use('/api/backends/text-completions', textCompletionsRouter);
        app.use('/api/backends/kobold', koboldRouter);
        app.use('/api/sd', sdRouter);
        app.use('/api/openai', openaiRouter);
        app.use('/api/google', googleRouter);
        app.use('/api/openrouter', openrouterRouter);
        app.use('/api/novelai', novelaiRouter);
        app.use('/api/tokenizers', tokenizersRouter);
        app.use('/api/search', searchRouter);
        return app;
    }

    function writeSettings(doc) {
        fs.writeFileSync(path.join(userRoot, 'settings.json'), JSON.stringify(doc, null, 2), 'utf8');
    }

    function clearSecrets() {
        const fp = path.join(userRoot, 'secrets.json');
        if (fs.existsSync(fp)) fs.unlinkSync(fp);
    }

    beforeAll(async () => {
        prevAllowKeysEnv = process.env.LUKER_ALLOW_KEYS_EXPOSURE;
        process.env.LUKER_ALLOW_KEYS_EXPOSURE = 'false';
        reloadConfigCache();

        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-saved-secret-guard-'));
        userRoot = path.join(tempRoot, handle);
        dirs = {
            root: userRoot,
            backups: path.join(userRoot, 'backups'),
            vectors: path.join(userRoot, 'vectors'),
            chats: path.join(userRoot, 'chats'),
            characters: path.join(userRoot, 'characters'),
        };
        fs.mkdirSync(dirs.vectors, { recursive: true });
        fs.mkdirSync(dirs.backups, { recursive: true });
        writeSettings({});

        await initStorage({
            mode: 'fs',
            directoriesByHandle: (h) => {
                if (h === handle) return dirs;
                throw new Error(`Unknown handle: ${h}`);
            },
        });

        upstreamServer = http.createServer((req, res) => {
            const hit = { method: req.method || 'GET', url: req.url || '/', headers: req.headers };
            upstreamHits.push(hit);
            hitWaiters = hitWaiters.filter((waiter) => {
                if (waiter.match(hit.url)) {
                    waiter.resolve(hit);
                    return false;
                }
                return true;
            });
            res.setHeader('Content-Type', 'application/json');

            if (req.url?.includes('/embedding/text')) {
                res.end(JSON.stringify({ embeddings: [[0.1, 0.2, 0.3]] }));
                return;
            }
            if (req.url?.includes('/embeddings')) {
                res.end(JSON.stringify({ data: [{ index: 0, embedding: [0.1, 0.2, 0.3] }] }));
                return;
            }
            if (req.url?.endsWith('/embed')) {
                res.end(JSON.stringify({ embeddings: { float: [[0.1, 0.2, 0.3]] } }));
                return;
            }
            if (req.url?.includes('/rerank')) {
                res.end(JSON.stringify({ results: [{ index: 0, relevance_score: 0.9 }] }));
                return;
            }
            if (req.url?.includes('/api/extra/embeddings')) {
                res.end(JSON.stringify({ model: 'kcpp', data: [{ index: 0, embedding: [0.4, 0.5] }] }));
                return;
            }
            if (req.url === '/v1/info/version' || req.url === '/v1/model') {
                res.end(JSON.stringify({ result: '1.0.0' }));
                return;
            }
            if (req.url?.includes('/extra/version')) {
                res.end(JSON.stringify({ result: '1.2.3' }));
                return;
            }
            if (req.url?.includes('/props')) {
                res.end(JSON.stringify({ default_generation_settings: {}, chat_template: '' }));
                return;
            }
            if (req.url?.includes('/slots')) {
                res.end(JSON.stringify([{ id: 0 }]));
                return;
            }
            if (req.url?.includes('/tokenize') || req.url?.includes('/tokencount')) {
                res.end(JSON.stringify({ tokens: [101, 102] }));
                return;
            }
            if (req.url?.includes('/api/extra/websearch')) {
                res.end(JSON.stringify([{ title: 'Hit', url: 'https://example.com', content: 'ok' }]));
                return;
            }
            if (req.url?.includes('/health')) {
                res.end(JSON.stringify({ workers: { ready: 1 } }));
                return;
            }
            if (req.url?.includes('/api/models')) {
                res.end(JSON.stringify({ models: { image: { m1: { model: 'm1', name: 'M1' } } } }));
                return;
            }
            if (req.url?.includes(':predict')) {
                res.end(JSON.stringify({
                    predictions: [{ bytesBase64Encoded: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' }],
                }));
                return;
            }
            if (req.url?.includes('/ai/generate-image')) {
                res.setHeader('Content-Type', 'image/png');
                res.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
                return;
            }
            if (req.url?.includes('/models')) {
                res.end(JSON.stringify({ data: [{ id: 'model-1', name: 'Model 1', type: 'image', endpoints: ['/v1/images/generations'] }] }));
                return;
            }
            if (req.url?.includes('/chat/completions')) {
                res.end(JSON.stringify({
                    id: 'chatcmpl-1',
                    choices: [{
                        message: {
                            role: 'assistant',
                            content: 'ok',
                            images: [{ image_url: { url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' } }],
                        },
                        finish_reason: 'stop',
                    }],
                }));
                return;
            }
            res.end(JSON.stringify({ ok: true }));
        });

        const port = await listen(upstreamServer);
        upstreamBaseUrl = `http://127.0.0.1:${port}`;
    });

    beforeEach(() => {
        upstreamHits = [];
        hitWaiters = [];
        clearSecrets();
        writeSettings({});
    });

    afterEach(() => {
        clearSecrets();
    });

    afterAll(async () => {
        if (prevAllowKeysEnv === undefined) {
            delete process.env.LUKER_ALLOW_KEYS_EXPOSURE;
        } else {
            process.env.LUKER_ALLOW_KEYS_EXPOSURE = prevAllowKeysEnv;
        }
        reloadConfigCache();
        await closeServer(upstreamServer);
        fs.rmSync(tempRoot, { recursive: true, force: true });
    });

    test('collectSavedProfileUrls recognizes base_urls_by_source, vectors, sd (excluding horde), textgen, kai, and tts URL fields', async () => {
        writeSettings({
            oai_settings: {
                base_urls_by_source: {
                    openai: 'https://oai-slot.example/v1',
                },
            },
            extension_settings: {
                vectors: {
                    api_url: 'https://vec-api.example/v1',
                    vllm_url: 'http://127.0.0.1:8100',
                },
                sd: {
                    chat_image_url: 'https://sd-chat.example/v1',
                    horde_url: 'https://horde-ignored.example/api',
                },
                tts: {
                    customTts: {
                        endpoint: 'https://tts-ep.example/v1',
                        apiUrl: 'https://tts-api.example/v1',
                    },
                },
            },
            textgenerationwebui_settings: {
                server_url: 'http://127.0.0.1:5005',
                server_urls: {
                    llamacpp: 'http://127.0.0.1:8088',
                },
            },
            kai_settings: {
                api_server: 'http://127.0.0.1:5001',
            },
        });

        const fakeReq = { user: { profile: { handle } } };
        for (const allowedUrl of [
            'https://oai-slot.example/v1',
            'https://vec-api.example/v1',
            'http://127.0.0.1:8100/v1',
            'https://sd-chat.example/v1',
            'https://tts-ep.example/v1',
            'https://tts-api.example/v1',
            'http://127.0.0.1:5005',
            'http://127.0.0.1:8088',
            'http://127.0.0.1:5001',
        ]) {
            await expect(assertSavedSecretAllowedForUrl(fakeReq, { targetUrl: allowedUrl })).resolves.toBeUndefined();
        }

        await expect(assertSavedSecretAllowedForUrl(fakeReq, { targetUrl: 'https://horde-ignored.example/api' }))
            .rejects.toMatchObject({ status: 403, code: 'secret_url_mismatch' });
    });

    test('vectors routes block unsaved custom URLs when a saved secret exists, allow keyless custom gateways, and allow saved URLs', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.OPENAI, 'sk-saved-oai-vec', 'OAI Vec');
        manager.writeSecret(SECRET_KEYS.COHERE, 'sk-saved-cohere-rr', 'Cohere RR');

        // 1. Unsaved custom URL + saved secret -> 403 secret_url_mismatch with 0 upstream hits
        const blockedCalls = [
            ['/api/vector/test', { source: 'openai', model: 'm1', base_url: `${upstreamBaseUrl}/v1` }],
            ['/api/vector/insert', { source: 'openai', model: 'm1', collectionId: 'col1', base_url: `${upstreamBaseUrl}/v1`, items: [{ hash: 1, text: 'hi', index: 0 }] }],
            ['/api/vector/query', { source: 'openai', model: 'm1', collectionId: 'col1', searchText: 'hi', base_url: `${upstreamBaseUrl}/v1` }],
            ['/api/vector/query-multi', { source: 'openai', model: 'm1', collectionIds: ['col1'], searchText: 'hi', base_url: `${upstreamBaseUrl}/v1` }],
            ['/api/vector/rerank', { source: 'cohere', model: 'rerank-v3.5', query: 'q', documents: [{ text: 'doc', index: 0, hash: 1 }], base_url: `${upstreamBaseUrl}/v2` }],
        ];

        for (const [route, body] of blockedCalls) {
            const res = await request(makeApp()).post(route).send(body);
            expect(res.status).toBe(403);
            expect(res.body).toMatchObject({ code: 'secret_url_mismatch' });
        }
        expect(upstreamHits).toHaveLength(0);

        // 2. reverse_proxy + proxy_password (caller-supplied credential) is allowed even when unsaved
        const proxyRes = await request(makeApp())
            .post('/api/vector/test')
            .send({ source: 'openai', model: 'm1', reverse_proxy: `${upstreamBaseUrl}/v1`, proxy_password: 'pw-direct' });
        expect(proxyRes.status).toBe(200);
        expect(upstreamHits).toHaveLength(1);
        expect(upstreamHits[0].headers.authorization).toBe('Bearer pw-direct');

        // 3. Saved URL in extension_settings.vectors succeeds and attaches saved secret
        upstreamHits = [];
        writeSettings({
            extension_settings: {
                vectors: {
                    api_url: `${upstreamBaseUrl}/v1`,
                },
            },
        });
        const allowedRes = await request(makeApp())
            .post('/api/vector/test')
            .send({ source: 'openai', model: 'm1', base_url: `${upstreamBaseUrl}/v1` });
        expect(allowedRes.status).toBe(200);
        expect(upstreamHits).toHaveLength(1);
        expect(upstreamHits[0].headers.authorization).toBe('Bearer sk-saved-oai-vec');

        // 4. Keyless custom gateway (no saved secret) is allowed even when URL is unsaved
        clearSecrets();
        writeSettings({});
        upstreamHits = [];
        const keylessRes = await request(makeApp())
            .post('/api/vector/test')
            .send({ source: 'openai', model: 'm1', base_url: `${upstreamBaseUrl}/v1` });
        expect(keylessRes.status).toBe(200);
        expect(upstreamHits).toHaveLength(1);
        expect(upstreamHits[0].headers.authorization).toBeUndefined();
    });

    test('chat-completions /generate blocks unsaved custom URLs when a saved secret exists and allows keyless custom gateways', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.OPENAI, 'sk-saved-chat-oai', 'OAI');
        manager.writeSecret(SECRET_KEYS.CUSTOM, 'sk-saved-chat-custom', 'Custom');
        manager.writeSecret(SECRET_KEYS.OPENAI_RESPONSES, 'sk-saved-chat-resp', 'Resp');
        manager.writeSecret(SECRET_KEYS.AZURE_OPENAI, 'sk-saved-chat-azure', 'Azure');
        manager.writeSecret(SECRET_KEYS.POLLINATIONS, 'sk-saved-chat-pollinations', 'Pollinations');

        const blockedBodies = [
            { chat_completion_source: 'openai', model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }], base_url: `${upstreamBaseUrl}/v1` },
            { chat_completion_source: 'custom', model: 'm1', messages: [{ role: 'user', content: 'hi' }], custom_url: `${upstreamBaseUrl}/v1` },
            { chat_completion_source: 'openai_responses', model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }], responses_url: `${upstreamBaseUrl}/v1` },
            { chat_completion_source: 'azure_openai', model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }], azure_base_url: upstreamBaseUrl },
            {
                chat_completion_source: 'pollinations',
                pollinations_endpoint: 'anonymous',
                model: 'openai',
                messages: [{ role: 'user', content: 'hi' }],
                base_url: `${upstreamBaseUrl}/v1`,
            },
        ];

        for (const body of blockedBodies) {
            const res = await request(makeApp())
                .post('/api/backends/chat-completions/generate')
                .send(body);
            expect(res.status).toBe(403);
            expect(res.body).toMatchObject({ error: { code: 'secret_url_mismatch' } });
        }
        expect(upstreamHits).toHaveLength(0);

        // Keyless custom gateway (no saved CUSTOM secret) passes the guard cleanly
        clearSecrets();
        const hitPromise = waitForUpstreamHit('/v1/chat/completions');
        const keylessRes = await request(makeApp())
            .post('/api/backends/chat-completions/generate')
            .send({
                chat_completion_source: 'custom',
                model: 'm1',
                messages: [{ role: 'user', content: 'hi' }],
                custom_url: `${upstreamBaseUrl}/v1`,
                stream: false,
            });
        expect(keylessRes.status).toBe(200);
        const hit = await hitPromise;
        expect(String(hit.headers.authorization || '')).not.toContain('sk-saved');
    });

    test('text-completions and kobold routes block unsaved URLs when a saved secret exists and allow keyless local servers', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.LLAMACPP, 'sk-saved-llamacpp', 'LlamaCpp');
        manager.writeSecret(SECRET_KEYS.KOBOLDCPP, 'sk-saved-koboldcpp', 'KoboldCpp');

        const blocked = [
            ['/api/backends/text-completions/status', { api_server: upstreamBaseUrl, api_type: TEXTGEN_TYPES.LLAMACPP }],
            ['/api/backends/text-completions/props', { api_server: upstreamBaseUrl, api_type: TEXTGEN_TYPES.LLAMACPP }],
            ['/api/backends/text-completions/generate', { api_server: upstreamBaseUrl, api_type: TEXTGEN_TYPES.LLAMACPP, prompt: 'hi' }],
            ['/api/backends/text-completions/llamacpp/props', { server_url: upstreamBaseUrl }],
            ['/api/backends/text-completions/llamacpp/slots', { server_url: upstreamBaseUrl, action: 'info' }],
            ['/api/backends/kobold/status', { api_server: upstreamBaseUrl, api_type: TEXTGEN_TYPES.KOBOLDCPP }],
            ['/api/backends/kobold/embed', { server: upstreamBaseUrl, items: ['hello'] }],
        ];

        for (const [route, body] of blocked) {
            const res = await request(makeApp()).post(route).send(body);
            expect(res.status).toBe(403);
            expect(res.body).toMatchObject({ error: { code: 'secret_url_mismatch' } });
        }
        expect(upstreamHits).toHaveLength(0);

        // Keyless local servers succeed even when URL is not persisted in settings.json
        clearSecrets();
        const keylessStatus = await request(makeApp())
            .post('/api/backends/text-completions/status')
            .send({ api_server: upstreamBaseUrl, api_type: TEXTGEN_TYPES.LLAMACPP });
        expect(keylessStatus.status).toBe(200);

        const keylessKobold = await request(makeApp())
            .post('/api/backends/kobold/embed')
            .send({ server: upstreamBaseUrl, items: ['hello'] });
        expect(keylessKobold.status).toBe(200);
        expect(upstreamHits.every(h => !h.headers.authorization)).toBe(true);
    });

    test('stable-diffusion and openai image routes block unsaved custom api_url with saved secret and allow saved or keyless URLs', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.CUSTOM, 'sk-saved-sd-custom', 'SD Custom');
        manager.writeSecret(SECRET_KEYS.ELECTRONHUB, 'sk-saved-sd-eh', 'SD EH');
        manager.writeSecret(SECRET_KEYS.NANOGPT, 'sk-saved-sd-ngpt', 'SD NGPT');
        manager.writeSecret(SECRET_KEYS.AIMLAPI, 'sk-saved-sd-aiml', 'SD AIML');
        manager.writeSecret(SECRET_KEYS.OPENAI, 'sk-saved-sd-oai', 'SD OAI');

        const blocked = [
            ['/api/sd/chat-image/models', { api_url: `${upstreamBaseUrl}/v1` }],
            ['/api/sd/chat-image/generate', { api_url: `${upstreamBaseUrl}/v1`, model: 'm1', prompt: 'cat' }],
            ['/api/sd/electronhub/models', { api_url: `${upstreamBaseUrl}/v1` }],
            ['/api/sd/nanogpt/models', { api_url: upstreamBaseUrl }],
            ['/api/sd/aimlapi/models', { api_url: `${upstreamBaseUrl}/v1` }],
            ['/api/openai/generate-image', { api_url: `${upstreamBaseUrl}/v1`, model: 'gpt-image-1', prompt: 'cat' }],
        ];

        for (const [route, body] of blocked) {
            const res = await request(makeApp()).post(route).send(body);
            expect(res.status).toBe(403);
            expect(res.body).toMatchObject({ error: { code: 'secret_url_mismatch' } });
        }
        expect(upstreamHits).toHaveLength(0);

        // Persisting the custom URL in extension_settings.sd allows /api/sd/chat-image/models
        writeSettings({
            extension_settings: {
                sd: {
                    chat_image_url: `${upstreamBaseUrl}/v1`,
                },
            },
        });
        const allowedRes = await request(makeApp())
            .post('/api/sd/chat-image/models')
            .send({ api_url: `${upstreamBaseUrl}/v1` });
        expect(allowedRes.status).toBe(200);
        expect(upstreamHits).toHaveLength(1);
        expect(upstreamHits[0].headers.authorization).toBe('Bearer sk-saved-sd-custom');

        // Keyless chat-image/models succeeds without saving URL
        clearSecrets();
        writeSettings({});
        upstreamHits = [];
        const keylessRes = await request(makeApp())
            .post('/api/sd/chat-image/models')
            .send({ api_url: `${upstreamBaseUrl}/v1` });
        expect(keylessRes.status).toBe(200);
        expect(upstreamHits).toHaveLength(1);
        expect(upstreamHits[0].headers.authorization).toBeUndefined();

        // Direct mode without secret_id ignores OPENAI_RESPONSES active secrets while explicit secret_id enforces URL guard on OPENAI_RESPONSES secrets
        clearSecrets();
        writeSettings({});
        upstreamHits = [];
        const respSecretId = manager.writeSecret(SECRET_KEYS.OPENAI_RESPONSES, 'sk-saved-oai-resp', 'OAI Responses');
        const blockedRespSecretImage = await request(makeApp())
            .post('/api/openai/generate-image')
            .send({
                api_url: `${upstreamBaseUrl}/v1`,
                model: 'gpt-image-1',
                prompt: 'cat',
                secret_id: respSecretId,
            });
        expect(blockedRespSecretImage.status).toBe(403);
        expect(blockedRespSecretImage.body).toMatchObject({ error: { code: 'secret_url_mismatch' } });
        expect(upstreamHits).toHaveLength(0);

        const directVideoWithoutOaiKey = await request(makeApp())
            .post('/api/openai/generate-video')
            .send({ prompt: 'cat' });
        expect(directVideoWithoutOaiKey.status).toBe(400);
        expect(directVideoWithoutOaiKey.body).toEqual({ error: 'No API key configured.' });
    });

    test('google, openrouter, and novelai image routes block unsaved custom URLs when a saved secret exists and allow keyless custom URLs', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.MAKERSUITE, 'sk-saved-google-img', 'Google');
        manager.writeSecret(SECRET_KEYS.OPENROUTER, 'sk-saved-openrouter-img', 'OpenRouter');
        manager.writeSecret(SECRET_KEYS.NOVEL, 'sk-saved-novel-img', 'NovelAI');

        const blocked = [
            ['/api/google/generate-image', { api: 'makersuite', api_url: upstreamBaseUrl, model: 'imagen-3.0-generate-002', prompt: 'cat' }],
            ['/api/openrouter/models/image', { api_url: `${upstreamBaseUrl}/v1` }],
            ['/api/openrouter/image/generate', { api_url: `${upstreamBaseUrl}/v1`, model: 'google/gemini-2.5-flash-image', prompt: 'cat' }],
            ['/api/novelai/status', { novel_url: upstreamBaseUrl }],
            ['/api/novelai/generate-image', { novel_url: upstreamBaseUrl, model: 'nai-diffusion-3', prompt: 'cat', width: 512, height: 512 }],
            ['/api/novelai/generate-image', { api_url: upstreamBaseUrl, model: 'nai-diffusion-3', prompt: 'cat', width: 512, height: 512 }],
        ];

        for (const [route, body] of blocked) {
            const res = await request(makeApp()).post(route).send(body);
            expect(res.status).toBe(403);
            expect(res.body).toMatchObject({ error: { code: 'secret_url_mismatch' } });
        }
        expect(upstreamHits).toHaveLength(0);

        // Keyless custom endpoints (no saved secret) are allowed through all three routers
        clearSecrets();
        writeSettings({});
        upstreamHits = [];

        const googleHit = waitForUpstreamHit(':predict');
        const googleRes = await request(makeApp())
            .post('/api/google/generate-image')
            .send({ api: 'makersuite', api_url: upstreamBaseUrl, model: 'imagen-3.0-generate-002', prompt: 'cat' });
        expect(googleRes.status).toBe(200);
        await googleHit;

        const orModelsRes = await request(makeApp())
            .post('/api/openrouter/models/image')
            .send({ api_url: `${upstreamBaseUrl}/v1` });
        expect(orModelsRes.status).toBe(200);

        const orGenHit = waitForUpstreamHit('/chat/completions');
        const orGenRes = await request(makeApp())
            .post('/api/openrouter/image/generate')
            .send({ api_url: `${upstreamBaseUrl}/v1`, model: 'google/gemini-2.5-flash-image', prompt: 'cat' });
        expect(orGenRes.status).toBe(200);
        await orGenHit;

        const novelGenHit = waitForUpstreamHit('/ai/generate-image');
        const novelGenRes = await request(makeApp())
            .post('/api/novelai/generate-image')
            .send({ novel_url: upstreamBaseUrl, model: 'nai-diffusion-3', prompt: 'cat', width: 512, height: 512 });
        expect(novelGenRes.status).toBe(200);
        await novelGenHit;

        expect(upstreamHits.length).toBeGreaterThanOrEqual(4);
        expect(upstreamHits.every(h => !h.headers.authorization && !h.headers['x-goog-api-key'])).toBe(true);
    });

    test('google media routes block blank base_url + untrusted api_url bypass, avoid Vertex cross-bucket MakerSuite leak, and isolate keyless strict_secret_id profiles', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.MAKERSUITE, 'sk-saved-ms-guard', 'MakerSuite');

        // 1. Whitespace base_url / reverse_proxy or dual base_url+api_url cannot bypass /api/google/generate-image or /generate-video
        const bypassPayloads = [
            ['/api/google/generate-image', { api: 'makersuite', base_url: '   ', api_url: upstreamBaseUrl, model: 'imagen-3.0-generate-002', prompt: 'cat' }],
            ['/api/google/generate-image', { api: 'makersuite', reverse_proxy: '   ', base_url: '   ', api_url: upstreamBaseUrl, model: 'imagen-3.0-generate-002', prompt: 'cat' }],
            ['/api/google/generate-image', { api: 'makersuite', base_url: 'https://generativelanguage.googleapis.com', api_url: upstreamBaseUrl, model: 'imagen-3.0-generate-002', prompt: 'cat' }],
            ['/api/google/generate-video', { api: 'makersuite', base_url: '   ', api_url: upstreamBaseUrl, model: 'veo-3.1-generate-preview', prompt: 'cat' }],
        ];
        for (const [route, body] of bypassPayloads) {
            const res = await request(makeApp()).post(route).send(body);
            expect(res.status).toBe(403);
            expect(res.body).toMatchObject({ error: { code: 'secret_url_mismatch' } });
        }
        expect(upstreamHits).toHaveLength(0);

        // 2. Vertex Express mode never steals saved MAKERSUITE key across buckets when VERTEXAI bucket is empty
        const vertexPredictHit = waitForUpstreamHit(':predict');
        const vertexNoLeakRes = await request(makeApp())
            .post('/api/google/generate-image')
            .send({
                api: 'vertexai',
                vertexai_auth_mode: 'express',
                api_url: upstreamBaseUrl,
                model: 'imagen-3.0-generate-002',
                prompt: 'cat',
            });
        expect(vertexNoLeakRes.status).toBe(200);
        const vHit = await vertexPredictHit;
        expect(vHit.headers['x-goog-api-key']).toBeUndefined();
        expect(vHit.headers.authorization).toBeUndefined();

        // 3. Once VERTEXAI secret is saved, Vertex Express blocks unsaved api_url with 403 unless keyless strict_secret_id profile is active
        upstreamHits = [];
        manager.writeSecret(SECRET_KEYS.VERTEXAI, 'sk-saved-vertex-guard', 'Vertex');
        manager.writeSecret(SECRET_KEYS.POLLINATIONS, 'sk-saved-poll-guard', 'Pollinations');
        manager.writeSecret(SECRET_KEYS.CUSTOM, 'sk-saved-custom-guard', 'Custom');
        manager.writeSecret(SECRET_KEYS.CUSTOM_OPENAI_SD, 'sk-saved-custom-sd-guard', 'Custom SD');

        const blockedVertex = await request(makeApp())
            .post('/api/google/generate-image')
            .send({
                api: 'vertexai',
                vertexai_auth_mode: 'express',
                base_url: '   ',
                api_url: upstreamBaseUrl,
                model: 'imagen-3.0-generate-002',
                prompt: 'cat',
            });
        expect(blockedVertex.status).toBe(403);
        expect(upstreamHits).toHaveLength(0);

        // Keyless Connection Profiles (strict_secret_id: true, no secret_id) never fall back to global Direct keys
        const strictGoogleMsHit = waitForUpstreamHit('/v1beta/models/imagen-3.0-generate-002:predict');
        const strictGoogleMsRes = await request(makeApp())
            .post('/api/google/generate-image')
            .send({
                api: 'makersuite',
                api_url: upstreamBaseUrl,
                strict_secret_id: true,
                model: 'imagen-3.0-generate-002',
                prompt: 'cat',
            });
        expect(strictGoogleMsRes.status).toBe(200);
        const msHit = await strictGoogleMsHit;
        expect(msHit.headers['x-goog-api-key']).toBeUndefined();

        const strictGoogleVxHit = waitForUpstreamHit('/v1/publishers/google/models/imagen-3.0-generate-002:predict');
        const strictGoogleVxRes = await request(makeApp())
            .post('/api/google/generate-image')
            .send({
                api: 'vertexai',
                vertexai_auth_mode: 'express',
                api_url: upstreamBaseUrl,
                strict_secret_id: true,
                model: 'imagen-3.0-generate-002',
                prompt: 'cat',
            });
        expect(strictGoogleVxRes.status).toBe(200);
        const vxHit = await strictGoogleVxHit;
        expect(vxHit.headers['x-goog-api-key']).toBeUndefined();
        expect(vxHit.headers.authorization).toBeUndefined();

        const strictChatModelsRes = await request(makeApp())
            .post('/api/sd/chat-image/models')
            .send({
                api_url: `${upstreamBaseUrl}/v1`,
                strict_secret_id: true,
            });
        expect(strictChatModelsRes.status).toBe(200);
        expect(upstreamHits.at(-1).headers.authorization).toBeUndefined();

        const strictChatGenHit = waitForUpstreamHit('/v1/chat/completions');
        const strictChatGenRes = await request(makeApp())
            .post('/api/sd/chat-image/generate')
            .send({
                api_url: `${upstreamBaseUrl}/v1`,
                strict_secret_id: true,
                model: 'm1',
                prompt: 'cat',
            });
        expect(strictChatGenRes.status).toBe(200);
        const chatGenHit = await strictChatGenHit;
        expect(chatGenHit.headers.authorization).toBeUndefined();
    });

    test('POST /api/openrouter/models/image honors legacy reverse_proxy via resolveSdApiUrl without leaking saved OPENROUTER secret', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.OPENROUTER, 'sk-saved-or-must-not-leak', 'OpenRouter');

        const res = await request(makeApp())
            .post('/api/openrouter/models/image')
            .send({
                reverse_proxy: `${upstreamBaseUrl}/v1`,
                proxy_password: 'legacy-or-proxy-pw',
            });
        expect(res.status).toBe(200);
        expect(upstreamHits).toHaveLength(1);
        expect(upstreamHits[0].url).toBe('/v1/models?output_modalities=image');
        expect(upstreamHits[0].headers.authorization).toBe('Bearer legacy-or-proxy-pw');
    });

    test('strict_secret_id: true isolates keyless custom profiles across chat-completions, status, caption-image, and vector routes without leaking active saved secrets', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.OPENAI, 'sk-active-oai-must-not-leak', 'Active OAI');
        manager.writeSecret(SECRET_KEYS.COHERE, 'sk-active-cohere-must-not-leak', 'Active Cohere');

        // Even if a profile with strict-secret-id: true is persisted in settings.json,
        // collectSavedProfileUrls must NOT whitelist its URL for unrelated saved-secret requests!
        writeSettings({
            extension_settings: {
                connectionManager: {
                    profiles: [
                        { id: 'keyless-emb', mode: 'embed', source: 'openai', 'api-url': `${upstreamBaseUrl}/v1`, 'strict-secret-id': true },
                        { id: 'keyless-cc', mode: 'cc', api: 'openai', 'base-url': `${upstreamBaseUrl}/v1` },
                    ],
                },
            },
        });

        // Non-strict request trying to send active saved secret to that URL is still blocked (403)
        const nonStrictVec = await request(makeApp())
            .post('/api/vector/test')
            .send({ source: 'openai', model: 'm1', base_url: `${upstreamBaseUrl}/v1` });
        expect(nonStrictVec.status).toBe(403);
        expect(upstreamHits).toHaveLength(0);

        // Now even when the URL IS whitelisted by another legitimately keyed profile,
        // strict_secret_id: true requests omit Authorization across all endpoints!
        writeSettings({
            oai_settings: {
                base_urls_by_source: {
                    openai: `${upstreamBaseUrl}/v1`,
                    cohere: `${upstreamBaseUrl}/v2`,
                },
            },
        });

        const strictChatHit = waitForUpstreamHit('/v1/chat/completions');
        const strictChatRes = await request(makeApp())
            .post('/api/backends/chat-completions/generate')
            .send({
                chat_completion_source: 'openai',
                model: 'gpt-4o',
                messages: [{ role: 'user', content: 'hi' }],
                base_url: `${upstreamBaseUrl}/v1`,
                strict_secret_id: true,
            });
        expect(strictChatRes.status).toBe(200);
        expect((await strictChatHit).headers.authorization).toBeUndefined();

        upstreamHits = [];
        const strictStatusRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'openai',
                base_url: `${upstreamBaseUrl}/v1`,
                strict_secret_id: true,
            });
        expect(strictStatusRes.status).toBe(200);
        expect(upstreamHits[0].headers.authorization).toBeUndefined();

        upstreamHits = [];
        const strictCaptionRes = await request(makeApp())
            .post('/api/openai/caption-image')
            .send({
                api: 'openai',
                model: 'gpt-4o',
                prompt: 'describe',
                image: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
                base_url: `${upstreamBaseUrl}/v1`,
                strict_secret_id: true,
            });
        expect(strictCaptionRes.status).toBe(200);
        expect(upstreamHits[0].headers.authorization).toBeUndefined();

        upstreamHits = [];
        const strictVecRes = await request(makeApp())
            .post('/api/vector/test')
            .send({
                source: 'openai',
                model: 'm1',
                base_url: `${upstreamBaseUrl}/v1`,
                strict_secret_id: true,
            });
        expect(strictVecRes.status).toBe(200);
        expect(upstreamHits[0].headers.authorization).toBeUndefined();

        upstreamHits = [];
        const strictRerankRes = await request(makeApp())
            .post('/api/vector/rerank')
            .send({
                source: 'cohere',
                model: 'rerank-v3.5',
                query: 'q',
                documents: [{ text: 'doc', index: 0, hash: 1 }],
                base_url: `${upstreamBaseUrl}/v2`,
                strict_secret_id: true,
            });
        expect(strictRerankRes.status).toBe(200);
        expect(upstreamHits[0].headers.authorization).toBeUndefined();

        // Additional-headers paths (text-completions, kobold, vllm/llamacpp vectors, tokenizers, search)
        // must also omit global active saved secrets when strict_secret_id: true is set!
        manager.writeSecret(SECRET_KEYS.VLLM, 'sk-active-vllm-must-not-leak', 'Active vLLM');
        manager.writeSecret(SECRET_KEYS.LLAMACPP, 'sk-active-llama-must-not-leak', 'Active LlamaCpp');
        manager.writeSecret(SECRET_KEYS.KOBOLDCPP, 'sk-active-kobold-must-not-leak', 'Active KoboldCpp');

        upstreamHits = [];
        const strictTcStatusRes = await request(makeApp())
            .post('/api/backends/text-completions/status')
            .send({
                api_type: TEXTGEN_TYPES.VLLM,
                api_server: upstreamBaseUrl,
                strict_secret_id: true,
            });
        expect(strictTcStatusRes.status).toBe(200);
        expect(upstreamHits[0].headers.authorization).toBeUndefined();

        upstreamHits = [];
        const strictLlamaPropsRes = await request(makeApp())
            .post('/api/backends/text-completions/llamacpp/props')
            .send({
                server_url: upstreamBaseUrl,
                strict_secret_id: true,
            });
        expect(strictLlamaPropsRes.status).toBe(200);
        expect(upstreamHits[0].headers.authorization).toBeUndefined();

        upstreamHits = [];
        const strictKoboldEmbedRes = await request(makeApp())
            .post('/api/backends/kobold/embed')
            .send({
                server: upstreamBaseUrl,
                items: ['hello'],
                strict_secret_id: true,
            });
        expect(strictKoboldEmbedRes.status).toBe(200);
        expect(upstreamHits[0].headers.authorization).toBeUndefined();

        upstreamHits = [];
        const strictVllmVecRes = await request(makeApp())
            .post('/api/vector/test')
            .send({
                source: 'vllm',
                model: 'bge-m3',
                apiUrl: upstreamBaseUrl,
                strict_secret_id: true,
            });
        expect(strictVllmVecRes.status).toBe(200);
        expect(upstreamHits[0].headers.authorization).toBeUndefined();

        upstreamHits = [];
        const strictLlamaVecRes = await request(makeApp())
            .post('/api/vector/test')
            .send({
                source: 'llamacpp',
                apiUrl: upstreamBaseUrl,
                strict_secret_id: true,
            });
        expect(strictLlamaVecRes.status).toBe(200);
        expect(upstreamHits[0].headers.authorization).toBeUndefined();

        upstreamHits = [];
        const strictVllmModelsRes = await request(makeApp())
            .post('/api/vector/models')
            .send({
                source: 'vllm',
                apiUrl: upstreamBaseUrl,
                strict_secret_id: true,
            });
        expect(strictVllmModelsRes.status).toBe(200);
        expect(upstreamHits[0].headers.authorization).toBeUndefined();

        upstreamHits = [];
        const strictTokRes = await request(makeApp())
            .post('/api/tokenizers/remote/textgenerationwebui/encode')
            .send({
                url: upstreamBaseUrl,
                api_type: TEXTGEN_TYPES.VLLM,
                model: 'm1',
                text: 'hello',
                strict_secret_id: true,
            });
        expect(strictTokRes.status).toBe(200);
        expect(upstreamHits[0].headers.authorization).toBeUndefined();

        upstreamHits = [];
        const strictSearchKoboldRes = await request(makeApp())
            .post('/api/search/koboldcpp')
            .send({
                url: upstreamBaseUrl,
                query: 'hello',
                strict_secret_id: true,
            });
        expect(strictSearchKoboldRes.status).toBe(200);
        expect(upstreamHits[0].headers.authorization).toBeUndefined();
    });

    test('SD chutes /models, pollinations /models, and workersai /models & /generate honor custom URLs, guard saved secrets, and never leak proxy_password to official hosts', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.CHUTES, 'sk-saved-chutes', 'Chutes');
        manager.writeSecret(SECRET_KEYS.WORKERS_AI, 'sk-saved-cf', 'CF');
        manager.writeSecret(SECRET_KEYS.POLLINATIONS, 'sk-saved-poll', 'Poll');

        // 1. Unsaved custom api_url + saved secret -> 403 secret_url_mismatch with 0 upstream hits
        for (const [route, body] of [
            ['/api/sd/chutes/models', { api_url: `${upstreamBaseUrl}/v1` }],
            ['/api/sd/pollinations/models', { api_url: `${upstreamBaseUrl}/v1` }],
            ['/api/sd/workersai/models', { api_url: `${upstreamBaseUrl}/v1` }],
            ['/api/sd/workersai/generate', { api_url: `${upstreamBaseUrl}/v1`, model: '@cf/flux', prompt: 'cat' }],
        ]) {
            const res = await request(makeApp()).post(route).send(body);
            expect(res.status).toBe(403);
            expect(res.body).toMatchObject({ error: { code: 'secret_url_mismatch' } });
        }
        expect(upstreamHits).toHaveLength(0);

        // 2. reverse_proxy + proxy_password targets the custom reverse_proxy URL (never official domain)
        const chutesProxyRes = await request(makeApp())
            .post('/api/sd/chutes/models')
            .send({ reverse_proxy: `${upstreamBaseUrl}/v1`, proxy_password: 'chutes-proxy-pw' });
        expect(chutesProxyRes.status).toBe(200);
        expect(upstreamHits.at(-1).headers.authorization).toBe('Bearer chutes-proxy-pw');

        const workersModelsProxyRes = await request(makeApp())
            .post('/api/sd/workersai/models')
            .send({ reverse_proxy: `${upstreamBaseUrl}/v1`, proxy_password: 'cf-proxy-pw' });
        expect(workersModelsProxyRes.status).toBe(200);
        expect(upstreamHits.at(-1).headers.authorization).toBe('Bearer cf-proxy-pw');

        // 3. Keyless custom profile (strict_secret_id: true) succeeds without Authorization header and without account_id
        upstreamHits = [];
        const chutesKeylessRes = await request(makeApp())
            .post('/api/sd/chutes/models')
            .send({ api_url: `${upstreamBaseUrl}/v1`, strict_secret_id: true });
        expect(chutesKeylessRes.status).toBe(200);
        expect(upstreamHits.at(-1).headers.authorization).toBeUndefined();

        const workersKeylessModelsRes = await request(makeApp())
            .post('/api/sd/workersai/models')
            .send({ api_url: `${upstreamBaseUrl}/v1`, strict_secret_id: true });
        expect(workersKeylessModelsRes.status).toBe(200);
        expect(upstreamHits.at(-1).headers.authorization).toBeUndefined();

        const workersGenHit = waitForUpstreamHit('/ai/run/@cf/flux');
        const workersKeylessGenRes = await request(makeApp())
            .post('/api/sd/workersai/generate')
            .send({
                api_url: `${upstreamBaseUrl}/ai`,
                strict_secret_id: true,
                model: '@cf/flux',
                prompt: 'cat',
            });
        expect(workersKeylessGenRes.status).toBe(200);
        expect((await workersGenHit).headers.authorization).toBeUndefined();
    });

    test('remote textgenerationwebui tokenizer, KoboldCpp websearch, and ComfyUI RunPod routes block unsaved URLs when saved secrets exist and allow saved or keyless URLs', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.VLLM, 'sk-saved-tok-vllm', 'Tok vLLM');
        manager.writeSecret(SECRET_KEYS.KOBOLDCPP, 'sk-saved-search-kcpp', 'Search KoboldCpp');
        manager.writeSecret(SECRET_KEYS.COMFY_RUNPOD, 'sk-saved-runpod', 'RunPod');

        for (const [route, body] of [
            ['/api/tokenizers/remote/textgenerationwebui/encode', { url: upstreamBaseUrl, api_type: TEXTGEN_TYPES.VLLM, model: 'm1', text: 'hello' }],
            ['/api/search/koboldcpp', { url: upstreamBaseUrl, query: 'hello' }],
            ['/api/sd/comfyrunpod/ping', { url: upstreamBaseUrl }],
            ['/api/sd/comfyrunpod/generate', { url: upstreamBaseUrl, prompt: JSON.stringify({ prompt: {} }) }],
        ]) {
            const res = await request(makeApp()).post(route).send(body);
            expect(res.status).toBe(403);
            expect(res.body).toMatchObject({ error: { code: 'secret_url_mismatch' } });
        }
        expect(upstreamHits).toHaveLength(0);

        // Unsupported api_type on remote tokenizer returns 400 cleanly
        const invalidTypeRes = await request(makeApp())
            .post('/api/tokenizers/remote/textgenerationwebui/encode')
            .send({ url: upstreamBaseUrl, api_type: 'unknown_type', text: 'hello' });
        expect(invalidTypeRes.status).toBe(400);
        expect(upstreamHits).toHaveLength(0);

        // Persisting the URLs in settings.json authorizes all three routes
        writeSettings({
            textgenerationwebui_settings: {
                server_urls: {
                    vllm: upstreamBaseUrl,
                },
            },
            kai_settings: {
                api_server: upstreamBaseUrl,
            },
            extension_settings: {
                sd: {
                    comfy_runpod_url: upstreamBaseUrl,
                },
            },
        });

        const tokAllowed = await request(makeApp())
            .post('/api/tokenizers/remote/textgenerationwebui/encode')
            .send({ url: upstreamBaseUrl, api_type: TEXTGEN_TYPES.VLLM, model: 'm1', text: 'hello' });
        expect(tokAllowed.status).toBe(200);
        expect(upstreamHits.at(-1).headers.authorization).toBe('Bearer sk-saved-tok-vllm');

        const searchAllowed = await request(makeApp())
            .post('/api/search/koboldcpp')
            .send({ url: upstreamBaseUrl, query: 'hello' });
        expect(searchAllowed.status).toBe(200);
        expect(upstreamHits.at(-1).headers.authorization).toBe('Bearer sk-saved-search-kcpp');

        const runpodPingAllowed = await request(makeApp())
            .post('/api/sd/comfyrunpod/ping')
            .send({ url: upstreamBaseUrl });
        expect(runpodPingAllowed.status).toBe(200);
        expect(upstreamHits.at(-1).headers.authorization).toBe('Bearer sk-saved-runpod');

        // Keyless remote tokenizer & KoboldCpp search succeed without saved URLs
        clearSecrets();
        writeSettings({});
        upstreamHits = [];

        const keylessTok = await request(makeApp())
            .post('/api/tokenizers/remote/textgenerationwebui/encode')
            .send({ url: upstreamBaseUrl, api_type: TEXTGEN_TYPES.VLLM, model: 'm1', text: 'hello' });
        expect(keylessTok.status).toBe(200);
        expect(upstreamHits.at(-1).headers.authorization).toBeUndefined();

        const keylessSearch = await request(makeApp())
            .post('/api/search/koboldcpp')
            .send({ url: upstreamBaseUrl, query: 'hello' });
        expect(keylessSearch.status).toBe(200);
        expect(upstreamHits.at(-1).headers.authorization).toBeUndefined();
    });

    test('strict_secret_id string "false" does not trigger strict missing-secret or bypass Google URL guard', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.MAKERSUITE, 'sk-google-saved', 'Google');
        manager.writeSecret(SECRET_KEYS.OPENAI, 'sk-openai-saved', 'OpenAI');
        manager.writeSecret(SECRET_KEYS.COHERE, 'sk-cohere-saved', 'Cohere');
        manager.writeSecret(SECRET_KEYS.JINA, 'sk-jina-saved', 'Jina');
        manager.writeSecret(SECRET_KEYS.NOMICAI, 'sk-nomic-saved', 'Nomic');
        manager.writeSecret(SECRET_KEYS.LLAMACPP, 'sk-llama-saved', 'Llama');
        manager.writeSecret(SECRET_KEYS.VLLM, 'sk-vllm-saved', 'VLLM');

        const googleGuardRes = await request(makeApp())
            .post('/api/google/generate-image')
            .send({
                api: 'makersuite',
                api_url: upstreamBaseUrl,
                model: 'imagen-3.0-generate-002',
                prompt: 'cat',
                strict_secret_id: 'false',
            });
        expect(googleGuardRes.status).toBe(403);
        expect(googleGuardRes.body).toMatchObject({ error: { code: 'secret_url_mismatch' } });
        expect(upstreamHits).toHaveLength(0);

        const googleCfg = await getGoogleApiConfig({
            user: { directories: dirs },
            body: { api: 'makersuite', strict_secret_id: 'false' },
        }, 'gemini-2.5-flash');
        expect(googleCfg.headers['x-goog-api-key']).toBe('sk-google-saved');

        const sdKey = resolveSdSecret({
            user: { directories: dirs },
            body: { strict_secret_id: 'false' },
        }, [SECRET_KEYS.OPENAI]);
        expect(sdKey).toBe('sk-openai-saved');

        const reqBase = { user: { directories: dirs }, body: { strict_secret_id: 'false' } };
        const settingsBase = { baseUrl: upstreamBaseUrl, strictSecretId: 'false' };

        await getCohereBatchVector(['a'], false, dirs, 'embed', settingsBase, reqBase);
        expect(upstreamHits.at(-1).headers.authorization).toBe('Bearer sk-cohere-saved');

        await getJinaBatchVector(['a'], false, dirs, 'embed', {}, settingsBase, reqBase);
        expect(upstreamHits.at(-1).headers.authorization).toBe('Bearer sk-jina-saved');

        await getNomicAIBatchVector(['a'], 'nomicai', dirs, settingsBase, reqBase);
        expect(upstreamHits.at(-1).headers.authorization).toBe('Bearer sk-nomic-saved');

        await getOpenAIBatchVector(['a'], 'openai', dirs, 'text-embedding-3-small', settingsBase, reqBase);
        expect(upstreamHits.at(-1).headers.authorization).toBe('Bearer sk-openai-saved');

        await getLlamaCppBatchVector(['a'], upstreamBaseUrl, dirs, { strictSecretId: 'false' }, reqBase);
        expect(upstreamHits.at(-1).headers.authorization).toBe('Bearer sk-llama-saved');

        await getVllmBatchVector(['a'], upstreamBaseUrl, 'm1', dirs, { strictSecretId: 'false' }, reqBase);
        expect(upstreamHits.at(-1).headers.authorization).toBe('Bearer sk-vllm-saved');

        await rerank('cohere', { baseUrl: upstreamBaseUrl, model: 'r1', strictSecretId: 'false' }, 'q', [{ text: 'doc', index: 0, hash: 1 }], 1, dirs, reqBase);
        expect(upstreamHits.at(-1).headers.authorization).toBe('Bearer sk-cohere-saved');
    });
});
