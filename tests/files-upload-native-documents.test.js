// SPDX-License-Identifier: AGPL-3.0-or-later
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';

import { validateAssetFileName } from '../src/endpoints/assets.js';
import { router as filesRouter } from '../src/endpoints/files.js';
import { router as staticRouter } from '../src/users/static-router.js';
import { storageErrorHandler } from '../src/middleware/storage-errors.js';
import { DOCUMENT_EXTENSION_TO_MIME, SERVER_DOCUMENT_EXTENSIONS } from '../public/scripts/lib/media-inlining.js';

function buildUserDirs(root) {
    const dirs = {
        root,
        avatars: path.join(root, 'User Avatars'),
        characters: path.join(root, 'characters'),
        backgrounds: path.join(root, 'backgrounds'),
        assets: path.join(root, 'assets'),
        userImages: path.join(root, 'user', 'images'),
        files: path.join(root, 'user', 'files'),
        extensions: path.join(root, 'extensions'),
    };
    for (const dir of Object.values(dirs)) {
        fs.mkdirSync(dir, { recursive: true });
    }
    return dirs;
}

describe('POST /api/files/upload and GET /user/files/* for native documents', () => {
    let tempRoot;
    let dirs;
    let app;

    beforeEach(() => {
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-files-native-docs-'));
        dirs = buildUserDirs(path.join(tempRoot, 'user-data'));

        app = express();
        app.use(express.json({ limit: '5mb' }));
        app.use((req, _res, next) => {
            req.user = {
                profile: { handle: 'alice', admin: false },
                directories: dirs,
            };
            next();
        });
        app.use('/api/files', filesRouter);
        app.use('/', staticRouter);
        app.use(storageErrorHandler);
    });

    afterEach(() => {
        if (tempRoot) {
            fs.rmSync(tempRoot, { recursive: true, force: true });
            tempRoot = null;
        }
    });

    test('persists original bytes for every whitelisted native document extension and serves them safely', async () => {
        for (const ext of SERVER_DOCUMENT_EXTENSIONS) {
            const fileName = `170000_doc.${ext}`;
            const rawBytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0x01, ...Buffer.from(`payload-${ext}`)]);

            const uploadRes = await request(app)
                .post('/api/files/upload')
                .send({
                    name: fileName,
                    data: rawBytes.toString('base64'),
                })
                .expect(200);

            expect(uploadRes.body.path).toBe(`/user/files/${fileName}`);

            const diskPath = path.join(dirs.files, fileName);
            expect(fs.existsSync(diskPath)).toBe(true);
            expect(fs.readFileSync(diskPath)).toEqual(rawBytes);

            const downloadRes = await request(app)
                .get(`/user/files/${fileName}`)
                .buffer(true)
                .parse((res, callback) => {
                    const chunks = [];
                    res.on('data', chunk => chunks.push(chunk));
                    res.on('end', () => callback(null, Buffer.concat(chunks)));
                })
                .expect(200);

            expect(downloadRes.body).toEqual(rawBytes);
            expect(downloadRes.headers['x-content-type-options']).toBe('nosniff');
            expect(downloadRes.headers['content-security-policy']).toBeUndefined();
            expect(downloadRes.headers['content-type']).toContain(DOCUMENT_EXTENSION_TO_MIME[ext]);
        }
    });

    test('rejects unsafe executables, scripts, macro-enabled office files, and traversal names without writing to disk', async () => {
        const payload = Buffer.from('blocked').toString('base64');
        const disallowed = [
            'malware.exe',
            'shell.php',
            'index.html',
            'script.js',
            'macro.docm',
            'macro.xlsm',
            'macro.pptm',
            'runner.bat',
            'runner.sh',
            '../escape.pdf',
            '.hidden.pdf',
        ];

        for (const name of disallowed) {
            await request(app)
                .post('/api/files/upload')
                .send({ name, data: payload })
                .expect(400);
        }

        expect(fs.readdirSync(dirs.files)).toEqual([]);
    });

    test('preserves validateAssetFileName contract for /api/assets uploads', () => {
        for (const blocked of ['report.pdf', 'slides.pptx', 'doc.docx', 'evil.exe']) {
            expect(validateAssetFileName(blocked).error).toBe(true);
        }
    });
});
