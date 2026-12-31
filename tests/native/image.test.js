import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';

import { AVATAR_HEIGHT, AVATAR_WIDTH } from '../../src/constants.js';
import { resetNativeBindingCache } from '../../src/native/binding.js';
import { getNativeImageEngine } from '../../src/native/image.js';
import {
    read as readCard,
    stripCharacterMetadata,
    writeWithMetadata,
} from '../../src/character-card-parser.js';
import { parseImageBuffer, processAvatarBuffer } from '../../src/characters/avatar.js';
import { router as avatarsRouter } from '../../src/endpoints/avatars.js';
import { generateThumbnail, router as thumbnailsRouter } from '../../src/endpoints/thumbnails.js';
import { generateImageMetadata, isAnimatedApng, isAnimatedWebP } from '../../src/endpoints/image-metadata.js';
import { router as staticRouter } from '../../src/users/static-router.js';
import { getConfigFilePath, reloadConfigCache, setConfigFilePath } from '../../src/util/config.js';
import { REPO_ROOT, resolveRequiredNativeAddonPath, withNativeAddonEnv } from './_addon.js';

const DEFAULT_CONFIG_PATH = path.join(REPO_ROOT, 'default/config.yaml');
const SEED_CARD_PNG = fs.readFileSync(path.join(REPO_ROOT, 'default/content/default_Seraphina.png'));
const TRANSPARENT_PNG = fs.readFileSync(path.join(REPO_ROOT, 'default/content/backgrounds/__transparent.png'));

// Valid 8x6 lossy VP8 WebP fixture (primarily #336699).
const WEBP_8X6 = Buffer.from([
    0x52, 0x49, 0x46, 0x46, 0x96, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
    0x56, 0x50, 0x38, 0x20, 0x8a, 0x00, 0x00, 0x00, 0x90, 0x03, 0x00, 0x9d,
    0x01, 0x2a, 0x08, 0x00, 0x06, 0x00, 0x00, 0x00, 0x00, 0x25, 0xb0, 0x02,
    0x74, 0xba, 0x01, 0xf8, 0x01, 0xfa, 0x80, 0x8b, 0x33, 0xf6, 0x00, 0xfd,
    0x33, 0xf4, 0x80, 0x06, 0x14, 0xbe, 0xca, 0xf9, 0x00, 0x00, 0xfe, 0xff,
    0xfd, 0xc1, 0x1b, 0x09, 0x1f, 0x53, 0x7d, 0xad, 0xff, 0x8d, 0x66, 0xf5,
    0x31, 0xff, 0xa4, 0x1b, 0xc7, 0x9b, 0xf7, 0x7f, 0xe7, 0xbf, 0xff, 0xef,
    0xff, 0xd2, 0x7a, 0x1d, 0xdb, 0x6a, 0x1c, 0x72, 0x1f, 0x10, 0x90, 0xfa,
    0x26, 0xff, 0xea, 0x0e, 0x1f, 0x83, 0x93, 0xbb, 0xfd, 0x39, 0xd5, 0xc6,
    0x77, 0xe7, 0x5b, 0xff, 0xc0, 0xee, 0xc7, 0x66, 0xd9, 0x3e, 0xff, 0x34,
    0x45, 0xf9, 0xff, 0xfd, 0x03, 0xff, 0xff, 0xb3, 0x5f, 0x2c, 0xb5, 0xb1,
    0x27, 0xf8, 0xdb, 0x57, 0xbb, 0xff, 0x6b, 0x47, 0x0f, 0xc9, 0xa8, 0xb9,
    0x37, 0x2d, 0x7d, 0xd7, 0x1f, 0x3f, 0xfe, 0x0d, 0xff, 0xfa, 0xa7, 0x20,
    0x00, 0x00,
]);

function makeMediaDirectories(rootDir) {
    const directories = {
        root: rootDir,
        characters: path.join(rootDir, 'characters'),
        backgrounds: path.join(rootDir, 'backgrounds'),
        avatars: path.join(rootDir, 'avatars'),
        thumbnails: path.join(rootDir, 'thumbnails'),
        thumbnailsBg: path.join(rootDir, 'thumbnails', 'bg'),
        thumbnailsAvatar: path.join(rootDir, 'thumbnails', 'avatar'),
        thumbnailsPersona: path.join(rootDir, 'thumbnails', 'persona'),
    };
    for (const dir of Object.values(directories)) {
        fs.mkdirSync(dir, { recursive: true });
    }
    return directories;
}

describe('native C++20 image engine parity and integration', () => {
    let addonPath;
    let prevAddonEnv;
    let prevDisableEnv;
    let prevConfigPath;
    let tempDir;

    beforeAll(() => {
        addonPath = resolveRequiredNativeAddonPath();
        prevConfigPath = getConfigFilePath();
        setConfigFilePath(DEFAULT_CONFIG_PATH);
        reloadConfigCache();
        prevAddonEnv = process.env.LUKER_NATIVE_ADDON;
        prevDisableEnv = process.env.LUKER_NATIVE_DISABLE;
        process.env.LUKER_NATIVE_ADDON = addonPath;
        delete process.env.LUKER_NATIVE_DISABLE;
        resetNativeBindingCache();
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-native-image-'));
    });

    afterAll(() => {
        if (prevConfigPath) {
            setConfigFilePath(prevConfigPath);
            reloadConfigCache();
        }
        if (prevAddonEnv === undefined) delete process.env.LUKER_NATIVE_ADDON;
        else process.env.LUKER_NATIVE_ADDON = prevAddonEnv;
        if (prevDisableEnv === undefined) delete process.env.LUKER_NATIVE_DISABLE;
        else process.env.LUKER_NATIVE_DISABLE = prevDisableEnv;
        resetNativeBindingCache();
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    test('character card PNG write, read, and strip match pure JS byte-for-byte across all modes', () => {
        const card = {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: {
                name: 'Seraphina',
                description: 'Unicode 漢字 日本語 🙂 & special chars <>&"',
                personality: 'Calm',
                scenario: 'Tower',
                first_mes: 'Hello.',
                mes_example: '<START>',
                creator_notes: 'Notes',
                system_prompt: '',
                post_history_instructions: '',
                alternate_greetings: ['Hi'],
                tags: ['native', 'cpp20'],
                creator: 'Author',
                character_version: '2.0',
                extensions: { nested: { flag: true } },
                nickname: 'Sera',
            },
        };
        const payload = JSON.stringify(card);

        for (const mode of ['v3', 'v3-compat', 'v2']) {
            const nativeResult = withNativeAddonEnv(true, addonPath, () => {
                expect(getNativeImageEngine()).not.toBeNull();
                const written = writeWithMetadata(SEED_CARD_PNG, payload, { parsedData: card, mode });
                return {
                    written,
                    read: readCard(written.buffer),
                    stripped: stripCharacterMetadata(written.buffer),
                };
            });

            const jsResult = withNativeAddonEnv(false, addonPath, () => {
                expect(getNativeImageEngine()).toBeNull();
                const written = writeWithMetadata(SEED_CARD_PNG, payload, { parsedData: card, mode });
                return {
                    written,
                    read: readCard(written.buffer),
                    stripped: stripCharacterMetadata(written.buffer),
                };
            });

            expect(nativeResult.written.preferredData).toBe(jsResult.written.preferredData);
            expect(nativeResult.written.buffer.equals(jsResult.written.buffer)).toBe(true);
            expect(nativeResult.read).toBe(jsResult.read);
            expect(nativeResult.stripped.equals(jsResult.stripped)).toBe(true);
        }
    });

    test('media pipeline handles PNG and WebP natively across processImageAsync, avatars, thumbnails, and metadata', async () => {
        const nativeImage = getNativeImageEngine();
        expect(nativeImage).not.toBeNull();

        // Async WebP resize + crop
        const asyncRes = await nativeImage.processImageAsync(WEBP_8X6, {
            crop: { x: 1, y: 1, width: 6, height: 4 },
            resize: { width: 32, height: 32, mode: 'cover' },
            format: 'png',
        });
        expect(asyncRes.width).toBe(32);
        expect(asyncRes.height).toBe(32);
        expect(nativeImage.isValidPng(asyncRes.buffer)).toBe(true);

        // Avatar crop/resize on WebP -> valid PNG
        const avatarPng = await parseImageBuffer(WEBP_8X6, {
            x: 0,
            y: 0,
            width: 6,
            height: 6,
            want_resize: true,
        });
        const probedAvatar = nativeImage.probeImage(avatarPng);
        expect(probedAvatar.format).toBe('png');
        expect(probedAvatar.width).toBe(AVATAR_WIDTH);
        expect(probedAvatar.height).toBe(AVATAR_HEIGHT);

        const uncroppedWebpAvatar = await processAvatarBuffer(WEBP_8X6);
        expect(nativeImage.probeImage(uncroppedWebpAvatar)).toEqual({
            format: 'png',
            width: 8,
            height: 6,
            isAnimated: false,
        });

        // Thumbnails generation for both PNG and WebP
        const directories = makeMediaDirectories(fs.mkdtempSync(path.join(tempDir, 'media-')));
        fs.writeFileSync(path.join(directories.characters, 'card.png'), SEED_CARD_PNG);
        fs.writeFileSync(path.join(directories.backgrounds, 'scene.webp'), WEBP_8X6);
        fs.writeFileSync(path.join(directories.backgrounds, 'trans.png'), TRANSPARENT_PNG);

        const avatarThumb = await generateThumbnail(directories, 'avatar', 'card.png', true);
        expect(avatarThumb.path).toBe(path.join(directories.thumbnailsAvatar, 'card.png'));
        expect(avatarThumb.aspectRatio).toBeCloseTo(400 / 600, 4);
        const thumbProbe = nativeImage.probeImage(fs.readFileSync(avatarThumb.path));
        expect(thumbProbe.format).toBe('webp');
        expect(thumbProbe.width).toBeGreaterThan(0);
        expect(thumbProbe.height).toBeGreaterThan(0);

        const webpBgThumb = await generateThumbnail(directories, 'bg', 'scene.webp', true);
        expect(webpBgThumb.path).toBe(path.join(directories.thumbnailsBg, 'scene.webp'));
        expect(webpBgThumb.aspectRatio).toBeCloseTo(8 / 6, 4);

        // Metadata probe + average color on WebP and PNG
        const webpMeta = await generateImageMetadata(path.join(directories.backgrounds, 'scene.webp'), 'bg');
        expect(webpMeta.aspectRatio).toBe(1.3333);
        expect(webpMeta.isAnimated).toBe(false);
        expect(webpMeta.dominantColor).toMatch(/^#[0-9a-f]{6}$/);
        expect(webpMeta.dominantColor).not.toBe('#808080');

        const pngMeta = await generateImageMetadata(path.join(directories.backgrounds, 'trans.png'), 'bg');
        expect(pngMeta.aspectRatio).toBe(1);
        expect(pngMeta.dominantColor).toBe('#000000');

        // Compact 12000x12000 valid PNG: probeImage succeeds, decode paths throw IMAGE_TOO_LARGE natively,
        // and image-metadata skips average color while preserving aspectRatio.
        const makeChunk = (type, data) => {
            const typeBuf = Buffer.from(type, 'ascii');
            const lenBuf = Buffer.alloc(4);
            lenBuf.writeUInt32BE(data.length, 0);
            const crcBuf = Buffer.alloc(4);
            crcBuf.writeUInt32BE(zlib.crc32(Buffer.concat([typeBuf, data])) >>> 0, 0);
            return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
        };
        const ihdr = Buffer.alloc(13);
        ihdr.writeUInt32BE(12000, 0);
        ihdr.writeUInt32BE(12000, 4);
        ihdr[8] = 1;
        ihdr[9] = 0;
        const bombPng = Buffer.concat([
            Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
            makeChunk('IHDR', ihdr),
            makeChunk('IDAT', zlib.deflateSync(Buffer.alloc((1 + Math.ceil(12000 / 8)) * 12000), { level: 9 })),
            makeChunk('IEND', Buffer.alloc(0)),
        ]);
        expect(nativeImage.probeImage(bombPng)).toEqual({
            format: 'png',
            width: 12000,
            height: 12000,
            isAnimated: false,
        });
        expect(() => nativeImage.averageColorHex(bombPng)).toThrow(/exceed maximum safe decode limit/i);
        let nativeLimitError = null;
        try {
            nativeImage.averageColorHex(bombPng);
        } catch (err) {
            nativeLimitError = err;
        }
        expect(nativeLimitError).toMatchObject({ code: 'IMAGE_TOO_LARGE' });
        await expect(nativeImage.processImageAsync(bombPng, { format: 'webp' })).rejects.toMatchObject({
            code: 'IMAGE_TOO_LARGE',
        });

        const bombBgFile = path.join(directories.backgrounds, 'pixel-bomb.png');
        fs.writeFileSync(bombBgFile, bombPng);
        const bombMeta = await generateImageMetadata(bombBgFile, 'bg');
        expect(bombMeta.aspectRatio).toBe(1);
        expect(bombMeta.dominantColor).toBeNull();

        // Async averageColorHexAsync matches synchronous averageColorHex and rejects corrupt images loudly
        await expect(nativeImage.averageColorHexAsync(WEBP_8X6)).resolves.toBe(nativeImage.averageColorHex(WEBP_8X6));
        const corruptFile = path.join(directories.backgrounds, 'corrupt.png');
        fs.writeFileSync(corruptFile, Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x01]));
        await expect(generateImageMetadata(corruptFile, 'bg')).rejects.toThrow();

        // APNG with >300-byte ancillary chunk before acTL is still detected as animated
        const bigTextChunk = makeChunk('tEXt', Buffer.from(`Comment\0${'x'.repeat(400)}`, 'latin1'));
        const actlChunk = makeChunk('acTL', Buffer.from([0, 0, 0, 2, 0, 0, 0, 0]));
        const ihdrEnd = 8 + 4 + 4 + 13 + 4;
        const deepApng = Buffer.concat([
            TRANSPARENT_PNG.subarray(0, ihdrEnd),
            bigTextChunk,
            actlChunk,
            TRANSPARENT_PNG.subarray(ihdrEnd),
        ]);
        expect(isAnimatedApng(deepApng)).toBe(true);
        expect(nativeImage.probeImage(deepApng).isAnimated).toBe(true);
        expect(isAnimatedWebP(WEBP_8X6)).toBe(false);
    });

    test('supports compressed zTXt/iTXt character card chunks, EXIF-oriented JPEGs, and native HTTP WebP variant negotiation', async () => {
        const nativeImage = getNativeImageEngine();
        expect(nativeImage).not.toBeNull();

        const makeChunk = (type, data) => {
            const typeBuf = Buffer.from(type, 'ascii');
            const lenBuf = Buffer.alloc(4);
            lenBuf.writeUInt32BE(data.length, 0);
            const crcBuf = Buffer.alloc(4);
            crcBuf.writeUInt32BE(zlib.crc32(Buffer.concat([typeBuf, data])) >>> 0, 0);
            return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
        };

        // 1. Compressed zTXt and iTXt card read & strip parity across native and JS paths
        const cardJson = JSON.stringify({ spec: 'chara_card_v3', spec_version: '3.0', data: { name: 'CompressedSera' } });
        const b64 = Buffer.from(cardJson, 'utf8').toString('base64');
        const ztxtChunk = makeChunk('zTXt', Buffer.concat([
            Buffer.from('chara\0\0', 'latin1'),
            zlib.deflateSync(Buffer.from(b64, 'latin1')),
        ]));
        const itxtChunk = makeChunk('iTXt', Buffer.concat([
            Buffer.from('ccv3\0\x01\x00\0\0', 'latin1'),
            zlib.deflateSync(Buffer.from(b64, 'latin1')),
        ]));
        const baseClean = stripCharacterMetadata(SEED_CARD_PNG);
        const compressedCardPng = Buffer.concat([
            baseClean.subarray(0, baseClean.length - 12),
            ztxtChunk,
            itxtChunk,
            baseClean.subarray(baseClean.length - 12),
        ]);

        const nativeRead = withNativeAddonEnv(true, addonPath, () => readCard(compressedCardPng));
        const jsRead = withNativeAddonEnv(false, addonPath, () => readCard(compressedCardPng));
        expect(nativeRead).toBe(cardJson);
        expect(jsRead).toBe(cardJson);

        const nativeStripped = withNativeAddonEnv(true, addonPath, () => stripCharacterMetadata(compressedCardPng));
        const jsStripped = withNativeAddonEnv(false, addonPath, () => stripCharacterMetadata(compressedCardPng));
        expect(nativeStripped.equals(baseClean)).toBe(true);
        expect(jsStripped.equals(baseClean)).toBe(true);

        // 2. EXIF Orientation 6 (90 deg CW, little-endian "II" TIFF) JPEG probe + decode
        const rawJpg = nativeImage.processImage(WEBP_8X6, { format: 'jpeg', quality: 92 }).buffer;
        const app1LittleEndianOrient6 = Buffer.from([
            0xFF, 0xE1, 0x00, 0x1E,
            0x45, 0x78, 0x69, 0x66, 0x00, 0x00,
            0x49, 0x49, 0x2A, 0x00, 0x08, 0x00, 0x00, 0x00,
            0x01, 0x00,
            0x12, 0x01, 0x03, 0x00, 0x01, 0x00, 0x00, 0x00, 0x06, 0x00, 0x00, 0x00,
        ]);
        const exifJpg = Buffer.concat([rawJpg.subarray(0, 2), app1LittleEndianOrient6, rawJpg.subarray(2)]);
        expect(nativeImage.probeImage(exifJpg)).toEqual({
            format: 'jpeg',
            width: 6,
            height: 8,
            isAnimated: false,
        });
        const decodedExif = await nativeImage.processImageAsync(exifJpg, { format: 'png' });
        expect(decodedExif.width).toBe(6);
        expect(decodedExif.height).toBe(8);

        // 3. Native HTTP WebP variant negotiation on static-router & thumbnails
        const variantRoot = fs.mkdtempSync(path.join(tempDir, 'native-variants-'));
        const dirs = {
            ...makeMediaDirectories(variantRoot),
            assets: path.join(variantRoot, 'assets'),
            userImages: path.join(variantRoot, 'user', 'images'),
            files: path.join(variantRoot, 'user', 'files'),
            fonts: path.join(variantRoot, 'user', 'fonts'),
            extensions: path.join(variantRoot, 'extensions'),
        };
        for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
        const beachPng = fs.readFileSync(path.join(REPO_ROOT, 'default/content/backgrounds/landscape beach day.png'));
        fs.writeFileSync(path.join(dirs.backgrounds, 'beach.png'), beachPng);
        fs.writeFileSync(path.join(dirs.characters, 'card.png'), SEED_CARD_PNG);

        const app = express();
        app.use((req, _res, next) => {
            req.user = { directories: dirs };
            next();
        });
        app.use('/', staticRouter);
        app.use('/thumbnail', thumbnailsRouter);

        const binaryParser = (res, cb) => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => cb(null, Buffer.concat(chunks)));
        };

        const variantRes = await request(app)
            .get('/backgrounds/beach.png?w=500')
            .set('Accept', 'image/webp,*/*;q=0.8')
            .buffer(true)
            .parse(binaryParser)
            .expect(200);
        expect(variantRes.headers['content-type']).toMatch(/^image\/webp\b/);
        const probedVariant = nativeImage.probeImage(variantRes.body);
        expect(probedVariant.format).toBe('webp');
        expect(probedVariant.width).toBe(640);

        await request(app)
            .get('/backgrounds/beach.png?w=500')
            .set('Accept', 'image/webp,*/*;q=0.8')
            .set('If-None-Match', variantRes.headers.etag)
            .expect(304);
    });

    test('Express /api/avatars upload and copy routes process WebP, corrupt uploads, character cards, and thumbnails natively', async () => {
        const nativeImage = getNativeImageEngine();
        expect(nativeImage).not.toBeNull();

        const routeRoot = fs.mkdtempSync(path.join(tempDir, 'avatars-route-'));
        const directories = makeMediaDirectories(routeRoot);
        const uploadsDir = path.join(routeRoot, 'uploads');
        fs.mkdirSync(uploadsDir, { recursive: true });

        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            req.user = { directories };
            if (req.path === '/api/avatars/upload' && req.headers['x-test-upload-file']) {
                req.file = {
                    destination: uploadsDir,
                    filename: String(req.headers['x-test-upload-file']),
                };
            }
            next();
        });
        app.use('/api/avatars', avatarsRouter);

        // Upload WebP avatar -> converted natively to PNG
        fs.writeFileSync(path.join(uploadsDir, 'up.webp'), WEBP_8X6);
        const uploadRes = await request(app)
            .post('/api/avatars/upload')
            .set('x-test-upload-file', 'up.webp')
            .send({ overwrite_name: 'persona-webp.png' })
            .expect(200);
        expect(uploadRes.body.path).toBe('persona-webp.png');
        const uploadedPng = fs.readFileSync(path.join(directories.avatars, 'persona-webp.png'));
        expect(nativeImage.probeImage(uploadedPng)).toEqual({
            format: 'png',
            width: 8,
            height: 6,
            isAnimated: false,
        });

        // Upload corrupt non-image -> returns 400 loudly (no silent fallback)
        fs.writeFileSync(path.join(uploadsDir, 'bad.bin'), Buffer.from('not-an-image'));
        await request(app)
            .post('/api/avatars/upload')
            .set('x-test-upload-file', 'bad.bin')
            .send({ overwrite_name: 'bad.png' })
            .expect(400);

        // Copy character PNG strips card metadata natively
        const cardWithMeta = writeWithMetadata(
            SEED_CARD_PNG,
            JSON.stringify({ spec: 'chara_card_v3', spec_version: '3.0', data: { name: 'Secret' } }),
        ).buffer;
        fs.writeFileSync(path.join(directories.characters, 'with-meta.png'), cardWithMeta);
        const copyCharRes = await request(app)
            .post('/api/avatars/copy')
            .send({ sourceType: 'character', sourceFileName: 'with-meta.png', targetBaseName: 'clean-copy' })
            .expect(200);
        const copiedBytes = fs.readFileSync(path.join(directories.avatars, copyCharRes.body.fileName));
        expect(() => readCard(copiedBytes)).toThrow(/No PNG metadata/);

        // Copy JPEG persona thumbnail to .png transcodes natively
        const jpgThumb = nativeImage.processImage(WEBP_8X6, { format: 'jpeg', quality: 90 }).buffer;
        fs.writeFileSync(path.join(directories.thumbnailsPersona, 'thumb.jpg'), jpgThumb);
        const copyThumbRes = await request(app)
            .post('/api/avatars/copy')
            .send({ sourceType: 'thumbnail', sourceFileName: 'thumb.jpg', targetBaseName: 'from-thumb.png' })
            .expect(200);
        const transcoded = fs.readFileSync(path.join(directories.avatars, copyThumbRes.body.fileName));
        expect(nativeImage.probeImage(transcoded).format).toBe('png');
    });

    test('works end-to-end under node --jitless for WebP decoding, thumbnails, avatars, metadata, and card PNGs', () => {
        const script = `
            import fs from 'node:fs';
            import os from 'node:os';
            import path from 'node:path';
            import { HAS_WASM } from './src/runtime-capabilities.js';
            import { setConfigFilePath } from './src/util/config.js';
            import { AVATAR_WIDTH, AVATAR_HEIGHT } from './src/constants.js';
            import { getNativeImageEngine } from './src/native/image.js';
            import { read, writeWithMetadata, stripCharacterMetadata } from './src/character-card-parser.js';
            import { parseImageBuffer } from './src/characters/avatar.js';

            if (HAS_WASM !== false) throw new Error('Expected HAS_WASM === false under --jitless');
            setConfigFilePath(path.resolve('default/config.yaml'));
            const { generateThumbnail } = await import('./src/endpoints/thumbnails.js');
            const { generateImageMetadata } = await import('./src/endpoints/image-metadata.js');

            const nativeImage = getNativeImageEngine();
            if (!nativeImage) throw new Error('Expected native image engine to load under --jitless');

            const webp = Buffer.from(${JSON.stringify(Array.from(WEBP_8X6))});
            const seed = fs.readFileSync('default/content/default_Seraphina.png');

            const cardJson = JSON.stringify({ spec: 'chara_card_v3', spec_version: '3.0', data: { name: 'JitlessCard' } });
            const { buffer: cardPng } = writeWithMetadata(seed, cardJson);
            if (JSON.parse(read(cardPng)).data.name !== 'JitlessCard') throw new Error('Card roundtrip mismatch');
            stripCharacterMetadata(cardPng);

            const avatarPng = await parseImageBuffer(webp, { x: 0, y: 0, width: 6, height: 4, want_resize: true });
            const probedAvatar = nativeImage.probeImage(avatarPng);
            if (probedAvatar.format !== 'png' || probedAvatar.width !== AVATAR_WIDTH || probedAvatar.height !== AVATAR_HEIGHT) {
                throw new Error('Unexpected avatar output: ' + JSON.stringify(probedAvatar));
            }

            const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-jitless-img-'));
            try {
                const dirs = {
                    root: tmp,
                    characters: path.join(tmp, 'characters'),
                    backgrounds: path.join(tmp, 'backgrounds'),
                    avatars: path.join(tmp, 'avatars'),
                    thumbnails: path.join(tmp, 'thumbnails'),
                    thumbnailsBg: path.join(tmp, 'thumbnails', 'bg'),
                    thumbnailsAvatar: path.join(tmp, 'thumbnails', 'avatar'),
                    thumbnailsPersona: path.join(tmp, 'thumbnails', 'persona'),
                };
                for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
                const webpFile = path.join(dirs.backgrounds, 'sample.webp');
                fs.writeFileSync(webpFile, webp);

                const thumb = await generateThumbnail(dirs, 'bg', 'sample.webp', true);
                if (!thumb.path || !fs.existsSync(thumb.path)) throw new Error('WebP thumbnail failed under --jitless');

                const meta = await generateImageMetadata(webpFile, 'bg');
                if (meta.dominantColor === '#808080') throw new Error('Expected real WebP dominantColor under --jitless');

                console.log(JSON.stringify({ ok: true, dominantColor: meta.dominantColor, thumbAspect: thumb.aspectRatio }));
            } finally {
                fs.rmSync(tmp, { recursive: true, force: true });
            }
        `;

        const childEnv = { ...process.env, LUKER_NATIVE_ADDON: addonPath };
        delete childEnv.LUKER_NATIVE_DISABLE;

        const output = execFileSync(process.execPath, ['--jitless', '--input-type=module', '-e', script], {
            cwd: REPO_ROOT,
            env: childEnv,
            encoding: 'utf8',
        });
        const parsed = JSON.parse(output.trim().split('\n').pop());
        expect(parsed.ok).toBe(true);
        expect(parsed.dominantColor).toMatch(/^#[0-9a-f]{6}$/);
        expect(parsed.thumbAspect).toBeCloseTo(8 / 6, 4);
    });
});
