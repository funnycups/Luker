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
