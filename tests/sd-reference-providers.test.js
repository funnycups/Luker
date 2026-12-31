import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Buffer } from 'node:buffer';
import fetch, { Response } from '../src/net/fetch.js';

import { resolveRequestSecret, SECRET_KEYS, SecretManager, writeSecret } from '../src/endpoints/secrets.js';
import { dispatchSdGoogleImage } from '../src/luker-dispatch/providers/sd/google-image.js';
import { dispatchSdChatImage } from '../src/luker-dispatch/providers/sd/chat-image.js';
import { dispatchSdCustomOpenai } from '../src/luker-dispatch/providers/sd/custom-openai.js';
import { dispatchSdOpenaiImage } from '../src/luker-dispatch/providers/sd/openai-image.js';
import { dispatchSdOpenrouterImage } from '../src/luker-dispatch/providers/sd/openrouter-image.js';
import { dispatchSdXai } from '../src/luker-dispatch/providers/sd/xai.js';
import { dispatchSdWebui } from '../src/luker-dispatch/providers/sd/webui.js';
import { dispatchSdPollinations } from '../src/luker-dispatch/providers/sd/pollinations.js';
import { CHAT_CANDIDATE_SECRET_KEYS, resolveSdSecret, stripInternalSdDispatchFields } from '../src/luker-dispatch/providers/sd/sd-auth.js';
import { CUSTOM_CREDENTIAL_KEYS } from '../public/scripts/custom-connection.js';
import { PROXY_PATTERNS } from '../public/scripts/ws-delivery.js';

const PNG_1X1_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function makeTestCtx({ directories, body }) {
    const chunks = [];
    const heads = [];
    const errors = [];
    const controller = new AbortController();
    return {
        body,
        user: { handle: 'default-user', directories, profile: { handle: 'default-user' } },
        signal: controller.signal,
        fetch,
        secrets: {
            read(key, opts) {
                return resolveRequestSecret({ body, user: { directories } }, key, opts);
            },
        },
        inspection: {
            startImage() {},
            attach() {},
            completeImage() {},
            failImage() {},
        },
        emit: {
            head(h) { heads.push(h); },
            chunk(bytes) { chunks.push(Buffer.from(bytes)); },
            end() {},
            error(err) { errors.push(err); },
        },
        readJsonOutput() {
            const raw = Buffer.concat(chunks).toString('utf8');
            return raw ? JSON.parse(raw) : null;
        },
        readRawOutput() {
            return Buffer.concat(chunks).toString('utf8');
        },
        heads,
        errors,
    };
}

describe('Google Gemini native image and chat_image multimodal reference providers', () => {
    let tmpRoot;
    let directories;
    let upstreamServer;
    let upstreamUrl;
    let receivedRequests;

    beforeAll(async () => {
        receivedRequests = [];
        upstreamServer = http.createServer((req, res) => {
            const bodyChunks = [];
            req.on('data', c => bodyChunks.push(c));
            req.on('end', () => {
                const rawBody = Buffer.concat(bodyChunks).toString('utf8');
                let jsonBody = null;
                try { jsonBody = JSON.parse(rawBody); } catch { jsonBody = null; }
                receivedRequests.push({
                    method: req.method,
                    url: req.url,
                    headers: req.headers,
                    body: jsonBody,
                    rawBody,
                });

                if (req.url.includes(':generateContent')) {
                    res.writeHead(200, { 'Content-Type': 'application/json', 'Connection': 'close' });
                    res.end(JSON.stringify({
                        candidates: [{
                            content: {
                                parts: [
                                    { text: 'Rendered character scene.' },
                                    { inlineData: { mimeType: 'image/png', data: PNG_1X1_B64 } },
                                ],
                            },
                        }],
                    }));
                    return;
                }

                if (req.url.includes(':predict')) {
                    res.writeHead(200, { 'Content-Type': 'application/json', 'Connection': 'close' });
                    res.end(JSON.stringify({
                        predictions: [{ bytesBase64Encoded: PNG_1X1_B64 }],
                    }));
                    return;
                }

                if (req.url === '/v1/chat/completions') {
                    const mode = req.headers['x-test-response-shape'] || 'images_array';
                    res.writeHead(200, { 'Content-Type': 'application/json', 'Connection': 'close' });
                    if (mode === 'content_parts') {
                        res.end(JSON.stringify({
                            choices: [{
                                message: {
                                    role: 'assistant',
                                    content: [
                                        { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_1X1_B64}` } },
                                    ],
                                },
                            }],
                        }));
                    } else {
                        res.end(JSON.stringify({
                            choices: [{
                                message: {
                                    role: 'assistant',
                                    content: '',
                                    images: [{ image_url: { url: `data:image/png;base64,${PNG_1X1_B64}` } }],
                                },
                            }],
                        }));
                    }
                    return;
                }

                if (req.url === '/v1/images/generations' || req.url === '/v1/images/edits') {
                    res.writeHead(200, { 'Content-Type': 'application/json', 'Connection': 'close' });
                    res.end(JSON.stringify({
                        data: [{ b64_json: PNG_1X1_B64 }],
                    }));
                    return;
                }

                if (req.url === '/sdapi/v1/options') {
                    res.writeHead(200, { 'Content-Type': 'application/json', 'Connection': 'close' });
                    res.end(JSON.stringify({ sd_model_checkpoint: 'test.safetensors' }));
                    return;
                }

                if (req.url === '/sdapi/v1/img2img' || req.url === '/sdapi/v1/txt2img') {
                    res.writeHead(200, { 'Content-Type': 'application/json', 'Connection': 'close' });
                    res.end(JSON.stringify({ images: [PNG_1X1_B64] }));
                    return;
                }

                res.writeHead(404, { 'Connection': 'close' });
                res.end('not found');
            });
        });
        await new Promise(resolve => upstreamServer.listen(0, '127.0.0.1', resolve));
        const addr = upstreamServer.address();
        upstreamUrl = `http://127.0.0.1:${addr.port}`;
    });

    afterAll(async () => {
        upstreamServer.closeAllConnections?.();
        await new Promise(resolve => upstreamServer.close(resolve));
    });

    beforeEach(() => {
        receivedRequests.length = 0;
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-sd-ref-prov-'));
        directories = {
            root: tmpRoot,
            userImages: path.join(tmpRoot, 'user', 'images'),
            characters: path.join(tmpRoot, 'characters'),
            avatars: path.join(tmpRoot, 'User Avatars'),
        };
        fs.mkdirSync(path.join(directories.userImages, '_references'), { recursive: true });
        fs.mkdirSync(path.join(directories.userImages, '_style_references'), { recursive: true });
        fs.writeFileSync(path.join(directories.userImages, '_references', 'char1.png'), Buffer.from(PNG_1X1_B64, 'base64'));
        fs.writeFileSync(path.join(directories.userImages, '_style_references', 'style1.png'), Buffer.from(PNG_1X1_B64, 'base64'));
    });

    afterEach(() => {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    test('dispatchSdGoogleImage sends interleaved reference parts and aspectRatio via :generateContent using bound secret_id', async () => {
        const defaultId = writeSecret(directories, SECRET_KEYS.MAKERSUITE, 'global-default-key');
        expect(defaultId).toBeTruthy();
        const profileSecretId = writeSecret(directories, SECRET_KEYS.MAKERSUITE, 'profile-gemini-key');

        const ctx = makeTestCtx({
            directories,
            body: {
                model: 'gemini-2.5-flash-image',
                api: 'makersuite',
                api_url: upstreamUrl,
                secret_id: profileSecretId,
                prompt: 'standing under neon rain',
                aspect_ratio: '2:3',
                references: [
                    { imagePath: '/user/images/_references/char1.png', role: 'character', label: '星 — 常服' },
                    { imagePath: '/user/images/_style_references/style1.png', role: 'style' },
                ],
            },
        });

        await dispatchSdGoogleImage(ctx);
        expect(ctx.errors).toHaveLength(0);
        const output = ctx.readJsonOutput();
        expect(output).toEqual({ image: PNG_1X1_B64, format: 'png' });

        expect(receivedRequests).toHaveLength(1);
        const req = receivedRequests[0];
        expect(req.url).toBe('/v1beta/models/gemini-2.5-flash-image:generateContent');
        expect(req.headers['x-goog-api-key']).toBe('profile-gemini-key');
        expect(req.body.generationConfig).toMatchObject({
            responseModalities: ['TEXT', 'IMAGE'],
            imageConfig: { aspectRatio: '2:3' },
        });
        const parts = req.body.contents[0].parts;
        expect(parts).toEqual([
            { text: '[Character reference: 星 — 常服]' },
            { inlineData: { mimeType: 'image/png', data: PNG_1X1_B64 } },
            { text: '[Style reference]' },
            { inlineData: { mimeType: 'image/png', data: PNG_1X1_B64 } },
            { text: 'standing under neon rain' },
        ]);
    });

    test('dispatchSdGoogleImage rejects missing secret_id instead of falling back to default key, and rejects references on Imagen :predict', async () => {
        writeSecret(directories, SECRET_KEYS.MAKERSUITE, 'global-default-key');

        const badSecretCtx = makeTestCtx({
            directories,
            body: {
                model: 'gemini-2.5-flash-image',
                api: 'makersuite',
                api_url: upstreamUrl,
                secret_id: 'nonexistent-secret-id',
                prompt: 'a cat',
            },
        });
        await dispatchSdGoogleImage(badSecretCtx);
        expect(badSecretCtx.errors).toHaveLength(1);
        expect(badSecretCtx.errors[0].message).toMatch(/nonexistent-secret-id/);
        expect(receivedRequests).toHaveLength(0);

        const imagenRefCtx = makeTestCtx({
            directories,
            body: {
                model: 'imagen-4.0-generate-001',
                api: 'makersuite',
                api_url: upstreamUrl,
                prompt: 'a cat',
                references: [{ imagePath: '/user/images/_references/char1.png', role: 'character' }],
            },
        });
        await dispatchSdGoogleImage(imagenRefCtx);
        expect(imagenRefCtx.errors).toHaveLength(1);
        expect(imagenRefCtx.errors[0].message).toMatch(/does not support reference images/i);

        const imagenNoRefCtx = makeTestCtx({
            directories,
            body: {
                model: 'imagen-4.0-generate-001',
                api: 'makersuite',
                api_url: upstreamUrl,
                prompt: 'a cat',
            },
        });
        await dispatchSdGoogleImage(imagenNoRefCtx);
        expect(imagenNoRefCtx.errors).toHaveLength(0);
        expect(imagenNoRefCtx.readJsonOutput()).toEqual({ image: PNG_1X1_B64, format: 'jpg' });
        expect(receivedRequests[0].url).toBe('/v1beta/models/imagen-4.0-generate-001:predict');
    });

    test('dispatchSdGoogleImage routes future/custom Gemini models to :generateContent with reference parts', async () => {
        const keyId = writeSecret(directories, SECRET_KEYS.MAKERSUITE, 'custom-gemini-key');
        for (const modelName of ['gemini-4-preview', 'custom-gemini-alias']) {
            receivedRequests.length = 0;
            const ctx = makeTestCtx({
                directories,
                body: {
                    model: modelName,
                    api: 'makersuite',
                    api_url: upstreamUrl,
                    secret_id: keyId,
                    prompt: 'moonlit rooftop',
                    references: [
                        { imagePath: '/user/images/_references/char1.png', role: 'character', label: 'Luna' },
                    ],
                },
            });
            await dispatchSdGoogleImage(ctx);
            expect(ctx.errors).toHaveLength(0);
            expect(ctx.readJsonOutput()).toEqual({ image: PNG_1X1_B64, format: 'png' });
            expect(receivedRequests).toHaveLength(1);
            expect(receivedRequests[0].url).toBe(`/v1beta/models/${modelName}:generateContent`);
            expect(receivedRequests[0].body.contents[0].parts).toEqual([
                { text: '[Character reference: Luna]' },
                { inlineData: { mimeType: 'image/png', data: PNG_1X1_B64 } },
                { text: 'moonlit rooftop' },
            ]);
        }
    });

    test('dispatchSdChatImage sends interleaved text + image_url parts and parses images from message.images and content[]', async () => {
        const customSecretId = writeSecret(directories, SECRET_KEYS.CUSTOM, 'relay-secret-token');

        const ctx1 = makeTestCtx({
            directories,
            body: {
                model: 'gpt-4o-image-relay',
                api_url: `${upstreamUrl}/v1`,
                secret_id: customSecretId,
                prompt: 'draw her smiling in a cafe',
                references: [
                    { imagePath: '/user/images/_references/char1.png', role: 'character', label: '林晚 — 风衣' },
                ],
            },
        });
        await dispatchSdChatImage(ctx1);
        expect(ctx1.errors).toHaveLength(0);
        expect(ctx1.readJsonOutput()).toEqual({ image: PNG_1X1_B64, format: 'png' });

        expect(receivedRequests).toHaveLength(1);
        const req1 = receivedRequests[0];
        expect(req1.url).toBe('/v1/chat/completions');
        expect(req1.headers.authorization).toBe('Bearer relay-secret-token');
        expect(req1.body.messages).toEqual([
            {
                role: 'user',
                content: [
                    { type: 'text', text: '[Character reference: 林晚 — 风衣]' },
                    { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_1X1_B64}` } },
                    { type: 'text', text: 'draw her smiling in a cafe' },
                ],
            },
        ]);
    });

    test('dispatchSdOpenaiImage uses /v1/images/generations without refs and multipart /v1/images/edits with refs', async () => {
        const oaiSecretId = writeSecret(directories, SECRET_KEYS.OPENAI, 'oai-profile-key');

        const genCtx = makeTestCtx({
            directories,
            body: {
                model: 'gpt-image-1',
                prompt: 'a quiet harbor at dawn',
                size: '1024x1024',
                n: 1,
                api_url: `${upstreamUrl}/v1`,
                secret_id: oaiSecretId,
            },
        });
        await dispatchSdOpenaiImage(genCtx);
        expect(genCtx.errors).toHaveLength(0);
        expect(genCtx.readJsonOutput()).toEqual({ data: [{ b64_json: PNG_1X1_B64 }] });
        expect(receivedRequests[0].url).toBe('/v1/images/generations');
        expect(receivedRequests[0].headers.authorization).toBe('Bearer oai-profile-key');
        expect(receivedRequests[0].body.secret_id).toBeUndefined();
        expect(receivedRequests[0].body.api_url).toBeUndefined();

        receivedRequests.length = 0;
        const editCtx = makeTestCtx({
            directories,
            body: {
                model: 'gpt-image-1',
                prompt: 'drinking tea by the window',
                size: '1024x1536',
                n: 1,
                api_url: `${upstreamUrl}/v1`,
                secret_id: oaiSecretId,
                references: [
                    { imagePath: '/user/images/_references/char1.png', role: 'character', label: '苏梨 — 校服' },
                    { imagePath: '/user/images/_style_references/style1.png', role: 'style', label: '水彩胶片' },
                ],
            },
        });
        await dispatchSdOpenaiImage(editCtx);
        expect(editCtx.errors).toHaveLength(0);
        expect(editCtx.readJsonOutput()).toEqual({ data: [{ b64_json: PNG_1X1_B64 }] });
        expect(receivedRequests).toHaveLength(1);
        const editReq = receivedRequests[0];
        expect(editReq.url).toBe('/v1/images/edits');
        expect(editReq.headers['content-type']).toMatch(/^multipart\/form-data; boundary=/);
        expect(editReq.rawBody).toContain('name="image[]"');
        expect(editReq.rawBody).toContain('Reference image 1 (character): 苏梨 — 校服');
        expect(editReq.rawBody).toContain('Reference image 2 (style): 水彩胶片');
        expect(editReq.rawBody).toContain('drinking tea by the window');
    });

    test('dispatchSdXai switches to multipart /v1/images/edits when references are passed and honors secret_id + api_url', async () => {
        const xaiSecretId = writeSecret(directories, SECRET_KEYS.XAI, 'xai-profile-key');
        const ctx = makeTestCtx({
            directories,
            body: {
                model: 'grok-imagine-image',
                prompt: 'rooftop sunset',
                aspect_ratio: '16:9',
                api_url: `${upstreamUrl}/v1`,
                secret_id: xaiSecretId,
                references: [
                    { imagePath: '/user/images/_references/char1.png', role: 'character', label: 'Kiana' },
                ],
            },
        });
        await dispatchSdXai(ctx);
        expect(ctx.errors).toHaveLength(0);
        expect(ctx.readJsonOutput()).toEqual({ image: PNG_1X1_B64, format: 'png' });
        expect(receivedRequests).toHaveLength(1);
        expect(receivedRequests[0].url).toBe('/v1/images/edits');
        expect(receivedRequests[0].headers.authorization).toBe('Bearer xai-profile-key');
        expect(receivedRequests[0].headers['content-type']).toMatch(/^multipart\/form-data; boundary=/);
        expect(receivedRequests[0].rawBody).toContain('Reference image 1 (character): Kiana');
    });

    test('dispatchSdOpenrouterImage builds multimodal messages[0].content array when references are supplied', async () => {
        const orSecretId = writeSecret(directories, SECRET_KEYS.OPENROUTER, 'or-profile-key');
        const ctx = makeTestCtx({
            directories,
            body: {
                model: 'google/gemini-2.5-flash-image-preview',
                prompt: 'walking through autumn leaves',
                aspect_ratio: '3:4',
                api_url: `${upstreamUrl}/v1`,
                secret_id: orSecretId,
                references: [
                    { imagePath: '/user/images/_references/char1.png', role: 'character', label: '白露' },
                ],
            },
        });
        await dispatchSdOpenrouterImage(ctx);
        expect(ctx.errors).toHaveLength(0);
        expect(ctx.readJsonOutput()).toEqual({ image: PNG_1X1_B64, format: 'png' });
        expect(receivedRequests).toHaveLength(1);
        const req = receivedRequests[0];
        expect(req.url).toBe('/v1/chat/completions');
        expect(req.headers.authorization).toBe('Bearer or-profile-key');
        expect(req.body.image_config).toEqual({ aspect_ratio: '3:4' });
        expect(req.body.messages[0].content).toEqual([
            { type: 'text', text: '[Character reference: 白露]' },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_1X1_B64}` } },
            { type: 'text', text: 'walking through autumn leaves' },
        ]);
    });

    test('dispatchSdWebui routes role="source" to /sdapi/v1/img2img and rejects role="character"', async () => {
        fs.writeFileSync(path.join(directories.userImages, 'source1.png'), Buffer.from(PNG_1X1_B64, 'base64'));
        const sourceCtx = makeTestCtx({
            directories,
            body: {
                url: upstreamUrl,
                prompt: 'change dress color to crimson',
                denoising_strength: 0.75,
                references: [
                    { imagePath: '/user/images/source1.png', role: 'source', strength: 0.55 },
                ],
            },
        });
        await dispatchSdWebui(sourceCtx);
        expect(sourceCtx.errors).toHaveLength(0);
        expect(sourceCtx.readJsonOutput()).toEqual({ images: [PNG_1X1_B64] });
        const img2imgReq = receivedRequests.find(r => r.url === '/sdapi/v1/img2img');
        expect(img2imgReq).toBeDefined();
        expect(img2imgReq.body.init_images).toEqual([PNG_1X1_B64]);
        expect(img2imgReq.body.denoising_strength).toBe(0.55);
        expect(img2imgReq.body.references).toBeUndefined();

        receivedRequests.length = 0;
        const charCtx = makeTestCtx({
            directories,
            body: {
                url: upstreamUrl,
                prompt: 'portrait',
                references: [
                    { imagePath: '/user/images/_references/char1.png', role: 'character' },
                ],
            },
        });
        await dispatchSdWebui(charCtx);
        expect(charCtx.errors).toHaveLength(1);
        expect(charCtx.errors[0].message).toMatch(/source|img2img|does not support/i);
        expect(receivedRequests.find(r => r.url === '/sdapi/v1/txt2img')).toBeUndefined();
    });

    test('dispatchSdPollinations explicitly rejects reference images instead of silently running text-to-image', async () => {
        writeSecret(directories, SECRET_KEYS.POLLINATIONS, 'poll-key');
        const ctx = makeTestCtx({
            directories,
            body: {
                model: 'flux',
                prompt: 'forest',
                references: [
                    { imagePath: '/user/images/_references/char1.png', role: 'character' },
                ],
            },
        });
        await dispatchSdPollinations(ctx);
        expect(ctx.errors).toHaveLength(1);
        expect(ctx.errors[0].message).toMatch(/does not support reference images/i);
        expect(receivedRequests).toHaveLength(0);
    });

    test('ws-delivery PROXY_PATTERNS covers all luker-dispatch SD endpoints', () => {
        const requiredRoutes = [
            '/api/google/generate-image',
            '/api/sd/chat-image/generate',
            '/api/openai/generate-image',
            '/api/openrouter/image/generate',
            '/api/novelai/generate-image',
        ];
        for (const route of requiredRoutes) {
            expect(PROXY_PATTERNS.some(p => route.includes(p))).toBe(true);
        }
    });

    test('dispatchSdGoogleImage forwards valid image_size (1K/2K/4K) to Gemini imageConfig.imageSize and omits when absent', async () => {
        const googleSecretId = writeSecret(directories, SECRET_KEYS.MAKERSUITE, 'gemini-tier-key');
        const ctxWithTier = makeTestCtx({
            directories,
            body: {
                model: 'gemini-3-pro-image',
                prompt: 'moonlit shrine',
                aspect_ratio: '2:3',
                image_size: '2K',
                api: 'makersuite',
                api_url: upstreamUrl,
                secret_id: googleSecretId,
            },
        });
        await dispatchSdGoogleImage(ctxWithTier);
        expect(ctxWithTier.errors).toHaveLength(0);
        expect(receivedRequests).toHaveLength(1);
        expect(receivedRequests[0].body.generationConfig.imageConfig).toEqual({
            aspectRatio: '2:3',
            imageSize: '2K',
        });

        receivedRequests.length = 0;
        const ctxAuto = makeTestCtx({
            directories,
            body: {
                model: 'gemini-3-pro-image',
                prompt: 'moonlit shrine',
                aspect_ratio: '2:3',
                image_size: '',
                api: 'makersuite',
                api_url: upstreamUrl,
                secret_id: googleSecretId,
            },
        });
        await dispatchSdGoogleImage(ctxAuto);
        expect(ctxAuto.errors).toHaveLength(0);
        expect(receivedRequests[0].body.generationConfig.imageConfig).toEqual({
            aspectRatio: '2:3',
        });
    });

    test('dispatchSdOpenrouterImage forwards valid image_size (1K/2K/4K) to image_config.image_size and omits when absent', async () => {
        const orSecretId = writeSecret(directories, SECRET_KEYS.OPENROUTER, 'or-tier-key');
        const ctxWithTier = makeTestCtx({
            directories,
            body: {
                model: 'google/gemini-3-pro-image',
                prompt: 'neon alley in rain',
                aspect_ratio: '16:9',
                image_size: '4K',
                api_url: `${upstreamUrl}/v1`,
                secret_id: orSecretId,
            },
        });
        await dispatchSdOpenrouterImage(ctxWithTier);
        expect(ctxWithTier.errors).toHaveLength(0);
        expect(receivedRequests).toHaveLength(1);
        expect(receivedRequests[0].body.image_config).toEqual({
            aspect_ratio: '16:9',
            image_size: '4K',
        });
    });

    test('dispatchSdGoogleImage omits Vertex-only outputOptions/safetySetting on AI Studio and maps Imagen 4 image_size to sampleImageSize', async () => {
        const googleSecretId = writeSecret(directories, SECRET_KEYS.MAKERSUITE, 'imagen4-studio-key');
        const ctxStudio = makeTestCtx({
            directories,
            body: {
                model: 'imagen-4.0-generate-001',
                prompt: 'sunlit greenhouse',
                aspect_ratio: '3:4',
                image_size: '2K',
                api: 'makersuite',
                api_url: upstreamUrl,
                secret_id: googleSecretId,
            },
        });
        await dispatchSdGoogleImage(ctxStudio);
        expect(ctxStudio.errors).toHaveLength(0);
        expect(receivedRequests).toHaveLength(1);
        expect(receivedRequests[0].body.parameters.sampleImageSize).toBe('2K');
        expect(receivedRequests[0].body.parameters.outputOptions).toBeUndefined();
        expect(receivedRequests[0].body.parameters.safetySetting).toBeUndefined();

        receivedRequests.length = 0;
        const vertexSecretId = writeSecret(directories, SECRET_KEYS.VERTEXAI, 'imagen4-vertex-key');
        const ctxVertex = makeTestCtx({
            directories,
            body: {
                model: 'imagen-4.0-generate-001',
                prompt: 'sunlit greenhouse',
                aspect_ratio: '3:4',
                image_size: '1K',
                api: 'vertexai',
                api_url: upstreamUrl,
                secret_id: vertexSecretId,
            },
        });
        await dispatchSdGoogleImage(ctxVertex);
        expect(ctxVertex.errors).toHaveLength(0);
        expect(receivedRequests).toHaveLength(1);
        expect(receivedRequests[0].body.parameters.sampleImageSize).toBe('1K');
        expect(receivedRequests[0].body.parameters.outputOptions).toEqual({
            mimeType: 'image/jpeg',
            compressionQuality: 100,
        });
        expect(receivedRequests[0].body.parameters.safetySetting).toBe('block_only_high');
    });

    test('openai, openrouter, and chat_image providers block cross-host private-network image URLs via getUntrustedRequestAgent', async () => {
        let privateHits = 0;
        const privateServer = http.createServer((_req, res) => {
            privateHits += 1;
            res.writeHead(200, { 'Content-Type': 'image/png' });
            res.end(Buffer.from(PNG_1X1_B64, 'base64'));
        });
        await new Promise(resolve => privateServer.listen(0, '127.0.0.1', resolve));
        const privateUrl = `http://127.0.0.1:${privateServer.address().port}/internal.png`;

        const redirectUpstream = http.createServer((req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/json', 'Connection': 'close' });
            if (req.url === '/v1/images/generations') {
                res.end(JSON.stringify({ data: [{ url: privateUrl }] }));
                return;
            }
            res.end(JSON.stringify({
                choices: [{
                    message: {
                        role: 'assistant',
                        content: `![img](${privateUrl})`,
                    },
                }],
            }));
        });
        await new Promise(resolve => redirectUpstream.listen(0, '127.0.0.1', resolve));
        // Use a distinct hostname ("localhost" vs "127.0.0.1") to exercise true cross-host blocking.
        const redirectUpstreamUrl = `http://localhost:${redirectUpstream.address().port}/v1`;

        try {
            const oaiCtx = makeTestCtx({
                directories,
                body: { model: 'gpt-image-1', prompt: 'cat', api_url: redirectUpstreamUrl },
            });
            await dispatchSdOpenaiImage(oaiCtx);
            expect(oaiCtx.errors.length).toBeGreaterThan(0);

            const orCtx = makeTestCtx({
                directories,
                body: { model: 'google/gemini-2.5-flash-image', prompt: 'cat', api_url: redirectUpstreamUrl },
            });
            await dispatchSdOpenrouterImage(orCtx);
            expect(orCtx.errors.length).toBeGreaterThan(0);

            const chatCtx = makeTestCtx({
                directories,
                body: { model: 'custom-image', prompt: 'cat', api_url: redirectUpstreamUrl },
            });
            await dispatchSdChatImage(chatCtx);
            expect(chatCtx.errors.length).toBeGreaterThan(0);

            expect(privateHits).toBe(0);
        } finally {
            redirectUpstream.closeAllConnections?.();
            privateServer.closeAllConnections?.();
            await new Promise(resolve => redirectUpstream.close(resolve));
            await new Promise(resolve => privateServer.close(resolve));
        }
    });

    test('dispatchSdGoogleImage supports Vertex AI Full Mode OAuth Service Account Connection Profile with explicit secret_id', async () => {
        const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
        const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
        const manager = new SecretManager(directories);
        manager.writeSecret(
            SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT,
            JSON.stringify({
                project_id: 'proj-global-active',
                client_email: 'global@proj-global.iam.gserviceaccount.com',
                private_key: pem,
            }),
            'Global Active SA',
            { activate: true },
        );
        const boundSaId = manager.writeSecret(
            SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT,
            JSON.stringify({
                project_id: 'proj-profile-bound',
                client_email: 'bound@proj-profile-bound.iam.gserviceaccount.com',
                private_key: pem,
            }),
            'Profile Bound SA',
            { activate: false },
        );

        const oauthAssertions = [];
        const ctx = makeTestCtx({
            directories,
            body: {
                model: 'imagen-4.0-generate-001',
                prompt: 'starlit mountain observatory',
                aspect_ratio: '16:9',
                api: 'vertexai',
                vertexai_auth_mode: 'full',
                vertexai_region: 'europe-west4',
                api_url: upstreamUrl,
                secret_id: boundSaId,
                strict_secret_id: true,
            },
        });
        ctx.fetch = async (url, init) => {
            if (String(url) === 'https://oauth2.googleapis.com/token') {
                const params = new URLSearchParams(String(init.body));
                const jwt = params.get('assertion');
                const [, payloadB64] = String(jwt || '').split('.');
                oauthAssertions.push(JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')));
                return new Response(JSON.stringify({ access_token: 'ya29.bound-sa-oauth-token' }), {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                });
            }
            return fetch(url, init);
        };

        await dispatchSdGoogleImage(ctx);
        expect(ctx.errors).toHaveLength(0);
        expect(ctx.readJsonOutput()).toEqual({ image: PNG_1X1_B64, format: 'jpg' });
        expect(oauthAssertions).toHaveLength(1);
        expect(oauthAssertions[0].iss).toBe('bound@proj-profile-bound.iam.gserviceaccount.com');
        expect(receivedRequests).toHaveLength(1);
        expect(receivedRequests[0].url).toBe('/v1/projects/proj-profile-bound/locations/europe-west4/publishers/google/models/imagen-4.0-generate-001:predict');
        expect(receivedRequests[0].headers.authorization).toBe('Bearer ya29.bound-sa-oauth-token');
        expect(receivedRequests[0].headers['x-goog-api-key']).toBeUndefined();
    });

    test('strict_secret_id isolates keyless profiles from global Direct keys and resolves OPENAI_RESPONSES / MINIMAX bound profile secrets', async () => {
        const manager = new SecretManager(directories);
        manager.writeSecret(SECRET_KEYS.OPENAI, 'sk-global-oai-direct', 'Global OAI', { activate: true });
        manager.writeSecret(SECRET_KEYS.POLLINATIONS, 'sk-global-poll-direct', 'Global Poll', { activate: true });
        manager.writeSecret(SECRET_KEYS.CUSTOM, 'sk-global-custom-direct', 'Global Custom', { activate: true });
        manager.writeSecret(SECRET_KEYS.CUSTOM_OPENAI_SD, 'sk-global-custom-sd-direct', 'Global Custom SD', { activate: true });
        const responsesSecretId = manager.writeSecret(SECRET_KEYS.OPENAI_RESPONSES, 'sk-bound-responses-key', 'Responses Profile', { activate: false });
        const minimaxSecretId = manager.writeSecret(SECRET_KEYS.MINIMAX, 'sk-bound-minimax-key', 'MiniMax Profile', { activate: false });

        // 1. Keyless custom OpenAI profile (strict_secret_id: true, no secret_id) sends zero Authorization and strips strict_secret_id
        const keylessOaiCtx = makeTestCtx({
            directories,
            body: {
                model: 'gpt-image-1',
                prompt: 'misty harbor',
                size: '1024x1024',
                n: 1,
                api_url: `${upstreamUrl}/v1`,
                strict_secret_id: true,
            },
        });
        await dispatchSdOpenaiImage(keylessOaiCtx);
        expect(keylessOaiCtx.errors).toHaveLength(0);
        expect(receivedRequests).toHaveLength(1);
        expect(receivedRequests[0].headers.authorization).toBeUndefined();
        expect(receivedRequests[0].body.strict_secret_id).toBeUndefined();

        // 2. Non-allowEmpty resolveSdSecret with strict_secret_id: true and no secret_id throws 400 secret_missing instead of reading global active key
        expect(() => resolveSdSecret(
            { body: { strict_secret_id: true }, user: { directories } },
            [SECRET_KEYS.OPENAI],
            { allowEmpty: false },
        )).toThrow(expect.objectContaining({ status: 400, code: 'secret_missing' }));

        // 3. Explicit OPENAI_RESPONSES secret_id resolves on dispatchSdOpenaiImage, dispatchSdCustomOpenai, and dispatchSdChatImage
        receivedRequests.length = 0;
        const responsesOaiCtx = makeTestCtx({
            directories,
            body: {
                model: 'gpt-image-1',
                prompt: 'sunrise ridge',
                size: '1024x1024',
                n: 1,
                api_url: `${upstreamUrl}/v1`,
                secret_id: responsesSecretId,
                strict_secret_id: true,
            },
        });
        await dispatchSdOpenaiImage(responsesOaiCtx);
        expect(responsesOaiCtx.errors).toHaveLength(0);
        expect(receivedRequests[0].headers.authorization).toBe('Bearer sk-bound-responses-key');
        expect(receivedRequests[0].body.strict_secret_id).toBeUndefined();

        receivedRequests.length = 0;
        const responsesCustomCtx = makeTestCtx({
            directories,
            body: {
                url: `${upstreamUrl}/v1`,
                api_url: `${upstreamUrl}/v1`,
                model: 'flux-schnell',
                prompt: 'lantern street',
                secret_id: responsesSecretId,
                strict_secret_id: true,
            },
        });
        await dispatchSdCustomOpenai(responsesCustomCtx);
        expect(responsesCustomCtx.errors).toHaveLength(0);
        expect(receivedRequests[0].headers.authorization).toBe('Bearer sk-bound-responses-key');
        expect(receivedRequests[0].body.strict_secret_id).toBeUndefined();

        // 4. Explicit MINIMAX secret_id resolves on dispatchSdChatImage via CHAT_CANDIDATE_SECRET_KEYS
        receivedRequests.length = 0;
        const minimaxChatCtx = makeTestCtx({
            directories,
            body: {
                model: 'minimax-multimodal-image',
                prompt: 'bamboo courtyard',
                api_url: `${upstreamUrl}/v1`,
                secret_id: minimaxSecretId,
                strict_secret_id: true,
            },
        });
        await dispatchSdChatImage(minimaxChatCtx);
        expect(minimaxChatCtx.errors).toHaveLength(0);
        expect(receivedRequests[0].headers.authorization).toBe('Bearer sk-bound-minimax-key');

        // 5. Direct mode (no secret_id) on dispatchSdOpenaiImage does NOT fall back to SECRET_KEYS.OPENAI_RESPONSES when SECRET_KEYS.OPENAI is empty
        const onlyResponsesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-oai-direct-only-'));
        try {
            const subDirs = { root: onlyResponsesDir, backups: onlyResponsesDir, userImages: directories.userImages };
            new SecretManager(subDirs).writeSecret(SECRET_KEYS.OPENAI_RESPONSES, 'sk-responses-active-only', 'Active Resp', { activate: true });
            receivedRequests.length = 0;
            const directOaiCtx = makeTestCtx({
                directories: subDirs,
                body: {
                    model: 'gpt-image-1',
                    prompt: 'direct mode check',
                    size: '1024x1024',
                    n: 1,
                },
            });
            await dispatchSdOpenaiImage(directOaiCtx);
            expect(directOaiCtx.errors).toHaveLength(1);
            expect(directOaiCtx.errors[0]).toMatchObject({ status: 400, code: 'secret_missing' });
            expect(receivedRequests).toHaveLength(0);
        } finally {
            fs.rmSync(onlyResponsesDir, { recursive: true, force: true });
        }

        // 6. CHAT_CANDIDATE_SECRET_KEYS covers every scalar CUSTOM_CREDENTIAL_KEYS bucket (including CLAUDE, AI21, COHERE, AZURE_OPENAI, WORKERS_AI) and excludes non-scalar account documents
        expect(Array.isArray(CHAT_CANDIDATE_SECRET_KEYS)).toBe(true);
        expect([...CHAT_CANDIDATE_SECRET_KEYS].sort()).toEqual([...CUSTOM_CREDENTIAL_KEYS].sort());
        expect(CHAT_CANDIDATE_SECRET_KEYS).not.toContain(SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT);
        expect(CHAT_CANDIDATE_SECRET_KEYS).not.toContain(SECRET_KEYS.MINIMAX_GROUP_ID);

        for (const [bucketKey, rawSecret] of [
            [SECRET_KEYS.CLAUDE, 'sk-ref-claude-bucket'],
            [SECRET_KEYS.AI21, 'sk-ref-ai21-bucket'],
            [SECRET_KEYS.COHERE, 'sk-ref-cohere-bucket'],
            [SECRET_KEYS.AZURE_OPENAI, 'sk-ref-azure-bucket'],
            [SECRET_KEYS.WORKERS_AI, 'sk-ref-workers-bucket'],
        ]) {
            const refSecretId = manager.writeSecret(bucketKey, rawSecret, `Ref ${bucketKey}`, { activate: false });

            // Resolves via includeAllChatKeys (chat_image / custom_openai) even without secret_key
            expect(resolveSdSecret(
                { body: { secret_id: refSecretId, strict_secret_id: true }, user: { directories } },
                [SECRET_KEYS.CUSTOM],
                { includeAllChatKeys: true },
            )).toBe(rawSecret);

            // Resolves on dispatchSdOpenaiImage when bound to a Custom profile carrying reference credential
            receivedRequests.length = 0;
            const oaiRefCtx = makeTestCtx({
                directories,
                body: {
                    model: 'gpt-image-1',
                    prompt: 'reference bucket image',
                    size: '1024x1024',
                    n: 1,
                    api_url: `${upstreamUrl}/v1`,
                    secret_id: refSecretId,
                    secret_key: bucketKey,
                    strict_secret_id: true,
                },
            });
            await dispatchSdOpenaiImage(oaiRefCtx);
            expect(oaiRefCtx.errors).toHaveLength(0);
            expect(receivedRequests[0].headers.authorization).toBe(`Bearer ${rawSecret}`);
            expect(receivedRequests[0].body.secret_key).toBeUndefined();
        }
        expect(stripInternalSdDispatchFields({ prompt: 'a', secret_id: 's', secret_key: 'api_key_claude' })).toEqual({ prompt: 'a' });
    });
});
