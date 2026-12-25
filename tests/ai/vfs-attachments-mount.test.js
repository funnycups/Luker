// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';

import { createAiService } from '../../src/ai/service.js';
import { createAiPageBridgeHub } from '../../src/ai/page-bridge.js';
import { createAiRouter } from '../../src/endpoints/ai.js';
import { AI_FILE_ATTACHMENTS_DIRECTORY } from '../../src/endpoints/files.js';
import { AI_ATTACHMENTS_DIRECTORY } from '../../src/endpoints/images.js';
import { storageErrorHandler } from '../../src/middleware/storage-errors.js';
import { diskCache } from '../../src/characters/cache.js';
import { flushSettingsBackups, saveSettings } from '../../src/settings/service.js';
import { initStorage, setReadOnly } from '../../src/storage/index.js';
import { normalizeSessionAttachments } from '../../src/ai/vfs/mounts/attachments-mount.js';

function makeOwnerDirs(rootDir, handle) {
    const userRoot = path.join(rootDir, handle);
    const dirs = {
        root: userRoot,
        files: path.join(userRoot, 'user', 'files'),
        userImages: path.join(userRoot, 'user', 'images'),
        characters: path.join(userRoot, 'characters'),
        chats: path.join(userRoot, 'chats'),
        groupChats: path.join(userRoot, 'group chats'),
        groups: path.join(userRoot, 'groups'),
        worlds: path.join(userRoot, 'worlds'),
        openAI_Settings: path.join(userRoot, 'OpenAI Settings'),
        novelAI_Settings: path.join(userRoot, 'NovelAI Settings'),
        koboldAI_Settings: path.join(userRoot, 'KoboldAI Settings'),
        textGen_Settings: path.join(userRoot, 'TextGen Settings'),
        instruct: path.join(userRoot, 'instruct'),
        context: path.join(userRoot, 'context'),
        sysprompt: path.join(userRoot, 'sysprompt'),
        reasoning: path.join(userRoot, 'reasoning'),
        states: path.join(userRoot, 'states'),
        themes: path.join(userRoot, 'themes'),
        quickReplies: path.join(userRoot, 'QuickReplies'),
        movingUI: path.join(userRoot, 'movingUI'),
        backups: path.join(userRoot, 'backups'),
        extensions: path.join(userRoot, 'extensions'),
        skills: path.join(userRoot, 'skills'),
        cardApps: path.join(userRoot, 'card-apps'),
        thumbnailsAvatar: path.join(userRoot, 'thumbnails', 'avatar'),
    };
    for (const dirPath of Object.values(dirs)) {
        fs.mkdirSync(dirPath, { recursive: true });
    }
    return dirs;
}

function buildApp(owner, aiService) {
    const app = express();
    app.use(express.json({ limit: '5mb' }));
    app.use((req, _res, next) => {
        req.user = {
            profile: { handle: owner.handle, admin: true },
            directories: owner.directories,
        };
        next();
    });
    app.use('/api/ai', createAiRouter(aiService));
    app.use(storageErrorHandler);
    return app;
}

describe('LukerVfs /attachments/ mount, binary-safe wb_read, and session manifest sync', () => {
    let tempRoot;
    let owner;
    let aiService;
    let app;
    let filesAttDir;
    let imagesAttDir;

    beforeEach(async () => {
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-vfs-att-'));
        const handle = 'tester';
        const directories = makeOwnerDirs(tempRoot, handle);
        owner = { handle, directories, isAdmin: true };
        filesAttDir = path.join(directories.files, AI_FILE_ATTACHMENTS_DIRECTORY);
        imagesAttDir = path.join(directories.userImages, AI_ATTACHMENTS_DIRECTORY);
        fs.mkdirSync(filesAttDir, { recursive: true });
        fs.mkdirSync(imagesAttDir, { recursive: true });

        await initStorage({
            mode: 'fs',
            directoriesByHandle: (h) => {
                if (h !== handle) throw new Error(`unexpected handle: ${h}`);
                return directories;
            },
        });
        setReadOnly(false);
        await saveSettings(owner, { main_api: 'openai', power_user: {}, oai_settings: {}, extension_settings: {} });

        aiService = createAiService({ pageBridgeHub: createAiPageBridgeHub() });
        app = buildApp(owner, aiService);
    });

    afterEach(async () => {
        setReadOnly(false);
        await flushSettingsBackups(owner.directories.root).catch(() => {});
        diskCache.dispose();
        fs.rmSync(tempRoot, { recursive: true, force: true });
    });

    test('turns/begin registers mixed attachments with deterministic duplicate disambiguation and exposes /attachments/ in VFS', async () => {
        fs.writeFileSync(path.join(filesAttDir, 'u1.txt'), 'alpha line 1\nalpha line 2\n', 'utf8');
        fs.writeFileSync(path.join(filesAttDir, 'u2.txt'), 'beta line 1\n', 'utf8');
        fs.writeFileSync(path.join(filesAttDir, 'u3.json'), JSON.stringify({ items: [{ id: 1, tag: 'needle' }] }), 'utf8');
        fs.writeFileSync(path.join(imagesAttDir, 'img1.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]));

        const beginRes = await request(app)
            .post('/api/ai/turns/begin')
            .send({
                sessionId: 'sess-1',
                turnId: 'turn-1',
                attachments: [
                    { path: '/user/files/_ai_attachments/u1.txt', name: 'notes.txt', mime: 'text/plain', kind: 'file' },
                    { path: '/user/files/_ai_attachments/u2.txt', name: 'notes.txt', mime: 'text/plain', kind: 'file' },
                    { path: '/user/files/_ai_attachments/u3.json', name: 'data.json', mime: 'application/json', kind: 'file' },
                    { path: '/user/images/_ai_attachments/img1.png', name: 'shot.png', mime: 'image/png', kind: 'image' },
                    // Duplicate path should deduplicate cleanly
                    { path: '/user/files/_ai_attachments/u1.txt', name: 'notes.txt', mime: 'text/plain', kind: 'file' },
                ],
            })
            .expect(200);

        expect(beginRes.body.attachments).toEqual([
            expect.objectContaining({
                path: '/user/files/_ai_attachments/u1.txt',
                vfsPath: '/attachments/notes.txt',
                name: 'notes.txt',
                kind: 'file',
            }),
            expect.objectContaining({
                path: '/user/files/_ai_attachments/u2.txt',
                vfsPath: '/attachments/notes-2.txt',
                name: 'notes.txt',
                kind: 'file',
            }),
            expect.objectContaining({
                path: '/user/files/_ai_attachments/u3.json',
                vfsPath: '/attachments/data.json',
                name: 'data.json',
                kind: 'file',
            }),
            expect.objectContaining({
                path: '/user/images/_ai_attachments/img1.png',
                vfsPath: '/attachments/shot.png',
                name: 'shot.png',
                kind: 'image',
            }),
        ]);
        // Must never leak host filesystem paths
        for (const item of beginRes.body.attachments) {
            expect(item.realTarget).toBeUndefined();
        }

        // wb_bash: ls, rg, jq, wc, and cp into /scratch
        const lsRes = await request(app)
            .post('/api/ai/vfs/bash')
            .send({ sessionId: 'sess-1', turnId: 'turn-1', command: 'ls /attachments' })
            .expect(200);
        expect(lsRes.body.exitCode).toBe(0);
        expect(lsRes.body.stdout.trim().split('\n').sort()).toEqual([
            'data.json',
            'notes-2.txt',
            'notes.txt',
            'shot.png',
        ]);

        const jqRes = await request(app)
            .post('/api/ai/vfs/bash')
            .send({ sessionId: 'sess-1', turnId: 'turn-1', command: 'jq -r ".items[0].tag" /attachments/data.json' })
            .expect(200);
        expect(jqRes.body.exitCode).toBe(0);
        expect(jqRes.body.stdout.trim()).toBe('needle');

        const rgRes = await request(app)
            .post('/api/ai/vfs/bash')
            .send({ sessionId: 'sess-1', turnId: 'turn-1', command: 'rg -n "beta" /attachments/notes-2.txt' })
            .expect(200);
        expect(rgRes.body.exitCode).toBe(0);
        expect(rgRes.body.stdout.trim()).toContain('1:beta line 1');

        const wcRes = await request(app)
            .post('/api/ai/vfs/bash')
            .send({ sessionId: 'sess-1', turnId: 'turn-1', command: 'wc -l /attachments/notes.txt' })
            .expect(200);
        expect(wcRes.body.exitCode).toBe(0);
        expect(wcRes.body.stdout).toMatch(/\b2\b/);

        // wb_read on text file returns numbered UTF-8 lines
        const readText = await request(app)
            .post('/api/ai/vfs/read')
            .send({ sessionId: 'sess-1', turnId: 'turn-1', path: '/attachments/notes.txt' })
            .expect(200);
        expect(readText.body.binary).toBeUndefined();
        expect(readText.body.totalLines).toBe(2);
        expect(readText.body.content).toBe('1 | alpha line 1\n2 | alpha line 2');
    });

    test('wb_read returns structured binary notice for PDF/PNG and decodes UTF-16 BOM text cleanly', async () => {
        const pdfBytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x00, 0xff, 0xfe]);
        const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
        const utf16LeBytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('hello\nworld', 'utf16le')]);

        fs.writeFileSync(path.join(filesAttDir, 'doc.pdf'), pdfBytes);
        fs.writeFileSync(path.join(imagesAttDir, 'pic.png'), pngBytes);
        fs.writeFileSync(path.join(filesAttDir, 'wide.txt'), utf16LeBytes);

        await request(app)
            .post('/api/ai/turns/begin')
            .send({
                sessionId: 'sess-bin',
                turnId: 'turn-bin',
                attachments: [
                    { path: '/user/files/_ai_attachments/doc.pdf', name: 'doc.pdf', mime: 'application/pdf', kind: 'file' },
                    { path: '/user/images/_ai_attachments/pic.png', name: 'pic.png', mime: 'image/png', kind: 'image' },
                    { path: '/user/files/_ai_attachments/wide.txt', name: 'wide.txt', mime: 'text/plain', kind: 'file' },
                ],
            })
            .expect(200);

        const pdfRead = await request(app)
            .post('/api/ai/vfs/read')
            .send({ sessionId: 'sess-bin', turnId: 'turn-bin', path: '/attachments/doc.pdf' })
            .expect(200);
        expect(pdfRead.body).toMatchObject({
            path: '/attachments/doc.pdf',
            binary: true,
            bytes: pdfBytes.length,
            mime: 'application/pdf',
            totalLines: 0,
        });
        expect(pdfRead.body.content).toContain('[Binary file: /attachments/doc.pdf');

        const pngRead = await request(app)
            .post('/api/ai/vfs/read')
            .send({ sessionId: 'sess-bin', turnId: 'turn-bin', path: '/attachments/pic.png' })
            .expect(200);
        expect(pngRead.body).toMatchObject({
            path: '/attachments/pic.png',
            binary: true,
            bytes: pngBytes.length,
            mime: 'image/png',
            totalLines: 0,
        });

        const utf16Read = await request(app)
            .post('/api/ai/vfs/read')
            .send({ sessionId: 'sess-bin', turnId: 'turn-bin', path: '/attachments/wide.txt' })
            .expect(200);
        expect(utf16Read.body.binary).toBeUndefined();
        expect(utf16Read.body.totalLines).toBe(2);
        expect(utf16Read.body.content).toBe('1 | hello\n2 | world');
    });

    test('enforces EROFS on writes, edits, and deletions under /attachments/', async () => {
        fs.writeFileSync(path.join(filesAttDir, 'ro.txt'), 'immutable', 'utf8');

        await request(app)
            .post('/api/ai/turns/begin')
            .send({
                sessionId: 'sess-ro',
                turnId: 'turn-ro',
                attachments: [{ path: '/user/files/_ai_attachments/ro.txt', name: 'ro.txt', kind: 'file' }],
            })
            .expect(200);

        const writeRes = await request(app)
            .post('/api/ai/vfs/write')
            .send({ sessionId: 'sess-ro', turnId: 'turn-ro', path: '/attachments/ro.txt', content: 'hacked' })
            .expect(403);
        expect(writeRes.body.error).toBe('erofs');

        const delRes = await request(app)
            .post('/api/ai/vfs/write')
            .send({ sessionId: 'sess-ro', turnId: 'turn-ro', path: '/attachments/ro.txt', delete: true })
            .expect(403);
        expect(delRes.body.error).toBe('erofs');

        const editRes = await request(app)
            .post('/api/ai/vfs/edit')
            .send({ sessionId: 'sess-ro', turnId: 'turn-ro', path: '/attachments/ro.txt', old_string: 'immutable', new_string: 'changed' })
            .expect(403);
        expect(editRes.body.error).toBe('erofs');

        const bashWrite = await request(app)
            .post('/api/ai/vfs/bash')
            .send({ sessionId: 'sess-ro', turnId: 'turn-ro', command: 'echo bad > /attachments/new.txt' })
            .expect(403);
        expect(bashWrite.body.error).toBe('erofs');

        const bashRm = await request(app)
            .post('/api/ai/vfs/bash')
            .send({ sessionId: 'sess-ro', turnId: 'turn-ro', command: 'rm /attachments/ro.txt' })
            .expect(200);
        expect(bashRm.body.exitCode).not.toBe(0);
        expect(bashRm.body.stderr).toMatch(/EROFS|read-only/i);

        // Copying from read-only /attachments into writable /scratch works cleanly
        const bashCopy = await request(app)
            .post('/api/ai/vfs/bash')
            .send({ sessionId: 'sess-ro', turnId: 'turn-ro', command: 'cp /attachments/ro.txt /scratch/ro-copy.txt && cat /scratch/ro-copy.txt' })
            .expect(200);
        expect(bashCopy.body.exitCode).toBe(0);
        expect(bashCopy.body.stdout.trim()).toBe('immutable');

        expect(fs.readFileSync(path.join(filesAttDir, 'ro.txt'), 'utf8')).toBe('immutable');
    });

    test('isolates attachments strictly per session and survives server restarts on fresh aiService', async () => {
        fs.writeFileSync(path.join(filesAttDir, 'a.txt'), 'secret-A', 'utf8');
        fs.writeFileSync(path.join(filesAttDir, 'b.txt'), 'secret-B', 'utf8');

        await request(app)
            .post('/api/ai/turns/begin')
            .send({
                sessionId: 'sess-A',
                turnId: 'turn-A',
                attachments: [{ path: '/user/files/_ai_attachments/a.txt', name: 'a.txt', kind: 'file' }],
            })
            .expect(200);

        await request(app)
            .post('/api/ai/turns/begin')
            .send({
                sessionId: 'sess-B',
                turnId: 'turn-B',
                attachments: [{ path: '/user/files/_ai_attachments/b.txt', name: 'b.txt', kind: 'file' }],
            })
            .expect(200);

        const lsA = await request(app)
            .post('/api/ai/vfs/bash')
            .send({ sessionId: 'sess-A', turnId: 'turn-A', command: 'ls /attachments' })
            .expect(200);
        expect(lsA.body.stdout.trim()).toBe('a.txt');

        const crossRead = await request(app)
            .post('/api/ai/vfs/read')
            .send({ sessionId: 'sess-A', turnId: 'turn-A', path: '/attachments/b.txt' })
            .expect(404);
        expect(crossRead.body.error).toBe('not_found');

        // Simulate server restart: brand new aiService instance
        const restartedService = createAiService({ pageBridgeHub: createAiPageBridgeHub() });
        const restartedApp = buildApp(owner, restartedService);

        await request(restartedApp)
            .post('/api/ai/turns/begin')
            .send({
                sessionId: 'sess-A',
                turnId: 'turn-A-after-restart',
                attachments: [{ path: '/user/files/_ai_attachments/a.txt', name: 'a.txt', kind: 'file' }],
            })
            .expect(200);

        const afterRestart = await request(restartedApp)
            .post('/api/ai/vfs/read')
            .send({ sessionId: 'sess-A', turnId: 'turn-A-after-restart', path: '/attachments/a.txt' })
            .expect(200);
        expect(afterRestart.body.content).toBe('1 | secret-A');

        // Deleting session evicts mounted attachments
        await request(restartedApp)
            .delete('/api/ai/sessions/sess-A')
            .expect(200);

        const afterDelete = await request(restartedApp)
            .post('/api/ai/vfs/bash')
            .send({ sessionId: 'sess-A', command: 'ls /attachments' })
            .expect(200);
        expect(afterDelete.body.stdout.trim()).toBe('');
    });

    test('rejects paths outside _ai_attachments, traversal, and symlink escapes with HTTP 400 / InvalidArgumentError', async () => {
        fs.writeFileSync(path.join(owner.directories.files, 'other.txt'), 'not-managed', 'utf8');
        const secretPath = path.join(owner.directories.root, 'settings.json');
        fs.writeFileSync(secretPath, '{"secret":true}', 'utf8');
        const escapeLink = path.join(filesAttDir, 'link.txt');
        fs.symlinkSync(secretPath, escapeLink);

        for (const badPath of [
            '/user/files/other.txt',
            '/user/files/_ai_attachments/../../settings.json',
            '/user/images/Avatar/a.png',
            '/user/files/_ai_attachments/link.txt',
        ]) {
            const res = await request(app)
                .post('/api/ai/turns/begin')
                .send({
                    sessionId: 'sess-bad',
                    turnId: `turn-bad-${Math.random().toString(36).slice(2, 6)}`,
                    attachments: [{ path: badPath, name: 'x.txt' }],
                })
                .expect(400);
            expect(res.body.error).toBe('invalid_argument');

            expect(() => normalizeSessionAttachments(owner, [{ path: badPath, name: 'x.txt' }])).toThrow();
        }
    });
});
