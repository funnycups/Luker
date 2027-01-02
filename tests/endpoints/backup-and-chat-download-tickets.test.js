import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import storage from 'node-persist';
import request from 'supertest';
import yauzl from 'yauzl';

import { router as chatsRouter } from '../../src/endpoints/chats.js';
import { router as usersPrivateRouter } from '../../src/endpoints/users-private.js';
import * as storageIndex from '../../src/storage/index.js';
import { evictUserDirectoriesCache, getUserDirectories, toKey } from '../../src/users.js';

async function flushAsync(turns = 2) {
    for (let i = 0; i < turns; i += 1) {
        await new Promise((resolve) => setImmediate(resolve));
    }
}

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
        evictUserDirectoriesCache('alice');
        evictUserDirectoriesCache('bob');

        await storageIndex.initStorage({ mode: 'fs', directoriesByHandle: getUserDirectories });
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
        jest.restoreAllMocks();
        evictUserDirectoriesCache('alice');
        evictUserDirectoriesCache('bob');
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
        await storageIndex.getChatRepo().save(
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
        expect(dlRes.headers['content-type']).toContain('application/x-ndjson');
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

    test('HEAD probes on backup and chat download tickets return 200 without consuming the ticket', async () => {
        const backupTicket = await request(app)
            .post('/api/users/backup/ticket')
            .send({ handle: 'alice', selection: { settings: true } })
            .expect(200);

        await request(app)
            .head(backupTicket.body.downloadUrl)
            .set('x-test-user', 'bob')
            .expect(403);

        const backupHead = await request(app)
            .head(backupTicket.body.downloadUrl)
            .expect(200);
        expect(backupHead.headers['cache-control']).toBe('no-store');
        expect(backupHead.headers['x-content-type-options']).toBe('nosniff');
        expect(backupHead.headers['content-disposition']).toContain('attachment');
        expect(backupHead.headers['content-disposition']).toContain(backupTicket.body.fileName);

        const backupGet = await binaryGet(app, backupTicket.body.downloadUrl);
        expect(backupGet.status).toBe(200);
        const entries = await readZipEntries(backupGet.body);
        expect(Object.keys(entries)).toContain('settings.json');

        await request(app)
            .head(backupTicket.body.downloadUrl)
            .expect(410);

        await storageIndex.getChatRepo().save(
            'alice',
            'Heroine',
            'head-probe',
            { user_name: 'User', character_name: 'Heroine' },
            [{ name: 'Heroine', is_user: false, mes: 'Probe safe.' }],
            null,
        );

        const chatTicket = await request(app)
            .post('/api/chats/export/ticket')
            .send({
                is_group: false,
                avatar_url: 'Heroine.png',
                file: 'head-probe.jsonl',
                exportfilename: 'head-probe.jsonl',
                format: 'jsonl',
            })
            .expect(200);

        const chatHead = await request(app)
            .head(chatTicket.body.downloadUrl)
            .expect(200);
        expect(chatHead.headers['cache-control']).toBe('no-store');
        expect(chatHead.headers['x-content-type-options']).toBe('nosniff');
        expect(chatHead.headers['content-type']).toContain('application/x-ndjson');
        expect(chatHead.headers['content-disposition']).toContain('attachment');
        expect(chatHead.headers['content-disposition']).toContain('head-probe.jsonl');

        const chatGet = await binaryGet(app, chatTicket.body.downloadUrl);
        expect(chatGet.status).toBe(200);
        expect(chatGet.headers['content-type']).toContain('application/x-ndjson');
        expect(chatGet.body.toString('utf8')).toContain('Probe safe.');
    });

    test('validates chat export file parameter and sanitizes degenerate exportfilename values', async () => {
        await storageIndex.getChatRepo().save(
            'alice',
            'Heroine',
            'valid-chat',
            { user_name: 'User', character_name: 'Heroine' },
            [{ name: 'Heroine', is_user: false, mes: 'Hello.' }],
            null,
        );

        for (const badFile of [123, ['valid-chat.jsonl'], {}, '   ']) {
            await request(app)
                .post('/api/chats/export/ticket')
                .send({
                    is_group: false,
                    avatar_url: 'Heroine.png',
                    file: badFile,
                    format: 'jsonl',
                })
                .expect(400);
        }

        for (const degenerateName of ['/', '..', '.']) {
            const ticketRes = await request(app)
                .post('/api/chats/export/ticket')
                .send({
                    is_group: false,
                    avatar_url: 'Heroine.png',
                    file: 'valid-chat.jsonl',
                    exportfilename: degenerateName,
                    format: 'jsonl',
                })
                .expect(200);
            expect(ticketRes.body.fileName).toBe('valid-chat.jsonl');
        }
    });

    test('terminates chunked HTTP response and tears down dump stream when post-header dumpUser fails', async () => {
        const realEngine = storageIndex.getStorageEngine();
        const prevKind = realEngine.kind;
        const leakedDumpStream = new PassThrough();

        const server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
        const baseUrl = `http://127.0.0.1:${addr.port}`;

        try {
            realEngine.kind = 'sqlite';
            // Case 1: dumpUser rejects after manifest.json has already flushed HTTP response headers.
            let notifyHeadersFlushed;
            const headersFlushed = new Promise((resolve) => { notifyHeadersFlushed = resolve; });
            jest.spyOn(realEngine, 'dumpUser').mockImplementation(async () => {
                await headersFlushed;
                throw new Error('sqlite dump query failed');
            });

            const ticketRes = await request(app)
                .post('/api/users/backup/ticket')
                .send({ handle: 'alice', selection: { settings: true } })
                .expect(200);

            const outcome = await new Promise((resolve) => {
                const req = http.get(`${baseUrl}${ticketRes.body.downloadUrl}`, (res) => {
                    notifyHeadersFlushed();
                    res.resume();
                    res.on('aborted', () => resolve('aborted'));
                    res.on('error', () => resolve('stream-error'));
                    res.on('close', () => {
                        if (!res.complete) {
                            resolve('closed-incomplete');
                        }
                    });
                });
                req.on('error', () => {
                    notifyHeadersFlushed();
                    resolve('request-error');
                });
            });
            await flushAsync();

            expect(['aborted', 'stream-error', 'closed-incomplete', 'request-error']).toContain(outcome);

            const statusRes = await request(app)
                .get(ticketRes.body.statusUrl)
                .expect(200);
            expect(statusRes.body.status).toBe('error');
            expect(statusRes.body.error).toContain('sqlite dump query failed');

            // Case 2: activeDumpStream emits an asynchronous error mid-archive and is destroyed during teardown.
            jest.spyOn(realEngine, 'dumpUser').mockImplementation(async () => {
                setImmediate(() => {
                    leakedDumpStream.emit('error', new Error('corrupt dump row'));
                });
                return leakedDumpStream;
            });

            const ticketRes2 = await request(app)
                .post('/api/users/backup/ticket')
                .send({ handle: 'alice', selection: { settings: true } })
                .expect(200);

            await new Promise((resolve) => {
                const req = http.get(`${baseUrl}${ticketRes2.body.downloadUrl}`, (res) => {
                    res.resume();
                    res.on('aborted', resolve);
                    res.on('error', () => resolve());
                    res.on('close', resolve);
                });
                req.on('error', () => resolve());
            });
            await flushAsync();

            expect(leakedDumpStream.destroyed).toBe(true);
            const statusRes2 = await request(app)
                .get(ticketRes2.body.statusUrl)
                .expect(200);
            expect(statusRes2.body.status).toBe('error');
            expect(statusRes2.body.error).toContain('corrupt dump row');
        } finally {
            realEngine.kind = prevKind;
            server.closeAllConnections?.();
            await new Promise((resolve) => server.close(() => resolve()));
        }
    });

    test('redeems self-backup tickets when active caller has no persisted user record and rejects blank handles', async () => {
        await storage.removeItem(toKey('alice'));

        await request(app)
            .post('/api/users/backup/ticket')
            .set('x-test-admin', '1')
            .send({ handle: '   ', selection: { settings: true } })
            .expect(400);

        const ticketRes = await request(app)
            .post('/api/users/backup/ticket')
            .send({ handle: 'alice', selection: { settings: true } })
            .expect(200);

        await request(app)
            .head(ticketRes.body.downloadUrl)
            .expect(200);

        const dlRes = await binaryGet(app, ticketRes.body.downloadUrl);
        expect(dlRes.status).toBe(200);
        const entries = await readZipEntries(dlRes.body);
        expect(Object.keys(entries)).toContain('settings.json');

        const statusRes = await request(app)
            .get(ticketRes.body.statusUrl)
            .expect(200);
        expect(statusRes.body.status).toBe('done');
    });

    test('defaults omitted chat export format fallback filename to .txt matching text/plain content', async () => {
        await storageIndex.getChatRepo().save(
            'alice',
            'Heroine',
            'plain-default',
            { user_name: 'User', character_name: 'Heroine' },
            [{ name: 'Heroine', is_user: false, mes: 'Plain text default.' }],
            null,
        );

        const ticketRes = await request(app)
            .post('/api/chats/export/ticket')
            .send({
                is_group: false,
                avatar_url: 'Heroine.png',
                file: 'plain-default.jsonl',
            })
            .expect(200);

        expect(ticketRes.body.fileName).toBe('plain-default.txt');

        const headRes = await request(app)
            .head(ticketRes.body.downloadUrl)
            .expect(200);
        expect(headRes.headers['content-type']).toContain('text/plain');

        const getRes = await binaryGet(app, ticketRes.body.downloadUrl);
        expect(getRes.status).toBe(200);
        expect(getRes.headers['content-type']).toContain('text/plain');
        expect(getRes.body.toString('utf8')).toContain('Heroine: Plain text default.');
    });

    test('marks tickets aborted when client disconnects before streaming begins and strips attachment header on pre-header 500', async () => {
        const bobDirs = getUserDirectories('bob');
        fs.writeFileSync(path.join(bobDirs.root, 'settings.json'), JSON.stringify({ theme: 'day' }));

        await storageIndex.getChatRepo().save(
            'alice',
            'Heroine',
            'early-abort',
            { user_name: 'User', character_name: 'Heroine' },
            [{ name: 'Heroine', is_user: false, mes: 'Abort before send.' }],
            null,
        );

        const trackedApp = express();
        /** @type {(() => void) | null} */
        let onNextServerResponseClosed = null;
        trackedApp.use((_req, res, next) => {
            res.once('close', () => {
                const notify = onNextServerResponseClosed;
                onNextServerResponseClosed = null;
                notify?.();
            });
            next();
        });
        trackedApp.use(app);

        const server = http.createServer(trackedApp);
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
        const baseUrl = `http://127.0.0.1:${addr.port}`;
        const realEngine = storageIndex.getStorageEngine();
        const prevKind = realEngine.kind;

        try {
            const backupTicket = await request(app)
                .post('/api/users/backup/ticket')
                .set('x-test-admin', '1')
                .send({ handle: 'bob', selection: { settings: true } })
                .expect(200);

            const origGetItem = storage.getItem.bind(storage);
            let notifyEnteredGetItem;
            const enteredGetItem = new Promise((resolve) => { notifyEnteredGetItem = resolve; });
            let releaseGetItem;
            const getItemGate = new Promise((resolve) => { releaseGetItem = resolve; });
            let notifyGetItemSettled;
            const getItemSettled = new Promise((resolve) => { notifyGetItemSettled = resolve; });
            const backupServerClosed = new Promise((resolve) => { onNextServerResponseClosed = resolve; });
            const getItemSpy = jest.spyOn(storage, 'getItem').mockImplementation(async (key) => {
                notifyEnteredGetItem();
                await getItemGate;
                try {
                    return await origGetItem(key);
                } finally {
                    notifyGetItemSettled();
                }
            });

            const backupReq = http.get(
                `${baseUrl}${backupTicket.body.downloadUrl}`,
                { headers: { 'x-test-admin': '1' } },
            );
            backupReq.on('error', () => {});
            await enteredGetItem;
            backupReq.destroy();
            await backupServerClosed;
            releaseGetItem();
            await getItemSettled;
            await flushAsync(3);
            getItemSpy.mockRestore();

            const backupStatus = await request(app)
                .get(backupTicket.body.statusUrl)
                .expect(200);
            expect(backupStatus.body.status).toBe('aborted');

            const chatTicket = await request(app)
                .post('/api/chats/export/ticket')
                .send({
                    is_group: false,
                    avatar_url: 'Heroine.png',
                    file: 'early-abort.jsonl',
                    format: 'jsonl',
                })
                .expect(200);

            const chatRepo = storageIndex.getChatRepo();
            const origChatGet = chatRepo.get.bind(chatRepo);
            let notifyEnteredChatGet;
            const enteredChatGet = new Promise((resolve) => { notifyEnteredChatGet = resolve; });
            let releaseChatGet;
            const chatGetGate = new Promise((resolve) => { releaseChatGet = resolve; });
            let notifyChatGetSettled;
            const chatGetSettled = new Promise((resolve) => { notifyChatGetSettled = resolve; });
            const chatServerClosed = new Promise((resolve) => { onNextServerResponseClosed = resolve; });
            const chatGetSpy = jest.spyOn(chatRepo, 'get').mockImplementation(async (...args) => {
                notifyEnteredChatGet();
                await chatGetGate;
                try {
                    return await origChatGet(...args);
                } finally {
                    notifyChatGetSettled();
                }
            });

            const chatReq = http.get(`${baseUrl}${chatTicket.body.downloadUrl}`);
            chatReq.on('error', () => {});
            await enteredChatGet;
            chatReq.destroy();
            await chatServerClosed;
            releaseChatGet();
            await chatGetSettled;
            await flushAsync(3);
            chatGetSpy.mockRestore();

            const chatStatus = await request(app)
                .get(chatTicket.body.statusUrl)
                .expect(200);
            expect(chatStatus.body.status).toBe('aborted');

            realEngine.kind = 'sqlite';
            jest.spyOn(realEngine, 'dumpUser').mockImplementation(() => {
                throw new Error('sync pre-header dump failure');
            });

            const preHeaderTicket = await request(app)
                .post('/api/users/backup/ticket')
                .send({ handle: 'alice', selection: { settings: true } })
                .expect(200);

            const preHeaderRes = await request(app)
                .get(preHeaderTicket.body.downloadUrl)
                .expect(500);
            expect(preHeaderRes.headers['content-disposition']).toBeUndefined();
        } finally {
            realEngine.kind = prevKind;
            server.closeAllConnections?.();
            await new Promise((resolve) => server.close(() => resolve()));
        }
    });

    test('aborts queued archive file reads on mid-stream client disconnect and reports mid-archive file read errors cleanly', async () => {
        const aliceDirs = getUserDirectories('alice');
        fs.mkdirSync(aliceDirs.assets, { recursive: true });
        for (let i = 0; i < 30; i++) {
            const subDir = path.join(aliceDirs.assets, `sub-${String(i).padStart(2, '0')}`);
            fs.mkdirSync(subDir, { recursive: true });
            fs.writeFileSync(
                path.join(subDir, 'asset.txt'),
                `asset-payload-${i}-`.repeat(120),
            );
        }

        let serverResponseClosed = false;
        /** @type {(() => void) | null} */
        let notifyResponseClosed = null;
        const trackedApp = express();
        trackedApp.use((_req, res, next) => {
            res.on('close', () => {
                serverResponseClosed = true;
                const fn = notifyResponseClosed;
                notifyResponseClosed = null;
                fn?.();
            });
            next();
        });
        trackedApp.use(app);

        const server = http.createServer(trackedApp);
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
        const baseUrl = `http://127.0.0.1:${addr.port}`;

        const origReaddir = fs.readdir.bind(fs);
        const subAssetPrefix = path.join(aliceDirs.assets, 'sub-');
        const poisonDir = path.join(aliceDirs.assets, 'sub-99-poison');
        let assetWalksAfterClose = 0;
        const readdirSpy = jest.spyOn(fs, 'readdir').mockImplementation((...args) => {
            if (String(args[0]) === poisonDir) {
                const cb = args.at(-1);
                if (typeof cb === 'function') {
                    process.nextTick(() => cb(Object.assign(new Error('EIO: simulated disk read failure'), { code: 'EIO' })));
                    return undefined;
                }
            }
            if (serverResponseClosed && String(args[0]).startsWith(subAssetPrefix)) {
                assetWalksAfterClose += 1;
            }
            return origReaddir(...args);
        });

        /** @type {unknown[]} */
        const unhandledRejections = [];
        const onUnhandledRejection = (reason) => {
            unhandledRejections.push(reason);
        };
        process.on('unhandledRejection', onUnhandledRejection);

        try {
            const ticketRes = await request(trackedApp)
                .post('/api/users/backup/ticket')
                .send({ handle: 'alice', selection: { settings: true, assets: true } })
                .expect(200);

            const firstResponseClosed = new Promise((resolve) => { notifyResponseClosed = resolve; });
            const req1 = http.get(`${baseUrl}${ticketRes.body.downloadUrl}`, (res) => {
                res.once('data', () => {
                    req1.destroy();
                });
            });
            req1.on('error', () => {});
            await firstResponseClosed;
            await flushAsync(4);

            expect(serverResponseClosed).toBe(true);
            expect(assetWalksAfterClose).toBe(0);

            fs.mkdirSync(poisonDir, { recursive: true });

            const errTicket = await request(trackedApp)
                .post('/api/users/backup/ticket')
                .send({ handle: 'alice', selection: { settings: true, assets: true } })
                .expect(200);

            const errResponseClosed = new Promise((resolve) => { notifyResponseClosed = resolve; });
            await new Promise((resolve) => {
                const req = http.get(`${baseUrl}${errTicket.body.downloadUrl}`, (res) => {
                    res.resume();
                    res.on('close', resolve);
                    res.on('error', () => resolve());
                });
                req.on('error', () => resolve());
            });
            await errResponseClosed;
            await flushAsync(3);

            expect(unhandledRejections).toEqual([]);
            const errStatus = await request(trackedApp)
                .get(errTicket.body.statusUrl)
                .expect(200);
            expect(errStatus.body.status).toBe('error');
            expect(errStatus.body.error).toContain('EIO: simulated disk read failure');
        } finally {
            process.off('unhandledRejection', onUnhandledRejection);
            readdirSpy.mockRestore();
            server.closeAllConnections?.();
            await new Promise((resolve) => server.close(() => resolve()));
        }
    });

    test('distinguishes 400 validation errors from 500 corrupt chat storage errors across chat export routes', async () => {
        await request(app)
            .post('/api/chats/export')
            .send({ is_group: true, file: '..', format: 'jsonl' })
            .expect(400);

        await request(app)
            .post('/api/chats/export/ticket')
            .send({ is_group: true, file: '..', format: 'jsonl' })
            .expect(400);

        const aliceDirs = getUserDirectories('alice');
        const charChatDir = path.join(aliceDirs.chats, 'Heroine');
        fs.mkdirSync(charChatDir, { recursive: true });
        fs.writeFileSync(path.join(charChatDir, 'corrupt.jsonl'), '{broken-json-header\n');

        const directCorrupt = await request(app)
            .post('/api/chats/export')
            .send({
                is_group: false,
                avatar_url: 'Heroine.png',
                file: 'corrupt.jsonl',
                format: 'jsonl',
            })
            .expect(500);
        expect(typeof directCorrupt.body.error).toBe('string');

        const ticketCorrupt = await request(app)
            .post('/api/chats/export/ticket')
            .send({
                is_group: false,
                avatar_url: 'Heroine.png',
                file: 'corrupt.jsonl',
                format: 'jsonl',
            })
            .expect(500);
        expect(typeof ticketCorrupt.body.error).toBe('string');

        await storageIndex.getChatRepo().save(
            'alice',
            'Heroine',
            'corrupt-after-mint',
            { user_name: 'User', character_name: 'Heroine' },
            [{ name: 'Heroine', is_user: false, mes: 'Initially valid.' }],
            null,
        );

        const minted = await request(app)
            .post('/api/chats/export/ticket')
            .send({
                is_group: false,
                avatar_url: 'Heroine.png',
                file: 'corrupt-after-mint.jsonl',
                format: 'jsonl',
            })
            .expect(200);

        fs.writeFileSync(path.join(charChatDir, 'corrupt-after-mint.jsonl'), '{corrupted-after-ticket\n');

        await request(app)
            .head(minted.body.downloadUrl)
            .expect(500);

        const dlCorrupt = await request(app)
            .get(minted.body.downloadUrl)
            .expect(500);
        expect(dlCorrupt.headers['content-disposition']).toBeUndefined();

        const statusRes = await request(app)
            .get(minted.body.statusUrl)
            .expect(200);
        expect(statusRes.body.status).toBe('error');
    });

    test('server-side cancel endpoint tears down an active backup download stream and enforces owner isolation', async () => {
        const realEngine = storageIndex.getStorageEngine();
        const prevKind = realEngine.kind;
        const slowDumpStream = new PassThrough();

        const server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
        const baseUrl = `http://127.0.0.1:${addr.port}`;

        try {
            // Pending backup ticket can be cancelled before redemption.
            const pendingTicket = await request(app)
                .post('/api/users/backup/ticket')
                .send({ handle: 'alice', selection: { settings: true } })
                .expect(200);
            expect(pendingTicket.body.cancelUrl).toBe(`/api/users/backup/ticket/${pendingTicket.body.ticket}/cancel`);

            await request(app)
                .post(pendingTicket.body.cancelUrl)
                .set('x-test-user', 'bob')
                .expect(403);

            const pendingCancel = await request(app)
                .post(pendingTicket.body.cancelUrl)
                .expect(200);
            expect(pendingCancel.body.status).toBe('aborted');

            const redeemAfterCancel = await binaryGet(app, pendingTicket.body.downloadUrl);
            expect(redeemAfterCancel.status).toBe(410);

            // Active streaming backup download is torn down server-side when cancelled.
            realEngine.kind = 'sqlite';
            let dumpStarted;
            const dumpReady = new Promise((resolve) => { dumpStarted = resolve; });
            jest.spyOn(realEngine, 'dumpUser').mockImplementation(async () => {
                dumpStarted();
                slowDumpStream.write(Buffer.from('partial-dump-chunk'));
                return slowDumpStream;
            });

            const activeTicket = await request(app)
                .post('/api/users/backup/ticket')
                .send({ handle: 'alice', selection: { settings: true } })
                .expect(200);

            let firstChunkStarted;
            const firstChunkReady = new Promise((resolve) => { firstChunkStarted = resolve; });
            const downloadClosed = new Promise((resolve) => {
                const req = http.get(`${baseUrl}${activeTicket.body.downloadUrl}`, (res) => {
                    res.once('data', () => firstChunkStarted());
                    res.resume();
                    const finish = (reason) => {
                        resolve(reason);
                    };
                    res.on('aborted', () => finish('aborted'));
                    res.on('error', () => finish('error'));
                    res.on('close', () => {
                        if (!res.complete) {
                            finish('closed-incomplete');
                        }
                    });
                });
                req.on('error', () => {
                    resolve('request-error');
                });
            });

            await Promise.all([dumpReady, firstChunkReady]);

            await request(app)
                .post(activeTicket.body.cancelUrl)
                .set('x-test-user', 'bob')
                .expect(403);
            expect(slowDumpStream.destroyed).toBe(false);

            const cancelRes = await request(app)
                .post(activeTicket.body.cancelUrl)
                .expect(200);
            expect(cancelRes.body.status).toBe('aborted');

            const outcome = await downloadClosed;
            expect(['aborted', 'error', 'closed-incomplete', 'request-error']).toContain(outcome);
            expect(slowDumpStream.destroyed).toBe(true);

            const statusRes = await request(app)
                .get(activeTicket.body.statusUrl)
                .expect(200);
            expect(statusRes.body.status).toBe('aborted');
        } finally {
            realEngine.kind = prevKind;
            slowDumpStream.destroy();
            server.closeAllConnections?.();
            await new Promise((resolve) => server.close(() => resolve()));
        }
    });

    test('server-side cancel endpoint aborts in-flight chat export tickets and enforces owner isolation', async () => {
        await storageIndex.getChatRepo().save(
            'alice',
            'Heroine',
            'cancel-me',
            { user_name: 'User', character_name: 'Heroine' },
            [{ name: 'Heroine', is_user: false, mes: 'Cancel test.' }],
            null,
        );

        const server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
        const baseUrl = `http://127.0.0.1:${addr.port}`;

        let chatGetSpy;
        let releaseExport;
        try {
            const ticketRes = await request(app)
                .post('/api/chats/export/ticket')
                .send({
                    is_group: false,
                    avatar_url: 'Heroine.png',
                    file: 'cancel-me.jsonl',
                    format: 'jsonl',
                })
                .expect(200);
            expect(ticketRes.body.cancelUrl).toBe(`/api/chats/export/ticket/${ticketRes.body.ticket}/cancel`);

            const chatRepo = storageIndex.getChatRepo();
            const origChatGet = chatRepo.get.bind(chatRepo);
            let exportStarted;
            const exportEntered = new Promise((resolve) => { exportStarted = resolve; });
            const exportGate = new Promise((resolve) => { releaseExport = resolve; });
            chatGetSpy = jest.spyOn(chatRepo, 'get').mockImplementation(async (...args) => {
                exportStarted();
                await exportGate;
                return origChatGet(...args);
            });

            const reqTerminated = new Promise((resolve) => {
                const req = http.get(`${baseUrl}${ticketRes.body.downloadUrl}`, (res) => {
                    res.resume();
                    res.on('close', () => resolve('res-close'));
                    res.on('error', () => resolve('res-error'));
                });
                req.on('error', () => resolve('req-error'));
                req.on('close', () => resolve('req-close'));
            });

            await exportEntered;

            await request(app)
                .post(ticketRes.body.cancelUrl)
                .set('x-test-user', 'bob')
                .expect(403);

            const cancelRes = await request(app)
                .post(ticketRes.body.cancelUrl)
                .expect(200);
            expect(cancelRes.body.status).toBe('aborted');

            releaseExport();
            const outcome = await reqTerminated;
            expect(['res-close', 'res-error', 'req-error', 'req-close']).toContain(outcome);

            const statusRes = await request(app)
                .get(ticketRes.body.statusUrl)
                .expect(200);
            expect(statusRes.body.status).toBe('aborted');
        } finally {
            releaseExport?.();
            chatGetSpy?.mockRestore();
            server.closeAllConnections?.();
            await new Promise((resolve) => server.close(() => resolve()));
        }
    });
});
