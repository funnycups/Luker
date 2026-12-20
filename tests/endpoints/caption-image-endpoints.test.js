// SPDX-License-Identifier: AGPL-3.0-or-later
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';

import { router as openaiRouter } from '../../src/endpoints/openai.js';
import { router as anthropicRouter } from '../../src/endpoints/anthropic.js';
import { SECRET_KEYS, SecretManager } from '../../src/endpoints/secrets.js';
import { initStorage } from '../../src/storage/index.js';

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

describe('Multimodal caption-image endpoints base_url and reverse_proxy separation', () => {
    const handle = 'caption-endpoints-test-user';
    const sampleImage = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    let tempRoot;
    let userRoot;
    let dirs;
    /** @type {http.Server} */
    let upstreamServer;
    let upstreamBaseUrl;
    /** @type {Array<{ method: string, url: string, headers: http.IncomingHttpHeaders, body: string }>} */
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
        app.use('/api/openai', openaiRouter);
        app.use('/api/anthropic', anthropicRouter);
        return app;
    }

    function clearSecrets() {
        const fp = path.join(userRoot, 'secrets.json');
        if (fs.existsSync(fp)) fs.unlinkSync(fp);
    }

    function writeSettings(doc) {
        fs.writeFileSync(path.join(userRoot, 'settings.json'), JSON.stringify(doc, null, 2), 'utf8');
    }

    beforeAll(async () => {
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-caption-endpoints-'));
        userRoot = path.join(tempRoot, handle);
        dirs = {
            root: userRoot,
            backups: path.join(userRoot, 'backups'),
        };
        fs.mkdirSync(dirs.root, { recursive: true });
        fs.mkdirSync(dirs.backups, { recursive: true });

        await initStorage({
            mode: 'fs',
            directoriesByHandle: (h) => {
                if (h === handle) return dirs;
                throw new Error(`Unknown handle ${h}`);
            },
        });

        upstreamServer = http.createServer((req, res) => {
            let rawBody = '';
            req.on('data', chunk => {
                rawBody += chunk;
            });
            req.on('end', () => {
                const url = String(req.url || '');
                upstreamHits.push({
                    method: String(req.method || 'POST'),
                    url,
                    headers: req.headers,
                    body: rawBody,
                });
                res.writeHead(200, { 'content-type': 'application/json' });
                if (url.endsWith('/messages')) {
                    res.end(JSON.stringify({ content: [{ text: 'anthropic caption' }] }));
                    return;
                }
                res.end(JSON.stringify({ choices: [{ message: { content: 'openai caption' } }] }));
            });
        });

        const port = await listen(upstreamServer);
        upstreamBaseUrl = `http://127.0.0.1:${port}`;
    });

    beforeEach(() => {
        upstreamHits = [];
        clearSecrets();
        writeSettings({
            extension_settings: {
                connectionManager: {
                    profiles: [
                        { id: 'p-gw', 'base-url': `${upstreamBaseUrl}/gw` },
                        { id: 'p-custom', 'custom-url': `${upstreamBaseUrl}/custom-gw/v1` },
                    ],
                },
            },
        });
    });

    afterAll(async () => {
        await closeServer(upstreamServer);
        fs.rmSync(tempRoot, { recursive: true, force: true });
    });

    test.each([
        { api: 'openai', secretKey: SECRET_KEYS.OPENAI, secretValue: 'sk-openai-saved' },
        { api: 'mistral', secretKey: SECRET_KEYS.MISTRALAI, secretValue: 'sk-mistral-saved' },
        { api: 'xai', secretKey: SECRET_KEYS.XAI, secretValue: 'sk-xai-saved' },
        { api: 'moonshot', secretKey: SECRET_KEYS.MOONSHOT, secretValue: 'sk-moonshot-saved' },
        { api: 'zai', secretKey: SECRET_KEYS.ZAI, secretValue: 'sk-zai-saved' },
    ])('$api base_url routes to custom /gw/v1/chat/completions with saved secret and ignores stale proxy_password', async ({ api, secretKey, secretValue }) => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(secretKey, secretValue, api);

        const res = await request(makeApp())
            .post('/api/openai/caption-image')
            .send({
                api,
                model: 'vision-model',
                prompt: 'Describe image',
                image: sampleImage,
                base_url: `${upstreamBaseUrl}/gw/v1/chat/completions`,
                proxy_password: 'stale-proxy-password',
            });

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ caption: 'openai caption' });
        expect(upstreamHits).toHaveLength(1);
        expect(upstreamHits[0].url).toBe('/gw/v1/chat/completions');
        expect(upstreamHits[0].headers.authorization).toBe(`Bearer ${secretValue}`);
    });

    test('openai keyless base_url routes to /gw/v1/chat/completions and omits Authorization header', async () => {
        const res = await request(makeApp())
            .post('/api/openai/caption-image')
            .send({
                api: 'openai',
                model: 'gpt-4o',
                prompt: 'Describe image',
                image: sampleImage,
                base_url: `${upstreamBaseUrl}/gw`,
                proxy_password: 'stale-proxy-password',
            });

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ caption: 'openai caption' });
        expect(upstreamHits).toHaveLength(1);
        expect(upstreamHits[0].url).toBe('/gw/v1/chat/completions');
        expect(upstreamHits[0].headers.authorization).toBeUndefined();
    });

    test('openai and mistral reverse_proxy with empty proxy_password never leak stored official secrets', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.OPENAI, 'sk-openai-official', 'OpenAI');
        manager.writeSecret(SECRET_KEYS.MISTRALAI, 'sk-mistral-official', 'Mistral');

        const openaiRes = await request(makeApp())
            .post('/api/openai/caption-image')
            .send({
                api: 'openai',
                model: 'gpt-4o',
                prompt: 'Describe image',
                image: sampleImage,
                reverse_proxy: `${upstreamBaseUrl}/legacy/custom`,
                proxy_password: '',
            });

        expect(openaiRes.status).toBe(200);
        expect(upstreamHits[0].url).toBe('/legacy/custom/v1/chat/completions');
        expect(upstreamHits[0].headers.authorization).not.toBe('Bearer sk-openai-official');

        const mistralRes = await request(makeApp())
            .post('/api/openai/caption-image')
            .send({
                api: 'mistral',
                model: 'pixtral-12b',
                prompt: 'Describe image',
                image: sampleImage,
                reverse_proxy: `${upstreamBaseUrl}/legacy/custom`,
                proxy_password: '',
            });

        expect(mistralRes.status).toBe(200);
        expect(upstreamHits[1].url).toBe('/legacy/custom/chat/completions');
        expect(upstreamHits[1].headers.authorization).not.toBe('Bearer sk-mistral-official');
    });

    test('openai reverse_proxy uses proxy_password when provided', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.OPENAI, 'sk-openai-official', 'OpenAI');

        const res = await request(makeApp())
            .post('/api/openai/caption-image')
            .send({
                api: 'openai',
                model: 'gpt-4o',
                prompt: 'Describe image',
                image: sampleImage,
                reverse_proxy: `${upstreamBaseUrl}/legacy`,
                proxy_password: 'rp-password',
            });

        expect(res.status).toBe(200);
        expect(upstreamHits[0].url).toBe('/legacy/v1/chat/completions');
        expect(upstreamHits[0].headers.authorization).toBe('Bearer rp-password');
    });

    test.each([false, '   '])('openai reverse_proxy ignores stale invalid secret_id (%p) even with api_type set', async (staleSecretId) => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.OPENAI, 'sk-openai-official', 'OpenAI');
        manager.writeSecret(SECRET_KEYS.OPENROUTER, 'sk-openrouter-official', 'OpenRouter');

        const res = await request(makeApp())
            .post('/api/openai/caption-image')
            .send({
                api: 'openai',
                api_type: 'openrouter',
                model: 'gpt-4o',
                prompt: 'Describe image',
                image: sampleImage,
                reverse_proxy: `${upstreamBaseUrl}/legacy`,
                proxy_password: 'rp-password',
                secret_id: staleSecretId,
            });

        expect(res.status).toBe(200);
        expect(upstreamHits).toHaveLength(1);
        expect(upstreamHits[0].url).toBe('/legacy/v1/chat/completions');
        expect(upstreamHits[0].headers.authorization).toBe('Bearer rp-password');
    });

    test('anthropic base_url routes to /gw/v1/messages with saved Claude secret and ignores stale proxy_password', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.CLAUDE, 'sk-claude-saved', 'Claude');

        const res = await request(makeApp())
            .post('/api/anthropic/caption-image')
            .send({
                model: 'claude-sonnet-4-5',
                prompt: 'Describe image',
                image: sampleImage,
                base_url: `${upstreamBaseUrl}/gw/v1/messages`,
                proxy_password: 'stale-proxy-password',
            });

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ caption: 'anthropic caption' });
        expect(upstreamHits).toHaveLength(1);
        expect(upstreamHits[0].url).toBe('/gw/v1/messages');
        expect(upstreamHits[0].headers['x-api-key']).toBe('sk-claude-saved');
    });

    test('anthropic reverse_proxy routes verbatim to /legacy/v2/messages with empty x-api-key and never leaks stored Claude key', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.CLAUDE, 'sk-claude-official', 'Claude');

        const res = await request(makeApp())
            .post('/api/anthropic/caption-image')
            .send({
                model: 'claude-sonnet-4-5',
                prompt: 'Describe image',
                image: sampleImage,
                reverse_proxy: `${upstreamBaseUrl}/legacy/v2`,
                proxy_password: '',
            });

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ caption: 'anthropic caption' });
        expect(upstreamHits).toHaveLength(1);
        expect(upstreamHits[0].url).toBe('/legacy/v2/messages');
        expect(upstreamHits[0].headers['x-api-key']).toBe('');
    });

    test('anthropic keyless base_url routes cleanly and omits x-api-key header', async () => {
        const pathRes = await request(makeApp())
            .post('/api/anthropic/caption-image')
            .send({
                model: 'claude-sonnet-4-5',
                prompt: 'Describe image',
                image: sampleImage,
                base_url: `${upstreamBaseUrl}/gw`,
                proxy_password: 'stale-proxy-password',
            });

        expect(pathRes.status).toBe(200);
        expect(pathRes.body).toEqual({ caption: 'anthropic caption' });
        expect(upstreamHits[0].url).toBe('/gw/messages');
        expect(upstreamHits[0].headers['x-api-key']).toBeUndefined();

        const hostRes = await request(makeApp())
            .post('/api/anthropic/caption-image')
            .send({
                model: 'claude-sonnet-4-5',
                prompt: 'Describe image',
                image: sampleImage,
                base_url: upstreamBaseUrl,
            });

        expect(hostRes.status).toBe(200);
        expect(upstreamHits[1].url).toBe('/v1/messages');
        expect(upstreamHits[1].headers['x-api-key']).toBeUndefined();
    });

    test.each([
        { route: '/api/openai/caption-image', body: { api: 'openai', reverse_proxy: 'not-a-url' } },
        { route: '/api/openai/caption-image', body: { api: 'mistral', reverse_proxy: 'ftp://127.0.0.1/v1' } },
        { route: '/api/openai/caption-image', body: { api: 'openai', base_url: 'not-a-url' } },
        { route: '/api/anthropic/caption-image', body: { reverse_proxy: 'not-a-url' } },
        { route: '/api/anthropic/caption-image', body: { reverse_proxy: 'ftp://127.0.0.1/v1' } },
        { route: '/api/anthropic/caption-image', body: { base_url: 'not-a-url' } },
    ])('$route rejects invalid URL ($body) with HTTP 400', async ({ route, body }) => {
        const res = await request(makeApp())
            .post(route)
            .send({
                model: 'test-model',
                prompt: 'Describe image',
                image: sampleImage,
                ...body,
            });

        expect(res.status).toBe(400);
        expect(upstreamHits).toHaveLength(0);
    });

    test('non-proxy custom API preserves server_url routing and SECRET_KEYS.CUSTOM', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.CUSTOM, 'sk-custom-saved', 'Custom');

        const res = await request(makeApp())
            .post('/api/openai/caption-image')
            .send({
                api: 'custom',
                model: 'local-vision',
                prompt: 'Describe image',
                image: sampleImage,
                server_url: `${upstreamBaseUrl}/custom-gw/v1`,
            });

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ caption: 'openai caption' });
        expect(upstreamHits).toHaveLength(1);
        expect(upstreamHits[0].url).toBe('/custom-gw/v1/chat/completions');
        expect(upstreamHits[0].headers.authorization).toBe('Bearer sk-custom-saved');
    });

    test.each(['toString', 'constructor', '__proto__'])('openai rejects prototype-named api (%s) without invalid_url or prototype crash', async (apiName) => {
        const res = await request(makeApp())
            .post('/api/openai/caption-image')
            .send({
                api: apiName,
                model: 'test-model',
                prompt: 'Describe image',
                image: sampleImage,
            });

        expect(res.status).toBe(400);
        expect(res.body?.error).not.toBe('invalid_url');
        expect(upstreamHits).toHaveLength(0);
    });

    test('unexpected TypeError in resolveRequestSecret is not misclassified as invalid_url', async () => {
        const brokenApp = express();
        brokenApp.use(express.json());
        brokenApp.use('/api/openai', openaiRouter);
        brokenApp.use('/api/anthropic', anthropicRouter);

        const openaiRes = await request(brokenApp)
            .post('/api/openai/caption-image')
            .send({
                api: 'openai',
                model: 'gpt-4o',
                prompt: 'Describe image',
                image: sampleImage,
                base_url: `${upstreamBaseUrl}/gw/v1`,
            });
        expect(openaiRes.status).toBe(500);
        expect(openaiRes.body?.error).not.toBe('invalid_url');

        const anthropicRes = await request(brokenApp)
            .post('/api/anthropic/caption-image')
            .send({
                model: 'claude-sonnet-4-5',
                prompt: 'Describe image',
                image: sampleImage,
                base_url: `${upstreamBaseUrl}/gw/v1`,
            });
        expect(anthropicRes.status).toBe(500);
        expect(anthropicRes.body?.error).not.toBe('invalid_url');
        expect(upstreamHits).toHaveLength(0);
    });

    test('blocks saved secrets to unsaved custom URLs across openai/anthropic caption-image and custom TTS with 403', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.OPENAI, 'sk-openai-secret', 'OpenAI');
        manager.writeSecret(SECRET_KEYS.CLAUDE, 'sk-claude-secret', 'Claude');
        manager.writeSecret(SECRET_KEYS.CUSTOM, 'sk-custom-secret', 'Custom');
        manager.writeSecret(SECRET_KEYS.CUSTOM_OPENAI_TTS, 'sk-tts-secret', 'Custom TTS');
        writeSettings({});

        const oaiCaption = await request(makeApp())
            .post('/api/openai/caption-image')
            .send({
                api: 'openai',
                model: 'gpt-4o',
                prompt: 'Describe',
                image: sampleImage,
                base_url: `${upstreamBaseUrl}/unsaved/v1`,
            });
        expect(oaiCaption.status).toBe(403);

        const customCaption = await request(makeApp())
            .post('/api/openai/caption-image')
            .send({
                api: 'custom',
                model: 'local',
                prompt: 'Describe',
                image: sampleImage,
                server_url: `${upstreamBaseUrl}/unsaved/v1`,
            });
        expect(customCaption.status).toBe(403);

        const anthropicCaption = await request(makeApp())
            .post('/api/anthropic/caption-image')
            .send({
                model: 'claude-sonnet-4-5',
                prompt: 'Describe',
                image: sampleImage,
                base_url: `${upstreamBaseUrl}/unsaved/v1`,
            });
        expect(anthropicCaption.status).toBe(403);

        const customTts = await request(makeApp())
            .post('/api/openai/custom/generate-voice')
            .send({
                provider_endpoint: `${upstreamBaseUrl}/unsaved/v1/audio/speech`,
                input: 'hello',
            });
        expect(customTts.status).toBe(403);

        expect(upstreamHits).toHaveLength(0);
    });
});
