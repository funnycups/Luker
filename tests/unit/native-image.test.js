import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';

import { AVATAR_HEIGHT, AVATAR_WIDTH } from '../../src/constants.js';
import { getNativeBinding, resetNativeBindingCache } from '../../src/native/binding.js';
import { getNativeImageEngine, sniffNativeImageFormat } from '../../src/native/image.js';
import {
    read as readCard,
    stripCharacterMetadata,
    writeWithMetadata,
} from '../../src/character-card-parser.js';
import { parseImageBuffer, processAvatarBuffer } from '../../src/characters/avatar.js';
import { router as avatarsRouter } from '../../src/endpoints/avatars.js';
import { generateThumbnail } from '../../src/endpoints/thumbnails.js';
import { generateImageMetadata } from '../../src/endpoints/image-metadata.js';
import { getConfigFilePath, setConfigFilePath } from '../../src/util/config.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_CONFIG_PATH = path.join(REPO_ROOT, 'default/config.yaml');
const BUILT_ADDON_PATH = path.join(REPO_ROOT, 'native-core', 'build', 'luker_native.node');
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

const hasNativeAddon = fs.existsSync(BUILT_ADDON_PATH);
const describeNative = hasNativeAddon ? describe : describe.skip;

describe('src/native/image.js format sniffing', () => {
    test('identifies PNG, JPEG, WebP, GIF, and BMP magic bytes without decoding', () => {
        expect(sniffNativeImageFormat(SEED_CARD_PNG)).toBe('png');
        expect(sniffNativeImageFormat(WEBP_8X6)).toBe('webp');
        expect(sniffNativeImageFormat(Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]))).toBe('jpeg');
        expect(sniffNativeImageFormat(Buffer.from('GIF89a\x01\x00\x01\x00'))).toBe('gif');
        expect(sniffNativeImageFormat(Buffer.from('BM\x36\x00\x00\x00'))).toBe('bmp');
        expect(sniffNativeImageFormat(Buffer.from('II*\x00'))).toBeNull();
        expect(sniffNativeImageFormat(Buffer.from([]))).toBeNull();
    });
});

describeNative('native C++20 image engine parity and integration', () => {
    let prevAddonEnv;
    let prevDisableEnv;
    let tempDir;

    beforeAll(() => {
        if (!getConfigFilePath()) {
            setConfigFilePath(DEFAULT_CONFIG_PATH);
        }
        prevAddonEnv = process.env.LUKER_NATIVE_ADDON;
        prevDisableEnv = process.env.LUKER_NATIVE_DISABLE;
        process.env.LUKER_NATIVE_ADDON = BUILT_ADDON_PATH;
        delete process.env.LUKER_NATIVE_DISABLE;
        resetNativeBindingCache();
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-native-image-'));
    });

    afterAll(() => {
        if (prevAddonEnv === undefined) delete process.env.LUKER_NATIVE_ADDON;
        else process.env.LUKER_NATIVE_ADDON = prevAddonEnv;
        if (prevDisableEnv === undefined) delete process.env.LUKER_NATIVE_DISABLE;
        else process.env.LUKER_NATIVE_DISABLE = prevDisableEnv;
        resetNativeBindingCache();
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    test('exposes native image capability and probes PNG, JPEG, and WebP accurately', () => {
        const binding = getNativeBinding();
        expect(binding?.capabilities?.image).toBe(true);
        const nativeImage = getNativeImageEngine();
        expect(nativeImage).not.toBeNull();

        expect(nativeImage.probeImage(SEED_CARD_PNG)).toEqual({
            format: 'png',
            width: 400,
            height: 600,
            isAnimated: false,
        });
        expect(nativeImage.probeImage(WEBP_8X6)).toEqual({
            format: 'webp',
            width: 8,
            height: 6,
            isAnimated: false,
        });

        const jpgRes = nativeImage.processImage(SEED_CARD_PNG, {
            resize: { width: 100, height: 150, mode: 'exact' },
            format: 'jpeg',
            quality: 85,
        });
        expect(jpgRes.format).toBe('jpeg');
        expect(jpgRes.width).toBe(100);
        expect(jpgRes.height).toBe(150);
        expect(jpgRes.sourceWidth).toBe(400);
        expect(jpgRes.sourceHeight).toBe(600);
        expect(nativeImage.probeImage(jpgRes.buffer)).toEqual({
            format: 'jpeg',
            width: 100,
            height: 150,
            isAnimated: false,
        });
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
            // Native path
            process.env.LUKER_NATIVE_ADDON = BUILT_ADDON_PATH;
            delete process.env.LUKER_NATIVE_DISABLE;
            resetNativeBindingCache();
            expect(getNativeImageEngine()).not.toBeNull();
            const nativeWritten = writeWithMetadata(SEED_CARD_PNG, payload, { parsedData: card, mode });
            const nativeRead = readCard(nativeWritten.buffer);
            const nativeStripped = stripCharacterMetadata(nativeWritten.buffer);

            // Pure JS path
            process.env.LUKER_NATIVE_DISABLE = '1';
            resetNativeBindingCache();
            expect(getNativeImageEngine()).toBeNull();
            const jsWritten = writeWithMetadata(SEED_CARD_PNG, payload, { parsedData: card, mode });
            const jsRead = readCard(jsWritten.buffer);
            const jsStripped = stripCharacterMetadata(jsWritten.buffer);

            expect(nativeWritten.preferredData).toBe(jsWritten.preferredData);
            expect(nativeWritten.buffer.equals(jsWritten.buffer)).toBe(true);
            expect(nativeRead).toBe(jsRead);
            expect(nativeStripped.equals(jsStripped)).toBe(true);
        }

        // Restore native enabled for subsequent tests
        process.env.LUKER_NATIVE_ADDON = BUILT_ADDON_PATH;
        delete process.env.LUKER_NATIVE_DISABLE;
        resetNativeBindingCache();
    });

    test('processImageAsync, generateThumbnail, processAvatarBuffer, and generateImageMetadata handle PNG and WebP natively', async () => {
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
        const directories = {
            root: tempDir,
            characters: path.join(tempDir, 'characters'),
            backgrounds: path.join(tempDir, 'backgrounds'),
            avatars: path.join(tempDir, 'avatars'),
            thumbnails: path.join(tempDir, 'thumbnails'),
            thumbnailsBg: path.join(tempDir, 'thumbnails', 'bg'),
            thumbnailsAvatar: path.join(tempDir, 'thumbnails', 'avatar'),
            thumbnailsPersona: path.join(tempDir, 'thumbnails', 'persona'),
        };
        for (const dir of Object.values(directories)) {
            fs.mkdirSync(dir, { recursive: true });
        }
        fs.writeFileSync(path.join(directories.characters, 'card.png'), SEED_CARD_PNG);
        fs.writeFileSync(path.join(directories.backgrounds, 'scene.webp'), WEBP_8X6);
        fs.writeFileSync(path.join(directories.backgrounds, 'trans.png'), TRANSPARENT_PNG);

        const avatarThumb = await generateThumbnail(directories, 'avatar', 'card.png', true);
        expect(avatarThumb.path).toBe(path.join(directories.thumbnailsAvatar, 'card.png'));
        expect(avatarThumb.aspectRatio).toBeCloseTo(400 / 600, 4);
        const thumbProbe = nativeImage.probeImage(fs.readFileSync(avatarThumb.path));
        expect(thumbProbe.format).toBe('jpeg');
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

        // Real Express route test for /api/avatars/upload and /api/avatars/copy
        const uploadsDir = path.join(tempDir, 'uploads');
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

        const output = execFileSync(process.execPath, ['--jitless', '--input-type=module', '-e', script], {
            cwd: REPO_ROOT,
            env: {
                ...process.env,
                LUKER_NATIVE_ADDON: BUILT_ADDON_PATH,
                LUKER_NATIVE_DISABLE: '',
            },
            encoding: 'utf8',
        });
        const parsed = JSON.parse(output.trim().split('\n').pop());
        expect(parsed.ok).toBe(true);
        expect(parsed.dominantColor).toMatch(/^#[0-9a-f]{6}$/);
        expect(parsed.thumbAspect).toBeCloseTo(8 / 6, 4);
    });
});
