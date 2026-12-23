// SPDX-License-Identifier: AGPL-3.0-or-later
import { Buffer } from 'node:buffer';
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

describe('Request credential isolation, self-supplied custom_include_headers auth, and strict_secret_id', () => {
    const handle = 'cred-isolation-user';
    const sampleImage = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    let tempRoot;
    let userRoot;
    let dirs;

    /** @type {http.Server} */
    let upstreamServer;
    let upstreamBaseUrl;
    /** @type {Array<{ method: string, url: string, headers: http.IncomingHttpHeaders, rawHeaders: string[] }>} */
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

    function clearSecrets() {
        const fp = path.join(userRoot, 'secrets.json');
        if (fs.existsSync(fp)) fs.unlinkSync(fp);
    }

    beforeAll(async () => {
        prevAllowKeysEnv = process.env.LUKER_ALLOW_KEYS_EXPOSURE;
        process.env.LUKER_ALLOW_KEYS_EXPOSURE = 'false';
        reloadConfigCache();

        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-cred-isolation-'));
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
        fs.writeFileSync(path.join(userRoot, 'settings.json'), '{}', 'utf8');

        await initStorage({
            mode: 'fs',
            directoriesByHandle: (h) => {
                if (h === handle) return dirs;
                throw new Error(`Unknown handle: ${h}`);
            },
        });

        upstreamServer = http.createServer((req, res) => {
            req.resume();
            req.on('end', () => {
                const hit = {
                    method: req.method || 'GET',
                    url: req.url || '/',
                    headers: req.headers,
                    rawHeaders: req.rawHeaders || [],
                };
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
                if (req.url?.includes(':predict')) {
                    res.end(JSON.stringify({
                        predictions: [{ bytesBase64Encoded: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' }],
                    }));
                    return;
                }
                if (req.url?.includes(':generateContent')) {
                    res.end(JSON.stringify({
                        candidates: [{ content: { parts: [{ text: 'gemini ok' }] }, finishReason: 'STOP' }],
                    }));
                    return;
                }
                if (req.url?.includes('/ai/generate-image')) {
                    res.setHeader('Content-Type', 'image/png');
                    res.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
                    return;
                }
                if (req.url?.includes('/messages')) {
                    res.end(JSON.stringify({
                        id: 'msg_1',
                        type: 'message',
                        role: 'assistant',
                        content: [{ type: 'text', text: 'claude ok' }],
                        stop_reason: 'end_turn',
                    }));
                    return;
                }
                if (req.url?.includes('/responses')) {
                    res.end(JSON.stringify({
                        id: 'resp_1',
                        status: 'completed',
                        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'responses ok' }] }],
                    }));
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
                                images: [{ image_url: { url: sampleImage } }],
                            },
                            finish_reason: 'stop',
                        }],
                    }));
                    return;
                }
                res.end(JSON.stringify({ ok: true }));
            });
        });

        const port = await listen(upstreamServer);
        upstreamBaseUrl = `http://127.0.0.1:${port}`;
    });

    beforeEach(() => {
        upstreamHits = [];
        hitWaiters = [];
        clearSecrets();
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

    test('Issue #114: custom_include_headers with credential headers suppresses saved secrets and prevents header concatenation on /status, /generate, and /caption-image', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.CUSTOM, 'sk-saved-custom-active', 'Active Custom', { activate: true });
        const boundCustomId = manager.writeSecret(SECRET_KEYS.CUSTOM, 'sk-saved-custom-bound', 'Bound Custom', { activate: false });
        manager.writeSecret(SECRET_KEYS.OPENAI_RESPONSES, 'sk-saved-resp-active', 'Active Resp', { activate: true });
        manager.writeSecret(SECRET_KEYS.CLAUDE, 'sk-saved-claude-active', 'Active Claude', { activate: true });
        manager.writeSecret(SECRET_KEYS.DEEPSEEK, 'sk-saved-deepseek-active', 'Active DeepSeek', { activate: true });

        // 1. /status with lowercase `authorization` in custom_include_headers on unsaved custom_url:
        //    must return 200 and send ONLY the plugin token (never `Bearer saved, Bearer plugin`).
        const statusLowerAuth = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'custom',
                custom_url: `${upstreamBaseUrl}/unsaved-plugin/v1`,
                custom_include_headers: 'authorization: Bearer sk-plugin-lower\n',
            });
        expect(statusLowerAuth.status).toBe(200);
        expect(statusLowerAuth.body).toEqual({ data: [expect.objectContaining({ id: 'model-1' })] });
        expect(upstreamHits).toHaveLength(1);
        expect(upstreamHits[0].headers.authorization).toBe('Bearer sk-plugin-lower');

        // 2. /status with `x-api-key` in custom_include_headers must NOT attach saved Authorization header.
        upstreamHits = [];
        const statusXApiKey = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'custom',
                custom_url: `${upstreamBaseUrl}/unsaved-xkey/v1`,
                custom_include_headers: 'x-api-key: sk-plugin-xkey\n',
            });
        expect(statusXApiKey.status).toBe(200);
        expect(upstreamHits).toHaveLength(1);
        expect(upstreamHits[0].headers['x-api-key']).toBe('sk-plugin-xkey');
        expect(upstreamHits[0].headers.authorization).toBeUndefined();

        // 3. /generate on `custom` with `api-key` or lowercase `authorization` suppresses saved secret.
        upstreamHits = [];
        const genCustomHitPromise = waitForUpstreamHit('/unsaved-gen/v1/chat/completions');
        const genCustomRes = await request(makeApp())
            .post('/api/backends/chat-completions/generate')
            .send({
                chat_completion_source: 'custom',
                model: 'plugin-model',
                messages: [{ role: 'user', content: 'hello' }],
                custom_url: `${upstreamBaseUrl}/unsaved-gen/v1`,
                custom_include_headers: 'authorization: Bearer sk-plugin-gen\n',
                stream: false,
            });
        expect(genCustomRes.status).toBe(200);
        const genCustomHit = await genCustomHitPromise;
        expect(genCustomHit.headers.authorization).toBe('Bearer sk-plugin-gen');

        upstreamHits = [];
        const genXKeyHitPromise = waitForUpstreamHit('/unsaved-gen-xkey/v1/chat/completions');
        const genXKeyRes = await request(makeApp())
            .post('/api/backends/chat-completions/generate')
            .send({
                chat_completion_source: 'custom',
                model: 'plugin-model',
                messages: [{ role: 'user', content: 'hello' }],
                custom_url: `${upstreamBaseUrl}/unsaved-gen-xkey/v1`,
                custom_include_headers: 'x-goog-api-key: AIzaPluginKey\n',
                stream: false,
            });
        expect(genXKeyRes.status).toBe(200);
        const genXKeyHit = await genXKeyHitPromise;
        expect(genXKeyHit.headers['x-goog-api-key']).toBe('AIzaPluginKey');
        expect(genXKeyHit.headers.authorization).toBeUndefined();

        // 4. Legacy custom_include_headers on openai_responses, claude, and deepseek (/status and /generate)
        upstreamHits = [];
        const respStatus = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'openai_responses',
                responses_url: `${upstreamBaseUrl}/resp-gw/v1`,
                custom_include_headers: 'x-api-key: sk-resp-plugin\n',
            });
        expect(respStatus.status).toBe(200);
        expect(upstreamHits[0].headers['x-api-key']).toBe('sk-resp-plugin');
        expect(upstreamHits[0].headers.authorization).toBeUndefined();

        upstreamHits = [];
        const respGenHitPromise = waitForUpstreamHit('/resp-gw/v1/responses');
        await request(makeApp())
            .post('/api/backends/chat-completions/generate')
            .send({
                chat_completion_source: 'openai_responses',
                model: 'gpt-4o',
                messages: [{ role: 'user', content: 'hi' }],
                responses_url: `${upstreamBaseUrl}/resp-gw/v1`,
                custom_include_headers: 'authorization: Bearer sk-resp-override\n',
                stream: false,
            });
        const respGenHit = await respGenHitPromise;
        expect(respGenHit.headers.authorization).toBe('Bearer sk-resp-override');

        upstreamHits = [];
        const claudeStatus = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'claude',
                base_url: `${upstreamBaseUrl}/claude-gw/v1`,
                custom_include_headers: 'Authorization: Bearer sk-claude-bearer\n',
            });
        expect(claudeStatus.status).toBe(200);
        expect(upstreamHits[0].headers.authorization).toBe('Bearer sk-claude-bearer');
        expect(upstreamHits[0].headers['x-api-key']).toBeUndefined();

        upstreamHits = [];
        const claudeGenHitPromise = waitForUpstreamHit('/claude-gw/v1/messages');
        await request(makeApp())
            .post('/api/backends/chat-completions/generate')
            .send({
                chat_completion_source: 'claude',
                model: 'claude-sonnet-4-5',
                messages: [{ role: 'user', content: 'hi' }],
                base_url: `${upstreamBaseUrl}/claude-gw/v1`,
                custom_include_headers: 'X-Api-Key: sk-claude-cased\n',
                stream: false,
            });
        const claudeGenHit = await claudeGenHitPromise;
        expect(claudeGenHit.headers['x-api-key']).toBe('sk-claude-cased');

        upstreamHits = [];
        const dsStatus = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'deepseek',
                base_url: `${upstreamBaseUrl}/ds-gw/v1`,
                custom_include_headers: 'authorization: Bearer sk-ds-plugin\n',
            });
        expect(dsStatus.status).toBe(200);
        expect(upstreamHits[0].headers.authorization).toBe('Bearer sk-ds-plugin');

        upstreamHits = [];
        const dsGenHitPromise = waitForUpstreamHit('/ds-gw/v1/chat/completions');
        await request(makeApp())
            .post('/api/backends/chat-completions/generate')
            .send({
                chat_completion_source: 'deepseek',
                model: 'deepseek-chat',
                messages: [{ role: 'user', content: 'hi' }],
                base_url: `${upstreamBaseUrl}/ds-gw/v1`,
                custom_include_headers: 'api-key: sk-ds-apikey\n',
                stream: false,
            });
        const dsGenHit = await dsGenHitPromise;
        expect(dsGenHit.headers['api-key']).toBe('sk-ds-apikey');
        expect(dsGenHit.headers.authorization).toBeUndefined();

        // 5. /api/openai/caption-image with custom_include_headers works both with saved key (suppressed) and with zero saved keys
        upstreamHits = [];
        const capWithSaved = await request(makeApp())
            .post('/api/openai/caption-image')
            .send({
                api: 'custom',
                model: 'vision-1',
                prompt: 'describe',
                image: sampleImage,
                server_url: `${upstreamBaseUrl}/cap-plugin/v1`,
                custom_include_headers: 'authorization: Bearer sk-cap-plugin\n',
            });
        expect(capWithSaved.status).toBe(200);
        expect(capWithSaved.body).toEqual({ caption: 'ok' });
        expect(upstreamHits[0].headers.authorization).toBe('Bearer sk-cap-plugin');

        // Non-credential custom headers keep using the active saved secret
        upstreamHits = [];
        const nonAuthCustomHeader = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'custom',
                custom_url: `${upstreamBaseUrl}/proxy-tag/v1`,
                custom_include_headers: 'X-Proxy-Tag: alpha\n',
            });
        expect(nonAuthCustomHeader.status).toBe(200);
        expect(upstreamHits[0].headers['x-proxy-tag']).toBe('alpha');
        expect(upstreamHits[0].headers.authorization).toBe('Bearer sk-saved-custom-active');

        // Explicit secret_id continues to resolve and attach the requested saved secret
        upstreamHits = [];
        const explicitSecretStatus = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'custom',
                custom_url: `${upstreamBaseUrl}/bound-profile/v1`,
                secret_id: boundCustomId,
            });
        expect(explicitSecretStatus.status).toBe(200);
        expect(upstreamHits[0].headers.authorization).toBe('Bearer sk-saved-custom-bound');

        // Zero saved secrets + custom_include_headers Authorization on /caption-image also succeeds
        clearSecrets();
        upstreamHits = [];
        const capNoSaved = await request(makeApp())
            .post('/api/openai/caption-image')
            .send({
                api: 'custom',
                model: 'vision-1',
                prompt: 'describe',
                image: sampleImage,
                server_url: `${upstreamBaseUrl}/cap-nosaved/v1`,
                custom_include_headers: 'Authorization: Bearer sk-cap-only\n',
            });
        expect(capNoSaved.status).toBe(200);
        expect(upstreamHits[0].headers.authorization).toBe('Bearer sk-cap-only');
    });

    test('strict_secret_id: true and reverse_proxy isolate keyless profiles from global saved secrets across chat, status, caption, vector, media, tokenizer, and search routes', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.OPENAI, 'sk-active-oai', 'Active OAI');
        manager.writeSecret(SECRET_KEYS.COHERE, 'sk-active-cohere', 'Active Cohere');
        manager.writeSecret(SECRET_KEYS.MAKERSUITE, 'sk-active-ms', 'Active MakerSuite');
        manager.writeSecret(SECRET_KEYS.VERTEXAI, 'sk-active-vx', 'Active Vertex');
        manager.writeSecret(SECRET_KEYS.CUSTOM, 'sk-active-custom', 'Active Custom');
        manager.writeSecret(SECRET_KEYS.OPENROUTER, 'sk-active-or', 'Active OR');
        manager.writeSecret(SECRET_KEYS.CHUTES, 'sk-active-chutes', 'Active Chutes');
        manager.writeSecret(SECRET_KEYS.WORKERS_AI, 'sk-active-cf', 'Active CF');
        manager.writeSecret(SECRET_KEYS.VLLM, 'sk-active-vllm', 'Active vLLM');
        manager.writeSecret(SECRET_KEYS.LLAMACPP, 'sk-active-llama', 'Active Llama');
        manager.writeSecret(SECRET_KEYS.KOBOLDCPP, 'sk-active-kcpp', 'Active KoboldCpp');

        // Vertex Express never leaks saved MAKERSUITE key across buckets when VERTEXAI is absent/isolated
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
        expect((await strictGoogleMsHit).headers['x-goog-api-key']).toBeUndefined();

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

        // Invalid Vertex AI region is still rejected with 400
        const badRegionRes = await request(makeApp())
            .post('/api/google/generate-image')
            .send({
                api: 'vertexai',
                vertexai_region: 'evil.example.com/',
                api_url: upstreamBaseUrl,
                model: 'imagen-3.0-generate-002',
                prompt: 'cat',
            });
        expect(badRegionRes.status).toBe(400);

        // OpenRouter legacy reverse_proxy uses proxy_password and never leaks saved OPENROUTER secret
        upstreamHits = [];
        const orProxyRes = await request(makeApp())
            .post('/api/openrouter/models/image')
            .send({
                reverse_proxy: `${upstreamBaseUrl}/v1`,
                proxy_password: 'legacy-or-proxy-pw',
            });
        expect(orProxyRes.status).toBe(200);
        expect(upstreamHits[0].headers.authorization).toBe('Bearer legacy-or-proxy-pw');

        // strict_secret_id: true omits Authorization across chat, status, caption, vector, textgen, kobold, tokenizers, search, and SD
        upstreamHits = [];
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

        for (const [route, body] of [
            ['/api/backends/chat-completions/status', { chat_completion_source: 'openai', base_url: `${upstreamBaseUrl}/v1`, strict_secret_id: true }],
            ['/api/openai/caption-image', { api: 'openai', model: 'gpt-4o', prompt: 'describe', image: sampleImage, base_url: `${upstreamBaseUrl}/v1`, strict_secret_id: true }],
            ['/api/vector/test', { source: 'openai', model: 'm1', base_url: `${upstreamBaseUrl}/v1`, strict_secret_id: true }],
            ['/api/vector/rerank', { source: 'cohere', model: 'rerank-v3.5', query: 'q', documents: [{ text: 'doc', index: 0, hash: 1 }], base_url: `${upstreamBaseUrl}/v2`, strict_secret_id: true }],
            ['/api/backends/text-completions/status', { api_type: TEXTGEN_TYPES.VLLM, api_server: upstreamBaseUrl, strict_secret_id: true }],
            ['/api/backends/text-completions/llamacpp/props', { server_url: upstreamBaseUrl, strict_secret_id: true }],
            ['/api/backends/kobold/embed', { server: upstreamBaseUrl, items: ['hello'], strict_secret_id: true }],
            ['/api/vector/test', { source: 'vllm', model: 'bge-m3', apiUrl: upstreamBaseUrl, strict_secret_id: true }],
            ['/api/vector/models', { source: 'vllm', apiUrl: upstreamBaseUrl, strict_secret_id: true }],
            ['/api/tokenizers/remote/textgenerationwebui/encode', { url: upstreamBaseUrl, api_type: TEXTGEN_TYPES.VLLM, model: 'm1', text: 'hello', strict_secret_id: true }],
            ['/api/search/koboldcpp', { url: upstreamBaseUrl, query: 'hello', strict_secret_id: true }],
            ['/api/sd/chutes/models', { api_url: `${upstreamBaseUrl}/v1`, strict_secret_id: true }],
            ['/api/sd/workersai/models', { api_url: `${upstreamBaseUrl}/v1`, strict_secret_id: true }],
            ['/api/sd/chat-image/models', { api_url: `${upstreamBaseUrl}/v1`, strict_secret_id: true }],
        ]) {
            upstreamHits = [];
            const res = await request(makeApp()).post(route).send(body);
            expect(res.status).toBe(200);
            expect(upstreamHits[0].headers.authorization).toBeUndefined();
        }

        // Unsupported api_type on remote tokenizer still returns 400
        const invalidTypeRes = await request(makeApp())
            .post('/api/tokenizers/remote/textgenerationwebui/encode')
            .send({ url: upstreamBaseUrl, api_type: 'unknown_type', text: 'hello' });
        expect(invalidTypeRes.status).toBe(400);

        // String "false" for strict_secret_id does NOT trigger strict missing-secret behavior
        const googleCfg = await getGoogleApiConfig({
            user: { directories: dirs },
            body: { api: 'makersuite', strict_secret_id: 'false' },
        }, 'gemini-2.5-flash');
        expect(googleCfg.headers['x-goog-api-key']).toBe('sk-active-ms');
        expect(resolveSdSecret({ user: { directories: dirs }, body: { strict_secret_id: 'false' } }, [SECRET_KEYS.OPENAI])).toBe('sk-active-oai');

        const reqBase = { user: { directories: dirs }, body: { strict_secret_id: 'false' } };
        const settingsBase = { baseUrl: upstreamBaseUrl, strictSecretId: 'false' };
        await getCohereBatchVector(['a'], false, dirs, 'embed', settingsBase, reqBase);
        expect(upstreamHits.at(-1).headers.authorization).toBe('Bearer sk-active-cohere');
        await getJinaBatchVector(['a'], false, dirs, 'embed', {}, settingsBase, reqBase);
        await getNomicAIBatchVector(['a'], 'nomicai', dirs, settingsBase, reqBase);
        await getOpenAIBatchVector(['a'], 'openai', dirs, 'text-embedding-3-small', settingsBase, reqBase);
        expect(upstreamHits.at(-1).headers.authorization).toBe('Bearer sk-active-oai');
        await getLlamaCppBatchVector(['a'], upstreamBaseUrl, dirs, { strictSecretId: 'false' }, reqBase);
        expect(upstreamHits.at(-1).headers.authorization).toBe('Bearer sk-active-llama');
        await getVllmBatchVector(['a'], upstreamBaseUrl, 'm1', dirs, { strictSecretId: 'false' }, reqBase);
        expect(upstreamHits.at(-1).headers.authorization).toBe('Bearer sk-active-vllm');
        await rerank('cohere', { baseUrl: upstreamBaseUrl, model: 'r1', strictSecretId: 'false' }, 'q', [{ text: 'doc', index: 0, hash: 1 }], 1, dirs, reqBase);
        expect(upstreamHits.at(-1).headers.authorization).toBe('Bearer sk-active-cohere');
    });
});
