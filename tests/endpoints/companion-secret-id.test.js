// SPDX-License-Identifier: AGPL-3.0-or-later
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import express from 'express';
import multer from 'multer';
import request from 'supertest';

const realFetchModule = await import('node-fetch');
const realFetch = realFetchModule.default;

/** @type {string} */
let upstreamBaseUrl = '';

const REWRITTEN_ORIGINS = [
    'https://openrouter.ai',
    'https://nano-gpt.com',
    'https://api.mistral.ai',
    'https://api.openai.com',
    'https://api.anthropic.com',
];

jest.unstable_mockModule('node-fetch', () => ({
    ...realFetchModule,
    default: async (url, options) => {
        const rawUrl = String(url);
        for (const origin of REWRITTEN_ORIGINS) {
            if (rawUrl.startsWith(origin)) {
                const parsed = new URL(rawUrl);
                return realFetch(`${upstreamBaseUrl}${parsed.pathname}${parsed.search}`, options);
            }
        }
        return realFetch(url, options);
    },
}));

const { router: openrouterRouter } = await import('../../src/endpoints/openrouter.js');
const { router: nanogptRouter } = await import('../../src/endpoints/nanogpt.js');
const { router: chatCompletionsRouter } = await import('../../src/endpoints/backends/chat-completions.js');
const { router: openaiRouter, setVideoPollIntervalMs } = await import('../../src/endpoints/openai.js');
const { router: anthropicRouter } = await import('../../src/endpoints/anthropic.js');
const { SECRET_KEYS, SecretManager } = await import('../../src/endpoints/secrets.js');
const { initStorage } = await import('../../src/storage/index.js');
const { default: multerMonkeyPatch } = await import('../../src/middleware/multerMonkeyPatch.js');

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

describe('Companion, model-listing, caption, video, and transcribe secret_id resolution', () => {
    const handle = 'companion-secret-test-user';
    const sampleImage = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    let tempRoot;
    let userRoot;
    let uploadsDir;
    let sampleAudioPath;
    let dirs;
    /** @type {http.Server} */
    let upstreamServer;
    /** @type {Array<{ method: string, url: string, headers: http.IncomingHttpHeaders }>} */
    let upstreamHits = [];
    /** @type {string[]} */
    let seenUploadedPaths = [];

    function makeApp() {
        const app = express();
        app.use(express.json());
        app.use(multer({
            storage: multer.diskStorage({
                destination: (_req, _file, cb) => {
                    fs.mkdirSync(uploadsDir, { recursive: true });
                    cb(null, uploadsDir);
                },
            }),
            limits: { fieldSize: 500 * 1024 * 1024 },
        }).single('avatar'));
        app.use(multerMonkeyPatch);
        app.use((req, _res, next) => {
            if (req.file?.path) {
                seenUploadedPaths.push(req.file.path);
            }
            next();
        });
        app.use((req, _res, next) => {
            req.user = {
                profile: { handle },
                directories: dirs,
            };
            next();
        });
        app.use('/api/openrouter', openrouterRouter);
        app.use('/api/nanogpt', nanogptRouter);
        app.use('/api/backends/chat-completions', chatCompletionsRouter);
        app.use('/api/openai', openaiRouter);
        app.use('/api/anthropic', anthropicRouter);
        return app;
    }

    function clearSecrets() {
        const fp = path.join(userRoot, 'secrets.json');
        if (fs.existsSync(fp)) fs.unlinkSync(fp);
    }

    function clearUploads() {
        if (!fs.existsSync(uploadsDir)) return;
        for (const entry of fs.readdirSync(uploadsDir)) {
            fs.rmSync(path.join(uploadsDir, entry), { recursive: true, force: true });
        }
    }

    beforeAll(async () => {
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-companion-secret-'));
        userRoot = path.join(tempRoot, handle);
        uploadsDir = path.join(tempRoot, 'uploads');
        sampleAudioPath = path.join(tempRoot, 'sample.wav');
        fs.writeFileSync(sampleAudioPath, Buffer.from('RIFFfakewav'));
        dirs = {
            root: userRoot,
            backups: path.join(userRoot, 'backups'),
        };
        fs.mkdirSync(dirs.root, { recursive: true });
        fs.mkdirSync(dirs.backups, { recursive: true });
        fs.mkdirSync(uploadsDir, { recursive: true });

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
            if (url === '/v1/videos/vid-1/content' && req.method === 'GET') {
                res.writeHead(200, { 'content-type': 'video/mp4' });
                res.end(Buffer.from('fake-mp4'));
                return;
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            if (url === '/api/v1/credits') {
                res.end(JSON.stringify({ data: { total_credits: 20, total_usage: 5 } }));
                return;
            }
            if (url === '/api/check-balance') {
                res.end(JSON.stringify({ usd_balance: 12.5, nano_balance: 3 }));
                return;
            }
            if (url === '/api/subscription/v1/usage') {
                res.end(JSON.stringify({ active: false }));
                return;
            }
            if (url === '/api/v1/chat/completions') {
                res.end(JSON.stringify({ choices: [{ message: { content: 'openrouter caption' } }] }));
                return;
            }
            if (url === '/v1/models' || url === '/custom-mistral/models' || url === '/proxy-mistral/models') {
                res.end(JSON.stringify({
                    data: [
                        { id: 'pixtral-large-custom', capabilities: { vision: true } },
                        { id: 'mistral-small-text', capabilities: { vision: false } },
                    ],
                }));
                return;
            }
            if (url === '/v1/language-models' || url === '/custom-xai/language-models' || url === '/proxy-xai/v1/language-models') {
                res.end(JSON.stringify({
                    models: [
                        { id: 'grok-2-vision-custom', input_modalities: ['text', 'image'] },
                        { id: 'grok-text-only', input_modalities: ['text'] },
                    ],
                }));
                return;
            }
            if (url === '/custom-moonshot/models' || url === '/proxy-moonshot/v1/models') {
                res.end(JSON.stringify({
                    data: [
                        { id: 'moonshot-v1-vision-custom', supports_image_in: true },
                        { id: 'moonshot-v1-8k', supports_image_in: false },
                    ],
                }));
                return;
            }
            if (url === '/v1/messages' && req.method === 'POST') {
                res.end(JSON.stringify({ content: [{ text: 'anthropic caption' }] }));
                return;
            }
            if (url === '/v1/videos' && req.method === 'POST') {
                res.end(JSON.stringify({ id: 'vid-1' }));
                return;
            }
            if (url === '/v1/videos/vid-1' && req.method === 'GET') {
                res.end(JSON.stringify({ status: 'completed', progress: 100 }));
                return;
            }
            res.end(JSON.stringify({ ok: true }));
        });

        const port = await listen(upstreamServer);
        upstreamBaseUrl = `http://127.0.0.1:${port}`;
    });

    beforeEach(() => {
        upstreamHits = [];
        seenUploadedPaths = [];
        clearSecrets();
        clearUploads();
        fs.writeFileSync(path.join(userRoot, 'settings.json'), JSON.stringify({
            extension_settings: {
                connectionManager: {
                    profiles: [
                        { id: 'p-mistral', 'base-url': `${upstreamBaseUrl}/custom-mistral` },
                        { id: 'p-xai', 'base-url': `${upstreamBaseUrl}/custom-xai` },
                        { id: 'p-moonshot', 'base-url': `${upstreamBaseUrl}/custom-moonshot` },
                    ],
                },
            },
        }), 'utf8');
    });

    afterAll(async () => {
        await closeServer(upstreamServer);
        fs.rmSync(tempRoot, { recursive: true, force: true });
    });

    test('POST /api/openrouter/credits honors non-active secret_id and rejects nonexistent and cross-slot CUSTOM ids', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.OPENROUTER, 'or-key-a', 'OR A', { activate: true });
        const idB = manager.writeSecret(SECRET_KEYS.OPENROUTER, 'or-key-b', 'OR B', { activate: false });
        const idCustom = manager.writeSecret(SECRET_KEYS.CUSTOM, 'custom-key', 'Custom', { activate: true });

        const okRes = await request(makeApp())
            .post('/api/openrouter/credits')
            .send({ secret_id: idB });

        expect(okRes.status).toBe(200);
        expect(okRes.body).toEqual({ remaining: 15, total_credits: 20, total_usage: 5 });
        expect(upstreamHits).toHaveLength(1);
        expect(upstreamHits[0].headers.authorization).toBe('Bearer or-key-b');

        const missingRes = await request(makeApp())
            .post('/api/openrouter/credits')
            .send({ secret_id: 'deleted-or-id' });
        expect(missingRes.status).toBe(400);
        expect(missingRes.body).toHaveProperty('error');

        const crossSlotRes = await request(makeApp())
            .post('/api/openrouter/credits')
            .send({ secret_id: idCustom });
        expect(crossSlotRes.status).toBe(400);
        expect(crossSlotRes.body).toHaveProperty('error');
        expect(upstreamHits).toHaveLength(1);
    });

    test('POST /api/nanogpt/credits honors non-active secret_id and rejects nonexistent and cross-slot CUSTOM ids', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.NANOGPT, 'ng-key-a', 'NG A', { activate: true });
        const idB = manager.writeSecret(SECRET_KEYS.NANOGPT, 'ng-key-b', 'NG B', { activate: false });
        const idCustom = manager.writeSecret(SECRET_KEYS.CUSTOM, 'custom-key', 'Custom', { activate: true });

        const okRes = await request(makeApp())
            .post('/api/nanogpt/credits')
            .send({ secret_id: idB });

        expect(okRes.status).toBe(200);
        expect(okRes.body).toEqual({ usd_balance: 12.5, nano_balance: 3, subscription: null });
        expect(upstreamHits).toHaveLength(2);
        expect(upstreamHits.every(hit => hit.headers['x-api-key'] === 'ng-key-b')).toBe(true);

        const missingRes = await request(makeApp())
            .post('/api/nanogpt/credits')
            .send({ secret_id: 'deleted-ng-id' });
        expect(missingRes.status).toBe(400);
        expect(missingRes.body).toHaveProperty('error');

        const crossSlotRes = await request(makeApp())
            .post('/api/nanogpt/credits')
            .send({ secret_id: idCustom });
        expect(crossSlotRes.status).toBe(400);
        expect(crossSlotRes.body).toHaveProperty('error');
        expect(upstreamHits).toHaveLength(2);
    });

    test('POST /api/backends/chat-completions/multimodal-models/mistral returns [] when unconfigured and 400 for explicit nonexistent secret_id', async () => {
        const emptyRes = await request(makeApp())
            .post('/api/backends/chat-completions/multimodal-models/mistral')
            .send({});

        expect(emptyRes.status).toBe(200);
        expect(emptyRes.body).toEqual([]);
        expect(upstreamHits).toHaveLength(0);

        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.MISTRALAI, 'mistral-key-a', 'Mistral A', { activate: true });

        const missingRes = await request(makeApp())
            .post('/api/backends/chat-completions/multimodal-models/mistral')
            .send({ secret_id: 'deleted-mistral-id' });

        expect(missingRes.status).toBe(400);
        expect(missingRes.body).toHaveProperty('error');
        expect(upstreamHits).toHaveLength(0);
    });

    test('POST /api/backends/chat-completions/multimodal-models/{mistral,xai,moonshot} supports base_url + secret_id, isolates reverse_proxy credentials, and rejects invalid URLs', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.MISTRALAI, 'official-mistral-secret', 'Mistral Official', { activate: true });
        const mistralAltId = manager.writeSecret(SECRET_KEYS.MISTRALAI, 'alt-mistral-secret', 'Mistral Alt', { activate: false });
        manager.writeSecret(SECRET_KEYS.XAI, 'official-xai-secret', 'xAI Official', { activate: true });
        const xaiAltId = manager.writeSecret(SECRET_KEYS.XAI, 'alt-xai-secret', 'xAI Alt', { activate: false });
        manager.writeSecret(SECRET_KEYS.MOONSHOT, 'official-moonshot-secret', 'Moonshot Official', { activate: true });
        const moonshotAltId = manager.writeSecret(SECRET_KEYS.MOONSHOT, 'alt-moonshot-secret', 'Moonshot Alt', { activate: false });

        // 1. base_url + explicit non-active secret_id hits custom base_url with the selected secret
        const mistralBaseRes = await request(makeApp())
            .post('/api/backends/chat-completions/multimodal-models/mistral')
            .send({
                base_url: `${upstreamBaseUrl}/custom-mistral`,
                secret_id: mistralAltId,
            });
        expect(mistralBaseRes.status).toBe(200);
        expect(mistralBaseRes.body).toEqual(['pixtral-large-custom']);
        expect(upstreamHits.at(-1)?.url).toBe('/custom-mistral/models');
        expect(upstreamHits.at(-1)?.headers.authorization).toBe('Bearer alt-mistral-secret');

        const xaiBaseRes = await request(makeApp())
            .post('/api/backends/chat-completions/multimodal-models/xai')
            .send({
                base_url: `${upstreamBaseUrl}/custom-xai`,
                secret_id: xaiAltId,
            });
        expect(xaiBaseRes.status).toBe(200);
        expect(xaiBaseRes.body).toEqual(['grok-2-vision-custom', 'grok-4-0709']);
        expect(upstreamHits.at(-1)?.url).toBe('/custom-xai/language-models');
        expect(upstreamHits.at(-1)?.headers.authorization).toBe('Bearer alt-xai-secret');

        const moonshotBaseRes = await request(makeApp())
            .post('/api/backends/chat-completions/multimodal-models/moonshot')
            .send({
                base_url: `${upstreamBaseUrl}/custom-moonshot`,
                secret_id: moonshotAltId,
            });
        expect(moonshotBaseRes.status).toBe(200);
        expect(moonshotBaseRes.body).toEqual(['moonshot-v1-vision-custom']);
        expect(upstreamHits.at(-1)?.url).toBe('/custom-moonshot/models');
        expect(upstreamHits.at(-1)?.headers.authorization).toBe('Bearer alt-moonshot-secret');

        // 2. reverse_proxy uses proxy_password exclusively and NEVER leaks saved official secrets
        const mistralProxyRes = await request(makeApp())
            .post('/api/backends/chat-completions/multimodal-models/mistral')
            .send({
                reverse_proxy: `${upstreamBaseUrl}/proxy-mistral`,
                proxy_password: 'proxy-only-token',
                secret_id: 'deleted-id-ignored-in-proxy-mode',
            });
        expect(mistralProxyRes.status).toBe(200);
        expect(mistralProxyRes.body).toEqual(['pixtral-large-custom']);
        expect(upstreamHits.at(-1)?.url).toBe('/proxy-mistral/models');
        expect(upstreamHits.at(-1)?.headers.authorization).toBe('Bearer proxy-only-token');

        // Passwordless reverse_proxy works even when no official key exists at all
        clearSecrets();
        const xaiOpenProxyRes = await request(makeApp())
            .post('/api/backends/chat-completions/multimodal-models/xai')
            .send({
                reverse_proxy: `${upstreamBaseUrl}/proxy-xai/v1`,
                proxy_password: '',
            });
        expect(xaiOpenProxyRes.status).toBe(200);
        expect(xaiOpenProxyRes.body).toEqual(['grok-2-vision-custom', 'grok-4-0709']);
        expect(upstreamHits.at(-1)?.url).toBe('/proxy-xai/v1/language-models');
        expect(upstreamHits.at(-1)?.headers.authorization).toBeUndefined();

        const moonshotProxyRes = await request(makeApp())
            .post('/api/backends/chat-completions/multimodal-models/moonshot')
            .send({
                reverse_proxy: `${upstreamBaseUrl}/proxy-moonshot/v1`,
                proxy_password: 'moon-proxy-pw',
            });
        expect(moonshotProxyRes.status).toBe(200);
        expect(moonshotProxyRes.body).toEqual(['moonshot-v1-vision-custom']);
        expect(upstreamHits.at(-1)?.url).toBe('/proxy-moonshot/v1/models');
        expect(upstreamHits.at(-1)?.headers.authorization).toBe('Bearer moon-proxy-pw');

        // 3. Invalid URLs return 400 invalid_url without hitting upstream
        const hitsBeforeInvalid = upstreamHits.length;
        for (const provider of ['mistral', 'xai', 'moonshot']) {
            const badBase = await request(makeApp())
                .post(`/api/backends/chat-completions/multimodal-models/${provider}`)
                .send({ base_url: 'not-a-valid-url' });
            expect(badBase.status).toBe(400);
            expect(badBase.body.error).toBe('invalid_url');

            const badProto = await request(makeApp())
                .post(`/api/backends/chat-completions/multimodal-models/${provider}`)
                .send({ reverse_proxy: 'ftp://evil.example/v1' });
            expect(badProto.status).toBe(400);
            expect(badProto.body.error).toBe('invalid_url');
        }
        expect(upstreamHits).toHaveLength(hitsBeforeInvalid);
    });

    test('POST /api/openai/caption-image honors non-active secret_id and rejects deleted secret_id for non-proxy openrouter', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.OPENROUTER, 'or-key-a', 'OR A', { activate: true });
        const idB = manager.writeSecret(SECRET_KEYS.OPENROUTER, 'or-key-b', 'OR B', { activate: false });

        const okRes = await request(makeApp())
            .post('/api/openai/caption-image')
            .send({
                api: 'openrouter',
                model: 'vision-model',
                prompt: 'Describe image',
                image: sampleImage,
                secret_id: idB,
            });

        expect(okRes.status).toBe(200);
        expect(okRes.body).toEqual({ caption: 'openrouter caption' });
        expect(upstreamHits).toHaveLength(1);
        expect(upstreamHits[0].headers.authorization).toBe('Bearer or-key-b');

        const missingRes = await request(makeApp())
            .post('/api/openai/caption-image')
            .send({
                api: 'openrouter',
                model: 'vision-model',
                prompt: 'Describe image',
                image: sampleImage,
                secret_id: 'deleted-or-id',
            });

        expect(missingRes.status).toBe(400);
        expect(missingRes.body).toHaveProperty('error');
        expect(upstreamHits).toHaveLength(1);
    });

    test('POST /api/openai/generate-video accepts bound SECRET_KEYS.CUSTOM secret_id and rejects deleted secret_id', async () => {
        setVideoPollIntervalMs(0);
        try {
            const manager = new SecretManager(dirs);
            const idCustom = manager.writeSecret(SECRET_KEYS.CUSTOM, 'custom-video-key', 'Custom Video', { activate: false });

            const okRes = await request(makeApp())
                .post('/api/openai/generate-video')
                .send({ prompt: 'A serene lake', secret_id: idCustom });

            expect(okRes.status).toBe(200);
            expect(okRes.body).toEqual({ format: 'mp4', data: Buffer.from('fake-mp4').toString('base64') });
            expect(upstreamHits).toHaveLength(3);
            expect(upstreamHits.every(hit => hit.headers.authorization === 'Bearer custom-video-key')).toBe(true);

            const missingRes = await request(makeApp())
                .post('/api/openai/generate-video')
                .send({ prompt: 'A serene lake', secret_id: 'deleted-video-id' });

            expect(missingRes.status).toBe(400);
            expect(missingRes.body).toHaveProperty('error');
            expect(upstreamHits).toHaveLength(3);
        } finally {
            setVideoPollIntervalMs();
        }
    });

    test('POST /api/openai/transcribe-audio rejects nonexistent secret_id with 400, zero upstream calls, and unlinks uploaded temp file', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.OPENAI, 'openai-key-a', 'OpenAI A', { activate: true });

        const res = await request(makeApp())
            .post('/api/openai/transcribe-audio')
            .field('model', 'whisper-1')
            .field('secret_id', 'deleted-openai-id')
            .attach('avatar', sampleAudioPath);

        expect(res.status).toBe(400);
        expect(res.body).toHaveProperty('error');
        expect(upstreamHits).toHaveLength(0);
        expect(seenUploadedPaths).toHaveLength(1);
        expect(fs.existsSync(seenUploadedPaths[0])).toBe(false);
        expect(fs.readdirSync(uploadsDir)).toEqual([]);
        expect(fs.existsSync(sampleAudioPath)).toBe(true);
    });

    test('POST /api/openai/chutes/transcribe-audio rejects nonexistent secret_id with 400, zero upstream calls, and unlinks uploaded temp file', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.CHUTES, 'chutes-key-a', 'Chutes A', { activate: true });

        const res = await request(makeApp())
            .post('/api/openai/chutes/transcribe-audio')
            .field('model', 'whisper')
            .field('secret_id', 'deleted-chutes-id')
            .attach('avatar', sampleAudioPath);

        expect(res.status).toBe(400);
        expect(res.body).toHaveProperty('error');
        expect(upstreamHits).toHaveLength(0);
        expect(seenUploadedPaths).toHaveLength(1);
        expect(fs.existsSync(seenUploadedPaths[0])).toBe(false);
        expect(fs.readdirSync(uploadsDir)).toEqual([]);
    });

    test('POST /api/anthropic/caption-image honors non-active secret_id and rejects deleted secret_id', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.CLAUDE, 'claude-key-a', 'Claude A', { activate: true });
        const idB = manager.writeSecret(SECRET_KEYS.CLAUDE, 'claude-key-b', 'Claude B', { activate: false });

        const okRes = await request(makeApp())
            .post('/api/anthropic/caption-image')
            .send({
                model: 'claude-sonnet-4-5',
                prompt: 'Describe image',
                image: sampleImage,
                secret_id: idB,
            });

        expect(okRes.status).toBe(200);
        expect(okRes.body).toEqual({ caption: 'anthropic caption' });
        expect(upstreamHits).toHaveLength(1);
        expect(upstreamHits[0].url).toBe('/v1/messages');
        expect(upstreamHits[0].headers['x-api-key']).toBe('claude-key-b');

        const missingRes = await request(makeApp())
            .post('/api/anthropic/caption-image')
            .send({
                model: 'claude-sonnet-4-5',
                prompt: 'Describe image',
                image: sampleImage,
                secret_id: 'deleted-claude-id',
            });

        expect(missingRes.status).toBe(400);
        expect(missingRes.body).toHaveProperty('error');
        expect(upstreamHits).toHaveLength(1);
    });
});
