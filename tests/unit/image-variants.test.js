import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import { afterAll, beforeAll, describe, expect, jest, test } from '@jest/globals';
import express from 'express';
import { imageSize as sizeOf } from 'image-size';
import request from 'supertest';

import '../../src/fetch-patch.js';
// Pre-link zod before src/jimp.js concurrently imports all four @jimp/wasm-* codecs under Jest VM modules.
import 'zod';
import { read as readCard, writeWithMetadata } from '../../src/character-card-parser.js';
import { generateThumbnail, router as thumbnailsRouter } from '../../src/endpoints/thumbnails.js';
import {
    ImagePixelLimitError,
    assertImageWithinPixelBudget,
    inspectImagePixelBudget,
    resolveImageDecodePixelBudget,
} from '../../src/media/image-limits.js';
import {
    acceptsWebp,
    buildVariantEtag,
    encodeImageBuffer,
    getWebpQuality,
    pickWidthBucket,
} from '../../src/media/image-variants.js';
import { resetNativeBindingCache } from '../../src/native/binding.js';
import { getNativeImageEngine, sniffNativeImageFormat } from '../../src/native/image.js';
import { router as staticRouter } from '../../src/users/static-router.js';
import { getConfigFilePath, reloadConfigCache, setConfigFilePath } from '../../src/util/config.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_CONFIG_PATH = path.join(REPO_ROOT, 'default/config.yaml');

const SEED_CARD_PNG = fs.readFileSync(path.join(REPO_ROOT, 'default/content/default_Seraphina.png'));
const BEACH_PNG = fs.readFileSync(path.join(REPO_ROOT, 'default/content/backgrounds/landscape beach day.png'));
const BEDROOM_JPG = fs.readFileSync(path.join(REPO_ROOT, 'default/content/backgrounds/bedroom clean.jpg'));
const TRANSPARENT_PNG = fs.readFileSync(path.join(REPO_ROOT, 'default/content/backgrounds/__transparent.png'));

// Valid 8x6 static lossy VP8 WebP fixture.
const STATIC_WEBP_8X6 = Buffer.from([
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

// Minimal animated WebP header containing VP8X + ANIM chunks (must bypass transcoding verbatim).
const ANIMATED_WEBP_BYTES = Buffer.from([
    0x52, 0x49, 0x46, 0x46, 0x26, 0x00, 0x00, 0x00,
    0x57, 0x45, 0x42, 0x50,
    0x56, 0x50, 0x38, 0x58, 0x0a, 0x00, 0x00, 0x00,
    0x02, 0x00, 0x00, 0x00, 0x07, 0x00, 0x00, 0x05, 0x00, 0x00,
    0x41, 0x4e, 0x49, 0x4d, 0x06, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
]);

// Insert a synthetic acTL chunk immediately after IHDR to construct an APNG fixture.
function makeApngFixture(pngBytes) {
    const ihdrEnd = 8 + 4 + 4 + 13 + 4;
    const actl = Buffer.from([
        0x00, 0x00, 0x00, 0x08,
        0x61, 0x63, 0x54, 0x4c, // 'acTL'
        0x00, 0x00, 0x00, 0x02, // num_frames = 2
        0x00, 0x00, 0x00, 0x00, // num_plays = 0
        0x00, 0x00, 0x00, 0x00,
    ]);
    return Buffer.concat([pngBytes.subarray(0, ihdrEnd), actl, pngBytes.subarray(ihdrEnd)]);
}

const APNG_BYTES = makeApngFixture(TRANSPARENT_PNG);
const GIF_BYTES = Buffer.from('GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;', 'binary');
const SVG_BYTES = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="red"/></svg>', 'utf8');

function makePngChunk(type, data) {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(zlib.crc32(Buffer.concat([typeBuf, data])) >>> 0, 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

// Constructs a real, structurally valid 1-bit solid PNG (~18 KiB at 12000x12000)
// whose uncompressed RGBA expansion would consume ~576 MiB per buffer.
function makeSolidGrayscalePng(width, height) {
    const signature = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 1; // 1-bit depth
    ihdr[9] = 0; // grayscale
    const rowBytes = 1 + Math.ceil(width / 8);
    const rawScanlines = Buffer.alloc(rowBytes * height);
    const compressed = zlib.deflateSync(rawScanlines, { level: 9 });
    return Buffer.concat([
        signature,
        makePngChunk('IHDR', ihdr),
        makePngChunk('IDAT', compressed),
        makePngChunk('IEND', Buffer.alloc(0)),
    ]);
}

const PIXEL_BOMB_12000_PNG = makeSolidGrayscalePng(12000, 12000);

function makeUserDirectories(rootDir) {
    const directories = {
        root: rootDir,
        backgrounds: path.join(rootDir, 'backgrounds'),
        characters: path.join(rootDir, 'characters'),
        avatars: path.join(rootDir, 'User Avatars'),
        assets: path.join(rootDir, 'assets'),
        userImages: path.join(rootDir, 'user', 'images'),
        files: path.join(rootDir, 'user', 'files'),
        fonts: path.join(rootDir, 'user', 'fonts'),
        extensions: path.join(rootDir, 'extensions'),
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

function createTestApp(directories) {
    const app = express();
    app.use((req, _res, next) => {
        req.user = { directories };
        next();
    });
    app.use('/', staticRouter);
    app.use('/thumbnail', thumbnailsRouter);
    return app;
}

function binaryParser(res, callback) {
    const chunks = [];
    res.on('data', (chunk) => chunks.push(chunk));
    res.on('end', () => callback(null, Buffer.concat(chunks)));
}

function isWebpBuffer(buf) {
    return Buffer.isBuffer(buf)
        && buf.length >= 12
        && buf.subarray(0, 4).toString('ascii') === 'RIFF'
        && buf.subarray(8, 12).toString('ascii') === 'WEBP';
}

describe('src/media/image-variants.js pure helpers', () => {
    beforeAll(() => {
        if (!getConfigFilePath()) {
            setConfigFilePath(DEFAULT_CONFIG_PATH);
        }
    });

    test('pickWidthBucket snaps upward to discrete buckets and rejects invalid inputs', () => {
        expect(pickWidthBucket(undefined)).toBeNull();
        expect(pickWidthBucket(null)).toBeNull();
        expect(pickWidthBucket('')).toBeNull();
        expect(pickWidthBucket('0')).toBeNull();
        expect(pickWidthBucket('-100')).toBeNull();
        expect(pickWidthBucket('abc')).toBeNull();
        expect(pickWidthBucket('640px')).toBeNull();
        expect(pickWidthBucket(['320'])).toBeNull();

        expect(pickWidthBucket(1)).toBe(320);
        expect(pickWidthBucket('320')).toBe(320);
        expect(pickWidthBucket('321')).toBe(640);
        expect(pickWidthBucket(640)).toBe(640);
        expect(pickWidthBucket(700)).toBe(960);
        expect(pickWidthBucket(1200)).toBe(1440);
        expect(pickWidthBucket(1920)).toBe(1920);
        expect(pickWidthBucket(4096)).toBe(1920);
    });

    test('acceptsWebp requires explicit image/webp with positive quality factor', () => {
        expect(acceptsWebp('image/avif,image/webp,image/apng,*/*;q=0.8')).toBe(true);
        expect(acceptsWebp('IMAGE/WEBP;q=0.5')).toBe(true);
        expect(acceptsWebp('image/webp')).toBe(true);
        expect(acceptsWebp('image/webp;q=0')).toBe(false);
        expect(acceptsWebp('image/webp;q=0.000')).toBe(false);
        expect(acceptsWebp('*/*')).toBe(false);
        expect(acceptsWebp('image/*')).toBe(false);
        expect(acceptsWebp('image/png,image/jpeg')).toBe(false);
        expect(acceptsWebp(undefined)).toBe(false);
    });

    test('buildVariantEtag produces strong deterministic ETags sensitive to all variant dimensions', () => {
        const base = buildVariantEtag({ mtimeMs: 1700000000000, size: 12345, widthBucket: 640, format: 'webp', quality: 84 });
        expect(base).toMatch(/^"[^"]+"$/);
        expect(buildVariantEtag({ mtimeMs: 1700000000000, size: 12345, widthBucket: 640, format: 'webp', quality: 84 })).toBe(base);
        expect(buildVariantEtag({ mtimeMs: 1700000000001, size: 12345, widthBucket: 640, format: 'webp', quality: 84 })).not.toBe(base);
        expect(buildVariantEtag({ mtimeMs: 1700000000000, size: 12346, widthBucket: 640, format: 'webp', quality: 84 })).not.toBe(base);
        expect(buildVariantEtag({ mtimeMs: 1700000000000, size: 12345, widthBucket: 960, format: 'webp', quality: 84 })).not.toBe(base);
        expect(buildVariantEtag({ mtimeMs: 1700000000000, size: 12345, widthBucket: null, format: 'webp', quality: 84 })).not.toBe(base);
        expect(buildVariantEtag({ mtimeMs: 1700000000000, size: 12345, widthBucket: 640, format: 'jpeg', quality: 84 })).not.toBe(base);
        expect(buildVariantEtag({ mtimeMs: 1700000000000, size: 12345, widthBucket: 640, format: 'webp', quality: 90 })).not.toBe(base);
        const alice = buildVariantEtag({ mtimeMs: 1700000000000, size: 12345, widthBucket: 640, format: 'webp', quality: 84, accountScope: 'handle:alice' });
        const bob = buildVariantEtag({ mtimeMs: 1700000000000, size: 12345, widthBucket: 640, format: 'webp', quality: 84, accountScope: 'handle:bob' });
        expect(alice).not.toBe(base);
        expect(alice).not.toBe(bob);
    });

    test('getWebpQuality reads default config and clamps out-of-range env overrides', () => {
        const prev = process.env.LUKER_THUMBNAILS_IMAGE_VARIANTS_WEBP_QUALITY;
        try {
            delete process.env.LUKER_THUMBNAILS_IMAGE_VARIANTS_WEBP_QUALITY;
            expect(getWebpQuality()).toBe(84);

            process.env.LUKER_THUMBNAILS_IMAGE_VARIANTS_WEBP_QUALITY = '72';
            expect(getWebpQuality()).toBe(72);

            process.env.LUKER_THUMBNAILS_IMAGE_VARIANTS_WEBP_QUALITY = '250';
            expect(getWebpQuality()).toBe(100);

            process.env.LUKER_THUMBNAILS_IMAGE_VARIANTS_WEBP_QUALITY = '0';
            expect(getWebpQuality()).toBe(1);
        } finally {
            if (prev === undefined) delete process.env.LUKER_THUMBNAILS_IMAGE_VARIANTS_WEBP_QUALITY;
            else process.env.LUKER_THUMBNAILS_IMAGE_VARIANTS_WEBP_QUALITY = prev;
        }
    });

    test('src/media/image-limits.js scales pixel budgets with process memory and rejects 12000x12000 PNG bombs without decoding', () => {
        const MIB = 1024 * 1024;
        const GIB = 1024 * MIB;

        const mobileBudget = resolveImageDecodePixelBudget({ effectiveMemoryBytes: 512 * MIB, hasWasm: false });
        expect(mobileBudget.maxPixels).toBeGreaterThanOrEqual(20_000_000); // 20MP camera photos fit
        expect(mobileBudget.maxPixels).toBeLessThan(144_000_000);

        const container2g = resolveImageDecodePixelBudget({ effectiveMemoryBytes: 2 * GIB, hasWasm: true, platform: 'linux' });
        expect(container2g.maxPixels).toBeGreaterThanOrEqual(33_200_000); // 8K fits
        expect(container2g.maxPixels).toBeLessThan(144_000_000);

        const host64g = resolveImageDecodePixelBudget({ effectiveMemoryBytes: 64 * GIB, hasWasm: true, platform: 'linux' });
        expect(host64g.maxPixels).toBeGreaterThanOrEqual(container2g.maxPixels);
        expect(host64g.maxPixels).toBeLessThan(144_000_000); // 12000x12000 bomb rejected even on 64GiB hosts

        // Compact (<100 KiB) valid 12000x12000 PNG is flagged over budget while normal PNG/JPEG pass.
        expect(PIXEL_BOMB_12000_PNG.length).toBeLessThan(100 * 1024);
        const bombCheck = inspectImagePixelBudget(PIXEL_BOMB_12000_PNG);
        expect(bombCheck).toMatchObject({
            known: true,
            withinBudget: false,
            width: 12000,
            height: 12000,
            pixels: 144_000_000,
            rgbaBytes: 144_000_000 * 4,
        });
        expect(() => assertImageWithinPixelBudget(PIXEL_BOMB_12000_PNG)).toThrow(ImagePixelLimitError);
        let limitError = null;
        try {
            assertImageWithinPixelBudget(PIXEL_BOMB_12000_PNG);
        } catch (err) {
            limitError = err;
        }
        expect(limitError).toMatchObject({
            status: 413,
            code: 'IMAGE_PIXEL_LIMIT_EXCEEDED',
        });

        expect(inspectImagePixelBudget(SEED_CARD_PNG).withinBudget).toBe(true);
        expect(inspectImagePixelBudget(BEDROOM_JPG).withinBudget).toBe(true);
        expect(inspectImagePixelBudget(null, { dimensions: { width: 10000, height: 10000 }, effectiveMemoryBytes: 4 * GIB, hasWasm: true, platform: 'linux' }).withinBudget).toBe(true);
    });
});

describe('HTTP image variants across static-router and thumbnails (WASM/Jimp backend)', () => {
    let tempDir;
    let directories;
    let app;
    let prevDisableEnv;
    let prevAddonEnv;
    let prevConfigPath;
    let cardWithMeta;

    beforeAll(() => {
        prevConfigPath = getConfigFilePath();
        setConfigFilePath(DEFAULT_CONFIG_PATH);
        reloadConfigCache();
        prevDisableEnv = process.env.LUKER_NATIVE_DISABLE;
        prevAddonEnv = process.env.LUKER_NATIVE_ADDON;
        process.env.LUKER_NATIVE_DISABLE = '1';
        delete process.env.LUKER_NATIVE_ADDON;
        resetNativeBindingCache();

        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-img-variants-wasm-'));
        directories = makeUserDirectories(tempDir);

        cardWithMeta = writeWithMetadata(
            SEED_CARD_PNG,
            JSON.stringify({ spec: 'chara_card_v3', spec_version: '3.0', data: { name: 'PreserveMe' } }),
        ).buffer;

        fs.writeFileSync(path.join(directories.backgrounds, 'portrait.png'), SEED_CARD_PNG);
        fs.writeFileSync(path.join(directories.backgrounds, 'beach.png'), BEACH_PNG);
        fs.writeFileSync(path.join(directories.backgrounds, 'bedroom.jpg'), BEDROOM_JPG);
        fs.writeFileSync(path.join(directories.backgrounds, 'static.webp'), STATIC_WEBP_8X6);
        fs.writeFileSync(path.join(directories.backgrounds, 'anim.webp'), ANIMATED_WEBP_BYTES);
        fs.writeFileSync(path.join(directories.backgrounds, 'anim.png'), APNG_BYTES);
        fs.writeFileSync(path.join(directories.backgrounds, 'loop.gif'), GIF_BYTES);
        fs.writeFileSync(path.join(directories.backgrounds, 'icon.svg'), SVG_BYTES);
        fs.writeFileSync(path.join(directories.backgrounds, 'pixel-bomb.png'), PIXEL_BOMB_12000_PNG);
        fs.writeFileSync(path.join(directories.characters, 'hero.png'), cardWithMeta);
        fs.writeFileSync(path.join(directories.avatars, 'persona.png'), SEED_CARD_PNG);
        fs.writeFileSync(path.join(directories.assets, 'badge.png'), SEED_CARD_PNG);
        fs.writeFileSync(path.join(directories.userImages, 'upload.jpg'), BEDROOM_JPG);

        app = createTestApp(directories);
    });

    afterAll(() => {
        if (prevConfigPath) {
            setConfigFilePath(prevConfigPath);
            reloadConfigCache();
        }
        if (prevDisableEnv === undefined) delete process.env.LUKER_NATIVE_DISABLE;
        else process.env.LUKER_NATIVE_DISABLE = prevDisableEnv;
        if (prevAddonEnv === undefined) delete process.env.LUKER_NATIVE_ADDON;
        else process.env.LUKER_NATIVE_ADDON = prevAddonEnv;
        resetNativeBindingCache();
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    test('negotiates WebP transparently on eligible routes with Vary: Accept and zero disk cache writes', async () => {
        expect(getNativeImageEngine()).toBeNull();
        const filesBefore = fs.readdirSync(directories.backgrounds).sort();

        for (const urlPath of [
            '/backgrounds/portrait.png',
            '/User%20Avatars/persona.png',
            '/assets/badge.png',
            '/user/images/upload.jpg',
        ]) {
            const res = await request(app)
                .get(urlPath)
                .set('Accept', 'image/avif,image/webp,*/*;q=0.8')
                .buffer(true)
                .parse(binaryParser)
                .expect(200);

            expect(res.headers['content-type']).toMatch(/^image\/webp\b/);
            expect(res.headers.vary).toMatch(/\bAccept\b/i);
            expect(res.headers['cache-control']).toBe('private, max-age=86400, must-revalidate');
            expect(res.headers['x-content-type-options']).toBe('nosniff');
            expect(res.headers.etag).toMatch(/^"iv1-/);
            expect(isWebpBuffer(res.body)).toBe(true);
        }

        // No variant cache files written alongside source images.
        expect(fs.readdirSync(directories.backgrounds).sort()).toEqual(filesBefore);

        // Non-WebP clients still receive the original PNG verbatim and Vary: Accept.
        const nonWebp = await request(app)
            .get('/backgrounds/portrait.png')
            .set('Accept', 'image/png,*/*')
            .buffer(true)
            .parse(binaryParser)
            .expect(200);

        expect(nonWebp.headers['content-type']).toMatch(/^image\/png\b/);
        expect(nonWebp.headers.vary).toMatch(/\bAccept\b/i);
        expect(nonWebp.body.equals(SEED_CARD_PNG)).toBe(true);
    });

    test('returns 304 Not Modified without reading source file and invalidates ETag on file update', async () => {
        const mutablePath = path.join(directories.backgrounds, 'mutable.png');
        fs.writeFileSync(mutablePath, SEED_CARD_PNG);

        const first = await request(app)
            .get('/backgrounds/mutable.png')
            .set('Accept', 'image/webp')
            .buffer(true)
            .parse(binaryParser)
            .expect(200);
        const firstEtag = first.headers.etag;
        expect(firstEtag).toMatch(/^"iv1-/);

        const readSpy = jest.spyOn(fs.promises, 'readFile');
        try {
            const notModGet = await request(app)
                .get('/backgrounds/mutable.png')
                .set('Accept', 'image/webp')
                .set('If-None-Match', firstEtag)
                .expect(304);
            expect(notModGet.headers.etag).toBe(firstEtag);
            expect(notModGet.headers.vary).toMatch(/\bAccept\b/i);
            expect(notModGet.headers['cache-control']).toBe('private, max-age=86400, must-revalidate');

            const notModHead = await request(app)
                .head('/backgrounds/mutable.png')
                .set('Accept', 'image/webp')
                .set('If-None-Match', firstEtag)
                .expect(304);
            expect(notModHead.headers.etag).toBe(firstEtag);

            const mutableReads = readSpy.mock.calls.filter(([p]) => String(p) === mutablePath);
            expect(mutableReads.length).toBe(0);
        } finally {
            readSpy.mockRestore();
        }

        // Update source image bytes and bump mtime -> old ETag must miss and return 200 with new ETag.
        fs.writeFileSync(mutablePath, BEACH_PNG);
        const future = new Date(Date.now() + 5000);
        fs.utimesSync(mutablePath, future, future);

        const updated = await request(app)
            .get('/backgrounds/mutable.png')
            .set('Accept', 'image/webp')
            .set('If-None-Match', firstEtag)
            .buffer(true)
            .parse(binaryParser)
            .expect(200);

        expect(updated.headers.etag).not.toBe(firstEtag);
        expect(isWebpBuffer(updated.body)).toBe(true);
    });

    test('passes ?original=1 and /characters/* through losslessly without stripping card metadata', async () => {
        const origBg = await request(app)
            .get('/backgrounds/portrait.png?original=1&w=320')
            .set('Accept', 'image/webp')
            .buffer(true)
            .parse(binaryParser)
            .expect(200);
        expect(origBg.headers['content-type']).toMatch(/^image\/png\b/);
        expect(origBg.body.equals(SEED_CARD_PNG)).toBe(true);

        const charRes = await request(app)
            .get('/characters/hero.png?w=320')
            .set('Accept', 'image/webp')
            .buffer(true)
            .parse(binaryParser)
            .expect(200);
        expect(charRes.headers['content-type']).toMatch(/^image\/png\b/);
        expect(charRes.body.equals(cardWithMeta)).toBe(true);
        expect(JSON.parse(readCard(charRes.body)).data.name).toBe('PreserveMe');
    });

    test('bypasses animated WebP, APNG, GIF, SVG, and static WebP that needs no resize', async () => {
        const animWebp = await request(app)
            .get('/backgrounds/anim.webp?w=320')
            .set('Accept', 'image/webp')
            .buffer(true)
            .parse(binaryParser)
            .expect(200);
        expect(animWebp.body.equals(ANIMATED_WEBP_BYTES)).toBe(true);

        const apng = await request(app)
            .get('/backgrounds/anim.png')
            .set('Accept', 'image/webp')
            .buffer(true)
            .parse(binaryParser)
            .expect(200);
        expect(apng.body.equals(APNG_BYTES)).toBe(true);

        const gif = await request(app)
            .get('/backgrounds/loop.gif?w=320')
            .set('Accept', 'image/webp')
            .buffer(true)
            .parse(binaryParser)
            .expect(200);
        expect(gif.body.equals(GIF_BYTES)).toBe(true);

        const svg = await request(app)
            .get('/backgrounds/icon.svg?w=320')
            .set('Accept', 'image/webp')
            .buffer(true)
            .parse(binaryParser)
            .expect(200);
        expect(svg.body.equals(SVG_BYTES)).toBe(true);

        // Static 8x6 WebP with no ?w= or with ?w=320 (>= 8px) passes through verbatim without re-encoding.
        const staticWebpOrig = await request(app)
            .get('/backgrounds/static.webp')
            .set('Accept', 'image/webp')
            .buffer(true)
            .parse(binaryParser)
            .expect(200);
        expect(staticWebpOrig.headers.vary).toMatch(/\bAccept\b/i);
        expect(staticWebpOrig.body.equals(STATIC_WEBP_8X6)).toBe(true);

        const staticWebpWider = await request(app)
            .get('/backgrounds/static.webp?w=320')
            .set('Accept', 'image/webp')
            .buffer(true)
            .parse(binaryParser)
            .expect(200);
        expect(staticWebpWider.body.equals(STATIC_WEBP_8X6)).toBe(true);

        // Oversized 12000x12000 PNG skips variant transcoding and thumbnail decoding, passing through original bytes safely.
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            expect(await encodeImageBuffer(PIXEL_BOMB_12000_PNG, { format: 'webp', quality: 80 })).toBeNull();

            const variantPassthrough = await request(app)
                .get('/backgrounds/pixel-bomb.png?w=640')
                .set('Accept', 'image/webp')
                .buffer(true)
                .parse(binaryParser)
                .expect(200);
            expect(variantPassthrough.headers['content-type']).toMatch(/^image\/png\b/);
            expect(variantPassthrough.body.equals(PIXEL_BOMB_12000_PNG)).toBe(true);

            const thumbResult = await generateThumbnail(directories, 'bg', 'pixel-bomb.png', true);
            expect(thumbResult).toEqual({ path: null, aspectRatio: null, resolution: null });
            expect(fs.existsSync(path.join(directories.thumbnailsBg, 'pixel-bomb.png'))).toBe(false);

            const thumbRouteFallback = await request(app)
                .get('/thumbnail?type=bg&file=pixel-bomb.png')
                .set('Accept', 'image/webp')
                .buffer(true)
                .parse(binaryParser)
                .expect(200);
            expect(thumbRouteFallback.headers['content-type']).toMatch(/^image\/png\b/);
            expect(thumbRouteFallback.body.equals(PIXEL_BOMB_12000_PNG)).toBe(true);
        } finally {
            warnSpy.mockRestore();
        }
    });

    test('applies discrete width bucket snapping, never upscales, and supports HEAD and non-WebP resize', async () => {
        const beachDims = sizeOf(BEACH_PNG);
        expect(beachDims.width).toBeGreaterThan(640);

        // ?w=500 snaps to bucket 640 and outputs WebP at exact width 640.
        const resizedWebp = await request(app)
            .get('/backgrounds/beach.png?w=500')
            .set('Accept', 'image/webp')
            .buffer(true)
            .parse(binaryParser)
            .expect(200);
        expect(resizedWebp.headers['content-type']).toMatch(/^image\/webp\b/);
        const resizedWebpDims = sizeOf(resizedWebp.body);
        expect(resizedWebpDims.width).toBe(640);
        expect(resizedWebpDims.height).toBe(Math.round(beachDims.height * (640 / beachDims.width)));

        // Non-WebP client requesting ?w=500 receives resized PNG at width 640.
        const resizedPng = await request(app)
            .get('/backgrounds/beach.png?w=500')
            .set('Accept', 'image/png,*/*')
            .buffer(true)
            .parse(binaryParser)
            .expect(200);
        expect(resizedPng.headers['content-type']).toMatch(/^image\/png\b/);
        expect(sizeOf(resizedPng.body).width).toBe(640);

        // 400x600 portrait requested with ?w=960 must NOT upscale beyond 400px.
        const noUpscaleWebp = await request(app)
            .get('/backgrounds/portrait.png?w=960')
            .set('Accept', 'image/webp')
            .buffer(true)
            .parse(binaryParser)
            .expect(200);
        const noUpscaleDims = sizeOf(noUpscaleWebp.body);
        expect(noUpscaleDims.width).toBe(400);
        expect(noUpscaleDims.height).toBe(600);

        // Non-WebP client requesting wider ?w=960 on 400px image passes original through verbatim.
        const noUpscalePng = await request(app)
            .get('/backgrounds/portrait.png?w=960')
            .set('Accept', 'image/png,*/*')
            .buffer(true)
            .parse(binaryParser)
            .expect(200);
        expect(noUpscalePng.body.equals(SEED_CARD_PNG)).toBe(true);

        // HEAD returns matching headers with empty body.
        const headRes = await request(app)
            .head('/backgrounds/portrait.png?w=320')
            .set('Accept', 'image/webp')
            .expect(200);
        expect(headRes.headers['content-type']).toMatch(/^image\/webp\b/);
        expect(Number(headRes.headers['content-length'])).toBeGreaterThan(0);
        expect(headRes.headers.etag).toMatch(/^"iv1-/);
        expect(headRes.text).toBeUndefined();
    });

    test('serves consistent responses across concurrent identical variant requests', async () => {
        const sfPath = path.join(directories.backgrounds, 'single-flight.png');
        fs.writeFileSync(sfPath, SEED_CARD_PNG);

        const responses = await Promise.all(
            Array.from({ length: 6 }, () => request(app)
                .get('/backgrounds/single-flight.png?w=320')
                .set('Accept', 'image/webp')
                .buffer(true)
                .parse(binaryParser)
                .expect(200)),
        );

        const firstEtag = responses[0].headers.etag;
        const firstBody = responses[0].body;
        expect(isWebpBuffer(firstBody)).toBe(true);
        for (const res of responses) {
            expect(res.headers.etag).toBe(firstEtag);
            expect(res.body.equals(firstBody)).toBe(true);
        }
    });

    test('defaults thumbnails to WebP with ETag 304 validation, preserves jpg negotiation, and uses account-scoped ETags without Vary: Cookie', async () => {
        const firefoxUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:136.0) Gecko/20100101 Firefox/136.0';

        // Default config (thumbnails.format=webp): creates and serves WebP cache directly with 304 support.
        const defaultThumb = await request(app)
            .get('/thumbnail?type=avatar&file=hero.png')
            .set('User-Agent', firefoxUa)
            .set('Accept', 'image/avif,image/webp,image/png,*/*;q=0.8')
            .buffer(true)
            .parse(binaryParser)
            .expect(200);
        expect(defaultThumb.headers['content-type']).toMatch(/^image\/webp\b/);
        expect(defaultThumb.headers.vary).toBe('Accept');
        expect(defaultThumb.headers.etag).toMatch(/^"[^"]+"$/);
        const cachedDefaultBytes = fs.readFileSync(path.join(directories.thumbnailsAvatar, 'hero.png'));
        expect(isWebpBuffer(cachedDefaultBytes)).toBe(true);
        expect(defaultThumb.body.equals(cachedDefaultBytes)).toBe(true);

        await request(app)
            .get('/thumbnail?type=avatar&file=hero.png')
            .set('User-Agent', firefoxUa)
            .set('Accept', 'image/avif,image/webp,image/png,*/*;q=0.8')
            .set('If-None-Match', defaultThumb.headers.etag)
            .expect(304);

        // Static user files (including non-variant /characters/*) also validate 304 with account-scoped ETags.
        const staticChar = await request(app)
            .get('/characters/hero.png')
            .set('User-Agent', firefoxUa)
            .buffer(true)
            .parse(binaryParser)
            .expect(200);
        expect(staticChar.headers.etag).toMatch(/^"[^"]+"$/);

        await request(app)
            .get('/characters/hero.png')
            .set('User-Agent', firefoxUa)
            .set('If-None-Match', staticChar.headers.etag)
            .expect(304);

        // Account switches produce distinct ETags even when underlying file stats match, preventing cross-account 304 reuse.
        let activeHandle = 'alice';
        const multiUserApp = express();
        multiUserApp.use((req, _res, next) => {
            req.user = { profile: { handle: activeHandle }, directories };
            next();
        });
        multiUserApp.use('/', staticRouter);
        multiUserApp.use('/thumbnail', thumbnailsRouter);

        const aliceThumb = await request(multiUserApp)
            .get('/thumbnail?type=avatar&file=hero.png')
            .set('Accept', 'image/webp')
            .buffer(true)
            .parse(binaryParser)
            .expect(200);
        expect(aliceThumb.headers.vary).toBe('Accept');

        activeHandle = 'bob';
        const bobThumb = await request(multiUserApp)
            .get('/thumbnail?type=avatar&file=hero.png')
            .set('Accept', 'image/webp')
            .set('If-None-Match', aliceThumb.headers.etag)
            .buffer(true)
            .parse(binaryParser)
            .expect(200);
        expect(bobThumb.headers.etag).not.toBe(aliceThumb.headers.etag);

        // Configured thumbnails.format=jpg writes JPEG cache and still negotiates WebP on Accept / ?fmt=webp with 304 support.
        const prevFmt = process.env.LUKER_THUMBNAILS_FORMAT;
        const prevVariants = process.env.LUKER_THUMBNAILS_IMAGEVARIANTS_ENABLED;
        try {
            process.env.LUKER_THUMBNAILS_FORMAT = 'jpg';
            const generatedJpg = await generateThumbnail(directories, 'bg', 'portrait.png', true);
            expect(generatedJpg.path).toBe(path.join(directories.thumbnailsBg, 'portrait.png'));
            expect(sniffNativeImageFormat(fs.readFileSync(generatedJpg.path))).toBe('jpeg');

            const jpgThumb = await request(app)
                .get('/thumbnail?type=bg&file=portrait.png')
                .set('User-Agent', firefoxUa)
                .set('Accept', 'image/jpeg,*/*')
                .buffer(true)
                .parse(binaryParser)
                .expect(200);
            expect(sniffNativeImageFormat(jpgThumb.body)).toBe('jpeg');

            const webpThumb = await request(app)
                .get('/thumbnail?type=bg&file=portrait.png&fmt=webp')
                .set('User-Agent', firefoxUa)
                .buffer(true)
                .parse(binaryParser)
                .expect(200);
            expect(webpThumb.headers['content-type']).toMatch(/^image\/webp\b/);
            expect(webpThumb.headers.vary).toBe('Accept');
            expect(isWebpBuffer(webpThumb.body)).toBe(true);
            expect(webpThumb.headers.etag).toMatch(/^"[^"]+"$/);

            await request(app)
                .get('/thumbnail?type=bg&file=portrait.png')
                .set('User-Agent', firefoxUa)
                .set('Accept', 'image/webp')
                .set('If-None-Match', webpThumb.headers.etag)
                .expect(304);

            // When imageVariants is disabled, Accept: image/webp serves the cached JPEG verbatim.
            process.env.LUKER_THUMBNAILS_IMAGEVARIANTS_ENABLED = 'false';
            const variantsDisabledThumb = await request(app)
                .get('/thumbnail?type=bg&file=portrait.png')
                .set('User-Agent', firefoxUa)
                .set('Accept', 'image/webp,image/jpeg,*/*')
                .buffer(true)
                .parse(binaryParser)
                .expect(200);
            expect(sniffNativeImageFormat(variantsDisabledThumb.body)).toBe('jpeg');
        } finally {
            if (prevFmt === undefined) delete process.env.LUKER_THUMBNAILS_FORMAT;
            else process.env.LUKER_THUMBNAILS_FORMAT = prevFmt;
            if (prevVariants === undefined) delete process.env.LUKER_THUMBNAILS_IMAGEVARIANTS_ENABLED;
            else process.env.LUKER_THUMBNAILS_IMAGEVARIANTS_ENABLED = prevVariants;
        }
    });
});
