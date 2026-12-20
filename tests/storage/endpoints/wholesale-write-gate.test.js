import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import archiver from 'archiver';
import multer from 'multer';
import request from 'supertest';
import storage from 'node-persist';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

import { makeEndpointHarness, uploadArchiveToSession } from '../harness/endpoint-harness.js';
import { router as usersPrivateRouter } from '../../../src/endpoints/users-private.js';
import { router as dataMaidRouter, DataMaidService } from '../../../src/endpoints/data-maid.js';
import { getSettingsRepo, getStorageEngine } from '../../../src/storage/index.js';
import {
    getGateState,
    setDirtyListener,
    syncWriteGateMiddleware,
} from '../../../src/sync/in-progress-gate.js';
import { getUserDirectories, toKey } from '../../../src/users.js';

function buildZipBuffer(entries) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        const arc = archiver('zip');
        arc.on('data', chunk => chunks.push(chunk));
        arc.on('error', reject);
        arc.on('end', () => resolve(Buffer.concat(chunks)));
        for (const [name, content] of Object.entries(entries)) {
            arc.append(content, { name });
        }
        arc.finalize();
    });
}

describe('wholesale routes sync write gate isolation and exclusive locking', () => {
    let harness;
    let prevDataRoot;
    let adminHandle;
    let bobHandle;
    let dirtyEvents;
    let uploadsDir;
    let gatedRouteEntered;

    beforeEach(async () => {
        const suffix = randomBytes(5).toString('hex');
        adminHandle = `adm-${suffix}`;
        bobHandle = `bob-${suffix}`;
        dirtyEvents = [];
        gatedRouteEntered = [];
        setDirtyListener((info) => dirtyEvents.push(info));

        harness = await makeEndpointHarness({
            mode: 'sqlite',
            handle: adminHandle,
            profile: {
                handle: adminHandle,
                admin: true,
                enabled: true,
                name: 'Admin',
                created: 0,
                password: '',
                salt: '',
            },
            extraHandles: [bobHandle],
            mount: (app, { dirs }) => {
                uploadsDir = path.join(dirs.root, 'uploads');
                fs.mkdirSync(uploadsDir, { recursive: true });
                const upload = multer({
                    storage: multer.diskStorage({
                        destination: (_req, _file, cb) => cb(null, uploadsDir),
                    }),
                }).single('avatar');
                app.use(syncWriteGateMiddleware());
                app.use('/api/users/import/data-zip', upload);
                app.use('/api/users', usersPrivateRouter);
                app.use('/api/data-maid', dataMaidRouter);
                app.post('/api/chats/save', (req, res) => {
                    gatedRouteEntered.push(req.user.profile.handle);
                    res.json({ ok: true });
                });
            },
        });
        prevDataRoot = globalThis.DATA_ROOT;
        globalThis.DATA_ROOT = harness.dataRoot;

        await storage.init({
            dir: path.join(harness.dataRoot, '_storage'),
            ttl: false,
            expiredInterval: 0,
        });
        await storage.setItem(toKey(adminHandle), {
            handle: adminHandle,
            name: 'Admin',
            created: 0,
            password: '',
            salt: '',
            admin: true,
            enabled: true,
        });
        await storage.setItem(toKey(bobHandle), {
            handle: bobHandle,
            name: 'Bob',
            created: 1,
            password: '',
            salt: '',
            admin: false,
            enabled: true,
        });
    });

    afterEach(async () => {
        setDirtyListener(null);
        globalThis.DATA_ROOT = prevDataRoot;
        await harness?.cleanup?.();
    });

    test('admin restoring backup for another user acquires exclusive writer lock on target and only marks target dirty', async () => {
        const adminRoot = path.resolve(getUserDirectories(adminHandle).root);
        const bobRoot = path.resolve(getUserDirectories(bobHandle).root);
        const zipBytes = await buildZipBuffer({
            'settings.json': JSON.stringify({ user_name: 'BobRestored' }),
        });

        const uploadId = await uploadArchiveToSession(harness.server, zipBytes, { handle: bobHandle });
        // Upload finalize is a transient temp assembly step and must not mark dirty.
        expect(dirtyEvents).toEqual([]);

        let observedAdminGate = null;
        let observedBobGate = null;
        const engine = getStorageEngine();
        const origWithTransaction = engine.withTransaction.bind(engine);
        const spy = jest.spyOn(engine, 'withTransaction').mockImplementation((handle, fn) => {
            if (handle === bobHandle && observedBobGate === null) {
                observedAdminGate = getGateState(adminRoot);
                observedBobGate = getGateState(bobRoot);
            }
            return origWithTransaction(handle, fn);
        });

        try {
            const res = await request(harness.server)
                .post('/api/users/restore-backup')
                .send({
                    uploadId,
                    handle: bobHandle,
                    mode: 'overwrite',
                    selection: { settings: true, secrets: false, characters: false, chats: false, lorebooks: false, presets: false, assets: false, extensions: false, globalExtensions: false, vectors: false },
                });
            expect(res.status).toBe(200);
        } finally {
            spy.mockRestore();
        }

        expect(observedBobGate).toEqual({ readers: 0, writerHeld: true, waitingReaders: 0, waitingWriters: 0 });
        expect(observedAdminGate).toEqual({ readers: 0, writerHeld: false, waitingReaders: 0, waitingWriters: 0 });
        expect(dirtyEvents).toEqual([{ handle: bobHandle, userRoot: bobRoot }]);
        expect((await getSettingsRepo().get(bobHandle))?.user_name).toBe('BobRestored');
    });

    test('admin LAN migration import for another user locks target exclusively and marks only target dirty', async () => {
        const adminRoot = path.resolve(getUserDirectories(adminHandle).root);
        const bobRoot = path.resolve(getUserDirectories(bobHandle).root);
        const zipBytes = await buildZipBuffer({
            'settings.json': JSON.stringify({ user_name: 'BobMigrated' }),
        });
        const token = 'a'.repeat(64);
        const transferServer = await new Promise((resolve) => {
            const srv = http.createServer((req, res) => {
                if (req.url === `/api/users/transfer/backup/${token}`) {
                    res.writeHead(200, { 'Content-Type': 'application/zip' });
                    res.end(zipBytes);
                    return;
                }
                res.writeHead(404);
                res.end();
            }).listen(0, '127.0.0.1', () => resolve(srv));
        });

        let observedAdminGate = null;
        let observedBobGate = null;
        const engine = getStorageEngine();
        const origWithTransaction = engine.withTransaction.bind(engine);
        const spy = jest.spyOn(engine, 'withTransaction').mockImplementation((handle, fn) => {
            if (handle === bobHandle && observedBobGate === null) {
                observedAdminGate = getGateState(adminRoot);
                observedBobGate = getGateState(bobRoot);
            }
            return origWithTransaction(handle, fn);
        });

        try {
            const { port } = transferServer.address();
            const res = await request(harness.server)
                .post('/api/users/lan-migration/import')
                .send({
                    handle: bobHandle,
                    url: `http://127.0.0.1:${port}/api/users/transfer/backup/${token}`,
                    mode: 'overwrite',
                    selection: { settings: true, secrets: false, characters: false, chats: false, lorebooks: false, presets: false, assets: false, extensions: false, globalExtensions: false, vectors: false },
                });
            expect(res.status).toBe(200);
        } finally {
            spy.mockRestore();
            await new Promise(done => transferServer.close(done));
        }

        expect(observedBobGate).toEqual({ readers: 0, writerHeld: true, waitingReaders: 0, waitingWriters: 0 });
        expect(observedAdminGate).toEqual({ readers: 0, writerHeld: false, waitingReaders: 0, waitingWriters: 0 });
        expect(dirtyEvents).toEqual([{ handle: bobHandle, userRoot: bobRoot }]);
        expect((await getSettingsRepo().get(bobHandle))?.user_name).toBe('BobMigrated');
    });

    test('POST /api/users/reset-step2 holds exclusive writer lock blocking concurrent writes during wipe', async () => {
        const adminRoot = path.resolve(getUserDirectories(adminHandle).root);
        let capturedCode = '';
        const logSpy = jest.spyOn(console, 'log').mockImplementation((...args) => {
            const line = args.join(' ');
            const match = line.match(/(\d{6})/);
            if (match) capturedCode = match[1];
        });
        try {
            await request(harness.server).post('/api/users/reset-step1').send({}).expect(204);
        } finally {
            logSpy.mockRestore();
        }
        expect(capturedCode).toMatch(/^\d{6}$/);

        const engine = getStorageEngine();
        const origDeleteUser = engine.deleteUser.bind(engine);
        let enterDelete;
        let releaseDelete;
        const deleteEntered = new Promise(resolve => { enterDelete = resolve; });
        const deleteRelease = new Promise(resolve => { releaseDelete = resolve; });
        let gateDuringDelete = null;

        const spy = jest.spyOn(engine, 'deleteUser').mockImplementation(async (handle) => {
            gateDuringDelete = getGateState(adminRoot);
            enterDelete();
            await deleteRelease;
            return origDeleteUser(handle);
        });

        try {
            const resetPromise = request(harness.server)
                .post('/api/users/reset-step2')
                .send({ code: capturedCode, password: '' })
                .then(res => res);
            await deleteEntered;
            expect(gateDuringDelete).toEqual({ readers: 0, writerHeld: true, waitingReaders: 0, waitingWriters: 0 });

            // A concurrent gated write for the same user must wait until reset releases the writer lock.
            const concurrentSave = request(harness.server)
                .post('/api/chats/save')
                .send({})
                .then(res => res);
            await new Promise(resolve => setTimeout(resolve, 40));
            expect(gatedRouteEntered).toEqual([]);
            expect(getGateState(adminRoot).waitingReaders).toBe(1);

            releaseDelete();
            const [resetRes, saveRes] = await Promise.all([resetPromise, concurrentSave]);
            expect(resetRes.status).toBe(204);
            expect(saveRes.status).toBe(200);
            expect(gatedRouteEntered).toEqual([adminHandle]);
        } finally {
            releaseDelete?.();
            spy.mockRestore();
        }

        expect(dirtyEvents).toContainEqual({ handle: adminHandle, userRoot: adminRoot });
    });

    test('POST /api/data-maid/delete acquires exclusive writer lock and marks user dirty', async () => {
        const adminDirs = getUserDirectories(adminHandle);
        const adminRoot = path.resolve(adminDirs.root);
        const orphanFile = path.join(adminDirs.backups, 'chat_orphan_20260101-000000.jsonl');
        fs.mkdirSync(path.dirname(orphanFile), { recursive: true });
        fs.writeFileSync(orphanFile, '{"chat_metadata":{}}\n', 'utf8');

        const reportRes = await request(harness.server).post('/api/data-maid/report').send({}).expect(200);
        const { token, report } = reportRes.body;
        const firstHash = Object.values(report).flat().map(item => item?.hash).find(Boolean);
        expect(firstHash).toBeTruthy();

        let observedGate = null;
        const origDeleteEntries = DataMaidService.deleteEntries.bind(DataMaidService);
        const spy = jest.spyOn(DataMaidService, 'deleteEntries').mockImplementation(async (...args) => {
            observedGate = getGateState(adminRoot);
            return origDeleteEntries(...args);
        });

        try {
            await request(harness.server)
                .post('/api/data-maid/delete')
                .send({ token, hashes: [firstHash] })
                .expect(204);
        } finally {
            spy.mockRestore();
        }

        expect(observedGate).toEqual({ readers: 0, writerHeld: true, waitingReaders: 0, waitingWriters: 0 });
        expect(dirtyEvents).toEqual([{ handle: adminHandle, userRoot: adminRoot }]);
    });

    test('POST /api/users/import/data-zip acquires exclusive writer lock and marks user dirty', async () => {
        const adminRoot = path.resolve(getUserDirectories(adminHandle).root);
        const zipBytes = await buildZipBuffer({
            'settings.json': JSON.stringify({ user_name: 'ImportedViaZip' }),
        });

        let observedGate = null;
        const engine = getStorageEngine();
        const origWithTransaction = engine.withTransaction.bind(engine);
        const spy = jest.spyOn(engine, 'withTransaction').mockImplementation((handle, fn) => {
            if (handle === adminHandle && observedGate === null) {
                observedGate = getGateState(adminRoot);
            }
            return origWithTransaction(handle, fn);
        });

        try {
            const res = await request(harness.server)
                .post('/api/users/import/data-zip')
                .field('mode', 'overwrite')
                .attach('avatar', zipBytes, 'backup.zip');
            expect(res.status).toBe(200);
        } finally {
            spy.mockRestore();
        }

        expect(observedGate).toEqual({ readers: 0, writerHeld: true, waitingReaders: 0, waitingWriters: 0 });
        expect(dirtyEvents).toEqual([{ handle: adminHandle, userRoot: adminRoot }]);
        expect((await getSettingsRepo().get(adminHandle))?.user_name).toBe('ImportedViaZip');
    });

    test('failed restore does not mark target or admin dirty and leaves gate idle', async () => {
        const adminRoot = path.resolve(getUserDirectories(adminHandle).root);
        const bobRoot = path.resolve(getUserDirectories(bobHandle).root);
        const zipBytes = await buildZipBuffer({
            'unrelated.txt': 'not a selected category',
        });
        const uploadId = await uploadArchiveToSession(harness.server, zipBytes, { handle: bobHandle });

        const res = await request(harness.server)
            .post('/api/users/restore-backup')
            .send({
                uploadId,
                handle: bobHandle,
                mode: 'overwrite',
                selection: { settings: true, secrets: false, characters: false, chats: false, lorebooks: false, presets: false, assets: false, extensions: false, globalExtensions: false, vectors: false },
            });
        expect(res.status).toBe(400);
        expect(dirtyEvents).toEqual([]);
        expect(getGateState(adminRoot)).toEqual({ readers: 0, writerHeld: false, waitingReaders: 0, waitingWriters: 0 });
        expect(getGateState(bobRoot)).toEqual({ readers: 0, writerHeld: false, waitingReaders: 0, waitingWriters: 0 });
    });
});
