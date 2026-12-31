// SPDX-License-Identifier: AGPL-3.0-or-later
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';

const realFetchModule = await import('../../src/net/fetch.js');
const realNodeFetch = realFetchModule.default;
const realGlobalFetch = globalThis.fetch;

/** @type {string} */
let upstreamBaseUrl = '';
/** @type {Array<{ url: string, agent: unknown }>} */
let observedFetchCalls = [];

const REWRITTEN_ORIGINS = [
    'https://aihorde.net',
    'https://eastus.tts.speech.microsoft.com',
    'https://openspeech.bytedance.com',
    'https://api-free.deepl.com',
    'https://api.deepl.com',
    'https://lingva.ml',
    'https://api.minimax.io',
    'https://api.elevenlabs.io',
    'https://gen.pollinations.ai',
    'https://bing.com',
];

function rewriteOrBlockFetch(fetchImpl, url, options) {
    const rawUrl = String(url);
    observedFetchCalls.push({ url: rawUrl, agent: options?.agent });
    for (const origin of REWRITTEN_ORIGINS) {
        if (rawUrl.startsWith(origin)) {
            const parsed = new URL(rawUrl);
            return fetchImpl(`${upstreamBaseUrl}${parsed.pathname}${parsed.search}`, options);
        }
    }
    if (rawUrl.startsWith('http://127.0.0.1:')) {
        return fetchImpl(url, options);
    }
    throw new Error(`Blocked unmocked outbound fetch in test: ${rawUrl}`);
}

jest.unstable_mockModule('../../src/net/fetch.js', () => ({
    ...realFetchModule,
    default: (url, options) => rewriteOrBlockFetch(realNodeFetch, url, options),
}));

const { router: minimaxRouter } = await import('../../src/endpoints/minimax.js');
const { router: speechRouter } = await import('../../src/endpoints/speech.js');
const { router: azureRouter } = await import('../../src/endpoints/azure.js');
const { router: hordeRouter } = await import('../../src/endpoints/horde.js');
const { router: translateRouter } = await import('../../src/endpoints/translate.js');
const { router: volcengineRouter } = await import('../../src/endpoints/volcengine.js');
const { router: tokenizersRouter } = await import('../../src/endpoints/tokenizers.js');
const { router: koboldRouter } = await import('../../src/endpoints/backends/kobold.js');
const { SECRET_KEYS, SecretManager } = await import('../../src/secrets/manager.js');
const { TEXTGEN_TYPES } = await import('../../src/constants.js');
const { initStorage } = await import('../../src/storage/index.js');
await import('../../src/private-request-filter.js');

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

describe('Standalone endpoints strict secret_id resolution', () => {
    const handle = 'standalone-secret-test-user';
    let tempRoot;
    let userRoot;
    let uploadsDir;
    let dirs;
    /** @type {http.Server} */
    let upstreamServer;
    /** @type {Array<{ method: string, url: string, headers: http.IncomingHttpHeaders, body: string }>} */
    let upstreamHits = [];
    /** @type {string[]} */
    let seenUploadedPaths = [];

    function makeApp() {
        const app = express();
        app.set('uploadsPath', uploadsDir);
        app.use(express.json());
        app.use((req, res, next) => {
            res.once('finish', () => {
                if (req.file?.path) {
                    seenUploadedPaths.push(req.file.path);
                }
            });
            next();
        });
        app.use((req, _res, next) => {
            req.user = {
                profile: { handle },
                directories: dirs,
            };
            next();
        });
        app.use('/api/minimax', minimaxRouter);
        app.use('/api/speech', speechRouter);
        app.use('/api/azure', azureRouter);
        app.use('/api/horde', hordeRouter);
        app.use('/api/translate', translateRouter);
        app.use('/api/volcengine', volcengineRouter);
        app.use('/api/tokenizers', tokenizersRouter);
        app.use('/api/backends/kobold', koboldRouter);
        return app;
    }

    function clearSecrets() {
        const fp = path.join(userRoot, 'secrets.json');
        if (fs.existsSync(fp)) fs.unlinkSync(fp);
    }

    function writeTwoSecrets(key, valueA, valueB) {
        const manager = new SecretManager(dirs);
        manager.writeSecret(key, valueA, 'key-a', { activate: true });
        const idB = manager.writeSecret(key, valueB, 'key-b', { activate: false });
        return { manager, idB };
    }

    beforeAll(async () => {
        globalThis.fetch = (url, options) => rewriteOrBlockFetch(realGlobalFetch, url, options);

        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-standalone-secret-'));
        userRoot = path.join(tempRoot, handle);
        uploadsDir = path.join(tempRoot, 'uploads');
        dirs = {
            root: userRoot,
            backups: path.join(userRoot, 'backups'),
        };
        fs.mkdirSync(userRoot, { recursive: true });
        await initStorage({
            mode: 'fs',
            directoriesByHandle: (h) => {
                if (h === handle) return dirs;
                throw new Error(`Unknown handle ${h}`);
            },
        });

        upstreamServer = http.createServer(async (req, res) => {
            const chunks = [];
            for await (const chunk of req) {
                chunks.push(chunk);
            }
            const body = Buffer.concat(chunks).toString('utf8');
            const url = req.url || '/';
            upstreamHits.push({
                method: req.method || 'GET',
                url,
                headers: req.headers,
                body,
            });

            if (url.startsWith('/api/v2/find_user')) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ id: 1, username: 'horde-user' }));
                return;
            }

            if (url.startsWith('/api/v2/sharedkeys/')) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ id: 'shared-1' }));
                return;
            }

            if (url.startsWith('/api/v2/generate/text/async')) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ id: 'text-job-1' }));
                return;
            }

            if (url.startsWith('/cognitiveservices/voices/list')) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify([{ ShortName: 'en-US-AriaNeural' }]));
                return;
            }

            if (url.startsWith('/api/v3/tts/unidirectional')) {
                res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
                res.end(`${JSON.stringify({ code: 0, data: Buffer.from('audio-bytes').toString('base64') })}\n`);
                return;
            }

            if (url.startsWith('/active-libre/translate') || url.startsWith('/alt-libre/translate')) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ translatedText: 'hola' }));
                return;
            }

            if (url.startsWith('/v2/translate')) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ translations: [{ text: 'hallo' }] }));
                return;
            }

            if (url.startsWith('/custom-lingva/auto/')) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ translation: 'bonjour' }));
                return;
            }

            if (url.startsWith('/custom-onering')) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ result: 'ciao' }));
                return;
            }

            if (url.startsWith('/custom-deeplx')) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ data: 'ola' }));
                return;
            }

            if (url === '/translator') {
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                res.end(`<html><div id="rich_tta" data-iid="translator.5024"></div><script>var _G={IG:"BING_TEST_IG"}; var params_AbusePreventionHelper = [${Date.now()},"bing-test-token",3600000];</script></html>`);
                return;
            }

            if (url.startsWith('/ttranslatev3')) {
                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify([{ translations: [{ text: '你好世界', to: 'zh-Hans' }] }]));
                return;
            }

            if (url.startsWith('/v1/t2a_v2')) {
                const parsedBody = body ? JSON.parse(body) : {};
                res.writeHead(200, { 'Content-Type': 'application/json' });
                if (parsedBody.text === 'return-audio-url') {
                    res.end(JSON.stringify({ base_resp: { status_code: 0 }, data: { url: `${upstreamBaseUrl}/minimax-audio.mp3` } }));
                } else {
                    res.end(JSON.stringify({ base_resp: { status_code: 0 }, data: { audio: 'aabbcc' } }));
                }
                return;
            }

            if (url.startsWith('/minimax-audio.mp3')) {
                res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
                res.end(Buffer.from('ID3-minimax-audio'));
                return;
            }

            if (url.startsWith('/v1/voices')) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ voices: [{ voice_id: 'v1' }] }));
                return;
            }

            if (url.startsWith('/v1/speech-to-text')) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ text: 'transcribed-eleven' }));
                return;
            }

            if (url.startsWith('/api/extra/transcribe')) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ text: 'transcribed-kobold' }));
                return;
            }

            if (url.startsWith('/api/extra/embeddings')) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ model: 'kobold-embed', data: [{ index: 0, embedding: [0.25, 0.75] }] }));
                return;
            }

            if (url.startsWith('/v1/chat/completions')) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    choices: [{ message: { audio: { data: Buffer.from('mp3').toString('base64') } } }],
                }));
                return;
            }

            if (url.startsWith('/text/models')) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify([{ name: 'openai-audio', voices: ['alloy'] }]));
                return;
            }

            if (url.startsWith('/api/extra/tokencount')) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ value: 2, ids: [1, 2] }));
                return;
            }

            if (url.startsWith('/v1/info/version') || url.startsWith('/v1/model')) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ result: '1.0.0' }));
                return;
            }

            if (url.startsWith('/extra/version')) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ result: '1.2.3' }));
                return;
            }

            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: `unexpected path: ${url}` }));
        });

        const port = await listen(upstreamServer);
        upstreamBaseUrl = `http://127.0.0.1:${port}`;
    });

    afterAll(async () => {
        globalThis.fetch = realGlobalFetch;
        await closeServer(upstreamServer);
        fs.rmSync(tempRoot, { recursive: true, force: true });
    });

    beforeEach(() => {
        upstreamHits = [];
        observedFetchCalls = [];
        seenUploadedPaths = [];
        clearSecrets();
        fs.writeFileSync(path.join(userRoot, 'settings.json'), JSON.stringify({}, null, 2), 'utf8');
    });

    describe('Horde routes', () => {
        test('POST /api/horde/user-info returns anonymous when unconfigured and secret_id is omitted', async () => {
            const res = await request(makeApp())
                .post('/api/horde/user-info')
                .send({});

            expect(res.status).toBe(200);
            expect(res.body).toEqual({ anonymous: true });
            expect(upstreamHits).toHaveLength(0);
        });

        test('POST /api/horde/user-info rejects nonexistent secret_id with 400 and no upstream call', async () => {
            writeTwoSecrets(SECRET_KEYS.HORDE, 'horde-active', 'horde-alt');

            const res = await request(makeApp())
                .post('/api/horde/user-info')
                .send({ secret_id: 'missing-horde-id' });

            expect(res.status).toBe(400);
            expect(res.body.error).toMatch(/missing-horde-id/);
            expect(upstreamHits).toHaveLength(0);
        });

        test('POST /api/horde/user-info resolves non-active secret_id without mutating active key', async () => {
            const { manager, idB } = writeTwoSecrets(SECRET_KEYS.HORDE, 'horde-active', 'horde-alt');

            const res = await request(makeApp())
                .post('/api/horde/user-info')
                .send({ secret_id: idB });

            expect(res.status).toBe(200);
            expect(res.body.anonymous).toBe(false);
            expect(upstreamHits.some(hit => hit.url.startsWith('/api/v2/find_user') && hit.headers.apikey === 'horde-alt')).toBe(true);
            expect(manager.readSecret(SECRET_KEYS.HORDE)).toBe('horde-active');
        });

        test('POST /api/horde/generate-text uses anonymous key when omitted and rejects nonexistent secret_id with 400', async () => {
            const anonRes = await request(makeApp())
                .post('/api/horde/generate-text')
                .send({ prompt: 'hello' });

            expect(anonRes.status).toBe(200);
            expect(upstreamHits).toHaveLength(1);
            expect(upstreamHits[0].headers.apikey).toBe('0000000000');

            upstreamHits = [];
            writeTwoSecrets(SECRET_KEYS.HORDE, 'horde-active', 'horde-alt');
            const missingRes = await request(makeApp())
                .post('/api/horde/generate-text')
                .send({ prompt: 'hello', secret_id: 'missing-text-id' });

            expect(missingRes.status).toBe(400);
            expect(missingRes.body.error).toMatch(/missing-text-id/);
            expect(upstreamHits).toHaveLength(0);
        });

        test('POST /api/horde/caption-image and /generate-image reject nonexistent secret_id with 400', async () => {
            const captionRes = await request(makeApp())
                .post('/api/horde/caption-image')
                .send({ image: 'abc', secret_id: 'missing-caption-id' });

            expect(captionRes.status).toBe(400);
            expect(captionRes.body.error).toMatch(/missing-caption-id/);

            const imageRes = await request(makeApp())
                .post('/api/horde/generate-image')
                .send({ prompt: 'cat', secret_id: 'missing-image-id' });

            expect(imageRes.status).toBe(400);
            expect(imageRes.body.error).toMatch(/missing-image-id/);
            expect(upstreamHits).toHaveLength(0);
        });
    });

    describe('Azure TTS routes', () => {
        test('POST /api/azure/list returns 403 when unconfigured and secret_id is omitted', async () => {
            const res = await request(makeApp())
                .post('/api/azure/list')
                .send({ region: 'eastus' });

            expect(res.status).toBe(403);
            expect(upstreamHits).toHaveLength(0);
        });

        test('POST /api/azure/list rejects nonexistent secret_id with 400 and resolves non-active secret_id', async () => {
            const { manager, idB } = writeTwoSecrets(SECRET_KEYS.AZURE_TTS, 'azure-active', 'azure-alt');

            const missingRes = await request(makeApp())
                .post('/api/azure/list')
                .send({ region: 'eastus', secret_id: 'missing-azure-id' });

            expect(missingRes.status).toBe(400);
            expect(missingRes.body.error).toMatch(/missing-azure-id/);
            expect(upstreamHits).toHaveLength(0);

            const okRes = await request(makeApp())
                .post('/api/azure/list')
                .send({ region: 'eastus', secret_id: idB });

            expect(okRes.status).toBe(200);
            expect(upstreamHits).toHaveLength(1);
            expect(upstreamHits[0].headers['ocp-apim-subscription-key']).toBe('azure-alt');
            expect(manager.readSecret(SECRET_KEYS.AZURE_TTS)).toBe('azure-active');
        });
    });

    describe('Volcengine route', () => {
        test('POST /api/volcengine/generate-voice returns 403 when unconfigured and secret_id is omitted', async () => {
            const res = await request(makeApp())
                .post('/api/volcengine/generate-voice')
                .send({ resource_id: 'res-1', text: 'hi', voice_speaker: 'spk-1' });

            expect(res.status).toBe(403);
            expect(upstreamHits).toHaveLength(0);
        });

        test('POST /api/volcengine/generate-voice rejects nonexistent secret_id with 400', async () => {
            writeTwoSecrets(SECRET_KEYS.VOLCENGINE_APP_ID, 'app-active', 'app-alt');
            writeTwoSecrets(SECRET_KEYS.VOLCENGINE_ACCESS_KEY, 'acc-active', 'acc-alt');

            const res = await request(makeApp())
                .post('/api/volcengine/generate-voice')
                .send({
                    resource_id: 'res-1',
                    text: 'hi',
                    voice_speaker: 'spk-1',
                    secret_id: 'missing-volc-id',
                });

            expect(res.status).toBe(400);
            expect(res.body.error).toMatch(/missing-volc-id/);
            expect(upstreamHits).toHaveLength(0);
        });

        test('POST /api/volcengine/generate-voice keeps active VOLCENGINE_APP_ID and resolves VOLCENGINE_ACCESS_KEY by secret_id', async () => {
            const { manager } = writeTwoSecrets(SECRET_KEYS.VOLCENGINE_APP_ID, 'app-active', 'app-alt');
            const { idB: accessKeyIdB } = writeTwoSecrets(SECRET_KEYS.VOLCENGINE_ACCESS_KEY, 'acc-active', 'acc-alt');

            const res = await request(makeApp())
                .post('/api/volcengine/generate-voice')
                .send({
                    resource_id: 'res-1',
                    text: 'hi',
                    voice_speaker: 'spk-1',
                    secret_id: accessKeyIdB,
                });

            expect(res.status).toBe(200);
            expect(upstreamHits).toHaveLength(1);
            expect(upstreamHits[0].headers['x-api-app-id']).toBe('app-active');
            expect(upstreamHits[0].headers['x-api-access-key']).toBe('acc-alt');
            expect(manager.readSecret(SECRET_KEYS.VOLCENGINE_ACCESS_KEY)).toBe('acc-active');
        });

        test('POST /api/volcengine/generate-voice resolves VOLCENGINE_APP_ID by app_secret_id, rejects invalid app_secret_id, and rejects non-Volcengine provider_endpoint', async () => {
            const { idB: appIdB } = writeTwoSecrets(SECRET_KEYS.VOLCENGINE_APP_ID, 'app-active', 'app-alt');
            const { idB: accessKeyIdB } = writeTwoSecrets(SECRET_KEYS.VOLCENGINE_ACCESS_KEY, 'acc-active', 'acc-alt');

            const badAppIdRes = await request(makeApp())
                .post('/api/volcengine/generate-voice')
                .send({
                    resource_id: 'res-1',
                    text: 'hi',
                    voice_speaker: 'spk-1',
                    app_secret_id: 'missing-app-id',
                    secret_id: accessKeyIdB,
                });
            expect(badAppIdRes.status).toBe(400);
            expect(upstreamHits).toHaveLength(0);

            const okRes = await request(makeApp())
                .post('/api/volcengine/generate-voice')
                .send({
                    resource_id: 'res-1',
                    text: 'hi',
                    voice_speaker: 'spk-1',
                    app_secret_id: appIdB,
                    secret_id: accessKeyIdB,
                });
            expect(okRes.status).toBe(200);
            expect(upstreamHits).toHaveLength(1);
            expect(upstreamHits[0].headers['x-api-app-id']).toBe('app-alt');
            expect(upstreamHits[0].headers['x-api-access-key']).toBe('acc-alt');

            upstreamHits = [];
            const nonVolcRes = await request(makeApp())
                .post('/api/volcengine/generate-voice')
                .send({
                    provider_endpoint: `${upstreamBaseUrl}/unsaved-volc`,
                    resource_id: 'res-1',
                    text: 'hi',
                    voice_speaker: 'spk-1',
                });
            expect(nonVolcRes.status).toBe(400);
            expect(upstreamHits).toHaveLength(0);
        });
    });

    describe('Translate routes', () => {
        test('POST /api/translate/libre resolves LIBRE by secret_id while keeping LIBRE_URL on active', async () => {
            const { manager, idB: libreKeyIdB } = writeTwoSecrets(SECRET_KEYS.LIBRE, 'libre-active', 'libre-alt');
            writeTwoSecrets(SECRET_KEYS.LIBRE_URL, `${upstreamBaseUrl}/active-libre/translate`, `${upstreamBaseUrl}/alt-libre/translate`);

            const okRes = await request(makeApp())
                .post('/api/translate/libre')
                .send({ text: 'hello', lang: 'es', secret_id: libreKeyIdB });

            expect(okRes.status).toBe(200);
            expect(okRes.text).toBe('hola');
            expect(upstreamHits).toHaveLength(1);
            expect(upstreamHits[0].url).toBe('/active-libre/translate');
            expect(JSON.parse(upstreamHits[0].body).api_key).toBe('libre-alt');
            expect(manager.readSecret(SECRET_KEYS.LIBRE)).toBe('libre-active');

            upstreamHits = [];
            const missingRes = await request(makeApp())
                .post('/api/translate/libre')
                .send({ text: 'hello', lang: 'es', secret_id: 'missing-libre-id' });

            expect(missingRes.status).toBe(400);
            expect(missingRes.body.error).toMatch(/missing-libre-id/);
            expect(upstreamHits).toHaveLength(0);
        });

        test('POST /api/translate/deepl enforces required secret and resolves non-active secret_id', async () => {
            const missingActiveRes = await request(makeApp())
                .post('/api/translate/deepl')
                .send({ text: 'hello', lang: 'DE' });

            expect(missingActiveRes.status).toBe(400);
            expect(upstreamHits).toHaveLength(0);

            const { manager, idB } = writeTwoSecrets(SECRET_KEYS.DEEPL, 'deepl-active', 'deepl-alt');

            const badIdRes = await request(makeApp())
                .post('/api/translate/deepl')
                .send({ text: 'hello', lang: 'DE', secret_id: 'missing-deepl-id' });

            expect(badIdRes.status).toBe(400);
            expect(badIdRes.body.error).toMatch(/missing-deepl-id/);
            expect(upstreamHits).toHaveLength(0);

            const okRes = await request(makeApp())
                .post('/api/translate/deepl')
                .send({ text: 'hello', lang: 'DE', secret_id: idB });

            expect(okRes.status).toBe(200);
            expect(okRes.text).toBe('hallo');
            expect(upstreamHits[0].headers.authorization).toBe('DeepL-Auth-Key deepl-alt');
            expect(manager.readSecret(SECRET_KEYS.DEEPL)).toBe('deepl-active');
        });

        test.each([
            ['lingva', SECRET_KEYS.LINGVA_URL, { text: 'hello', lang: 'fr' }, '/custom-lingva', 'bonjour'],
            ['onering', SECRET_KEYS.ONERING_URL, { text: 'hello', from_lang: 'en', to_lang: 'it' }, '/custom-onering', 'ciao'],
            ['deeplx', SECRET_KEYS.DEEPLX_URL, { text: 'hello', lang: 'pt' }, '/custom-deeplx', 'ola'],
        ])('POST /api/translate/%s resolves non-active URL secret and rejects nonexistent secret_id with 400', async (route, secretKey, payload, altPath, expectedText) => {
            const { idB } = writeTwoSecrets(secretKey, `${upstreamBaseUrl}/unused-active`, `${upstreamBaseUrl}${altPath}`);

            const badIdRes = await request(makeApp())
                .post(`/api/translate/${route}`)
                .send({ ...payload, secret_id: `missing-${route}-id` });

            expect(badIdRes.status).toBe(400);
            expect(badIdRes.body.error).toMatch(new RegExp(`missing-${route}-id`));
            expect(upstreamHits).toHaveLength(0);

            const okRes = await request(makeApp())
                .post(`/api/translate/${route}`)
                .send({ ...payload, secret_id: idB });

            expect(okRes.status).toBe(200);
            expect(okRes.text).toBe(expectedText);
            expect(upstreamHits).toHaveLength(1);
        });

        test('POST /api/translate/bing streams bootstrap and translation responses via outbound fetch', async () => {
            const okRes = await request(makeApp())
                .post('/api/translate/bing')
                .send({ text: 'hello world', lang: 'zh-CN' });

            expect(okRes.status).toBe(200);
            expect(okRes.text).toBe('你好世界');
            expect(upstreamHits.some(hit => hit.url === '/translator')).toBe(true);
            expect(upstreamHits.some(hit => hit.url.startsWith('/ttranslatev3'))).toBe(true);
        });
    });

    describe('MiniMax and Speech routes', () => {
        test('POST /api/minimax/generate-voice rejects nonexistent secret_id with 400 and resolves non-active secret_id', async () => {
            const { manager, idB } = writeTwoSecrets(SECRET_KEYS.MINIMAX, 'minimax-active', 'minimax-alt');
            fs.writeFileSync(path.join(userRoot, 'settings.json'), JSON.stringify({
                extension_settings: {
                    tts: {
                        MiniMax: { apiHost: upstreamBaseUrl },
                    },
                },
            }), 'utf8');

            const badRes = await request(makeApp())
                .post('/api/minimax/generate-voice')
                .send({ text: 'hi', voiceId: 'v1', apiHost: upstreamBaseUrl, secret_id: 'missing-minimax-id' });

            expect(badRes.status).toBe(400);
            expect(badRes.body.error).toMatch(/missing-minimax-id/);
            expect(upstreamHits).toHaveLength(0);

            const okRes = await request(makeApp())
                .post('/api/minimax/generate-voice')
                .send({ text: 'hi', voiceId: 'v1', apiHost: upstreamBaseUrl, secret_id: idB });

            expect(okRes.status).toBe(200);
            expect(upstreamHits).toHaveLength(1);
            expect(upstreamHits[0].headers.authorization).toBe('Bearer minimax-alt');
            expect(manager.readSecret(SECRET_KEYS.MINIMAX)).toBe('minimax-active');
        });

        test('POST /api/speech/elevenlabs/voices rejects nonexistent secret_id with 400 and resolves non-active secret_id', async () => {
            const { manager, idB } = writeTwoSecrets(SECRET_KEYS.ELEVENLABS, 'eleven-active', 'eleven-alt');

            const badRes = await request(makeApp())
                .post('/api/speech/elevenlabs/voices')
                .send({ secret_id: 'missing-eleven-id' });

            expect(badRes.status).toBe(400);
            expect(badRes.body.error).toMatch(/missing-eleven-id/);
            expect(upstreamHits).toHaveLength(0);

            const okRes = await request(makeApp())
                .post('/api/speech/elevenlabs/voices')
                .send({ secret_id: idB });

            expect(okRes.status).toBe(200);
            expect(upstreamHits).toHaveLength(1);
            expect(upstreamHits[0].headers['xi-api-key']).toBe('eleven-alt');
            expect(manager.readSecret(SECRET_KEYS.ELEVENLABS)).toBe('eleven-active');
        });

        test('POST /api/speech/elevenlabs/recognize rejects nonexistent secret_id with 400 and cleans up temp upload', async () => {
            const { idB } = writeTwoSecrets(SECRET_KEYS.ELEVENLABS, 'eleven-active', 'eleven-alt');

            const badRes = await request(makeApp())
                .post('/api/speech/elevenlabs/recognize')
                .field('model', 'scribe_v1')
                .field('secret_id', 'missing-eleven-recognize')
                .attach('avatar', Buffer.from('fake-wav-data'), { filename: 'sample.wav', contentType: 'audio/wav' });

            expect(badRes.status).toBe(400);
            expect(badRes.body.error).toMatch(/missing-eleven-recognize/);
            expect(upstreamHits).toHaveLength(0);
            expect(seenUploadedPaths).toHaveLength(1);
            expect(fs.existsSync(seenUploadedPaths[0])).toBe(false);

            const okRes = await request(makeApp())
                .post('/api/speech/elevenlabs/recognize')
                .field('model', 'scribe_v1')
                .field('secret_id', idB)
                .attach('avatar', Buffer.from('fake-wav-data'), { filename: 'sample.wav', contentType: 'audio/wav' });

            expect(okRes.status).toBe(200);
            expect(okRes.body).toEqual({ text: 'transcribed-eleven' });
            expect(upstreamHits).toHaveLength(1);
            expect(upstreamHits[0].headers['xi-api-key']).toBe('eleven-alt');
            expect(seenUploadedPaths).toHaveLength(2);
            expect(fs.existsSync(seenUploadedPaths[1])).toBe(false);
        });

        test('POST /api/speech/pollinations/generate requires key, rejects nonexistent secret_id with 400, and resolves non-active secret_id', async () => {
            const unconfiguredRes = await request(makeApp())
                .post('/api/speech/pollinations/generate')
                .send({ text: 'hello' });

            expect(unconfiguredRes.status).toBe(400);
            expect(upstreamHits).toHaveLength(0);

            const { manager, idB } = writeTwoSecrets(SECRET_KEYS.POLLINATIONS, 'poll-active', 'poll-alt');

            const badRes = await request(makeApp())
                .post('/api/speech/pollinations/generate')
                .send({ text: 'hello', secret_id: 'missing-poll-id' });

            expect(badRes.status).toBe(400);
            expect(badRes.body.error).toMatch(/missing-poll-id/);
            expect(upstreamHits).toHaveLength(0);

            const okRes = await request(makeApp())
                .post('/api/speech/pollinations/generate')
                .send({ text: 'hello', secret_id: idB });

            expect(okRes.status).toBe(200);
            expect(upstreamHits).toHaveLength(1);
            expect(upstreamHits[0].headers.authorization).toBe('Bearer poll-alt');
            expect(manager.readSecret(SECRET_KEYS.POLLINATIONS)).toBe('poll-active');
        });

        test('POST /api/speech/pollinations/voices works without a saved key', async () => {
            const res = await request(makeApp())
                .post('/api/speech/pollinations/voices')
                .send({});

            expect(res.status).toBe(200);
            expect(res.body).toEqual(['alloy']);
        });
    });

    describe('Header-based routes (tokenizers and kobold)', () => {
        beforeEach(() => {
            fs.writeFileSync(path.join(userRoot, 'settings.json'), JSON.stringify({
                kai_settings: {
                    api_server: upstreamBaseUrl,
                },
            }), 'utf8');
        });

        test('POST /api/tokenizers/remote/textgenerationwebui/encode rejects invalid/missing secret_id with 400 and forwards non-active key', async () => {
            const { idB } = writeTwoSecrets(SECRET_KEYS.KOBOLDCPP, 'kcpp-active', 'kcpp-alt');

            const missingRes = await request(makeApp())
                .post('/api/tokenizers/remote/textgenerationwebui/encode')
                .send({
                    url: upstreamBaseUrl,
                    text: 'hello',
                    api_type: TEXTGEN_TYPES.KOBOLDCPP,
                    secret_id: 'missing-tokenizer-id',
                });

            expect(missingRes.status).toBe(400);
            expect(missingRes.body.error).toMatch(/missing-tokenizer-id/);
            expect(upstreamHits).toHaveLength(0);

            const blankRes = await request(makeApp())
                .post('/api/tokenizers/remote/textgenerationwebui/encode')
                .send({
                    url: upstreamBaseUrl,
                    text: 'hello',
                    api_type: TEXTGEN_TYPES.KOBOLDCPP,
                    secret_id: '   ',
                });

            expect(blankRes.status).toBe(400);
            expect(upstreamHits).toHaveLength(0);

            const okRes = await request(makeApp())
                .post('/api/tokenizers/remote/textgenerationwebui/encode')
                .send({
                    url: upstreamBaseUrl,
                    text: 'hello',
                    api_type: TEXTGEN_TYPES.KOBOLDCPP,
                    secret_id: idB,
                });

            expect(okRes.status).toBe(200);
            expect(okRes.body).toEqual({ count: 2, ids: [1, 2] });
            expect(upstreamHits).toHaveLength(1);
            expect(upstreamHits[0].headers.authorization).toBe('Bearer kcpp-alt');
        });

        test('POST /api/backends/kobold/status forwards resolved Authorization headers to all three probes and rejects invalid/missing secret_id with 400', async () => {
            const { idB } = writeTwoSecrets(SECRET_KEYS.KOBOLDCPP, 'kcpp-active', 'kcpp-alt');

            const missingRes = await request(makeApp())
                .post('/api/backends/kobold/status')
                .send({
                    api_server: upstreamBaseUrl,
                    api_type: TEXTGEN_TYPES.KOBOLDCPP,
                    secret_id: 'missing-kobold-id',
                });

            expect(missingRes.status).toBe(400);
            expect(missingRes.body.error).toMatch(/missing-kobold-id/);
            expect(upstreamHits).toHaveLength(0);

            const blankRes = await request(makeApp())
                .post('/api/backends/kobold/status')
                .send({
                    api_server: upstreamBaseUrl,
                    api_type: TEXTGEN_TYPES.KOBOLDCPP,
                    secret_id: '   ',
                });

            expect(blankRes.status).toBe(400);
            expect(upstreamHits).toHaveLength(0);

            const activeRes = await request(makeApp())
                .post('/api/backends/kobold/status')
                .send({
                    api_server: upstreamBaseUrl,
                    api_type: TEXTGEN_TYPES.KOBOLDCPP,
                });

            expect(activeRes.status).toBe(200);
            expect(upstreamHits).toHaveLength(3);
            expect(upstreamHits.map(hit => hit.url).sort()).toEqual([
                '/extra/version',
                '/v1/info/version',
                '/v1/model',
            ]);
            for (const hit of upstreamHits) {
                expect(hit.headers.authorization).toBe('Bearer kcpp-active');
            }

            upstreamHits = [];

            const okRes = await request(makeApp())
                .post('/api/backends/kobold/status')
                .send({
                    api_server: upstreamBaseUrl,
                    api_type: TEXTGEN_TYPES.KOBOLDCPP,
                    secret_id: idB,
                });

            expect(okRes.status).toBe(200);
            expect(upstreamHits).toHaveLength(3);
            for (const hit of upstreamHits) {
                expect(hit.headers.authorization).toBe('Bearer kcpp-alt');
            }
        });

        test('POST /api/backends/kobold/transcribe-audio honors non-active secret_id, rejects nonexistent id with 400, and cleans up temp upload', async () => {
            const { idB } = writeTwoSecrets(SECRET_KEYS.KOBOLDCPP, 'kcpp-active', 'kcpp-alt');

            const missingRes = await request(makeApp())
                .post('/api/backends/kobold/transcribe-audio')
                .field('server', upstreamBaseUrl)
                .field('secret_id', 'missing-kobold-transcribe')
                .attach('avatar', Buffer.from('fake-wav-data'), { filename: 'sample.wav', contentType: 'audio/wav' });

            expect(missingRes.status).toBe(400);
            expect(missingRes.body.error).toMatch(/missing-kobold-transcribe/);
            expect(upstreamHits).toHaveLength(0);
            expect(seenUploadedPaths).toHaveLength(1);
            expect(fs.existsSync(seenUploadedPaths[0])).toBe(false);

            const okRes = await request(makeApp())
                .post('/api/backends/kobold/transcribe-audio')
                .field('server', upstreamBaseUrl)
                .field('secret_id', idB)
                .attach('avatar', Buffer.from('fake-wav-data'), { filename: 'sample.wav', contentType: 'audio/wav' });

            expect(okRes.status).toBe(200);
            expect(okRes.body).toEqual({ text: 'transcribed-kobold' });
            expect(upstreamHits).toHaveLength(1);
            expect(upstreamHits[0].headers.authorization).toBe('Bearer kcpp-alt');
            expect(seenUploadedPaths).toHaveLength(2);
            expect(fs.existsSync(seenUploadedPaths[1])).toBe(false);
        });

        test('POST /api/backends/kobold/embed honors non-active secret_id and rejects nonexistent id with 400', async () => {
            const { idB } = writeTwoSecrets(SECRET_KEYS.KOBOLDCPP, 'kcpp-active', 'kcpp-alt');

            const missingRes = await request(makeApp())
                .post('/api/backends/kobold/embed')
                .send({
                    server: upstreamBaseUrl,
                    items: ['hello'],
                    secret_id: 'missing-kobold-embed',
                });

            expect(missingRes.status).toBe(400);
            expect(missingRes.body.error).toMatch(/missing-kobold-embed/);
            expect(upstreamHits).toHaveLength(0);

            const okRes = await request(makeApp())
                .post('/api/backends/kobold/embed')
                .send({
                    server: upstreamBaseUrl,
                    items: ['hello'],
                    secret_id: idB,
                });

            expect(okRes.status).toBe(200);
            expect(okRes.body).toEqual({ model: 'kobold-embed', embeddings: [[0.25, 0.75]] });
            expect(upstreamHits).toHaveLength(1);
            expect(upstreamHits[0].headers.authorization).toBe('Bearer kcpp-alt');
        });
    });
});
