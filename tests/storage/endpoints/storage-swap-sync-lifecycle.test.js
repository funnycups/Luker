import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import storage from 'node-persist';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';

import { makeEndpointHarness } from '../harness/endpoint-harness.js';
import { router as usersAdminRouter } from '../../../src/endpoints/users-admin.js';
import { getStorageEngine, getWorldInfoRepo } from '../../../src/storage/index.js';
import { ownerFromUser, syncService } from '../../../src/sync/sync-service.js';
import { upsertLanBackend, setSchedule } from '../../../src/sync/state.js';
import { createPairingCode, consumePairingCode, createSyncSession, consumeSyncSession } from '../../../src/sync/session.js';
import { getUserDirectories, toKey } from '../../../src/users.js';
import { getConfigFilePath, setConfigFilePath } from '../../../src/util.js';

describe('users-admin runtime storage migration & user delete sync lifecycle', () => {
    let harness;
    let prevDataRoot;
    let prevConfigPath;
    let adminHandle;
    let targetHandle;

    beforeEach(async () => {
        const suffix = randomBytes(5).toString('hex');
        adminHandle = `adm-${suffix}`;
        targetHandle = `usr-${suffix}`;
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
            extraHandles: [targetHandle],
            mount: (app) => {
                app.use('/api/users', usersAdminRouter);
            },
        });
        prevDataRoot = globalThis.DATA_ROOT;
        prevConfigPath = getConfigFilePath();
        globalThis.DATA_ROOT = harness.dataRoot;

        const cfgPath = path.join(harness.dataRoot, 'config.yaml');
        fs.writeFileSync(cfgPath, 'storage:\n  backend: sqlite\n', 'utf8');
        setConfigFilePath(cfgPath);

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
        await storage.setItem(toKey(targetHandle), {
            handle: targetHandle,
            name: 'Target',
            created: 1,
            password: '',
            salt: '',
            admin: false,
            enabled: true,
        });
    });

    afterEach(async () => {
        for (const handle of [adminHandle, targetHandle]) {
            const dirs = getUserDirectories(handle);
            await syncService.unregisterOwner?.(dirs.root, { handle });
        }
        globalThis.DATA_ROOT = prevDataRoot;
        setConfigFilePath(prevConfigPath);
    });

    test('POST /api/users/storage/migrate swaps sqlite to fs and syncService uses the new live engine', async () => {
        const oldEngine = getStorageEngine();
        const targetDirs = getUserDirectories(targetHandle);
        await getWorldInfoRepo().save(targetHandle, 'lore1', { entries: { '0': { content: 'hello' } } });
        await upsertLanBackend({ userRoot: targetDirs.root, backendId: 'peer1', label: 'Peer', categories: ['worlds'] });

        const cachedOwner = ownerFromUser({
            profile: { handle: targetHandle, name: 'Target', enabled: true },
            directories: targetDirs,
        });
        syncService.rememberOwner(cachedOwner);
        expect((await syncService.contextFor(cachedOwner, 'peer1')).engine).toBe(oldEngine);

        const res = await request(harness.server)
            .post('/api/users/storage/migrate')
            .send({ targetMode: 'fs' })
            .expect(200);
        expect(res.body.ok).toBe(true);
        expect(res.body.currentMode).toBe('fs');

        const newEngine = getStorageEngine();
        expect(newEngine).not.toBe(oldEngine);
        expect(newEngine.kind).toBe('fs');

        // Old closed SQLite engine must refuse further operations rather than silently reopening.
        await expect(oldEngine.ping(targetHandle)).rejects.toThrow(/SqliteEngine is closed/);

        // Sync scheduler must immediately resolve the new FS engine even via the previously remembered owner.
        const liveOwner = syncService.ownerFor(targetDirs.root) ?? cachedOwner;
        const ctx = await syncService.contextFor(liveOwner, 'peer1');
        expect(ctx.engine).toBe(newEngine);
        expect(ctx.engine.kind).toBe('fs');
    });

    test('POST /api/users/delete unregisters the deleted user from syncService and revokes sync sessions', async () => {
        const targetDirs = getUserDirectories(targetHandle);
        await upsertLanBackend({ userRoot: targetDirs.root, backendId: 'peer1', label: 'Peer', categories: ['worlds'] });
        await setSchedule({ userRoot: targetDirs.root, idleSeconds: 15, pollSeconds: 60 });

        const owner = ownerFromUser({
            profile: { handle: targetHandle, name: 'Target', enabled: true },
            directories: targetDirs,
        });
        syncService.rememberOwner(owner);
        await syncService.reschedule(owner);
        const session = createSyncSession({ handle: targetHandle, peerId: 'peer1', userRoot: targetDirs.root });
        const pairCode = createPairingCode({ handle: targetHandle, peerId: 'peer1' });

        expect(syncService.ownerFor(targetDirs.root)).not.toBeNull();

        await request(harness.server)
            .post('/api/users/delete')
            .send({ handle: targetHandle, purge: true })
            .expect(204);

        expect(syncService.ownerFor(targetDirs.root)).toBeNull();
        expect(consumeSyncSession(session.token)).toBeNull();
        expect(consumePairingCode(pairCode, { handle: targetHandle, peerId: 'peer1' })).toBeNull();
        expect(fs.existsSync(targetDirs.root)).toBe(false);
    });
});
