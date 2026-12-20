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
import { SECRET_KEYS, SecretManager } from '../../src/secrets/manager.js';
import { TEXTGEN_TYPES } from '../../src/constants.js';
import { initStorage } from '../../src/storage/index.js';
import { reloadConfigCache } from '../../src/util.js';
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

            if (req.url?.includes('/embeddings')) {
                res.end(JSON.stringify({ data: [{ index: 0, embedding: [0.1, 0.2, 0.3] }] }));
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
            if (req.url?.includes('/api/models')) {
                res.end(JSON.stringify({ models: { image: { m1: { model: 'm1', name: 'M1' } } } }));
                return;
            }
            if (req.url?.includes('/models')) {
                res.end(JSON.stringify({ data: [{ id: 'model-1', name: 'Model 1', type: 'image', endpoints: ['/v1/images/generations'] }] }));
                return;
            }
            if (req.url?.includes('/chat/completions')) {
                res.end(JSON.stringify({
                    id: 'chatcmpl-1',
                    choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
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

        const blockedBodies = [
            { chat_completion_source: 'openai', model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }], base_url: `${upstreamBaseUrl}/v1` },
            { chat_completion_source: 'custom', model: 'm1', messages: [{ role: 'user', content: 'hi' }], custom_url: `${upstreamBaseUrl}/v1` },
            { chat_completion_source: 'openai_responses', model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }], responses_url: `${upstreamBaseUrl}/v1` },
            { chat_completion_source: 'azure_openai', model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }], azure_base_url: upstreamBaseUrl },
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
    });
});
