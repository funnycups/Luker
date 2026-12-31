import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { ensureRun, trackScope } from './harness/jest-run.js';
import { currentScopeForResources } from './harness/storage-scope.js';

import cookieSession from 'cookie-session';
import express from 'express';
import storage from 'node-persist';

import * as constants from '../src/constants.js';
import { serverDirectory } from '../src/server-directory.js';
import {
    cleanUploads,
    getCookieSecret,
    getCookieSessionName,
    getMigrationBackupDirectory,
    getPasswordHash,
    getPasswordSalt,
    initUserStorage,
    resolveUserFromBasicAuth,
    toAvatarKey,
    toKey,
} from '../src/users.js';
import { createUserAccountReaders } from '../src/users/storage.js';

let testDataRoot;
const PREV_DATA_ROOT = globalThis.DATA_ROOT;

async function seedUser({ handle, password, enabled = true, admin = false }) {
    const salt = getPasswordSalt();
    const record = {
        handle,
        name: handle,
        created: Date.now(),
        password: password ? getPasswordHash(password, salt) : '',
        salt,
        enabled,
        admin,
    };
    await storage.setItem(toKey(handle), record);
    return record;
}

function basicHeader(username, password) {
    const token = Buffer.from(`${username}:${password}`, 'utf8').toString('base64');
    return `Basic ${token}`;
}

function requestWith(headers = {}, session) {
    const req = { headers };
    if (session !== undefined) req.session = session;
    return req;
}

describe('resolveUserFromBasicAuth', () => {
    beforeAll(async () => {
        const run = await ensureRun();
        const scope = trackScope(await run.scope({ kind: 'scenario', label: 'users-basic-auth' }));
        testDataRoot = (await scope.directory('luker-users-test')).path;
        globalThis.DATA_ROOT = testDataRoot;
        await initUserStorage(testDataRoot);
    });

    beforeEach(async () => {
        // Wipe between tests so getAllUserHandles() reflects only the
        // fixtures the current test seeded.
        await storage.clear();
    });

    afterAll(async () => {
        await storage.clear();
        globalThis.DATA_ROOT = PREV_DATA_ROOT;
    });

    test('returns null when no Authorization header is present', async () => {
        await seedUser({ handle: 'alice', password: 'hunter2' });
        const result = await resolveUserFromBasicAuth(requestWith({}, {}));
        expect(result).toBeNull();
    });

    test('returns null when the scheme is not Basic', async () => {
        await seedUser({ handle: 'alice', password: 'hunter2' });
        const result = await resolveUserFromBasicAuth(requestWith({
            authorization: 'Bearer some-token',
        }, {}));
        expect(result).toBeNull();
    });

    test('returns null for a handle that does not exist', async () => {
        await seedUser({ handle: 'alice', password: 'hunter2' });
        const result = await resolveUserFromBasicAuth(requestWith({
            authorization: basicHeader('nobody', 'hunter2'),
        }, {}));
        expect(result).toBeNull();
    });

    test('returns null for a known handle with the wrong password', async () => {
        await seedUser({ handle: 'alice', password: 'hunter2' });
        const result = await resolveUserFromBasicAuth(requestWith({
            authorization: basicHeader('alice', 'wrong-password'),
        }, {}));
        expect(result).toBeNull();
    });

    test('returns null for a disabled user even with the correct password', async () => {
        await seedUser({ handle: 'alice', password: 'hunter2', enabled: false });
        const result = await resolveUserFromBasicAuth(requestWith({
            authorization: basicHeader('alice', 'hunter2'),
        }, {}));
        expect(result).toBeNull();
    });

    test('returns {profile, directories} on a successful credential match', async () => {
        const seeded = await seedUser({ handle: 'alice', password: 'hunter2' });
        const result = await resolveUserFromBasicAuth(requestWith({
            authorization: basicHeader('alice', 'hunter2'),
        }, {}));

        expect(result).not.toBeNull();
        expect(result.profile.handle).toBe('alice');
        expect(result.profile.password).toBe(seeded.password);
        expect(typeof result.directories.root).toBe('string');
        expect(result.directories.root.startsWith(testDataRoot)).toBe(true);
    });

    test('does not mutate request.session on success', async () => {
        await seedUser({ handle: 'alice', password: 'hunter2' });
        const session = { handle: 'preset-handle', version: 'preset-version' };
        const result = await resolveUserFromBasicAuth(requestWith({
            authorization: basicHeader('alice', 'hunter2'),
        }, session));

        expect(result).not.toBeNull();
        expect(session.handle).toBe('preset-handle');
        expect(session.version).toBe('preset-version');
    });

    test('does not throw when request.session is undefined', async () => {
        await seedUser({ handle: 'alice', password: 'hunter2' });
        const req = { headers: { authorization: basicHeader('alice', 'hunter2') } };
        // No `session` property at all — mirrors a route without session middleware.
        const result = await resolveUserFromBasicAuth(req);
        expect(result).not.toBeNull();
        expect(result.profile.handle).toBe('alice');
    });

    test('returns null for malformed credentials (no colon after decoding)', async () => {
        await seedUser({ handle: 'alice', password: 'hunter2' });
        // A base64 payload that has no ':' separator decodes to "aliceonly".
        const result = await resolveUserFromBasicAuth(requestWith({
            authorization: 'Basic ' + Buffer.from('aliceonly', 'utf8').toString('base64'),
        }, {}));
        expect(result).toBeNull();
    });

    test('returns null for an empty credentials segment', async () => {
        await seedUser({ handle: 'alice', password: 'hunter2' });
        const result = await resolveUserFromBasicAuth(requestWith({
            authorization: 'Basic',
        }, {}));
        expect(result).toBeNull();
    });
});

describe('getCookieSessionName', () => {
    async function withSessionServer(dataRoot, fn) {
        const secret = getCookieSecret(dataRoot);
        const cookieName = getCookieSessionName(secret);
        const app = express();
        app.use(cookieSession({
            name: cookieName,
            sameSite: 'lax',
            httpOnly: true,
            secret,
        }));
        app.post('/login', (req, res) => {
            req.session.handle = 'alice';
            res.json({ ok: true });
        });
        app.get('/whoami', (req, res) => {
            res.json({ handle: req.session?.handle ?? null });
        });

        const server = http.createServer(app);
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', resolve);
        });
        const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
        try {
            return await fn({ baseUrl: `http://127.0.0.1:${port}`, cookieName, secret });
        } finally {
            await new Promise(resolve => server.close(resolve));
        }
    }

    test('derives a deterministic session-<8hex> cookie name without exposing the secret', () => {
        const secret = 'test-secret-value-for-deterministic-derivation';
        const first = getCookieSessionName(secret);
        const second = getCookieSessionName(secret);

        expect(first).toMatch(/^session-[0-9a-f]{8}$/);
        expect(second).toBe(first);
        expect(first).not.toContain(secret);
    });

    test('produces distinct cookie names for distinct secrets', () => {
        expect(getCookieSessionName('secret-alpha')).not.toBe(getCookieSessionName('secret-beta'));
    });

    test('throws when called without a non-empty string secret', () => {
        expect(() => getCookieSessionName('')).toThrow();
        expect(() => getCookieSessionName(/** @type {any} */ (undefined))).toThrow();
        expect(() => getCookieSessionName(/** @type {any} */ (null))).toThrow();
    });

    test('keeps sessions valid across restarts sharing a data root while isolating other data roots', async () => {
        const dataRootA = (await currentScopeForResources().directory('luker-session-a')).path;
        const dataRootB = (await currentScopeForResources().directory('luker-session-b')).path;

        let cookieHeader = '';
        let nameA = '';

        await withSessionServer(dataRootA, async ({ baseUrl, cookieName }) => {
            nameA = cookieName;
            const loginRes = await fetch(`${baseUrl}/login`, { method: 'POST' });
            expect(loginRes.status).toBe(200);
            const setCookies = loginRes.headers.getSetCookie();
            expect(setCookies.some(c => c.startsWith(`${cookieName}=`))).toBe(true);
            cookieHeader = setCookies.map(c => c.split(';')[0]).join('; ');
        });

        // A fresh server instance using the same persisted dataRoot recognizes the cookie.
        await withSessionServer(dataRootA, async ({ baseUrl, cookieName }) => {
            expect(cookieName).toBe(nameA);
            const whoamiRes = await fetch(`${baseUrl}/whoami`, {
                headers: { Cookie: cookieHeader },
            });
            expect(whoamiRes.status).toBe(200);
            expect(await whoamiRes.json()).toEqual({ handle: 'alice' });
        });

        // A separate dataRoot derives its own cookie name and does not accept dataRootA's cookie.
        await withSessionServer(dataRootB, async ({ baseUrl, cookieName }) => {
            expect(cookieName).not.toBe(nameA);
            const whoamiRes = await fetch(`${baseUrl}/whoami`, {
                headers: { Cookie: cookieHeader },
            });
            expect(whoamiRes.status).toBe(200);
            expect(await whoamiRes.json()).toEqual({ handle: null });
        });
    });
});

describe('getUserAvatar with DB-backed SettingsRepo', () => {
    test('reads default persona avatar from SettingsRepo in SQLite mode without settings.json on disk', async () => {
        const fs = await import('node:fs');
        const path = await import('node:path');
        const { initStorage, getStorageEngine, getSettingsRepo } = await import('../src/storage/index.js');
        const { getUserAvatar, getUserDirectories, evictUserDirectoriesCache } = await import('../src/users/directories.js');

        const prevDataRoot = globalThis.DATA_ROOT;
        const dataRoot = (await currentScopeForResources().directory('luker-avatar-sqlite')).path;
        globalThis.DATA_ROOT = dataRoot;
        const handle = 'sqlite-avatar-user';
        evictUserDirectoriesCache?.(handle);
        const dirs = getUserDirectories(handle);
        fs.mkdirSync(dirs.avatars, { recursive: true });
        const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        fs.writeFileSync(path.join(dirs.avatars, 'hero.png'), pngBytes);

        await initStorage({ mode: 'sqlite', directoriesByHandle: getUserDirectories });
        try {
            await getSettingsRepo().save(handle, {
                power_user: { default_persona: 'hero.png' },
            });
            expect(fs.existsSync(path.join(dirs.root, 'settings.json'))).toBe(false);
            const avatarDataUrl = await getUserAvatar(handle);
            expect(avatarDataUrl).toBe(`data:image/png;base64,${pngBytes.toString('base64')}`);
        } finally {
            await getStorageEngine().close();
            globalThis.DATA_ROOT = prevDataRoot;
            await initStorage({ mode: 'fs', directoriesByHandle: getUserDirectories });
        }
    });
});

describe('createUserAccountReaders prefix filtering', () => {
    beforeEach(async () => {
        await storage.clear();
    });

    test('getAllUsers and getAllEnabledUsers ignore avatar:* blobs and system settings keys', async () => {
        const alice = await seedUser({ handle: 'alice', password: 'pw1', enabled: true, admin: true });
        const bob = await seedUser({ handle: 'bob', password: 'pw2', enabled: false, admin: false });
        await storage.setItem(toAvatarKey('alice'), 'data:image/png;base64,' + 'A'.repeat(4096));
        await storage.setItem('luker:update-settings:v1', { ring: 'stable', enabled: true });

        const readers = createUserAccountReaders({ enableAccounts: true });
        const allUsers = await readers.getAllUsers();
        const enabledUsers = await readers.getAllEnabledUsers();

        expect(allUsers.map(u => u.handle).sort()).toEqual(['alice', 'bob']);
        expect(allUsers).toEqual(expect.arrayContaining([alice, bob]));
        expect(allUsers).toHaveLength(2);
        expect(enabledUsers.map(u => u.handle)).toEqual(['alice']);
    });
});

describe('getMigrationBackupDirectory', () => {
    const initialBackupsDirectory = constants.PUBLIC_DIRECTORIES.backups;

    afterEach(() => {
        constants.setBackupsDirectory(initialBackupsDirectory);
    });

    test('uses the current PUBLIC_DIRECTORIES.backups root with the migration date subdirectory', () => {
        expect(getMigrationBackupDirectory(new Date('2026-10-19')))
            .toBe(path.join(constants.PUBLIC_DIRECTORIES.backups, '_migration', '2026-10-19'));
    });

    test('resolves a relative backups override against serverDirectory and preserves an absolute override', () => {
        constants.setBackupsDirectory('./custom-backups');
        expect(getMigrationBackupDirectory(new Date('2026-10-19')))
            .toBe(path.join(serverDirectory, 'custom-backups', '_migration', '2026-10-19'));

        constants.setBackupsDirectory('/abs/backups');
        const backupDirectory = getMigrationBackupDirectory(new Date('2026-10-19'));
        expect(backupDirectory).toBe(path.join('/abs/backups', '_migration', '2026-10-19'));
        expect(backupDirectory.startsWith(process.cwd())).toBe(false);
    });
});

describe('cleanUploads', () => {
    let dataRoot;
    let previousDataRoot;

    beforeEach(() => {
        previousDataRoot = globalThis.DATA_ROOT;
        dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'clean-uploads-'));
        globalThis.DATA_ROOT = dataRoot;
    });

    afterEach(() => {
        globalThis.DATA_ROOT = previousDataRoot;
        fs.rmSync(dataRoot, { recursive: true, force: true });
    });

    test('removes flat upload files and restore session directories', () => {
        const uploads = path.join(dataRoot, '_uploads');
        fs.mkdirSync(path.join(uploads, 'restore-sessions', 'a'.repeat(32), 'chunks'), { recursive: true });
        fs.writeFileSync(path.join(uploads, 'flat.tmp'), 'x');
        fs.writeFileSync(path.join(uploads, 'restore-sessions', 'a'.repeat(32), 'chunks', '0.chunk'), 'y');

        cleanUploads();

        expect(fs.readdirSync(uploads)).toEqual([]);
    });
});
