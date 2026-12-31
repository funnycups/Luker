import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import cookieSession from 'cookie-session';
import { csrfSync } from 'csrf-sync';
import express from 'express';
import storage from 'node-persist';
import request from 'supertest';

import {
    createApiToken,
    extractLukerBearerToken,
    listApiTokens,
    MAX_API_TOKEN_LABEL_LENGTH,
    revokeAllApiTokensForHandle,
    revokeApiToken,
} from '../../src/users/api-tokens.js';
import { createAuthMiddleware, requireLoginMiddleware } from '../../src/users/auth-middleware.js';
import { endAllUserSessions, getPasswordHash, getPasswordSalt, setSessionUser } from '../../src/users/crypto.js';
import {
    buildOAuthServerMetadata,
    createDeviceAuthManager,
    defaultDeviceAuthManager,
    DEVICE_GRANT_TYPE,
    normalizeUserCode,
    sanitizeLocalRedirectPath,
} from '../../src/users/device-auth.js';
import { toKey } from '../../src/users/storage.js';
import { isBasicAuthExemptRequest } from '../../src/middleware/basicAuth.js';
import { router as usersPublicRouter } from '../../src/endpoints/users-public.js';
import { router as usersPrivateRouter } from '../../src/endpoints/users-private.js';

function buildTestApp({ enableAccounts }) {
    const app = express();
    app.use(cookieSession({
        name: 'test-session',
        secret: 'test-cookie-secret',
    }));

    const auth = createAuthMiddleware({
        enableAccounts,
        autheliaAuth: false,
        authentikAuth: false,
        perUserBasicAuth: false,
        trustedProxies: [],
    });

    app.use(auth.setUserDataMiddleware);

    const csrf = csrfSync({
        getTokenFromState: (req) => req.session?.csrfToken,
        getTokenFromRequest: (req) => req.headers['x-csrf-token']?.toString(),
        storeTokenInState: (req, token) => {
            if (req.session) req.session.csrfToken = token;
        },
        skipCsrfProtection: (req) => req.authMethod === 'bearer' || /^\/api\/users\/device-auth\/(?:authorize|token)$/.test(req.path),
        size: 32,
    });

    app.get('/csrf-token', (req, res) => {
        res.json({ token: csrf.generateToken(req) });
    });

    app.get('/.well-known/oauth-authorization-server', (req, res) => {
        const baseUrl = `${req.protocol}://${req.get('host')}`;
        res.json(buildOAuthServerMetadata(baseUrl));
    });

    // Helper login route for tests (multi-user browser session)
    app.post('/__test/login', express.json(), async (req, res) => {
        const user = await storage.getItem(toKey(req.body.handle));
        if (!user) return res.sendStatus(404);
        setSessionUser(req.session, user);
        return res.json({ ok: true });
    });

    app.use(csrf.csrfSynchronisedProtection);
    app.use('/api/users', usersPublicRouter);
    app.use(requireLoginMiddleware);
    app.use(express.json());
    app.use('/api/users', usersPrivateRouter);
    app.post('/api/test/echo', (req, res) => {
        res.json({
            handle: req.user.profile.handle,
            admin: Boolean(req.user.profile.admin),
            authMethod: req.authMethod || 'session',
            body: req.body,
        });
    });

    return app;
}

describe('Personal Access Tokens (PAT) & Bearer Auth', () => {
    let tmpRoot;
    let prevDataRoot;

    beforeEach(async () => {
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-pat-test-'));
        prevDataRoot = globalThis.DATA_ROOT;
        globalThis.DATA_ROOT = tmpRoot;
        await storage.init({
            dir: path.join(tmpRoot, '_storage'),
            ttl: false,
            expiredInterval: 0,
        });

        const salt = getPasswordSalt();
        await storage.setItem(toKey('alice'), {
            handle: 'alice',
            name: 'Alice',
            created: Date.now(),
            password: getPasswordHash('secret1', salt),
            salt,
            enabled: true,
            admin: false,
        });
        await storage.setItem(toKey('boss'), {
            handle: 'boss',
            name: 'Boss',
            created: Date.now(),
            password: getPasswordHash('boss1', salt),
            salt,
            enabled: true,
            admin: true,
        });
    });

    afterEach(() => {
        globalThis.DATA_ROOT = prevDataRoot;
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    test('extractLukerBearerToken recognizes only lkr_ bearer tokens and basicAuth exempts them', () => {
        expect(extractLukerBearerToken('Bearer lkr_0123456789abcdef.' + 'a'.repeat(64))).toBe('lkr_0123456789abcdef.' + 'a'.repeat(64));
        expect(extractLukerBearerToken('Bearer ' + 'a'.repeat(64))).toBeNull();
        expect(extractLukerBearerToken('Basic dXNlcjpwYXNz')).toBeNull();
        expect(isBasicAuthExemptRequest({
            method: 'POST',
            path: '/api/ai/vfs/read',
            headers: { authorization: 'Bearer lkr_0123456789abcdef.' + 'a'.repeat(64) },
        })).toBe(true);
        expect(isBasicAuthExemptRequest({
            method: 'POST',
            path: '/api/ai/vfs/read',
            headers: {},
        })).toBe(false);

        // RFC 8414 discovery and RFC 8628 handshake endpoints bypass BasicAuth; browser approval does not
        expect(isBasicAuthExemptRequest({ method: 'GET', path: '/.well-known/oauth-authorization-server', headers: {} })).toBe(true);
        expect(isBasicAuthExemptRequest({ method: 'POST', path: '/api/users/device-auth/authorize', headers: {} })).toBe(true);
        expect(isBasicAuthExemptRequest({ method: 'POST', path: '/api/users/device-auth/token', headers: {} })).toBe(true);
        expect(isBasicAuthExemptRequest({ method: 'GET', path: '/device-auth', headers: {} })).toBe(false);
        expect(isBasicAuthExemptRequest({ method: 'GET', path: '/api/users/device-auth/pending', headers: {} })).toBe(false);
        expect(isBasicAuthExemptRequest({ method: 'POST', path: '/api/users/device-auth/approve', headers: {} })).toBe(false);
        expect(isBasicAuthExemptRequest({ method: 'POST', path: '/api/users/device-auth/deny', headers: {} })).toBe(false);
    });

    test('multi-user PAT authenticates without CSRF, survives password/session rotation, and fails immediately on revoke or account disable', async () => {
        const app = buildTestApp({ enableAccounts: true });
        const created = await createApiToken('alice', { label: 'harness-cli' });
        expect(created.token.startsWith('lkr_')).toBe(true);
        expect(created.prefix).toBe(`lkr_${created.id}`);

        // PAT works on POST without CSRF token and sets exact non-admin user
        const okRes = await request(app)
            .post('/api/test/echo')
            .set('Authorization', `Bearer ${created.token}`)
            .send({ hello: 'pat' })
            .expect(200);
        expect(okRes.body).toEqual({
            handle: 'alice',
            admin: false,
            authMethod: 'bearer',
            body: { hello: 'pat' },
        });

        // Password change and endAllUserSessions do NOT invalidate PAT (independent lifecycle)
        const alice = await storage.getItem(toKey('alice'));
        const newSalt = getPasswordSalt();
        alice.salt = newSalt;
        alice.password = getPasswordHash('secret2', newSalt);
        endAllUserSessions(alice);
        await storage.setItem(toKey('alice'), alice);

        await request(app)
            .post('/api/test/echo')
            .set('Authorization', `Bearer ${created.token}`)
            .send({ afterRotate: true })
            .expect(200);

        // Disabling account rejects PAT immediately with 401
        alice.enabled = false;
        await storage.setItem(toKey('alice'), alice);
        await request(app)
            .post('/api/test/echo')
            .set('Authorization', `Bearer ${created.token}`)
            .send({ whileDisabled: true })
            .expect(401);

        // Re-enabling restores PAT; explicit revoke permanently invalidates it
        alice.enabled = true;
        await storage.setItem(toKey('alice'), alice);
        await request(app)
            .post('/api/test/echo')
            .set('Authorization', `Bearer ${created.token}`)
            .send({ reEnabled: true })
            .expect(200);

        expect(await revokeApiToken('alice', created.id)).toBe(true);
        await request(app)
            .post('/api/test/echo')
            .set('Authorization', `Bearer ${created.token}`)
            .send({ afterRevoke: true })
            .expect(401);
    });

    test('invalid lkr_ token returns 401 even in single-user mode (never downgrades to default user), and unauthenticated single-user POST still enforces CSRF', async () => {
        const app = buildTestApp({ enableAccounts: false });

        // Invalid PAT must 401, not silently become default-user
        await request(app)
            .post('/api/test/echo')
            .set('Authorization', 'Bearer lkr_deadbeefdeadbeef.' + '0'.repeat(64))
            .send({ hijack: true })
            .expect(401);

        // Without PAT and without CSRF token, POST is rejected with 403 (drive-by browser CSRF blocked)
        const noCsrf = await request(app)
            .post('/api/test/echo')
            .send({ noCsrf: true });
        expect(noCsrf.status).toBe(403);

        // Native local CLI handshake via GET /csrf-token + Cookie + x-csrf-token succeeds in single-user mode
        const agent = request.agent(app);
        const csrfRes = await agent.get('/csrf-token').expect(200);
        const okSingle = await agent
            .post('/api/test/echo')
            .set('x-csrf-token', csrfRes.body.token)
            .send({ localSingle: true })
            .expect(200);
        expect(okSingle.body).toEqual({
            handle: 'default-user',
            admin: true,
            authMethod: 'session',
            body: { localSingle: true },
        });
    });

    test('HTTP token management routes isolate tokens per user and revokeAll clears all tokens on account deletion', async () => {
        const app = buildTestApp({ enableAccounts: true });
        const bossToken = await createApiToken('boss', { label: 'bootstrap' });
        const aliceToken = await createApiToken('alice', { label: 'alice-seed' });

        // Boss creates and lists own tokens via HTTP API
        const createdRes = await request(app)
            .post('/api/users/tokens')
            .set('Authorization', `Bearer ${bossToken.token}`)
            .send({ label: 'ci-runner', expiresInDays: 7 })
            .expect(201);
        expect(createdRes.body.token.startsWith('lkr_')).toBe(true);
        expect(createdRes.body.expiresAt).toBeGreaterThan(Date.now());

        const listRes = await request(app)
            .get('/api/users/tokens')
            .set('Authorization', `Bearer ${bossToken.token}`)
            .expect(200);
        expect(listRes.body.tokens.map(t => t.label)).toEqual(expect.arrayContaining(['bootstrap', 'ci-runner']));
        expect(listRes.body.tokens.every(t => t.token === undefined && t.tokenHash === undefined)).toBe(true);

        // Alice cannot revoke Boss's token
        await request(app)
            .delete(`/api/users/tokens/${createdRes.body.id}`)
            .set('Authorization', `Bearer ${aliceToken.token}`)
            .expect(404);

        // Bulk revoke wipes all tokens for handle
        const removed = await revokeAllApiTokensForHandle('boss');
        expect(removed).toBe(2);
        expect(await listApiTokens('boss')).toEqual([]);
    });

    test('RFC 8628 Device Auth manager enforces state transitions, slow_down, client_id binding, one-shot token claim, and safe redirects', () => {
        let clock = 1_700_000_000_000;
        const mgr = createDeviceAuthManager({
            expiresInSeconds: 600,
            pollIntervalSeconds: 5,
            slowDownIncrementSeconds: 2,
            now: () => clock,
        });

        const started = mgr.startAuthorization({
            baseUrl: 'https://luker.example.com/',
            clientId: 'third-party-studio',
            clientName: 'Third-Party Studio',
            scope: 'full',
            requestIp: '127.0.0.1',
        });
        expect(started.user_code).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
        expect(started.verification_uri).toBe('https://luker.example.com/device-auth');
        expect(started.verification_uri_complete).toBe(`https://luker.example.com/device-auth?user_code=${encodeURIComponent(started.user_code)}`);
        expect(normalizeUserCode(started.user_code.replace('-', ' ').toLowerCase())).toBe(started.user_code);

        // Wrong grant_type, missing client_id, and mismatched client_id
        expect(mgr.pollToken({ grantType: 'client_credentials', deviceCode: started.device_code }).body.error)
            .toBe('unsupported_grant_type');
        expect(mgr.pollToken({ grantType: DEVICE_GRANT_TYPE, deviceCode: started.device_code, clientId: '' }).body.error)
            .toBe('invalid_request');
        expect(mgr.pollToken({ grantType: DEVICE_GRANT_TYPE, deviceCode: started.device_code, clientId: 'other-client' }).body.error)
            .toBe('invalid_grant');

        // First poll -> authorization_pending; immediate second poll -> slow_down
        expect(mgr.pollToken({ grantType: DEVICE_GRANT_TYPE, deviceCode: started.device_code, clientId: 'third-party-studio' }).body.error)
            .toBe('authorization_pending');
        clock += 1000;
        const slow = mgr.pollToken({ grantType: DEVICE_GRANT_TYPE, deviceCode: started.device_code, clientId: 'third-party-studio' });
        expect(slow.body.error).toBe('slow_down');
        expect(slow.body.interval).toBe(7);

        // Approve and claim once -> second claim returns expired_token (secret wiped)
        const appr = mgr.approveByUserCode(started.user_code, {
            token: 'lkr_1234567890abcdef.secret',
            id: '1234567890abcdef',
            handle: 'alice',
            isAdmin: false,
            expiresAt: null,
        });
        expect(appr.ok).toBe(true);

        clock += 8000;
        const claimed = mgr.pollToken({ grantType: DEVICE_GRANT_TYPE, deviceCode: started.device_code, clientId: 'third-party-studio' });
        expect(claimed.httpStatus).toBe(200);
        expect(claimed.body.access_token).toBe('lkr_1234567890abcdef.secret');
        expect(claimed.body.token_type).toBe('Bearer');

        const replay = mgr.pollToken({ grantType: DEVICE_GRANT_TYPE, deviceCode: started.device_code, clientId: 'third-party-studio' });
        expect(replay.httpStatus).toBe(400);
        expect(replay.body.error).toBe('expired_token');

        // Safe local redirect sanitizer rejects open redirects, including dot-segment protocol-relative bypasses
        expect(sanitizeLocalRedirectPath('/device-auth?user_code=BCDF-GHJK')).toBe('/device-auth?user_code=BCDF-GHJK');
        expect(sanitizeLocalRedirectPath('/a/b/../device-auth?user_code=BCDF-GHJK#ok')).toBe('/a/device-auth?user_code=BCDF-GHJK#ok');
        expect(sanitizeLocalRedirectPath('https://evil.example/phish')).toBeNull();
        expect(sanitizeLocalRedirectPath('//evil.example/phish')).toBeNull();
        expect(sanitizeLocalRedirectPath('/\\evil.example')).toBeNull();
        expect(sanitizeLocalRedirectPath('/..//evil.com')).toBeNull();
        expect(sanitizeLocalRedirectPath('/%2e%2e//evil.com')).toBeNull();
        expect(sanitizeLocalRedirectPath('/a/..//evil.com')).toBeNull();
        expect(sanitizeLocalRedirectPath('/.//evil.com')).toBeNull();
        expect(sanitizeLocalRedirectPath('/a/..\\/evil.com')).toBeNull();
        expect(sanitizeLocalRedirectPath('/..\\\\evil.com')).toBeNull();

        // Pending slot cap rejects new requests with 503 temporarily_unavailable instead of evicting existing records
        const bounded = createDeviceAuthManager({ maxPendingRecords: 1, now: () => clock });
        const kept = bounded.startAuthorization({ baseUrl: 'https://luker.example.com', clientId: 'legit' });
        let capErr = null;
        try {
            bounded.startAuthorization({ baseUrl: 'https://luker.example.com', clientId: 'flooder' });
        } catch (err) {
            capErr = err;
        }
        expect(capErr?.oauthError).toBe('temporarily_unavailable');
        expect(capErr?.httpStatus).toBe(503);
        expect(bounded.getPendingByUserCode(kept.user_code)?.client_id).toBe('legit');

        // Overflow / sub-day expires_in_days rejected cleanly
        expect(() => bounded.startAuthorization({
            baseUrl: 'https://luker.example.com',
            clientId: 'bad-exp',
            expiresInDays: 1e300,
        })).toThrow();
        expect(() => bounded.startAuthorization({
            baseUrl: 'https://luker.example.com',
            clientId: 'tiny-exp',
            expiresInDays: 0.0001,
        })).toThrow();
    });

    test('createApiToken rejects oversized labels, sub-day expiry, and ECMA-262 Date overflow with HTTP 400', async () => {
        const app = buildTestApp({ enableAccounts: true });
        const bossToken = await createApiToken('boss', { label: 'seed' });

        await expect(createApiToken('boss', { label: 'x'.repeat(MAX_API_TOKEN_LABEL_LENGTH + 1) }))
            .rejects.toThrow(/at most/);
        await expect(createApiToken('boss', { label: 'overflow', expiresInDays: 1e300 }))
            .rejects.toThrow(/maximum representable/);
        await expect(createApiToken('boss', { label: 'subday', expiresInDays: 1e-12 }))
            .rejects.toThrow(/at least 1 day/);

        await request(app)
            .post('/api/users/tokens')
            .set('Authorization', `Bearer ${bossToken.token}`)
            .send({ label: 'bad-overflow', expiresInDays: 1e300 })
            .expect(400);
        await request(app)
            .post('/api/users/tokens')
            .set('Authorization', `Bearer ${bossToken.token}`)
            .send({ label: 'a'.repeat(MAX_API_TOKEN_LABEL_LENGTH + 5) })
            .expect(400);
    });

    test('RFC 8414 discovery and RFC 8628 HTTP endpoints support form-urlencoded third-party clients and CSRF-gated browser approval/denial', async () => {
        defaultDeviceAuthManager.clear();
        const app = buildTestApp({ enableAccounts: true });

        // RFC 8414 discovery
        const metaRes = await request(app)
            .get('/.well-known/oauth-authorization-server')
            .expect(200);
        expect(metaRes.body.device_authorization_endpoint).toMatch(/\/api\/users\/device-auth\/authorize$/);
        expect(metaRes.body.token_endpoint).toMatch(/\/api\/users\/device-auth\/token$/);
        expect(metaRes.body.grant_types_supported).toContain(DEVICE_GRANT_TYPE);

        // Standard form-urlencoded Device Authorization request without CSRF/cookie
        const startRes = await request(app)
            .post('/api/users/device-auth/authorize')
            .type('form')
            .send({ client_id: 'external-card-editor', client_name: 'External Card Editor', scope: 'full' })
            .expect(200);
        expect(startRes.headers['cache-control']).toBe('no-store');
        expect(startRes.body.device_code).toHaveLength(64);

        // Poll before approval -> RFC 8628 authorization_pending
        const pendingPoll = await request(app)
            .post('/api/users/device-auth/token')
            .type('form')
            .send({
                grant_type: DEVICE_GRANT_TYPE,
                device_code: startRes.body.device_code,
                client_id: 'external-card-editor',
            })
            .expect(400);
        expect(pendingPoll.body.error).toBe('authorization_pending');

        // Unauthenticated browser cannot inspect or approve pending code
        await request(app)
            .get(`/api/users/device-auth/pending?user_code=${encodeURIComponent(startRes.body.user_code)}`)
            .expect(403);

        // Logged-in Alice inspects & approves with CSRF token
        const browser = request.agent(app);
        const csrfRes = await browser.get('/csrf-token').expect(200);
        await browser
            .post('/__test/login')
            .set('x-csrf-token', csrfRes.body.token)
            .send({ handle: 'alice' })
            .expect(200);

        const lookupRes = await browser
            .get(`/api/users/device-auth/pending?user_code=${encodeURIComponent(startRes.body.user_code)}`)
            .expect(200);
        expect(lookupRes.body.request.client_name).toBe('External Card Editor');
        expect(lookupRes.body.account.handle).toBe('alice');

        // Approval without CSRF token fails
        await browser
            .post('/api/users/device-auth/approve')
            .send({ user_code: startRes.body.user_code })
            .expect(403);

        // Approval with CSRF token mints a real PAT for Alice
        await browser
            .post('/api/users/device-auth/approve')
            .set('x-csrf-token', csrfRes.body.token)
            .send({ user_code: startRes.body.user_code, label: 'Card Editor Laptop', expires_in_days: 30 })
            .expect(200);

        // Client claims the minted PAT once
        const tokenRes = await request(app)
            .post('/api/users/device-auth/token')
            .type('form')
            .send({
                grant_type: DEVICE_GRANT_TYPE,
                device_code: startRes.body.device_code,
                client_id: 'external-card-editor',
            })
            .expect(200);
        expect(tokenRes.body.access_token.startsWith('lkr_')).toBe(true);
        expect(tokenRes.body.token_type).toBe('Bearer');
        expect(tokenRes.body.handle).toBe('alice');
        expect(tokenRes.body.is_admin).toBe(false);

        // Minted PAT authenticates real endpoints as Alice
        const apiRes = await request(app)
            .post('/api/test/echo')
            .set('Authorization', `Bearer ${tokenRes.body.access_token}`)
            .send({ viaDeviceAuth: true })
            .expect(200);
        expect(apiRes.body).toEqual({
            handle: 'alice',
            admin: false,
            authMethod: 'bearer',
            body: { viaDeviceAuth: true },
        });

        // Denied flow yields RFC 8628 access_denied
        const denyStart = await request(app)
            .post('/api/users/device-auth/authorize')
            .type('form')
            .send({ client_id: 'untrusted-app' })
            .expect(200);
        await browser
            .post('/api/users/device-auth/deny')
            .set('x-csrf-token', csrfRes.body.token)
            .send({ user_code: denyStart.body.user_code })
            .expect(200);
        const deniedPoll = await request(app)
            .post('/api/users/device-auth/token')
            .type('form')
            .send({
                grant_type: DEVICE_GRANT_TYPE,
                device_code: denyStart.body.device_code,
                client_id: 'untrusted-app',
            })
            .expect(400);
        expect(deniedPoll.body.error).toBe('access_denied');
    });

    test('singleUserLogin refuses passwordless auto-login when reverse-proxy forwarding headers are present', async () => {
        await storage.removeItem(toKey('alice'));
        await storage.removeItem(toKey('boss'));
        await storage.setItem(toKey('default-user'), {
            handle: 'default-user',
            name: 'Default User',
            created: Date.now(),
            password: '',
            salt: '',
            enabled: true,
            admin: true,
        });

        const auth = createAuthMiddleware({
            enableAccounts: true,
            autheliaAuth: false,
            authentikAuth: false,
            perUserBasicAuth: false,
            trustedProxies: [],
        });

        const proxyHeaders = [
            { 'x-forwarded-for': '203.0.113.10' },
            { 'x-real-ip': '203.0.113.10' },
            { 'cf-connecting-ip': '203.0.113.10' },
            { 'x-forwarded-host': 'luker.example.com' },
            { 'x-forwarded-proto': 'https' },
            { forwarded: 'for=203.0.113.10;proto=https' },
        ];

        for (const headers of proxyHeaders) {
            const proxiedReq = {
                headers,
                query: {},
                session: {},
            };
            await expect(auth.tryAutoLogin(proxiedReq, false)).resolves.toBe(false);
            expect(proxiedReq.session.handle).toBeUndefined();
        }

        const directReq = {
            headers: { host: '127.0.0.1:8000' },
            query: {},
            session: {},
        };
        await expect(auth.tryAutoLogin(directReq, false)).resolves.toBe(true);
        expect(directReq.session.handle).toBe('default-user');

        // POST /api/users/login must also refuse passwordless login when reverse-proxy headers are present
        const app = buildTestApp({ enableAccounts: true });
        const proxiedBrowser = request.agent(app);
        const csrfRes = await proxiedBrowser.get('/csrf-token').expect(200);
        const proxiedLoginRes = await proxiedBrowser
            .post('/api/users/login')
            .set('x-csrf-token', csrfRes.body.token)
            .set('x-forwarded-for', '203.0.113.10')
            .send({ handle: 'default-user', password: '' })
            .expect(403);
        expect(proxiedLoginRes.body.code).toBe('proxy_password_required');

        const directLoginRes = await proxiedBrowser
            .post('/api/users/login')
            .set('x-csrf-token', csrfRes.body.token)
            .send({ handle: 'default-user', password: '' })
            .expect(200);
        expect(directLoginRes.body.handle).toBe('default-user');
    });
});
