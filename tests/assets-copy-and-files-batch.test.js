import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import express from 'express';
import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, test } from '@jest/globals';

import { router as avatarsRouter } from '../src/endpoints/avatars.js';
import { router as backgroundsRouter } from '../src/endpoints/backgrounds.js';
import { router as filesRouter } from '../src/endpoints/files.js';
import { read as readCardChunk, write as writeCardChunk } from '../src/character-card-parser.js';
import { createIdempotencyMiddleware } from '../src/middleware/idempotency.js';
import { storageErrorHandler } from '../src/middleware/storage-errors.js';
import { setReadOnly } from '../src/storage/read-only-mode.js';
import { syncWriteGateMiddleware } from '../src/sync/in-progress-gate.js';

const SEED_PNG = fileURLToPath(new URL('../default/content/default_Seraphina.png', import.meta.url));
const SEED_PNG_BUFFER = fs.readFileSync(SEED_PNG);

function buildUserDirs(root) {
    const dirs = {
        root,
        avatars: path.join(root, 'User Avatars'),
        characters: path.join(root, 'characters'),
        backgrounds: path.join(root, 'backgrounds'),
        userImages: path.join(root, 'user', 'images'),
        files: path.join(root, 'user', 'files'),
        thumbnails: path.join(root, 'thumbnails'),
        thumbnailsBg: path.join(root, 'thumbnails', 'bg'),
        thumbnailsAvatar: path.join(root, 'thumbnails', 'avatar'),
        thumbnailsPersona: path.join(root, 'thumbnails', 'persona'),
    };
    for (const dir of Object.values(dirs)) {
        fs.mkdirSync(dir, { recursive: true });
    }
    return dirs;
}

describe('POST /api/avatars/copy, POST /api/backgrounds/copy, and safe /api/files/*', () => {
    let tempRoot;
    let userRoot;
    let outsideDir;
    let dirs;
    let idempotency;
    let app;

    beforeEach(async () => {
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-assets-copy-files-'));
        userRoot = path.join(tempRoot, 'user-data');
        outsideDir = path.join(tempRoot, 'outside');
        fs.mkdirSync(outsideDir, { recursive: true });
        dirs = buildUserDirs(userRoot);
        idempotency = createIdempotencyMiddleware();

        app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            req.user = {
                profile: { handle: 'alice', admin: true },
                directories: dirs,
            };
            if (req.path === '/api/avatars/upload' && req.headers['x-test-upload-file']) {
                req.file = {
                    destination: outsideDir,
                    filename: String(req.headers['x-test-upload-file']),
                };
            }
            next();
        });
        app.use(syncWriteGateMiddleware());
        app.use(idempotency);
        app.use('/api/avatars', avatarsRouter);
        app.use('/api/backgrounds', backgroundsRouter);
        app.use('/api/files', filesRouter);
        app.use(storageErrorHandler);
    });

    afterEach(() => {
        setReadOnly(false);
        idempotency?.dispose();
        if (tempRoot) {
            fs.rmSync(tempRoot, { recursive: true, force: true });
            tempRoot = null;
        }
    });

    afterAll(() => {
        setReadOnly(false);
    });

    describe('POST /api/avatars/copy', () => {
        test('copies an existing avatar into directories.avatars with collision-safe naming and idempotency replay', async () => {
            fs.writeFileSync(path.join(dirs.avatars, 'alice.png'), SEED_PNG_BUFFER);

            const res1 = await request(app)
                .post('/api/avatars/copy')
                .set('X-Idempotency-Key', 'avatar-copy-1')
                .send({ sourceFileName: 'alice.png' })
                .expect(200);

            expect(res1.body).toEqual({ ok: true, fileName: 'alice (1).png' });
            expect(fs.readFileSync(path.join(dirs.avatars, 'alice (1).png'))).toEqual(SEED_PNG_BUFFER);

            // Idempotent replay does not create alice (2).png
            const replay = await request(app)
                .post('/api/avatars/copy')
                .set('X-Idempotency-Key', 'avatar-copy-1')
                .send({ sourceFileName: 'alice.png' })
                .expect(200);
            expect(replay.body).toEqual({ ok: true, fileName: 'alice (1).png' });
            expect(fs.existsSync(path.join(dirs.avatars, 'alice (2).png'))).toBe(false);

            // Copying with explicit targetBaseName appends extension if missing and avoids collision
            const res2 = await request(app)
                .post('/api/avatars/copy')
                .send({ sourceFileName: 'alice.png', targetBaseName: 'persona-copy' })
                .expect(200);
            expect(res2.body).toEqual({ ok: true, fileName: 'persona-copy.png' });

            const res3 = await request(app)
                .post('/api/avatars/copy')
                .send({ sourceFileName: 'alice.png', targetBaseName: 'persona-copy.png' })
                .expect(200);
            expect(res3.body).toEqual({ ok: true, fileName: 'persona-copy (1).png' });
        });

        test('copies a character PNG avatar when sourceType is character and strips character card metadata', async () => {
            const cardPayload = JSON.stringify({
                spec: 'chara_card_v2',
                spec_version: '2.0',
                data: { name: 'Seraphina', description: 'Private card payload' },
            });
            const cardBytes = writeCardChunk(SEED_PNG_BUFFER, cardPayload);
            fs.writeFileSync(path.join(dirs.characters, 'Seraphina.png'), cardBytes);

            const res = await request(app)
                .post('/api/avatars/copy')
                .send({
                    sourceFileName: 'Seraphina.png',
                    sourceType: 'character',
                    targetBaseName: 'Seraphina (Persona)',
                })
                .expect(200);

            expect(res.body).toEqual({ ok: true, fileName: 'Seraphina (Persona).png' });
            const copiedBytes = fs.readFileSync(path.join(dirs.avatars, 'Seraphina (Persona).png'));
            expect(() => readCardChunk(copiedBytes)).toThrow();
        });

        test('copies from persona thumbnail or default user avatar when requested', async () => {
            fs.writeFileSync(path.join(dirs.thumbnailsPersona, 'thumb-only.png'), SEED_PNG_BUFFER);

            const thumbRes = await request(app)
                .post('/api/avatars/copy')
                .send({
                    sourceFileName: 'thumb-only.png',
                    sourceType: 'thumbnail',
                    targetBaseName: 'thumb-only.png',
                })
                .expect(200);
            expect(thumbRes.body).toEqual({ ok: true, fileName: 'thumb-only.png' });
            expect(fs.existsSync(path.join(dirs.avatars, 'thumb-only.png'))).toBe(true);

            const defaultRes = await request(app)
                .post('/api/avatars/copy')
                .send({
                    sourceType: 'default',
                    targetBaseName: 'fresh-default.png',
                })
                .expect(200);
            expect(defaultRes.body).toEqual({ ok: true, fileName: 'fresh-default.png' });
            expect(fs.existsSync(path.join(dirs.avatars, 'fresh-default.png'))).toBe(true);
        });

        test('rejects path traversal, symlink escapes, invalid sourceType, and returns 404 for missing source', async () => {
            fs.writeFileSync(path.join(dirs.avatars, 'valid.png'), SEED_PNG_BUFFER);
            const secretFile = path.join(outsideDir, 'secret.png');
            fs.writeFileSync(secretFile, 'top-secret');
            fs.symlinkSync(secretFile, path.join(dirs.avatars, 'escape.png'));
            fs.symlinkSync(secretFile, path.join(dirs.characters, 'char-escape.png'));

            for (const payload of [
                { sourceFileName: '../outside/secret.png' },
                { sourceFileName: '../characters/Seraphina.png' },
                { sourceFileName: 'sub/valid.png' },
                { sourceFileName: '..\\outside\\secret.png' },
                { sourceFileName: '..' },
                { sourceFileName: 'valid.png', targetBaseName: '../evil.png' },
                { sourceFileName: 'valid.png', targetBaseName: 'sub/evil.png' },
                { sourceFileName: 'valid.png', sourceType: 'secrets' },
                { sourceFileName: 'escape.png' },
                { sourceFileName: 'char-escape.png', sourceType: 'character' },
            ]) {
                const res = await request(app).post('/api/avatars/copy').send(payload);
                expect([400, 403]).toContain(res.status);
            }

            await request(app)
                .post('/api/avatars/copy')
                .send({ sourceFileName: 'missing.png' })
                .expect(404);
        });

        test('enforces read-only mode (503 storage_read_only) across /copy, /delete, and /upload', async () => {
            fs.writeFileSync(path.join(dirs.avatars, 'valid.png'), SEED_PNG_BUFFER);
            setReadOnly(true);

            const copyRes = await request(app)
                .post('/api/avatars/copy')
                .send({ sourceFileName: 'valid.png' })
                .expect(503);
            expect(copyRes.body).toMatchObject({ error: 'storage_read_only' });

            const delRes = await request(app)
                .post('/api/avatars/delete')
                .send({ avatar: 'valid.png' })
                .expect(503);
            expect(delRes.body).toMatchObject({ error: 'storage_read_only' });
            expect(fs.existsSync(path.join(dirs.avatars, 'valid.png'))).toBe(true);

            const uploadRes = await request(app)
                .post('/api/avatars/upload')
                .send({ overwrite_name: 'valid.png' })
                .expect(503);
            expect(uploadRes.body).toMatchObject({ error: 'storage_read_only' });
        });

        test('rejects 12000x12000 pixel bombs on /upload and thumbnail transcode /copy with HTTP 413', async () => {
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

            const tempUploadPath = path.join(outsideDir, 'bomb-upload.png');
            fs.writeFileSync(tempUploadPath, bombPng);
            const uploadRes = await request(app)
                .post('/api/avatars/upload')
                .set('x-test-upload-file', 'bomb-upload.png')
                .send({ overwrite_name: 'bomb-avatar.png' })
                .expect(413);
            expect(uploadRes.body.code).toBe('IMAGE_PIXEL_LIMIT_EXCEEDED');
            expect(fs.existsSync(path.join(dirs.avatars, 'bomb-avatar.png'))).toBe(false);
            expect(fs.existsSync(tempUploadPath)).toBe(false);

            // Minimal 54-byte BMP header declaring 12000x12000 for thumbnail->PNG transcode path.
            const bombBmp = Buffer.alloc(54);
            bombBmp.write('BM', 0, 'ascii');
            bombBmp.writeUInt32LE(54, 2);
            bombBmp.writeUInt32LE(54, 10);
            bombBmp.writeUInt32LE(40, 14);
            bombBmp.writeInt32LE(12000, 18);
            bombBmp.writeInt32LE(12000, 22);
            bombBmp.writeUInt16LE(1, 26);
            bombBmp.writeUInt16LE(24, 28);
            fs.writeFileSync(path.join(dirs.thumbnailsPersona, 'bomb-thumb.bmp'), bombBmp);

            const copyRes = await request(app)
                .post('/api/avatars/copy')
                .send({
                    sourceType: 'thumbnail',
                    sourceFileName: 'bomb-thumb.bmp',
                    targetBaseName: 'bomb-from-thumb.png',
                })
                .expect(413);
            expect(copyRes.body.code).toBe('IMAGE_PIXEL_LIMIT_EXCEEDED');
            expect(fs.existsSync(path.join(dirs.avatars, 'bomb-from-thumb.png'))).toBe(false);
        });
    });

    describe('POST /api/backgrounds/copy', () => {
        test('copies user image (including leading slash and URL-encoded paths) and system backgrounds with collision safety and metadata registration', async () => {
            const charImgDir = path.join(dirs.userImages, 'Char One');
            fs.mkdirSync(charImgDir, { recursive: true });
            const encodedSrc = path.join(charImgDir, 'my bg.png');
            fs.writeFileSync(encodedSrc, SEED_PNG_BUFFER);

            const res1 = await request(app)
                .post('/api/backgrounds/copy')
                .set('X-Idempotency-Key', 'bg-copy-1')
                .send({
                    sourcePath: '/user/images/Char%20One/my%20bg.png',
                    targetName: 'Forest Glade.png',
                })
                .expect(200);

            expect(res1.body).toEqual({
                ok: true,
                name: 'Forest Glade.png',
                url: 'backgrounds/Forest%20Glade.png',
            });
            expect(fs.readFileSync(path.join(dirs.backgrounds, 'Forest Glade.png'))).toEqual(SEED_PNG_BUFFER);

            // Synced metadata index & cache registered just like /upload
            const metadataIndex = JSON.parse(fs.readFileSync(path.join(userRoot, 'image-metadata.json'), 'utf8'));
            expect(metadataIndex.images['backgrounds/Forest Glade.png']).toBeDefined();

            // Idempotent replay does not create a collision copy
            const replay = await request(app)
                .post('/api/backgrounds/copy')
                .set('X-Idempotency-Key', 'bg-copy-1')
                .send({
                    sourcePath: '/user/images/Char%20One/my%20bg.png',
                    targetName: 'Forest Glade.png',
                })
                .expect(200);
            expect(replay.body).toEqual(res1.body);
            expect(fs.existsSync(path.join(dirs.backgrounds, 'Forest Glade (1).png'))).toBe(false);

            // Unencoded relative user/images path + collision-safe target
            const res2 = await request(app)
                .post('/api/backgrounds/copy')
                .send({
                    sourcePath: 'user/images/Char One/my bg.png',
                    targetName: 'Forest Glade.png',
                })
                .expect(200);
            expect(res2.body).toEqual({
                ok: true,
                name: 'Forest Glade (1).png',
                url: 'backgrounds/Forest%20Glade%20(1).png',
            });

            // Copying from /backgrounds/... without targetName uses collision-safe source basename
            const res3 = await request(app)
                .post('/api/backgrounds/copy')
                .send({ sourcePath: '/backgrounds/Forest%20Glade.png' })
                .expect(200);
            expect(res3.body).toEqual({
                ok: true,
                name: 'Forest Glade (2).png',
                url: 'backgrounds/Forest%20Glade%20(2).png',
            });
        });

        test('rejects disallowed directories, traversal, sibling-prefix paths, and symlink escapes; returns 404 for missing source', async () => {
            fs.writeFileSync(path.join(userRoot, 'settings.json'), '{"secret":1}');
            fs.writeFileSync(path.join(dirs.files, 'note.txt'), 'private');
            fs.writeFileSync(path.join(dirs.characters, 'Card.png'), SEED_PNG_BUFFER);
            const siblingImagesEvil = path.join(userRoot, 'user', 'images-evil');
            fs.mkdirSync(siblingImagesEvil, { recursive: true });
            fs.writeFileSync(path.join(siblingImagesEvil, 'evil.png'), SEED_PNG_BUFFER);
            const outsideSecret = path.join(outsideDir, 'outside.png');
            fs.writeFileSync(outsideSecret, SEED_PNG_BUFFER);
            fs.symlinkSync(outsideSecret, path.join(dirs.userImages, 'symlink-escape.png'));
            fs.symlinkSync(outsideSecret, path.join(dirs.backgrounds, 'bg-escape.png'));

            for (const sourcePath of [
                'settings.json',
                '/user/files/note.txt',
                '/characters/Card.png',
                '/user/images-evil/evil.png',
                '/user/images/../files/note.txt',
                '/user/images/../../outside/outside.png',
                '/backgrounds/../settings.json',
                '/user/images/symlink-escape.png',
                '/backgrounds/bg-escape.png',
                'https://example.com/bg.png',
                '',
            ]) {
                const res = await request(app).post('/api/backgrounds/copy').send({ sourcePath });
                expect([400, 403]).toContain(res.status);
            }

            fs.writeFileSync(path.join(dirs.userImages, 'valid-bg.png'), SEED_PNG_BUFFER);
            for (const badTarget of ['../evil.png', 'sub/evil.png', '..\\evil.png', '..']) {
                const res = await request(app)
                    .post('/api/backgrounds/copy')
                    .send({ sourcePath: '/user/images/valid-bg.png', targetName: badTarget });
                expect([400, 403]).toContain(res.status);
            }

            // Reject non-image and SVG extensions (and verify no files were created).
            for (const disallowedTarget of ['payload.html', 'script.js', 'vector.svg']) {
                const res = await request(app)
                    .post('/api/backgrounds/copy')
                    .send({ sourcePath: '/user/images/valid-bg.png', targetName: disallowedTarget })
                    .expect(400);
                expect(res.body.error).toBeTruthy();
                expect(fs.existsSync(path.join(dirs.backgrounds, disallowedTarget))).toBe(false);
            }

            // Reject non-raster source when targetName omits extension.
            fs.writeFileSync(path.join(dirs.userImages, 'vector-src.svg'), '<svg/>');
            await request(app)
                .post('/api/backgrounds/copy')
                .send({ sourcePath: '/user/images/vector-src.svg', targetName: 'CopiedSvg' })
                .expect(400);

            // Extensionless raster target inherits source extension (.png) and succeeds.
            const extlessRes = await request(app)
                .post('/api/backgrounds/copy')
                .send({ sourcePath: '/user/images/valid-bg.png', targetName: 'Moonlit Lake' })
                .expect(200);
            expect(extlessRes.body.name).toBe('Moonlit Lake.png');

            await request(app)
                .post('/api/backgrounds/copy')
                .send({ sourcePath: '/user/images/missing.png' })
                .expect(404);
        });

        test('enforces read-only mode (503 storage_read_only) across /copy, /delete, and /rename', async () => {
            fs.writeFileSync(path.join(dirs.backgrounds, 'glade.png'), SEED_PNG_BUFFER);
            fs.writeFileSync(path.join(dirs.userImages, 'src.png'), SEED_PNG_BUFFER);
            setReadOnly(true);

            expect((await request(app).post('/api/backgrounds/copy').send({ sourcePath: 'user/images/src.png' })).status).toBe(503);
            expect((await request(app).post('/api/backgrounds/delete').send({ bg: 'glade.png' })).status).toBe(503);
            expect((await request(app).post('/api/backgrounds/rename').send({ old_bg: 'glade.png', new_bg: 'river.png' })).status).toBe(503);
            expect((await request(app).post('/api/backgrounds/upload').send({})).status).toBe(503);
            expect(fs.existsSync(path.join(dirs.backgrounds, 'glade.png'))).toBe(true);
        });

        test('/upload and /rename sanitize filenames with OS timestamp characters and allow SVG uploads', async () => {
            const uploadsDir = path.join(tempRoot, 'uploads');
            fs.mkdirSync(uploadsDir, { recursive: true });

            const uploadApp = express();
            uploadApp.use(express.json());
            uploadApp.use((req, _res, next) => {
                req.user = {
                    profile: { handle: 'alice', admin: true },
                    directories: dirs,
                };
                if (req.path === '/api/backgrounds/upload' && req.headers['x-test-upload-file']) {
                    req.file = {
                        destination: uploadsDir,
                        filename: String(req.headers['x-test-upload-file']),
                        originalname: String(req.headers['x-test-original-name'] || ''),
                    };
                }
                next();
            });
            uploadApp.use('/api/backgrounds', backgroundsRouter);

            // 1. Filename with colons (e.g. GNOME/macOS screenshot timestamp) is sanitized instead of 400-rejected
            fs.writeFileSync(path.join(uploadsDir, 'tmp-shot'), SEED_PNG_BUFFER);
            const shotRes = await request(uploadApp)
                .post('/api/backgrounds/upload')
                .set('x-test-upload-file', 'tmp-shot')
                .set('x-test-original-name', 'Screenshot 2026-12-25 12:30:00.png')
                .send({})
                .expect(200);
            expect(shotRes.text).toBe('Screenshot 2026-12-25 123000.png');
            expect(fs.existsSync(path.join(dirs.backgrounds, 'Screenshot 2026-12-25 123000.png'))).toBe(true);

            // 2. SVG image uploads are accepted
            fs.writeFileSync(path.join(uploadsDir, 'tmp-svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
            const svgRes = await request(uploadApp)
                .post('/api/backgrounds/upload')
                .set('x-test-upload-file', 'tmp-svg')
                .set('x-test-original-name', 'scene.svg')
                .send({})
                .expect(200);
            expect(svgRes.text).toBe('scene.svg');
            expect(fs.existsSync(path.join(dirs.backgrounds, 'scene.svg'))).toBe(true);

            // 3. Empty sanitized name still returns 400
            fs.writeFileSync(path.join(uploadsDir, 'tmp-empty'), SEED_PNG_BUFFER);
            await request(uploadApp)
                .post('/api/backgrounds/upload')
                .set('x-test-upload-file', 'tmp-empty')
                .set('x-test-original-name', '///')
                .send({})
                .expect(400);

            // 4. Rename sanitizes target name with colons rather than rejecting
            await request(uploadApp)
                .post('/api/backgrounds/rename')
                .send({
                    old_bg: 'Screenshot 2026-12-25 123000.png',
                    new_bg: 'Night:Scene?.png',
                })
                .expect(200);
            expect(fs.existsSync(path.join(dirs.backgrounds, 'NightScene.png'))).toBe(true);
            expect(fs.existsSync(path.join(dirs.backgrounds, 'Screenshot 2026-12-25 123000.png'))).toBe(false);

            // 5. Rename with empty sanitized name still returns 400
            await request(uploadApp)
                .post('/api/backgrounds/rename')
                .send({ old_bg: 'NightScene.png', new_bg: ':::' })
                .expect(400);
        });
    });

    describe('POST /api/files/delete-batch & sibling-prefix traversal fixes', () => {
        test('rejects sibling-prefix traversal and symlink escapes in /delete, /verify, and /delete-batch without touching outside files', async () => {
            const filesEvilDir = path.join(userRoot, 'user', 'files-evil');
            fs.mkdirSync(filesEvilDir, { recursive: true });
            const evilFile = path.join(filesEvilDir, 'secret.txt');
            fs.writeFileSync(evilFile, 'must-survive');

            const outsideFile = path.join(outsideDir, 'outside.txt');
            fs.writeFileSync(outsideFile, 'outside-must-survive');

            const goodFile = path.join(dirs.files, 'good.txt');
            fs.writeFileSync(goodFile, 'valid-content');

            fs.symlinkSync(evilFile, path.join(dirs.files, 'link-evil.txt'));
            fs.symlinkSync(filesEvilDir, path.join(dirs.files, 'dir-evil'));

            // Classic sibling-prefix traversal bug on /delete
            await request(app)
                .post('/api/files/delete')
                .send({ path: 'user/files-evil/secret.txt' })
                .expect(400);
            expect(fs.existsSync(evilFile)).toBe(true);

            await request(app)
                .post('/api/files/delete')
                .send({ path: '../outside/outside.txt' })
                .expect(400);
            expect(fs.existsSync(outsideFile)).toBe(true);

            await request(app)
                .post('/api/files/delete')
                .send({ path: 'user/files/link-evil.txt' })
                .expect(400);
            expect(fs.existsSync(evilFile)).toBe(true);

            await request(app)
                .post('/api/files/delete')
                .send({ path: 'user/files/dir-evil/secret.txt' })
                .expect(400);
            expect(fs.existsSync(evilFile)).toBe(true);

            // Classic sibling-prefix traversal bug on /verify
            const verifyRes = await request(app)
                .post('/api/files/verify')
                .send({
                    urls: [
                        'user/files/good.txt',
                        'user/files/missing.txt',
                        'user/files-evil/secret.txt',
                        'user/files/dir-evil/secret.txt',
                        'user/files/link-evil.txt',
                    ],
                })
                .expect(200);
            expect(verifyRes.body).toEqual({
                'user/files/good.txt': true,
                'user/files/missing.txt': false,
            });

            // Sibling-prefix traversal and symlink escape in /delete-batch must fail without deleting goodFile or outside files
            for (const badPath of [
                '../files-evil/secret.txt',
                'user/files-evil/secret.txt',
                'user/files/../files-evil/secret.txt',
                'user/files/link-evil.txt',
                'user/files/dir-evil/secret.txt',
                'user/files',
            ]) {
                const batchRes = await request(app)
                    .post('/api/files/delete-batch')
                    .send({ paths: ['user/files/good.txt', badPath] });
                expect([400, 403]).toContain(batchRes.status);
                expect(fs.existsSync(evilFile)).toBe(true);
                expect(fs.existsSync(outsideFile)).toBe(true);
                expect(fs.existsSync(goodFile)).toBe(true);
            }
        });

        test('deletes multiple valid files, isolates missing entries into failed[], and honors idempotency & read-only mode', async () => {
            const fileA = path.join(dirs.files, 'a.txt');
            const fileB = path.join(dirs.files, 'b.txt');
            fs.writeFileSync(fileA, 'alpha');
            fs.writeFileSync(fileB, 'beta');

            // Non-array payload rejected
            await request(app)
                .post('/api/files/delete-batch')
                .send({ paths: 'user/files/a.txt' })
                .expect(400);

            const res = await request(app)
                .post('/api/files/delete-batch')
                .set('X-Idempotency-Key', 'files-batch-1')
                .send({
                    paths: [
                        'user/files/a.txt',
                        '/user/files/b.txt',
                        'user/files/missing.txt',
                    ],
                })
                .expect(200);

            expect(res.body).toEqual({
                ok: true,
                deleted: ['user/files/a.txt', '/user/files/b.txt'],
                failed: [
                    expect.objectContaining({
                        path: 'user/files/missing.txt',
                        code: 'not_found',
                    }),
                ],
            });
            expect(fs.existsSync(fileA)).toBe(false);
            expect(fs.existsSync(fileB)).toBe(false);

            // Idempotent replay returns cached response even though files are already gone
            const replay = await request(app)
                .post('/api/files/delete-batch')
                .set('X-Idempotency-Key', 'files-batch-1')
                .send({
                    paths: [
                        'user/files/a.txt',
                        '/user/files/b.txt',
                        'user/files/missing.txt',
                    ],
                })
                .expect(200);
            expect(replay.body).toEqual(res.body);

            // Read-only mode blocks /delete-batch and /delete with 503 storage_read_only
            const fileC = path.join(dirs.files, 'c.txt');
            fs.writeFileSync(fileC, 'gamma');
            setReadOnly(true);

            const roBatch = await request(app)
                .post('/api/files/delete-batch')
                .send({ paths: ['user/files/c.txt'] })
                .expect(503);
            expect(roBatch.body).toMatchObject({ error: 'storage_read_only' });
            expect(fs.existsSync(fileC)).toBe(true);

            const roSingle = await request(app)
                .post('/api/files/delete')
                .send({ path: 'user/files/c.txt' })
                .expect(503);
            expect(roSingle.body).toMatchObject({ error: 'storage_read_only' });
            expect(fs.existsSync(fileC)).toBe(true);

            const roUpload = await request(app)
                .post('/api/files/upload')
                .send({ name: 'blocked.txt', data: Buffer.from('nope').toString('base64') })
                .expect(503);
            expect(roUpload.body).toMatchObject({ error: 'storage_read_only' });
            expect(fs.existsSync(path.join(dirs.files, 'blocked.txt'))).toBe(false);
        });
    });
});
