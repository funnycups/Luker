// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect } from '@jest/globals';

import { testWithResources } from '../harness/jest.js';
import { setReadOnly } from '../../src/storage/read-only-mode.js';
import { router as filesRouter, AI_FILE_ATTACHMENTS_DIRECTORY } from '../../src/endpoints/files.js';

function createTestApp(root) {
    const filesDir = path.join(root, 'user', 'files');
    fs.mkdirSync(filesDir, { recursive: true });
    const app = express();
    app.use(express.json({ limit: '20mb' }));
    app.use((req, _res, next) => {
        req.user = {
            profile: { handle: 'test-user' },
            directories: { root, files: filesDir },
        };
        next();
    });
    app.use('/api/files', filesRouter);
    return { app, filesDir };
}

async function startServer(app) {
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    return {
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise(resolve => server.close(resolve)),
    };
}

describe('POST /api/files AI file attachment endpoints', () => {
    afterEach(() => {
        setReadOnly(false);
    });

    testWithResources('upload-attachment persists text, JSON, PDF, code, and extensionless files atomically and hides _ai_attachments from /list', async (scope) => {
        const dir = await scope.directory('file-att-upload');
        const { app, filesDir } = createTestApp(dir.path);
        const srv = await startServer(app);
        try {
            const samples = [
                { name: 'notes.txt', bytes: Buffer.from('hello workbench\n', 'utf8'), extPattern: /\.txt$/ },
                { name: 'card.json', bytes: Buffer.from('{"name":"Alice"}', 'utf8'), extPattern: /\.json$/ },
                { name: 'report.PDF', bytes: Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]), extPattern: /\.pdf$/ },
                { name: 'script.js', bytes: Buffer.from('console.log(1);\n', 'utf8'), extPattern: /\.js$/ },
                { name: 'Makefile', bytes: Buffer.from('all:\n\techo ok\n', 'utf8'), extPattern: /^\/user\/files\/_ai_attachments\/[0-9a-f-]+$/ },
            ];

            for (const sample of samples) {
                const res = await fetch(`${srv.baseUrl}/api/files/upload-attachment`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        name: sample.name,
                        data: sample.bytes.toString('base64'),
                    }),
                });
                expect(res.status).toBe(200);
                const body = await res.json();
                expect(body.path).toMatch(/^\/user\/files\/_ai_attachments\//);
                expect(body.path).toMatch(sample.extPattern);
                expect(body.size).toBe(sample.bytes.length);

                const diskPath = path.join(dir.path, body.path.replace(/^\/+/, ''));
                expect(fs.readFileSync(diskPath).equals(sample.bytes)).toBe(true);
            }

            // /list returns only top-level regular files in user/files, not _ai_attachments directory
            fs.writeFileSync(path.join(filesDir, 'top.txt'), 'top');
            const listRes = await fetch(`${srv.baseUrl}/api/files/list`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({}),
            });
            expect(listRes.status).toBe(200);
            const listed = await listRes.json();
            expect(listed).toEqual(['top.txt']);
        } finally {
            await srv.close();
        }
    });

    testWithResources('upload-attachment rejects unsafe extensions and read-only storage mode', async (scope) => {
        const dir = await scope.directory('file-att-unsafe');
        const { app, filesDir } = createTestApp(dir.path);
        const srv = await startServer(app);
        try {
            for (const badName of ['malware.exe', 'shell.php', 'dropper.BAT', 'macro.docm', '.exe']) {
                const res = await fetch(`${srv.baseUrl}/api/files/upload-attachment`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        name: badName,
                        data: Buffer.from('nope').toString('base64'),
                    }),
                });
                expect(res.status).toBe(400);
            }

            const missingData = await fetch(`${srv.baseUrl}/api/files/upload-attachment`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name: 'a.txt' }),
            });
            expect(missingData.status).toBe(400);

            setReadOnly(true, 'storage migration in progress');
            const roRes = await fetch(`${srv.baseUrl}/api/files/upload-attachment`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name: 'a.txt', data: Buffer.from('ok').toString('base64') }),
            });
            expect(roRes.status).toBe(503);
            expect(await roRes.json()).toMatchObject({ error: 'storage_read_only' });

            const attDir = path.join(filesDir, AI_FILE_ATTACHMENTS_DIRECTORY);
            expect(fs.existsSync(attDir) ? fs.readdirSync(attDir) : []).toEqual([]);
        } finally {
            await srv.close();
        }
    });

    testWithResources('copy clones lossless bytes, reports missing paths, and delete-batch removes _ai_attachments files independently', async (scope) => {
        const dir = await scope.directory('file-att-lifecycle');
        const { app } = createTestApp(dir.path);
        const srv = await startServer(app);
        try {
            const rawBytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x10, 0x20, 0x30]);
            const upRes = await fetch(`${srv.baseUrl}/api/files/upload-attachment`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    name: 'spec.pdf',
                    data: rawBytes.toString('base64'),
                }),
            });
            expect(upRes.status).toBe(200);
            const { path: uploadedPath } = await upRes.json();

            const missingPath = `/user/files/${AI_FILE_ATTACHMENTS_DIRECTORY}/does-not-exist.pdf`;
            const copyRes = await fetch(`${srv.baseUrl}/api/files/copy`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ paths: [uploadedPath, missingPath] }),
            });
            expect(copyRes.status).toBe(200);
            const copied = await copyRes.json();
            const copiedPath = copied.copies[uploadedPath];
            expect(copiedPath).toMatch(/^\/user\/files\/_ai_attachments\/.+\.pdf$/);
            expect(copiedPath).not.toBe(uploadedPath);
            expect(copied.missing).toEqual([missingPath]);

            const origDisk = path.join(dir.path, uploadedPath.replace(/^\/+/, ''));
            const copyDisk = path.join(dir.path, copiedPath.replace(/^\/+/, ''));
            expect(fs.readFileSync(copyDisk).equals(rawBytes)).toBe(true);

            // Deleting original leaves forked copy intact
            const delRes = await fetch(`${srv.baseUrl}/api/files/delete-batch`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    paths: [uploadedPath, `/user/files/${AI_FILE_ATTACHMENTS_DIRECTORY}/already-gone.pdf`],
                }),
            });
            expect(delRes.status).toBe(200);
            const delBody = await delRes.json();
            expect(delBody.deleted).toEqual([uploadedPath]);
            expect(delBody.failed).toEqual([
                { path: `/user/files/${AI_FILE_ATTACHMENTS_DIRECTORY}/already-gone.pdf`, code: 'not_found', error: 'File not found' },
            ]);
            expect(fs.existsSync(origDisk)).toBe(false);
            expect(fs.existsSync(copyDisk)).toBe(true);
        } finally {
            await srv.close();
        }
    });

    testWithResources('copy confines strictly to _ai_attachments, rejects symlinks and escapes, rolls back on mid-batch error, and enforces read-only', async (scope) => {
        const dir = await scope.directory('file-att-copy-security');
        const { app, filesDir } = createTestApp(dir.path);
        const srv = await startServer(app);
        try {
            const attDir = path.join(filesDir, AI_FILE_ATTACHMENTS_DIRECTORY);
            fs.mkdirSync(attDir, { recursive: true });
            const validFile = path.join(attDir, 'valid.txt');
            fs.writeFileSync(validFile, 'keep-bytes');
            const regularTopFile = path.join(filesDir, 'ordinary.txt');
            fs.writeFileSync(regularTopFile, 'not-an-ai-attachment');
            const secretOutside = path.join(dir.path, 'secret.txt');
            fs.writeFileSync(secretOutside, 'top-secret');
            const escapeLink = path.join(attDir, 'escape-link.txt');
            fs.symlinkSync(secretOutside, escapeLink);

            // Rejects files outside _ai_attachments
            const outsideRes = await fetch(`${srv.baseUrl}/api/files/copy`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ paths: ['/user/files/ordinary.txt'] }),
            });
            expect(outsideRes.status).toBe(400);

            // Rejects path traversal
            const traversalRes = await fetch(`${srv.baseUrl}/api/files/copy`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ paths: ['/user/files/_ai_attachments/../../secret.txt'] }),
            });
            expect(traversalRes.status).toBe(400);

            // Rejects symlink escape
            const symlinkRes = await fetch(`${srv.baseUrl}/api/files/copy`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ paths: ['/user/files/_ai_attachments/escape-link.txt'] }),
            });
            expect(symlinkRes.status).toBe(400);

            // Mid-batch invalid path rolls back / leaves zero newly created files
            const beforeEntries = fs.readdirSync(attDir).sort();
            const midBatchRes = await fetch(`${srv.baseUrl}/api/files/copy`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    paths: [
                        '/user/files/_ai_attachments/valid.txt',
                        '/user/files/ordinary.txt',
                    ],
                }),
            });
            expect(midBatchRes.status).toBe(400);
            expect(fs.readdirSync(attDir).sort()).toEqual(beforeEntries);

            // Read-only mode returns 503 storage_read_only
            setReadOnly(true, 'storage migration in progress');
            const roCopy = await fetch(`${srv.baseUrl}/api/files/copy`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ paths: ['/user/files/_ai_attachments/valid.txt'] }),
            });
            expect(roCopy.status).toBe(503);
            expect(await roCopy.json()).toMatchObject({ error: 'storage_read_only' });
        } finally {
            await srv.close();
        }
    });
});
