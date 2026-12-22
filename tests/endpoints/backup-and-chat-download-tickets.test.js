import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import storage from 'node-persist';
import request from 'supertest';
import yauzl from 'yauzl';

import { router as chatsRouter } from '../../src/endpoints/chats.js';
import { router as usersPrivateRouter } from '../../src/endpoints/users-private.js';
import { getChatRepo, initStorage } from '../../src/storage/index.js';
import { getUserDirectories, toKey } from '../../src/users.js';

function binaryGet(app, url, headers = {}) {
    return new Promise((resolve, reject) => {
        const req = request(app).get(url);
        for (const [k, v] of Object.entries(headers)) {
            req.set(k, v);
        }
        req.buffer(true)
            .parse((res, cb) => {
                const chunks = [];
                res.on('data', (c) => chunks.push(c));
                res.on('end', () => cb(null, Buffer.concat(chunks)));
                res.on('error', cb);
            })
            .end((err, res) => {
                if (err) reject(err);
                else resolve(res);
            });
    });
}

function readZipEntries(buffer) {
    return new Promise((resolve, reject) => {
        yauzl.fromBuffer(buffer, { lazyEntries: true }, (err, zip) => {
            if (err) return reject(err);
            /** @type {Record<string, Buffer>} */
            const entries = {};
            zip.readEntry();
            zip.on('entry', (entry) => {
                if (/\/$/.test(entry.fileName)) {
                    zip.readEntry();
                    return;
                }
                zip.openReadStream(entry, (streamErr, stream) => {
                    if (streamErr) return reject(streamErr);
                    const chunks = [];
                    stream.on('data', (c) => chunks.push(c));
                    stream.on('end', () => {
                        entries[entry.fileName] = Buffer.concat(chunks);
                        zip.readEntry();
                    });
                    stream.on('error', reject);
                });
            });
            zip.on('end', () => resolve(entries));
            zip.on('error', reject);
        });
    });
}

describe('backup and chat export download tickets', () => {
    let tmpRoot;
    let dataRoot;
    let prevDataRoot;
    let app;
    let activeUser;

    beforeEach(async () => {
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-dl-ticket-'));
        dataRoot = path.join(tmpRoot, 'data');
        fs.mkdirSync(dataRoot, { recursive: true });

        prevDataRoot = globalThis.DATA_ROOT;
        globalThis.DATA_ROOT = dataRoot;

        await initStorage({ mode: 'fs', directoriesByHandle: getUserDirectories });
        await storage.init({
            dir: path.join(dataRoot, '_storage'),
            ttl: false,
            expiredInterval: 0,
        });

        const aliceDirs = getUserDirectories('alice');
        fs.mkdirSync(aliceDirs.root, { recursive: true });
        fs.mkdirSync(aliceDirs.chats, { recursive: true });
        fs.writeFileSync(path.join(aliceDirs.root, 'settings.json'), JSON.stringify({ theme: 'night' }));

        const bobDirs = getUserDirectories('bob');
        fs.mkdirSync(bobDirs.root, { recursive: true });

        await storage.setItem(toKey('alice'), { handle: 'alice', name: 'Alice', enabled: true, admin: false });
        await storage.setItem(toKey('bob'), { handle: 'bob', name: 'Bob', enabled: true, admin: false });

        activeUser = { handle: 'alice', admin: false };

        app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            const handle = String(req.headers['x-test-user'] || activeUser.handle);
            const isAdmin = req.headers['x-test-admin'] === '1' || (handle === activeUser.handle && activeUser.admin);
            req.user = {
                profile: { handle, admin: isAdmin, enabled: true, name: handle },
                directories: getUserDirectories(handle),
            };
            next();
        });
        app.use('/api/users', usersPrivateRouter);
        app.use('/api/chats', chatsRouter);
    });

    afterEach(() => {
        globalThis.DATA_ROOT = prevDataRoot;
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    test('streams a valid backup ZIP via one-shot ticket and reports final byte count on status', async () => {
        const ticketRes = await request(app)
            .post('/api/users/backup/ticket')
            .send({ handle: 'alice', selection: { settings: true } })
            .expect(200);

        expect(ticketRes.body.ticket).toMatch(/^[a-f0-9]{64}$/);
        expect(ticketRes.body.downloadUrl).toBe(`/api/users/backup/download/${ticketRes.body.ticket}`);
        expect(ticketRes.body.statusUrl).toBe(`/api/users/backup/ticket/${ticketRes.body.ticket}`);
        expect(ticketRes.body.fileName).toMatch(/^alice-.*\.zip$/);

        const dlRes = await binaryGet(app, ticketRes.body.downloadUrl);
        expect(dlRes.status).toBe(200);
        expect(dlRes.headers['cache-control']).toBe('no-store');
        expect(dlRes.headers['content-disposition']).toContain('attachment');
        expect(dlRes.headers['content-disposition']).toContain(ticketRes.body.fileName);

        const entries = await readZipEntries(dlRes.body);
        expect(Object.keys(entries)).toContain('manifest.json');
        expect(Object.keys(entries)).toContain('settings.json');
        expect(JSON.parse(entries['settings.json'].toString('utf8'))).toEqual({ theme: 'night' });

        const statusRes = await request(app)
            .get(ticketRes.body.statusUrl)
            .expect(200);
        expect(statusRes.body).toEqual({
            status: 'done',
            bytesWritten: dlRes.body.length,
            fileName: ticketRes.body.fileName,
            error: null,
        });

        // Ticket cannot be replayed once consumed.
        const replayRes = await binaryGet(app, ticketRes.body.downloadUrl);
        expect(replayRes.status).toBe(410);
    });

    test('blocks cross-user access to backup download and status endpoints', async () => {
        const ticketRes = await request(app)
            .post('/api/users/backup/ticket')
            .send({ handle: 'alice', selection: { settings: true } })
            .expect(200);

        const crossDownload = await binaryGet(app, ticketRes.body.downloadUrl, { 'x-test-user': 'bob' });
        expect(crossDownload.status).toBe(403);

        const crossStatus = await request(app)
            .get(ticketRes.body.statusUrl)
            .set('x-test-user', 'bob')
            .expect(403);
        expect(crossStatus.body.error).toBe('Unauthorized');

        // Rejects empty category selection and unauthorized target handle upfront.
        await request(app)
            .post('/api/users/backup/ticket')
            .send({ handle: 'alice', selection: { settings: false, secrets: false, characters: false, chats: false, lorebooks: false, presets: false, assets: false, extensions: false, globalExtensions: false, vectors: false } })
            .expect(400);

        await request(app)
            .post('/api/users/backup/ticket')
            .send({ handle: 'bob', selection: { settings: true } })
            .expect(403);
    });

    test('streams chat exports via one-shot ticket with attachment headers and rejects missing chats upfront', async () => {
        await getChatRepo().save(
            'alice',
            'Heroine',
            'session-1',
            { user_name: 'User', character_name: 'Heroine' },
            [{ name: 'Heroine', is_user: false, mes: 'Welcome back.' }],
            null,
        );

        await request(app)
            .post('/api/chats/export/ticket')
            .send({
                is_group: false,
                avatar_url: 'Heroine.png',
                file: 'missing.jsonl',
                exportfilename: 'missing.jsonl',
                format: 'jsonl',
            })
            .expect(404);

        const ticketRes = await request(app)
            .post('/api/chats/export/ticket')
            .send({
                is_group: false,
                avatar_url: 'Heroine.png',
                file: 'session-1.jsonl',
                exportfilename: 'session-1.jsonl',
                format: 'jsonl',
            })
            .expect(200);

        expect(ticketRes.body.downloadUrl).toBe(`/api/chats/export/download/${ticketRes.body.ticket}`);

        const crossDownload = await binaryGet(app, ticketRes.body.downloadUrl, { 'x-test-user': 'bob' });
        expect(crossDownload.status).toBe(403);

        const dlRes = await binaryGet(app, ticketRes.body.downloadUrl);
        expect(dlRes.status).toBe(200);
        expect(dlRes.headers['cache-control']).toBe('no-store');
        expect(dlRes.headers['content-disposition']).toContain('attachment');
        expect(dlRes.headers['content-disposition']).toContain('session-1.jsonl');
        expect(dlRes.body.toString('utf8')).toContain('Welcome back.');

        const statusRes = await request(app)
            .get(ticketRes.body.statusUrl)
            .expect(200);
        expect(statusRes.body).toEqual({
            status: 'done',
            bytesWritten: dlRes.body.length,
            fileName: 'session-1.jsonl',
            error: null,
        });

        const replayRes = await binaryGet(app, ticketRes.body.downloadUrl);
        expect(replayRes.status).toBe(410);
    });
});
