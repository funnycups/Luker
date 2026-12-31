import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { Buffer } from 'node:buffer';
import fetch from '../src/net/fetch.js';

import { Jimp, JimpMime } from '../src/jimp.js';
import { resolveRequestSecret, SECRET_KEYS, writeSecret } from '../src/endpoints/secrets.js';
import {
    bucketImageForNovelV5DirectorRef,
    buildNovelGenerationPayload,
    dispatchSdNovelImage,
    encodeNovelUpstreamRequest,
} from '../src/luker-dispatch/providers/sd/novel-image.js';

async function makeSolidPngBuffer(width, height, color = 0x3366ccff) {
    const img = new Jimp({ width, height, color });
    return Buffer.from(await img.getBuffer(JimpMime.png));
}

function makeZipWithPng(pngBuffer) {
    const nameBuf = Buffer.from('image_0.png', 'utf8');
    const crc = zlib.crc32(pngBuffer) >>> 0;
    const size = pngBuffer.length;

    const localHeader = Buffer.alloc(30 + nameBuf.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(size, 18);
    localHeader.writeUInt32LE(size, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    nameBuf.copy(localHeader, 30);

    const centralOffset = localHeader.length + size;
    const centralHeader = Buffer.alloc(46 + nameBuf.length);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(size, 20);
    centralHeader.writeUInt32LE(size, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(0, 42);
    nameBuf.copy(centralHeader, 46);

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(centralHeader.length, 12);
    eocd.writeUInt32LE(centralOffset, 16);
    eocd.writeUInt16LE(0, 20);

    return Buffer.concat([localHeader, pngBuffer, centralHeader, eocd]);
}

function parseMultipartParts(rawBuffer, contentType) {
    const match = /boundary=([^\s;]+)/i.exec(String(contentType || ''));
    if (!match) {
        throw new Error(`Missing multipart boundary in content-type: ${contentType}`);
    }
    const boundary = match[1].replace(/^"|"$/g, '');
    const delimiter = Buffer.from(`--${boundary}`);
    const parts = new Map();

    let offset = rawBuffer.indexOf(delimiter);
    while (offset !== -1) {
        offset += delimiter.length;
        if (rawBuffer.subarray(offset, offset + 2).toString('utf8') === '--') {
            break;
        }
        if (rawBuffer.subarray(offset, offset + 2).toString('utf8') === '\r\n') {
            offset += 2;
        }
        const nextOffset = rawBuffer.indexOf(delimiter, offset);
        if (nextOffset === -1) {
            break;
        }
        const partBuf = rawBuffer.subarray(offset, nextOffset - 2); // trim trailing CRLF
        const headerEnd = partBuf.indexOf(Buffer.from('\r\n\r\n'));
        if (headerEnd !== -1) {
            const headerText = partBuf.subarray(0, headerEnd).toString('utf8');
            const bodyBuf = partBuf.subarray(headerEnd + 4);
            const nameMatch = /name="([^"]+)"/i.exec(headerText);
            const ctMatch = /content-type:\s*([^\r\n]+)/i.exec(headerText);
            if (nameMatch) {
                parts.set(nameMatch[1], {
                    contentType: ctMatch ? ctMatch[1].trim() : '',
                    body: bodyBuf,
                });
            }
        }
        offset = nextOffset;
    }
    return parts;
}

function makeDispatchCtx({ directories, body, controllers }) {
    const chunks = [];
    const errors = [];
    const heads = [];
    const controller = new AbortController();
    controllers?.add(controller);
    return {
        body,
        user: { handle: 'default-user', directories, profile: { handle: 'default-user' } },
        signal: controller.signal,
        fetch,
        secrets: {
            read: (key, opts) => resolveRequestSecret({ body, user: { directories } }, key, opts),
        },
        inspection: {
            startImage() {},
            attach() {},
            completeImage() {},
            failImage() {},
        },
        emit: {
            head(h) { heads.push(h); },
            chunk(b) { chunks.push(Buffer.from(b)); },
            end() {},
            error(e) { errors.push(e); },
        },
        readTextOutput() {
            return Buffer.concat(chunks).toString('utf8');
        },
        errors,
        heads,
    };
}

describe('NovelAI Diffusion V5 protocol and Precise Reference compatibility', () => {
    let tmpRoot;
    let directories;
    let upstreamServer;
    let upstreamUrl;
    let capturedRequests;
    let samplePng;
    let sampleZip;
    let activeControllers;

    beforeAll(async () => {
        capturedRequests = [];
        samplePng = await makeSolidPngBuffer(64, 64, 0x22aa88ff);
        sampleZip = makeZipWithPng(samplePng);

        upstreamServer = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', c => chunks.push(c));
            req.on('end', () => {
                const rawBody = Buffer.concat(chunks);
                capturedRequests.push({
                    url: req.url,
                    headers: req.headers,
                    rawBody,
                });
                if (req.url === '/ai/generate-image') {
                    res.writeHead(200, { 'Content-Type': 'application/zip', 'Connection': 'close' });
                    res.end(sampleZip);
                    return;
                }
                res.writeHead(404, { 'Connection': 'close' });
                res.end('not found');
            });
        });
        await new Promise(resolve => upstreamServer.listen(0, '127.0.0.1', resolve));
        upstreamUrl = `http://127.0.0.1:${upstreamServer.address().port}`;
    });

    afterAll(async () => {
        upstreamServer.closeAllConnections?.();
        await new Promise(resolve => upstreamServer.close(resolve));
    });

    beforeEach(() => {
        capturedRequests.length = 0;
        activeControllers = new Set();
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-nai-v5-'));
        directories = {
            root: tmpRoot,
            userImages: path.join(tmpRoot, 'user', 'images'),
            characters: path.join(tmpRoot, 'characters'),
            avatars: path.join(tmpRoot, 'User Avatars'),
        };
        fs.mkdirSync(path.join(directories.userImages, '_references'), { recursive: true });
        fs.mkdirSync(path.join(directories.userImages, '_style_references'), { recursive: true });
        writeSecret(directories, SECRET_KEYS.NOVEL, 'nai-v5-test-token');
    });

    afterEach(() => {
        for (const controller of activeControllers) {
            controller.abort();
        }
        activeControllers.clear();
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    test.each([
        ['portrait 1:2', 32, 64, 704, 1408],
        ['landscape 2:1', 64, 32, 1408, 704],
        ['square 1:1', 48, 48, 1024, 1024],
        ['extreme wide 64:1', 64, 1, 4096, 256],
    ])('bucketImageForNovelV5DirectorRef crops %s (%dx%d) into %dx%d while preserving alpha', async (_label, inW, inH, outW, outH) => {
        const rgbaColor = 0xff000040;
        const inputBuf = await makeSolidPngBuffer(inW, inH, rgbaColor);
        const outB64 = await bucketImageForNovelV5DirectorRef(inputBuf);
        const outImg = await Jimp.read(Buffer.from(outB64, 'base64'));
        expect([outImg.bitmap.width, outImg.bitmap.height]).toEqual([outW, outH]);
        expect(outImg.getPixelColor(0, 0)).toBe(rgbaColor);
    });

    test('bucketImageForNovelV5DirectorRef center-crops overflow sides instead of letterboxing', async () => {
        const strip = new Jimp({ width: 64, height: 1, color: 0xff0000ff });
        for (let x = 20; x < 44; x++) {
            strip.setPixelColor(0x0000ffff, x, 0);
        }
        const stripBuf = Buffer.from(await strip.getBuffer(JimpMime.png));
        const outB64 = await bucketImageForNovelV5DirectorRef(stripBuf);
        const outImg = await Jimp.read(Buffer.from(outB64, 'base64'));
        expect([outImg.bitmap.width, outImg.bitmap.height]).toEqual([4096, 256]);
        expect(outImg.getPixelColor(0, 0)).toBe(0x0000ffff);
        expect(outImg.getPixelColor(outImg.bitmap.width - 1, 0)).toBe(0x0000ffff);
    });

    test('buildNovelGenerationPayload builds params_version 4 for V5 Full and Curated without references', async () => {
        for (const model of ['nai-diffusion-5-full', 'nai-diffusion-5-curated']) {
            const payload = await buildNovelGenerationPayload({
                directories,
                body: {
                    model,
                    prompt: '1girl, solo, starry sky',
                    negative_prompt: 'lowres',
                    width: 832,
                    height: 1216,
                    steps: 28,
                    scale: 5.5,
                    sm: true,
                    sm_dyn: true,
                    variety_boost: true,
                },
                fetchFn: fetch,
                key: 'nai-v5-test-token',
                imageBaseUrl: upstreamUrl,
            });
            expect(payload.model).toBe(model);
            expect(payload.parameters.params_version).toBe(4);
            expect(payload.parameters.sm).toBe(false);
            expect(payload.parameters.sm_dyn).toBe(false);
            expect(payload.parameters.skip_cfg_above_sigma).toBeNull();
            expect(payload.parameters.ucPreset).toBeUndefined();
            expect(payload.parameters.qualityToggle).toBeUndefined();
            expect(payload.parameters.ucPresetId).toBe('none');
            expect(payload.parameters.qualityPresetId).toBe('none');
            expect(payload.parameters.image_format).toBe('png');
            expect(payload.parameters.v4_prompt.caption.base_caption).toBe('1girl, solo, starry sky');
        }
    });

    test('buildNovelGenerationPayload preserves V5 Precise Reference order, modes, preferSameOutfit, strengths > 2, and zero secondary strength', async () => {
        const refImg = await makeSolidPngBuffer(64, 64, 0x4488ccff);
        const refPath = path.join(directories.userImages, '_references', 'char.png');
        fs.writeFileSync(refPath, refImg);
        const inlineDataUrl = `data:image/png;base64,${refImg.toString('base64')}`;

        const payload = await buildNovelGenerationPayload({
            directories,
            body: {
                model: 'nai-diffusion-5-full',
                prompt: '2girls, cafe',
                width: 832,
                height: 1216,
                references: [
                    { imagePath: '/user/images/_references/char.png', role: 'character', strength: 1.5, preferSameOutfit: false, fidelity: 0.2 },
                    { image: inlineDataUrl, role: 'character', strength: 2.5, preferSameOutfit: true, fidelity: 0.3 },
                    { image: refImg.toString('base64'), role: 'character', styleAware: true, preferSameOutfit: false, strength: 3.25 },
                    { imagePath: '/user/images/_references/char.png', role: 'character', styleAware: true, preferSameOutfit: true, strength: 4.5 },
                    { imagePath: '/user/images/_references/char.png', role: 'style', strength: 0.85 },
                    { imagePath: '/user/images/_references/char.png', role: 'outfit', strength: 1.2 },
                ],
            },
            fetchFn: fetch,
            key: 'nai-v5-test-token',
            imageBaseUrl: upstreamUrl,
        });

        expect(payload.parameters.params_version).toBe(4);
        expect(payload.parameters.reference_image_multiple).toEqual([]);
        expect(payload.parameters.director_reference_images).toHaveLength(6);
        expect(payload.parameters.director_reference_descriptions).toEqual([
            { caption: { base_caption: 'character', char_captions: [] }, legacy_uc: false },
            { caption: { base_caption: 'character_mainoutfit', char_captions: [] }, legacy_uc: false },
            { caption: { base_caption: 'character&style_anyoutfit', char_captions: [] }, legacy_uc: false },
            { caption: { base_caption: 'character&style', char_captions: [] }, legacy_uc: false },
            { caption: { base_caption: 'style', char_captions: [] }, legacy_uc: false },
            { caption: { base_caption: 'costume', char_captions: [] }, legacy_uc: false },
        ]);
        expect(payload.parameters.director_reference_strength_values).toEqual([1.5, 2.5, 3.25, 4.5, 0.85, 1.2]);
        expect(payload.parameters.director_reference_secondary_strength_values).toEqual([0, 0, 0, 0, 0, 0]);
        expect(payload.parameters.director_reference_information_extracted).toEqual([1, 1, 1, 1, 1, 1]);
    });

    test('buildNovelGenerationPayload preserves raw official parameters.director_reference_* on V5 and rejects mismatched lengths or >16 refs', async () => {
        const imgA = await makeSolidPngBuffer(48, 48, 0xaa2244ff);
        const imgB = await makeSolidPngBuffer(48, 96, 0x22aa44ff);

        const payload = await buildNovelGenerationPayload({
            directories,
            body: {
                model: 'nai-diffusion-5-full',
                prompt: '2girls, rooftop',
                parameters: {
                    director_reference_images: [imgA.toString('base64'), imgB.toString('base64')],
                    director_reference_descriptions: [
                        { caption: { base_caption: 'character_mainoutfit', char_captions: [] }, legacy_uc: false },
                        { caption: { base_caption: 'costume', char_captions: [] }, legacy_uc: false },
                    ],
                    director_reference_strength_values: [1.0, 2.0],
                },
            },
            fetchFn: fetch,
            key: 'nai-v5-test-token',
            imageBaseUrl: upstreamUrl,
        });

        expect(payload.parameters.params_version).toBe(4);
        expect(payload.parameters.director_reference_images).toHaveLength(2);
        expect(payload.parameters.director_reference_descriptions.map(d => d.caption.base_caption)).toEqual([
            'character_mainoutfit',
            'costume',
        ]);
        expect(payload.parameters.director_reference_strength_values).toEqual([1, 2]);
        expect(payload.parameters.director_reference_secondary_strength_values).toEqual([0, 0]);
        expect(payload.parameters.director_reference_information_extracted).toEqual([1, 1]);

        await expect(buildNovelGenerationPayload({
            directories,
            body: {
                model: 'nai-diffusion-5-curated',
                prompt: 'too many',
                parameters: {
                    director_reference_images: Array.from({ length: 17 }, () => imgA.toString('base64')),
                },
            },
            fetchFn: fetch,
            key: 'nai-v5-test-token',
            imageBaseUrl: upstreamUrl,
        })).rejects.toThrow(/at most 16/i);

        await expect(buildNovelGenerationPayload({
            directories,
            body: {
                model: 'nai-diffusion-5-full',
                prompt: 'mismatch',
                parameters: {
                    director_reference_images: [imgA.toString('base64'), imgB.toString('base64')],
                    director_reference_strength_values: [1.0],
                },
            },
            fetchFn: fetch,
            key: 'nai-v5-test-token',
            imageBaseUrl: upstreamUrl,
        })).rejects.toThrow(/length/i);
    });

    test('V5 Full Medium Effort enforces fixed steps/sampler/cfg_rescale and rejects Precise Reference; V4.5 rejects outfit references', async () => {
        const refImg = await makeSolidPngBuffer(48, 48);
        const mediumPayload = await buildNovelGenerationPayload({
            directories,
            body: {
                model: 'nai-diffusion-5-full-medium',
                prompt: '1girl, meadow',
                steps: 28,
                sampler: 'k_euler',
                cfg_rescale: 0.4,
            },
            fetchFn: fetch,
            key: 'nai-v5-test-token',
            imageBaseUrl: upstreamUrl,
        });
        expect(mediumPayload.parameters.params_version).toBe(4);
        expect(mediumPayload.parameters.steps).toBe(14);
        expect(mediumPayload.parameters.sampler).toBe('k_euler_ancestral');
        expect(mediumPayload.parameters.cfg_rescale).toBe(0);

        await expect(buildNovelGenerationPayload({
            directories,
            body: {
                model: 'nai-diffusion-5-full-medium',
                prompt: '1girl',
                references: [{ image: refImg.toString('base64'), role: 'character' }],
            },
            fetchFn: fetch,
            key: 'nai-v5-test-token',
            imageBaseUrl: upstreamUrl,
        })).rejects.toThrow(/nai-diffusion-5-full/i);

        await expect(buildNovelGenerationPayload({
            directories,
            body: {
                model: 'nai-diffusion-4-5-full',
                prompt: '1girl',
                references: [{ image: refImg.toString('base64'), role: 'outfit' }],
            },
            fetchFn: fetch,
            key: 'nai-v5-test-token',
            imageBaseUrl: upstreamUrl,
        })).rejects.toThrow(/V5/i);
    });

    test('dispatchSdNovelImage sends official V5 multipart form with director_reference_images_cached and img2img image part', async () => {
        const ref1 = await makeSolidPngBuffer(48, 48, 0x114488ff);
        const ref2 = await makeSolidPngBuffer(48, 96, 0x884411ff);
        const srcImg = await makeSolidPngBuffer(64, 64, 0x226622ff);

        const ctx = makeDispatchCtx({
            directories,
            controllers: activeControllers,
            body: {
                model: 'nai-diffusion-5-full',
                novel_url: upstreamUrl,
                prompt: '2girls, cherry blossoms',
                width: 832,
                height: 1216,
                references: [
                    { image: ref1.toString('base64'), role: 'character', strength: 1.0, preferSameOutfit: true },
                    { image: ref2.toString('base64'), role: 'outfit', strength: 0.9 },
                    { image: srcImg.toString('base64'), role: 'source', strength: 0.5 },
                ],
            },
        });

        await dispatchSdNovelImage(ctx);
        expect(ctx.errors).toHaveLength(0);
        expect(ctx.readTextOutput()).toBe(samplePng.toString('base64'));
        expect(capturedRequests).toHaveLength(1);

        const req = capturedRequests[0];
        expect(req.headers.authorization).toBe('Bearer nai-v5-test-token');
        expect(req.headers['content-type']).toMatch(/^multipart\/form-data; boundary=/i);

        const parts = parseMultipartParts(req.rawBody, req.headers['content-type']);
        expect(parts.has('request')).toBe(true);
        expect(parts.get('request').contentType).toBe('application/json');
        expect(parts.has('director_ref_0')).toBe(true);
        expect(parts.has('director_ref_1')).toBe(true);
        expect(parts.has('image')).toBe(true);

        const parsedRequest = JSON.parse(parts.get('request').body.toString('utf8'));
        expect(parsedRequest.model).toBe('nai-diffusion-5-full');
        expect(parsedRequest.action).toBe('img2img');
        expect(parsedRequest.parameters.params_version).toBe(4);
        expect(parsedRequest.parameters.director_reference_images).toBeUndefined();
        expect(parsedRequest.parameters.director_reference_images_cached).toHaveLength(2);
        expect(parsedRequest.parameters.director_reference_images_cached[0].data).toBe('director_ref_0');
        expect(parsedRequest.parameters.director_reference_images_cached[1].data).toBe('director_ref_1');
        expect(parsedRequest.parameters.director_reference_images_cached[0].cache_secret_key).toMatch(/^[a-f0-9]{64}$/);
        expect(parsedRequest.parameters.image).toBe('image');
        expect(parsedRequest.parameters.image_cache_secret_key).toMatch(/^[a-f0-9]{64}$/);
        expect(parsedRequest.parameters.director_reference_descriptions.map(d => d.caption.base_caption)).toEqual([
            'character_mainoutfit',
            'costume',
        ]);

        // Verify direct helper encodes non-image V5 requests as JSON
        const plainPayload = await buildNovelGenerationPayload({
            directories,
            body: { model: 'nai-diffusion-5-curated', prompt: '1girl' },
            fetchFn: fetch,
            key: 'nai-v5-test-token',
            imageBaseUrl: upstreamUrl,
        });
        const plainEncoded = encodeNovelUpstreamRequest(plainPayload);
        expect(plainEncoded.headers['Content-Type']).toBe('application/json');

        // Duplicate images reuse a single multipart binary part while preserving ordered cached entries
        const dupPayload = await buildNovelGenerationPayload({
            directories,
            body: {
                model: 'nai-diffusion-5-full',
                prompt: '1girl',
                references: [
                    { image: ref1.toString('base64'), role: 'character', strength: 1.0 },
                    { image: ref1.toString('base64'), role: 'style', strength: 0.6 },
                ],
            },
            fetchFn: fetch,
            key: 'nai-v5-test-token',
            imageBaseUrl: upstreamUrl,
        });
        const dupEncoded = encodeNovelUpstreamRequest(dupPayload);
        const dupParts = parseMultipartParts(dupEncoded.body, dupEncoded.headers['Content-Type']);
        expect([...dupParts.keys()].sort()).toEqual(['director_ref_0', 'request']);
        const dupReq = JSON.parse(dupParts.get('request').body.toString('utf8'));
        expect(dupReq.parameters.director_reference_images_cached.map(e => e.data)).toEqual(['director_ref_0', 'director_ref_0']);

        // V5 rejects raw Vibe Transfer parameters rather than silently ignoring them
        await expect(buildNovelGenerationPayload({
            directories,
            body: {
                model: 'nai-diffusion-5-full',
                prompt: '1girl',
                parameters: { reference_image_multiple: ['encoded-vibe'] },
            },
            fetchFn: fetch,
            key: 'nai-v5-test-token',
            imageBaseUrl: upstreamUrl,
        })).rejects.toThrow(/does not support Vibe Transfer/i);
    });
});
