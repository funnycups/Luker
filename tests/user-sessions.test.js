import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, jest, test } from '@jest/globals';
import express from 'express';
import cookieSession from 'cookie-session';
import { reloadConfigCache, setConfigFilePath } from '../src/util.js';

const TIMEOUT_SECONDS = 60;
const PASSWORD = 'synthetic-password';

let server;
let baseUrl;
let rootDir;
let users;
let storage;

/**
 * Minimal cookie jar standing in for one browser.
 */
class Device {
    cookies = new Map();

    async request(route, { method = 'GET', body } = {}) {
        const response = await fetch(`${baseUrl}${route}`, {
            method,
            redirect: 'manual',
            headers: {
                'Content-Type': 'application/json',
                Cookie: [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; '),
            },
            body: body ? JSON.stringify(body) : undefined,
        });
        for (const header of response.headers.getSetCookie()) {
            const [pair] = header.split(';');
            const eqIdx = pair.indexOf('=');
            const name = eqIdx === -1 ? pair : pair.slice(0, eqIdx);
            const value = eqIdx === -1 ? '' : pair.slice(eqIdx + 1);
            if (value) {
                this.cookies.set(name, value);
            } else {
                this.cookies.delete(name);
            }
        }
        return response;
    }

    login() {
        return this.request('/api/users/login', { method: 'POST', body: { handle: 'alice', password: PASSWORD } });
    }
}

beforeAll(async () => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-user-sessions-'));
    const configPath = path.join(rootDir, 'config.yaml');
    fs.writeFileSync(configPath, `enableUserAccounts: true\nsessionTimeout: ${TIMEOUT_SECONDS}\nskipContentCheck: true\n`);
    setConfigFilePath(configPath);
    reloadConfigCache();
    global.DATA_ROOT = rootDir;

    users = await import('../src/users.js');
    storage = (await import('node-persist')).default;
    const { router: publicRouter } = await import('../src/endpoints/users-public.js');
    const { router: privateRouter } = await import('../src/endpoints/users-private.js');
    const { router: adminRouter } = await import('../src/endpoints/users-admin.js');
    const { storageErrorHandler } = await import('../src/middleware/storage-errors.js');
    const { initStorage } = await import('../src/storage/index.js');

    await users.initUserStorage(rootDir);
    await initStorage({ mode: 'fs', directoriesByHandle: users.getUserDirectories });
    const salt = users.getPasswordSalt();
    await storage.setItem(users.toKey('alice'), {
        handle: 'alice',
        name: 'Alice',
        created: Date.now(),
        password: users.getPasswordHash(PASSWORD, salt),
        salt,
        enabled: true,
        admin: false,
    });
    await storage.setItem(users.toKey('rootadmin'), {
        handle: 'rootadmin',
        name: 'Root Admin',
        created: Date.now(),
        password: users.getPasswordHash(PASSWORD, salt),
        salt,
        enabled: true,
        admin: true,
    });

    const app = express();
    app.use(express.json());
    app.use(cookieSession({ name: 'session', secret: 'synthetic-secret', maxAge: users.getSessionCookieAge() }));
    app.use(users.setUserDataMiddleware);
    app.use('/api/users', publicRouter);
    app.use(users.requireLoginMiddleware);
    app.get('/', (request, response) => response.send(request.user.profile.handle));
    app.get('/whoami', (request, response) => response.send(request.user.profile.handle));
    app.use('/api/users', privateRouter);
    app.use('/api/users', adminRouter);
    app.use(storageErrorHandler);
    server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
}, 60000);

afterAll(async () => {
    if (server) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    fs.rmSync(rootDir, { recursive: true, force: true });
});

afterEach(() => {
    jest.restoreAllMocks();
});

describe('getAccountVersion', () => {
    const user = { handle: 'alice', password: 'hash', salt: 'salt' };
    const previousVersion = crypto.createHash('sha256')
        .update(JSON.stringify([user.handle, user.password, user.salt]))
        .digest('hex')
        .slice(0, 16);

    test('keeps the previous version while the session counter is absent or zero', () => {
        expect(users.getAccountVersion(user)).toBe(previousVersion);
        expect(users.getAccountVersion({ ...user, sessionEpoch: 0 })).toBe(previousVersion);
    });

    test('changes when all sessions are ended', () => {
        const updated = { ...user };
        users.endAllUserSessions(updated);
        expect(updated.sessionEpoch).toBe(1);
        expect(users.getAccountVersion(updated)).not.toBe(previousVersion);
    });
});

describe('isSessionExpired', () => {
    const now = 1_000_000;

    test('never expires when the timeout is not limited', () => {
        expect(users.isSessionExpired({}, 0, now)).toBe(false);
        expect(users.isSessionExpired({ touch: 1 }, 0, now)).toBe(false);
    });

    test('expires after the timeout since the last refresh', () => {
        expect(users.isSessionExpired({ touch: now - 5000 }, 10000, now)).toBe(false);
        expect(users.isSessionExpired({ touch: now - 10001 }, 10000, now)).toBe(true);
    });

    test('treats a session without a refresh time as expired', () => {
        expect(users.isSessionExpired({}, 10000, now)).toBe(true);
        expect(users.isSessionExpired({ touch: null }, 10000, now)).toBe(true);
    });
});

describe('sessions', () => {
    test('logout ends the user\'s sessions on all devices', async () => {
        const laptop = new Device();
        const phone = new Device();
        expect((await laptop.login()).status).toBe(200);
        expect((await phone.login()).status).toBe(200);
        expect((await laptop.request('/whoami')).status).toBe(200);
        expect((await phone.request('/whoami')).status).toBe(200);

        expect((await laptop.request('/api/users/logout', { method: 'POST' })).status).toBe(204);

        expect((await phone.request('/whoami')).status).toBe(403);
        expect((await laptop.request('/whoami')).status).toBe(403);

        // Logging in again works on any device
        expect((await phone.login()).status).toBe(200);
        expect((await phone.request('/whoami')).status).toBe(200);
    });

    test('sessionTimeout is enforced by the server and slides with each refresh', async () => {
        const device = new Device();
        const start = Date.now();
        expect((await device.login()).status).toBe(200);
        const loggedIn = new Map(device.cookies);

        const clock = jest.spyOn(Date, 'now');
        clock.mockReturnValue(start + (TIMEOUT_SECONDS - 10) * 1000);
        expect((await device.request('/')).status).toBe(200);

        // The page load refreshed the session, so it outlives the original timeout
        clock.mockReturnValue(start + (TIMEOUT_SECONDS + 20) * 1000);
        expect((await device.request('/whoami')).status).toBe(200);

        // Reusing the cookie from before the refresh is rejected even though the client sent it
        const stale = new Device();
        stale.cookies = loggedIn;
        expect((await stale.request('/whoami')).status).toBe(403);

        clock.mockReturnValue(start + (2 * TIMEOUT_SECONDS + 1) * 1000);
        expect((await stale.request('/whoami')).status).toBe(403);
    });

    test('deleting an account purges custom avatar and invalidates pending MFA recovery codes against handle reuse', async () => {
        const admin = new Device();
        expect((await admin.request('/api/users/login', {
            method: 'POST',
            body: { handle: 'rootadmin', password: PASSWORD },
        })).status).toBe(200);

        expect((await admin.request('/api/users/create', {
            method: 'POST',
            body: { handle: 'bob', name: 'Bob One', password: 'old-password' },
        })).status).toBe(200);
        await storage.setItem(users.toAvatarKey('bob'), 'data:image/png;base64,OLDAVATAR');

        let capturedCode = '';
        const logSpy = jest.spyOn(console, 'log').mockImplementation((...args) => {
            const joined = args.join(' ');
            const match = joined.match(/(\d{6})/);
            if (match) capturedCode = match[1];
        });
        const anon = new Device();
        expect((await anon.request('/api/users/recover-step1', {
            method: 'POST',
            body: { handle: 'bob' },
        })).status).toBe(204);
        logSpy.mockRestore();
        expect(capturedCode).toMatch(/^\d{6}$/);

        expect((await admin.request('/api/users/delete', {
            method: 'POST',
            body: { handle: 'bob', purge: true },
        })).status).toBe(204);
        expect(await storage.getItem(users.toAvatarKey('bob'))).toBeUndefined();

        expect((await admin.request('/api/users/create', {
            method: 'POST',
            body: { handle: 'bob', name: 'Bob Two', password: 'new-owner-password' },
        })).status).toBe(200);

        const hijackRes = await anon.request('/api/users/recover-step2', {
            method: 'POST',
            body: { handle: 'bob', code: capturedCode, newPassword: 'attacker-password' },
        });
        expect(hijackRes.status).toBe(403);

        await admin.request('/api/users/delete', { method: 'POST', body: { handle: 'bob', purge: true } });
    }, 60_000);

    test('change-password revokes other device sessions even for passwordless accounts while keeping caller active', async () => {
        const admin = new Device();
        await admin.request('/api/users/login', {
            method: 'POST',
            body: { handle: 'rootadmin', password: PASSWORD },
        });
        await admin.request('/api/users/create', {
            method: 'POST',
            body: { handle: 'nopass', name: 'NoPass User', password: '' },
        });

        const dev1 = new Device();
        const dev2 = new Device();
        expect((await dev1.request('/api/users/login', { method: 'POST', body: { handle: 'nopass', password: '' } })).status).toBe(200);
        expect((await dev2.request('/api/users/login', { method: 'POST', body: { handle: 'nopass', password: '' } })).status).toBe(200);

        expect((await dev1.request('/api/users/change-password', {
            method: 'POST',
            body: { handle: 'nopass', newPassword: '' },
        })).status).toBe(204);

        expect((await dev1.request('/whoami')).status).toBe(200);
        expect((await dev2.request('/whoami')).status).toBe(403);

        await admin.request('/api/users/delete', { method: 'POST', body: { handle: 'nopass', purge: true } });
    });

    test('blocks account create and delete with 503 when storage is read-only', async () => {
        const { setReadOnly } = await import('../src/storage/read-only-mode.js');
        const admin = new Device();
        await admin.request('/api/users/login', {
            method: 'POST',
            body: { handle: 'rootadmin', password: PASSWORD },
        });
        setReadOnly(true, 'migration');
        try {
            const createRes = await admin.request('/api/users/create', {
                method: 'POST',
                body: { handle: 'ro-user', name: 'RO User', password: 'pw' },
            });
            expect(createRes.status).toBe(503);
            expect(await storage.getItem(users.toKey('ro-user'))).toBeUndefined();

            const deleteRes = await admin.request('/api/users/delete', {
                method: 'POST',
                body: { handle: 'alice', purge: false },
            });
            expect(deleteRes.status).toBe(503);
            expect((await storage.getItem(users.toKey('alice'))).enabled).toBe(true);
        } finally {
            setReadOnly(false);
        }
    });

    test('OAuth callback rejects cross-session state without consuming the initiator state and allows one-time use per session', async () => {
        const { saveAdminSettings } = await import('../src/admin-settings.js');
        await saveAdminSettings({
            oauth: {
                github: {
                    enabled: true,
                    clientId: 'test-client-id',
                    clientSecret: 'test-client-secret',
                    allowAutoCreate: false,
                },
            },
        });

        try {
            const initiator = new Device();
            const startRes = await initiator.request('/api/users/oauth/start/github?redirect=/..//evil.com');
            expect(startRes.status).toBe(302);
            const authUrl = new URL(startRes.headers.get('location'));
            const state = authUrl.searchParams.get('state');
            expect(state).toMatch(/^[a-f0-9]{48}$/);

            // Cross-session callback (OAuth Login CSRF) must fail with oauth_state_mismatch
            const victim = new Device();
            const csrfRes = await victim.request(`/api/users/oauth/callback/github?code=attacker-code&state=${state}`);
            expect(csrfRes.status).toBe(302);
            expect(csrfRes.headers.get('location')).toBe('/login?error=oauth_state_mismatch');

            // Disabling the provider right after lets us prove the initiator's session state
            // passes state verification (reaching provider_not_configured) without making network calls.
            await saveAdminSettings({
                oauth: {
                    github: {
                        enabled: false,
                        clientId: '',
                        clientSecret: '',
                        allowAutoCreate: false,
                    },
                },
            });

            const legitRes = await initiator.request(`/api/users/oauth/callback/github?code=legit-code&state=${state}`);
            expect(legitRes.status).toBe(302);
            expect(legitRes.headers.get('location')).toBe('/login?error=provider_not_configured');

            // Replaying the same state in the same session must fail because it was consumed
            const replayRes = await initiator.request(`/api/users/oauth/callback/github?code=legit-code&state=${state}`);
            expect(replayRes.status).toBe(302);
            expect(replayRes.headers.get('location')).toBe('/login?error=oauth_state_mismatch');
        } finally {
            await saveAdminSettings({
                oauth: {
                    github: {
                        enabled: false,
                        clientId: '',
                        clientSecret: '',
                        allowAutoCreate: false,
                    },
                },
            });
        }
    });

    test('POST /api/users/register enforces rate limiting across consecutive successful registrations', async () => {
        const { saveAdminSettings } = await import('../src/admin-settings.js');
        const createdHandles = [];
        await saveAdminSettings({
            accountRegistration: { enabled: true },
        });

        try {
            for (let i = 1; i <= 3; i += 1) {
                const handle = `reg-rate-${i}`;
                const anon = new Device();
                const res = await anon.request('/api/users/register', {
                    method: 'POST',
                    body: { handle, name: `Reg Rate ${i}`, password: PASSWORD },
                });
                expect(res.status).toBe(200);
                createdHandles.push(handle);
            }

            const fourthAnon = new Device();
            const limitedRes = await fourthAnon.request('/api/users/register', {
                method: 'POST',
                body: { handle: 'reg-rate-4', name: 'Reg Rate 4', password: PASSWORD },
            });
            expect(limitedRes.status).toBe(429);
            expect(limitedRes.headers.get('retry-after')).toBeTruthy();
            expect(await storage.getItem(users.toKey('reg-rate-4'))).toBeUndefined();
        } finally {
            await saveAdminSettings({
                accountRegistration: { enabled: false },
            });
            const admin = new Device();
            await admin.request('/api/users/login', {
                method: 'POST',
                body: { handle: 'rootadmin', password: PASSWORD },
            });
            for (const handle of createdHandles) {
                await admin.request('/api/users/delete', {
                    method: 'POST',
                    body: { handle, purge: true },
                });
            }
        }
    }, 60_000);

    test('GET /api/users/oauth/start/:provider rate limits repeated requests per IP', async () => {
        const { saveAdminSettings } = await import('../src/admin-settings.js');
        await saveAdminSettings({
            oauth: {
                github: {
                    enabled: true,
                    clientId: 'test-client-id',
                    clientSecret: 'test-client-secret',
                    allowAutoCreate: false,
                },
            },
        });

        try {
            let sawRedirect = false;
            let rateLimitedResponse = null;
            for (let i = 0; i < 25; i += 1) {
                const anon = new Device();
                const res = await anon.request('/api/users/oauth/start/github');
                if (res.status === 302) {
                    sawRedirect = true;
                } else if (res.status === 429) {
                    rateLimitedResponse = res;
                    break;
                }
            }
            expect(sawRedirect).toBe(true);
            expect(rateLimitedResponse).not.toBeNull();
            expect(rateLimitedResponse.headers.get('retry-after')).toBeTruthy();
        } finally {
            await saveAdminSettings({
                oauth: {
                    github: {
                        enabled: false,
                        clientId: '',
                        clientSecret: '',
                        allowAutoCreate: false,
                    },
                },
            });
        }
    });
});

describe('multi-user quota gate, disk accounting, and profile bounds', () => {
    test('enforces change-avatar 512 KiB cap (413), change-name 128 char cap (400), and counts .sync and avatar bytes in getUserTotalStorageBytes', async () => {
        const { getUserTotalStorageBytes } = await import('../src/admin-settings.js');
        const device = new Device();
        expect((await device.login()).status).toBe(200);

        const oversizedAvatar = `data:image/png;base64,${'A'.repeat(512 * 1024)}`;
        const bigAvatarRes = await device.request('/api/users/change-avatar', {
            method: 'POST',
            body: { handle: 'alice', avatar: oversizedAvatar },
        });
        expect(bigAvatarRes.status).toBe(413);

        const validAvatar = `data:image/png;base64,${'B'.repeat(256)}`;
        const okAvatarRes = await device.request('/api/users/change-avatar', {
            method: 'POST',
            body: { handle: 'alice', avatar: validAvatar },
        });
        expect(okAvatarRes.status).toBe(204);

        const longNameRes = await device.request('/api/users/change-name', {
            method: 'POST',
            body: { handle: 'alice', name: 'N'.repeat(129) },
        });
        expect(longNameRes.status).toBe(400);

        const validNameRes = await device.request('/api/users/change-name', {
            method: 'POST',
            body: { handle: 'alice', name: 'N'.repeat(128) },
        });
        expect(validNameRes.status).toBe(204);

        const dirs = users.getUserDirectories('alice');
        const syncDir = path.join(dirs.root, '.sync');
        fs.mkdirSync(syncDir, { recursive: true });
        const syncFile = path.join(syncDir, 'shadow.bin');
        fs.writeFileSync(syncFile, Buffer.alloc(1024, 0x55));

        try {
            const total = await getUserTotalStorageBytes('alice', dirs.root);
            expect(total).toBeGreaterThanOrEqual(1024 + Buffer.byteLength(validAvatar, 'utf8'));
        } finally {
            fs.rmSync(syncDir, { recursive: true, force: true });
            await device.request('/api/users/change-avatar', {
                method: 'POST',
                body: { handle: 'alice', avatar: '' },
            });
            await device.request('/api/users/change-name', {
                method: 'POST',
                body: { handle: 'alice', name: 'Alice' },
            });
        }
    });

    test('enforces quota across uppercase paths, chunked bodies, gzip inflation, rapid back-to-back writes, chats merge/split, restore chunks, and LAN download while keeping read/delete/logout usable', async () => {
        const http = await import('node:http');
        const zlib = await import('node:zlib');
        const archiver = (await import('archiver')).default;
        const { createServerApp } = await import('../src/server/create-app.js');
        const { diskCache } = await import('../src/characters/cache.js');
        const { flushChatBackups } = await import('../src/chats/backups.js');
        const { getChatRepo } = await import('../src/storage/index.js');
        const { createLanMigrationOffer, LAN_MIGRATION_PATH_PREFIX } = await import('../src/lan-migration.js');
        const { createLanMigrationTransferRouter } = await import('../src/endpoints/users-public.js');

        const quotaHandle = 'quota-victim';
        const quotaDirs = users.getUserDirectories(quotaHandle);
        for (const dirPath of Object.values(quotaDirs)) {
            fs.mkdirSync(dirPath, { recursive: true });
        }
        const salt = users.getPasswordSalt();
        await storage.setItem(users.toKey(quotaHandle), {
            handle: quotaHandle,
            name: 'Quota Victim',
            created: Date.now(),
            password: users.getPasswordHash(PASSWORD, salt),
            salt,
            enabled: true,
            admin: false,
            storageQuotaBytes: 4096,
        });

        const factory = await createServerApp({
            cliArgs: {
                dataRoot: rootDir,
                listen: false,
                basicAuthMode: false,
                whitelistMode: false,
                disableCsrf: true,
                enableCorsProxy: false,
                dnsPreferIPv6: false,
                enableKeepAlive: false,
                requestProxyEnabled: false,
                requestProxyUrl: '',
                requestProxyBypass: [],
                systemProxyUrl: '',
                systemProxyBypass: [],
                browserLaunchEnabled: false,
                heartbeatInterval: 0,
            },
            dataRoot: rootDir,
            configureLanListener: false,
            mountPrivateEndpoints: true,
        });

        const quotaServer = http.createServer(factory.app);
        await new Promise(resolve => quotaServer.listen(0, '127.0.0.1', resolve));
        const quotaPort = quotaServer.address().port;

        // Also spin up a local LAN migration peer serving a zip larger than remaining quota.
        const peerApp = express();
        peerApp.use('/api/users', createLanMigrationTransferRouter());
        const peerServer = http.createServer(peerApp);
        await new Promise(resolve => peerServer.listen(0, '127.0.0.1', resolve));
        const peerPort = peerServer.address().port;

        function rawRequest({ method = 'POST', reqPath, headers = {}, body = null, chunked = false }) {
            return new Promise((resolve, reject) => {
                const reqHeaders = { ...headers };
                if (chunked) {
                    reqHeaders['Transfer-Encoding'] = 'chunked';
                } else if (body !== null && reqHeaders['Content-Length'] === undefined) {
                    reqHeaders['Content-Length'] = Buffer.byteLength(body);
                }
                const req = http.request({
                    host: '127.0.0.1',
                    port: quotaPort,
                    method,
                    path: reqPath,
                    headers: reqHeaders,
                }, (res) => {
                    const chunks = [];
                    res.on('data', c => chunks.push(c));
                    res.on('end', () => resolve({
                        status: res.statusCode,
                        headers: res.headers,
                        bodyText: Buffer.concat(chunks).toString('utf8'),
                    }));
                });
                req.on('error', reject);
                if (body !== null) {
                    if (chunked) {
                        const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
                        const mid = Math.max(1, Math.floor(buf.length / 2));
                        req.write(buf.subarray(0, mid));
                        req.write(buf.subarray(mid));
                    } else {
                        req.write(body);
                    }
                }
                req.end();
            });
        }

        try {
            // Log in as quota-victim
            const loginRes = await rawRequest({
                method: 'POST',
                reqPath: '/api/users/login',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ handle: quotaHandle, password: PASSWORD }),
            });
            expect(loginRes.status).toBe(200);
            const cookieHeader = (loginRes.headers['set-cookie'] || [])
                .map(c => c.split(';')[0])
                .join('; ');
            const authHeaders = { Cookie: cookieHeader };

            // 1. Back-to-back writes within 5s: first succeeds, cache is immediately evicted, second is blocked 413
            const firstChunkB64 = Buffer.alloc(2400, 0x41).toString('base64');
            const firstUpload = await rawRequest({
                reqPath: '/api/files/upload',
                headers: { ...authHeaders, 'Content-Type': 'application/json' },
                body: JSON.stringify({ name: 'part1.txt', data: firstChunkB64 }),
            });
            expect(firstUpload.status).toBe(200);

            const secondUpload = await rawRequest({
                reqPath: '/api/files/upload',
                headers: { ...authHeaders, 'Content-Type': 'application/json' },
                body: JSON.stringify({ name: 'part2.txt', data: firstChunkB64 }),
            });
            expect(secondUpload.status).toBe(413);

            // 2. Uppercase path bypass attempt -> 413
            const upperCaseRes = await rawRequest({
                reqPath: '/API/FILES/UPLOAD',
                headers: { ...authHeaders, 'Content-Type': 'application/json' },
                body: JSON.stringify({ name: 'upper.txt', data: firstChunkB64 }),
            });
            expect(upperCaseRes.status).toBe(413);

            // 3. Transfer-Encoding: chunked (no Content-Length) exceeding remaining quota -> 413
            const chunkedRes = await rawRequest({
                reqPath: '/api/files/upload',
                headers: { ...authHeaders, 'Content-Type': 'application/json' },
                body: JSON.stringify({ name: 'chunked.txt', data: Buffer.alloc(3000, 0x42).toString('base64') }),
                chunked: true,
            });
            expect(chunkedRes.status).toBe(413);

            // 4. Small gzip wire body inflating past remaining quota -> 413
            const inflatedJson = JSON.stringify({ name: 'gzipped.txt', data: 'Z'.repeat(32_000) });
            const gzipWire = zlib.gzipSync(Buffer.from(inflatedJson, 'utf8'));
            expect(gzipWire.length).toBeLessThan(200);
            const gzipRes = await rawRequest({
                reqPath: '/api/files/upload',
                headers: {
                    ...authHeaders,
                    'Content-Type': 'application/json',
                    'Content-Encoding': 'gzip',
                },
                body: gzipWire,
            });
            expect(gzipRes.status).toBe(413);

            // 5. chats/merge & chats/split amplification check -> 413 on disk layer even with tiny JSON body
            const chatRepo = getChatRepo();
            await chatRepo.save(
                quotaHandle,
                'Luna',
                'bigSrc',
                { user_name: 'U', character_name: 'Luna', create_date: '2026-01-01 00:00:00', chat_metadata: {} },
                [
                    { name: 'U', mes: 'M'.repeat(400) },
                    { name: 'Luna', mes: 'N'.repeat(400) },
                ],
                null,
            );
            users.evictStorageUsageCache(quotaHandle);

            const mergeRes = await rawRequest({
                reqPath: '/api/chats/merge',
                headers: { ...authHeaders, 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    avatar_url: 'Luna.png',
                    segments: [{ source: 'bigSrc' }, { source: 'bigSrc' }, { source: 'bigSrc' }],
                    target_name: 'amplified-merge',
                }),
            });
            expect(mergeRes.status).toBe(413);
            expect(await chatRepo.exists(quotaHandle, 'Luna', 'amplified-merge')).toBe(false);

            const splitRes = await rawRequest({
                reqPath: '/api/chats/split',
                headers: { ...authHeaders, 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    avatar_url: 'Luna.png',
                    source_file_name: 'bigSrc',
                    split_points: [1],
                    target_names: ['sp1', 'sp2'],
                }),
            });
            // Usage is ~2400B (part1.txt) + ~950B (bigSrc) = ~3350B; splitting produces ~1150B > 4096B quota.
            expect(splitRes.status).toBe(413);
            expect(await chatRepo.exists(quotaHandle, 'Luna', 'sp1')).toBe(false);

            // 6. Restore upload session declared size > remaining quota -> 413;
            //    concurrent sessions exceeding quota clean up oldest; chunk over quota -> 413
            const tooBigInit = await rawRequest({
                reqPath: '/api/users/restore-backup/uploads',
                headers: { ...authHeaders, 'Content-Type': 'application/json' },
                body: JSON.stringify({ handle: quotaHandle, fileName: 'huge.zip', size: 10_000 }),
            });
            expect(tooBigInit.status).toBe(413);

            const init1 = await rawRequest({
                reqPath: '/api/users/restore-backup/uploads',
                headers: { ...authHeaders, 'Content-Type': 'application/json' },
                body: JSON.stringify({ handle: quotaHandle, fileName: 'small1.zip', size: 500 }),
            });
            expect(init1.status).toBe(200);
            const uploadId1 = JSON.parse(init1.bodyText).uploadId;

            const init2 = await rawRequest({
                reqPath: '/api/users/restore-backup/uploads',
                headers: { ...authHeaders, 'Content-Type': 'application/json' },
                body: JSON.stringify({ handle: quotaHandle, fileName: 'small2.zip', size: 500 }),
            });
            expect(init2.status).toBe(200);
            const uploadId2 = JSON.parse(init2.bodyText).uploadId;
            // Session 1 was pruned so combined pending declared size stays within remaining quota
            const prunedCheck = await rawRequest({
                method: 'PUT',
                reqPath: `/api/users/restore-backup/uploads/${uploadId1}/chunks/0`,
                headers: { ...authHeaders, 'Content-Type': 'application/octet-stream' },
                body: Buffer.alloc(10, 0x78),
            });
            expect(prunedCheck.status).toBe(404);
            await rawRequest({
                method: 'DELETE',
                reqPath: `/api/users/restore-backup/uploads/${uploadId2}`,
                headers: authHeaders,
            });

            // 7. Push user over quota directly, then verify card-app, extensions/install, change-avatar,
            //    chunked restore, and LAN migration import all return 413, while reads/deletes/logout still succeed
            fs.writeFileSync(path.join(quotaDirs.files, 'overflow.bin'), Buffer.alloc(2000, 0x43));
            users.evictStorageUsageCache(quotaHandle);

            const cardAppRes = await rawRequest({
                method: 'PUT',
                reqPath: '/api/card-app/demo/index.html',
                headers: { ...authHeaders, 'Content-Type': 'application/json' },
                body: JSON.stringify({ content: '<h1>hi</h1>' }),
            });
            expect(cardAppRes.status).toBe(413);

            const extInstallRes = await rawRequest({
                reqPath: '/api/extensions/install',
                headers: { ...authHeaders, 'Content-Type': 'application/json' },
                body: JSON.stringify({ url: 'https://example.invalid/repo.git' }),
            });
            expect(extInstallRes.status).toBe(413);

            const avatarOverQuotaRes = await rawRequest({
                reqPath: '/api/users/change-avatar',
                headers: { ...authHeaders, 'Content-Type': 'application/json' },
                body: JSON.stringify({ handle: quotaHandle, avatar: 'data:image/png;base64,AAAA' }),
            });
            expect(avatarOverQuotaRes.status).toBe(413);

            // Clearing a stored custom avatar while over quota must succeed (self-recovery)
            await storage.setItem(users.toAvatarKey(quotaHandle), 'data:image/png;base64,BBBBBBBBBBBBBBBB');
            users.evictStorageUsageCache(quotaHandle);
            const clearAvatarRes = await rawRequest({
                reqPath: '/api/users/change-avatar',
                headers: { ...authHeaders, 'Content-Type': 'application/json' },
                body: JSON.stringify({ handle: quotaHandle, avatar: '' }),
            });
            expect(clearAvatarRes.status).toBe(204);
            expect(await storage.getItem(users.toAvatarKey(quotaHandle))).toBe('');

            // Shrinking an existing document via overwrite save while over quota succeeds, whereas growing fails with 413
            const settingsPath = path.join(quotaDirs.root, 'settings.json');
            fs.writeFileSync(settingsPath, JSON.stringify({ theme: 'L'.repeat(900) }), 'utf8');
            users.evictStorageUsageCache(quotaHandle);
            const shrinkSettingsRes = await rawRequest({
                reqPath: '/api/settings/save',
                headers: { ...authHeaders, 'Content-Type': 'application/json' },
                body: JSON.stringify({ theme: 'S'.repeat(100) }),
            });
            expect(shrinkSettingsRes.status).toBe(200);

            const growSettingsRes = await rawRequest({
                reqPath: '/api/settings/save',
                headers: { ...authHeaders, 'Content-Type': 'application/json' },
                body: JSON.stringify({ theme: 'G'.repeat(2000) }),
            });
            expect(growSettingsRes.status).toBe(413);
            fs.rmSync(settingsPath, { force: true });
            users.evictStorageUsageCache(quotaHandle);

            const shrinkBookPath = path.join(quotaDirs.worlds, 'ShrinkableBook.json');
            fs.writeFileSync(
                shrinkBookPath,
                JSON.stringify({ entries: { '0': { uid: 0, key: ['lore'], content: 'L'.repeat(900) } } }),
                'utf8',
            );
            users.evictStorageUsageCache(quotaHandle);
            const shrinkWorldRes = await rawRequest({
                reqPath: '/api/worldinfo/edit',
                headers: { ...authHeaders, 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    name: 'ShrinkableBook',
                    data: { entries: { '0': { uid: 0, key: ['lore'], content: 'S'.repeat(100) } } },
                }),
            });
            expect(shrinkWorldRes.status).toBe(200);

            const growWorldRes = await rawRequest({
                reqPath: '/api/worldinfo/edit',
                headers: { ...authHeaders, 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    name: 'ShrinkableBook',
                    data: { entries: { '0': { uid: 0, key: ['lore'], content: 'G'.repeat(2000) } } },
                }),
            });
            expect(growWorldRes.status).toBe(413);
            fs.rmSync(shrinkBookPath, { force: true });
            users.evictStorageUsageCache(quotaHandle);

            // Chunked multipart non-file form field exceeding quota is rejected with 413
            const chunkedFieldBoundary = '----LukerQuotaFieldBoundary';
            const chunkedBigFields = Buffer.from(
                `--${chunkedFieldBoundary}\r\nContent-Disposition: form-data; name="ch_name"\r\n\r\n${'X'.repeat(8000)}\r\n--${chunkedFieldBoundary}--\r\n`,
                'utf8',
            );
            const chunkedFieldRes = await rawRequest({
                reqPath: '/api/characters/create',
                headers: { ...authHeaders, 'Content-Type': `multipart/form-data; boundary=${chunkedFieldBoundary}` },
                body: chunkedBigFields,
                chunked: true,
            });
            expect(chunkedFieldRes.status).toBe(413);

            // Non-admin private LAN migration is blocked with 403 when sync.allowPrivateAddressesForUsers is false,
            // while an authorized admin import into the quota-bound target user streams from peerServer and hits 413 on quota overflow
            const adminDirs = users.getUserDirectories('rootadmin');
            fs.mkdirSync(adminDirs.files, { recursive: true });
            fs.writeFileSync(path.join(adminDirs.files, 'big-source.bin'), Buffer.alloc(16_000, 0x44));
            const offerForNonAdmin = createLanMigrationOffer({
                handle: 'rootadmin',
                selection: { assets: true },
                includeGlobalExtensions: false,
            });
            const nonAdminLanRes = await rawRequest({
                reqPath: '/api/users/lan-migration/import',
                headers: { ...authHeaders, 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    handle: quotaHandle,
                    url: `http://127.0.0.1:${peerPort}${LAN_MIGRATION_PATH_PREFIX}${offerForNonAdmin.token}`,
                    selection: { assets: true },
                }),
            });
            expect(nonAdminLanRes.status).toBe(403);

            const adminLoginRes = await rawRequest({
                method: 'POST',
                reqPath: '/api/users/login',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ handle: 'rootadmin', password: PASSWORD }),
            });
            expect(adminLoginRes.status).toBe(200);
            const adminAuthHeaders = {
                Cookie: (adminLoginRes.headers['set-cookie'] || []).map(c => c.split(';')[0]).join('; '),
            };
            fs.rmSync(path.join(quotaDirs.files, 'overflow.bin'), { force: true });
            users.evictStorageUsageCache(quotaHandle);
            const offer = createLanMigrationOffer({
                handle: 'rootadmin',
                selection: { assets: true },
                includeGlobalExtensions: false,
            });
            const lanRes = await rawRequest({
                reqPath: '/api/users/lan-migration/import',
                headers: { ...adminAuthHeaders, 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    handle: quotaHandle,
                    url: `http://127.0.0.1:${peerPort}${LAN_MIGRATION_PATH_PREFIX}${offer.token}`,
                    selection: { assets: true },
                }),
            });
            expect(lanRes.status).toBe(413);
            const zipBuf = await new Promise((resolve, reject) => {
                const chunks = [];
                const arc = archiver('zip', { zlib: { level: 9 } });
                arc.on('data', c => chunks.push(c));
                arc.on('end', () => resolve(Buffer.concat(chunks)));
                arc.on('error', reject);
                arc.append(Buffer.alloc(32_000, 0x58), { name: 'user/files/expanded-bomb.bin' });
                arc.finalize();
            });
            expect(zipBuf.length).toBeLessThan(600);
            const boundary = '----LukerQuotaZipBoundary';
            const multipartZip = Buffer.concat([
                Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="mode"\r\n\r\nmerge\r\n--${boundary}\r\nContent-Disposition: form-data; name="avatar"; filename="bomb.zip"\r\nContent-Type: application/zip\r\n\r\n`),
                zipBuf,
                Buffer.from(`\r\n--${boundary}--\r\n`),
            ]);
            const zipImportRes = await rawRequest({
                reqPath: '/api/users/import/data-zip',
                headers: { ...authHeaders, 'Content-Type': `multipart/form-data; boundary=${boundary}` },
                body: multipartZip,
            });
            expect(zipImportRes.status).toBe(413);
            expect(fs.existsSync(path.join(quotaDirs.files, 'expanded-bomb.bin'))).toBe(false);

            // Chunked multipart upload exceeding remaining quota is rejected with 413 by uploadAvatarMiddleware
            const bigChunkedMultipart = Buffer.concat([
                Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="avatar"; filename="big.png"\r\nContent-Type: image/png\r\n\r\n`),
                Buffer.alloc(10_000, 0x7a),
                Buffer.from(`\r\n--${boundary}--\r\n`),
            ]);
            const chunkedBgRes = await rawRequest({
                reqPath: '/api/backgrounds/upload',
                headers: { ...authHeaders, 'Content-Type': `multipart/form-data; boundary=${boundary}` },
                body: bigChunkedMultipart,
                chunked: true,
            });
            expect(chunkedBgRes.status).toBe(413);
            expect(fs.existsSync(path.join(quotaDirs.backgrounds, 'big.png'))).toBe(false);

            // Over-quota user can still list files, inspect storage, delete files, and log out!
            fs.writeFileSync(path.join(quotaDirs.files, 'overflow.bin'), Buffer.alloc(2000, 0x43));
            users.evictStorageUsageCache(quotaHandle);

            const listRes = await rawRequest({
                reqPath: '/api/files/list',
                headers: { ...authHeaders, 'Content-Type': 'application/json' },
                body: JSON.stringify({}),
            });
            expect(listRes.status).toBe(200);

            const inspectRes = await rawRequest({
                reqPath: '/api/users/storage/inspect',
                headers: { ...authHeaders, 'Content-Type': 'application/json' },
                body: JSON.stringify({ path: [] }),
            });
            expect(inspectRes.status).toBe(200);

            const deleteRes = await rawRequest({
                reqPath: '/api/files/delete',
                headers: { ...authHeaders, 'Content-Type': 'application/json' },
                body: JSON.stringify({ path: 'user/files/overflow.bin' }),
            });
            expect(deleteRes.status).toBe(200);

            const logoutRes = await rawRequest({
                reqPath: '/api/users/logout',
                headers: { ...authHeaders, 'Content-Type': 'application/json' },
                body: JSON.stringify({}),
            });
            expect(logoutRes.status).toBe(204);
        } finally {
            peerServer.closeAllConnections?.();
            quotaServer.closeAllConnections?.();
            await new Promise(resolve => peerServer.close(resolve));
            await new Promise(resolve => quotaServer.close(resolve));
            flushChatBackups(quotaDirs.backups);
            diskCache.dispose();
            factory.dispose();
            await storage.removeItem(users.toKey(quotaHandle)).catch(() => {});
            await storage.removeItem(users.toAvatarKey(quotaHandle)).catch(() => {});
            fs.rmSync(quotaDirs.root, { recursive: true, force: true });
            const adminBig = path.join(users.getUserDirectories('rootadmin').files, 'big-source.bin');
            fs.rmSync(adminBig, { force: true });
        }
    }, 60_000);
});
