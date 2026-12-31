// SPDX-License-Identifier: AGPL-3.0-or-later
import { createDecipheriv, createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import fetch, { Response } from '../../src/net/fetch.js';

import {
    CHATGPT_API_BASE,
    CHATGPT_DIRECT_SCOPE,
    CHATGPT_ISSUER,
    createChatGPTRuntime,
} from '../../src/luker-chatgpt/runtime.js';

function createDeferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

describe('ChatGPT SIWC runtime', () => {
    let tempRoot;
    let vaultDir;
    let dataRoot;
    let publicJwk;
    let privateKey;
    let runtime;
    let activeRuntimes;
    let nowMs;

    let providerState;

    function makeUser(handle = 'default-user', created = 333) {
        return {
            profile: { handle, created },
            directories: { root: path.join(dataRoot, handle) },
        };
    }

    function createMockFetch() {
        return async (url, opts = {}) => {
            expect(opts.redirect).toBe('error');

            if (providerState.suspended && url === `${CHATGPT_API_BASE}/models`) {
                providerState.suspended.calls += 1;
                if (providerState.suspended.calls === providerState.suspended.targetCalls) {
                    providerState.suspended.ready.resolve();
                }
                await providerState.suspended.resume.promise;
                return new Response(null, { status: 401 });
            }

            if (url === `${CHATGPT_ISSUER}/.well-known/jwks.json`) {
                return new Response(JSON.stringify({ keys: [publicJwk] }), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                });
            }

            if (url === `${CHATGPT_ISSUER}/.well-known/openid-configuration`) {
                return new Response(JSON.stringify({
                    issuer: CHATGPT_ISSUER,
                    revocation_endpoint: `${CHATGPT_ISSUER}/api/accounts/oauth/revoke`,
                }), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                });
            }

            if (url === `${CHATGPT_ISSUER}/api/accounts/oauth/revoke`) {
                providerState.revokeCalls += 1;
                const form = opts.body;
                expect(form.get('token_type_hint')).toBe('refresh_token');
                expect(form.get('client_id')).toBe(providerState.expectedRevokeClient);
                expect(form.get('token')).toBe(providerState.expectedRevokeToken);
                return new Response(null, { status: providerState.mode === 'revokeFail' ? 500 : 200 });
            }

            if (url === `${CHATGPT_API_BASE}/models`) {
                providerState.modelCalls += 1;
                expect(opts.headers.Authorization).toBe(`Bearer ${providerState.validToken}`);
                if (providerState.mode === 'once401') {
                    providerState.mode = 'ok';
                    return new Response(null, { status: 401 });
                }
                return new Response(JSON.stringify({
                    models: [
                        { slug: 'internal-hidden', visibility: 'hidden', display_name: 'Hidden' },
                        { slug: 'gpt-first', visibility: 'list', display_name: 'GPT First' },
                        { slug: 'gpt-second', visibility: 'list', display_name: 'GPT Second' },
                    ],
                }), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                });
            }

            if (url !== `${CHATGPT_ISSUER}/api/accounts/oauth/token`) {
                throw new Error(`Unexpected provider URL: ${url}`);
            }

            const form = opts.body;
            expect(form.get('resource')).toBe(CHATGPT_API_BASE);
            const grantType = form.get('grant_type');
            const seq = ++providerState.tokenSeq;
            const issued = {
                access_token: `mock-access-${seq}`,
                refresh_token: `mock-refresh-${seq}`,
                scope: providerState.grantPlan
                    ? providerState.active.scope
                    : 'openid profile email offline_access',
                expires_in: providerState.expiresIn,
                earliest_refresh_at: providerState.earliestRefreshAt,
                token_type: 'Bearer',
            };

            if (grantType === 'refresh_token') {
                providerState.refreshCalls += 1;
                expect(form.has('scope')).toBe(false);
                expect(form.get('refresh_token')).toBe(providerState.validRefresh);
                expect(form.get('client_id')).toBe(providerState.expectedRefreshClient);
                issued.id_token = 'unused-refresh-id-token';

                if (providerState.mode === 'invalidGrant') {
                    return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
                }
                if (providerState.mode === 'networkError') {
                    throw new Error('sensitive network detail should not leak');
                }
                if (providerState.mode === 'serverError') {
                    return new Response(JSON.stringify({ error: `leaked ${providerState.validRefresh}` }), { status: 503 });
                }
                if (providerState.refreshGate) {
                    const gate = providerState.refreshGate;
                    providerState.refreshGate = null;
                    gate.started.resolve();
                    await gate.release.promise;
                }
            } else {
                expect(grantType).toBe('authorization_code');
                expect(form.get('client_id')).toBe(providerState.active.client);
                expect(form.get('code')).toBe('auth-code-1');
                expect(form.get('redirect_uri')).toBe(providerState.active.callback);
                expect(createHash('sha256').update(form.get('code_verifier')).digest('base64url'))
                    .toBe(providerState.active.challenge);
                issued.id_token = await new SignJWT({
                    nonce: providerState.mode === 'wrongNonce' ? 'mismatched-nonce' : providerState.active.nonce,
                    email_verified: true,
                    email: providerState.email,
                })
                    .setProtectedHeader({ alg: 'RS256', kid: publicJwk.kid })
                    .setSubject(providerState.subject)
                    .setIssuer(CHATGPT_ISSUER)
                    .setAudience(providerState.active.client)
                    .setIssuedAt(Math.floor(nowMs / 1000))
                    .setExpirationTime(Math.floor(nowMs / 1000) + 3600)
                    .sign(privateKey);
            }

            providerState.validToken = issued.access_token;
            providerState.validRefresh = issued.refresh_token;
            return new Response(JSON.stringify(issued), {
                status: 200,
                headers: { 'content-type': 'application/json' },
            });
        };
    }

    function spawnRuntime() {
        const instance = createChatGPTRuntime({
            fetchImpl: createMockFetch(),
            vaultDir,
            now: () => nowMs,
            sleepImpl: async () => {},
            revokeRetryDelayMs: 0,
            requestTimeoutMs: 0,
            revokeTimeoutMs: 0,
        });
        activeRuntimes.push(instance);
        return instance;
    }

    async function beginLogin(user, opts = {}, issuedClientId = 'oaiapp_client_1') {
        const { url } = await runtime.startChatGPTLogin(user, opts);
        const parsed = new URL(url);
        expect(`${parsed.origin}${parsed.pathname}`).toBe(`${CHATGPT_ISSUER}/api/accounts/authorize`);
        const p = parsed.searchParams;
        const isNew = p.get('client_id') === 'dynamic_agent_client';
        expect(p.has('id_token_hint')).toBe(false);
        expect(p.has('login_hint')).toBe(false);
        expect(p.get('ext_agent_host_id')).toMatch(/^urn:uuid:[0-9a-f-]{36}$/i);
        expect(p.get('scope')).toContain(CHATGPT_DIRECT_SCOPE);
        expect(p.get('agent_name_hint')).toBe(isNew ? 'Luker' : null);
        expect(p.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
        expect(p.get('resource')).toBe(CHATGPT_API_BASE);
        providerState.active = {
            isNew,
            hostId: p.get('ext_agent_host_id'),
            client: isNew ? issuedClientId : p.get('client_id'),
            nonce: p.get('nonce'),
            state: p.get('state'),
            scope: p.get('scope'),
            callback: p.get('redirect_uri'),
            challenge: p.get('code_challenge'),
            prompt: p.get('prompt'),
        };
        return providerState.active;
    }

    async function finishCallback(user, overrides = {}) {
        const q = new URLSearchParams({
            code: 'auth-code-1',
            state: providerState.active.state,
            ...(providerState.active.isNew ? { client_id: providerState.active.client } : {}),
            ...overrides,
        });
        const res = await fetch(`${providerState.active.callback}?${q}`);
        const html = await res.text();
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(res.headers.get('referrer-policy')).toBe('no-referrer');
        expect(html).not.toContain('mock-access');
        expect(html).not.toContain('auth-code-1');
        expect(html).not.toContain(providerState.email);
        return runtime.getChatGPTStatus(user);
    }

    beforeEach(async () => {
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-chatgpt-runtime-'));
        dataRoot = path.join(tempRoot, 'luker-data');
        vaultDir = path.join(tempRoot, '_luker-chatgpt');
        nowMs = 1_790_000_000_000;
        activeRuntimes = [];

        const pair = await generateKeyPair('RS256');
        privateKey = pair.privateKey;
        publicJwk = { ...(await exportJWK(pair.publicKey)), alg: 'RS256', kid: 'test-key-1' };

        providerState = {
            active: null,
            mode: 'ok',
            grantPlan: true,
            subject: 'sub-account-1',
            email: 'alice@example.invalid',
            expiresIn: 3600,
            earliestRefreshAt: 0,
            validToken: '',
            validRefresh: '',
            expectedRefreshClient: 'oaiapp_client_1',
            expectedRevokeClient: 'oaiapp_client_1',
            expectedRevokeToken: '',
            tokenSeq: 0,
            modelCalls: 0,
            refreshCalls: 0,
            revokeCalls: 0,
            refreshGate: null,
            suspended: null,
        };
        runtime = spawnRuntime();
    });

    afterEach(() => {
        for (const inst of activeRuntimes) {
            inst.dispose();
        }
        fs.rmSync(tempRoot, { recursive: true, force: true });
    });

    test('completes PKCE loopback sign-in, encrypts vault without storing id_token, isolates users, and lists ordered models', async () => {
        const alice = makeUser('default-user', 333);
        const bob = makeUser('bob', 444);

        expect((await runtime.getChatGPTStatus(alice)).connected).toBe(false);
        await expect(runtime.getChatGPTStatus({})).rejects.toMatchObject({ status: 401 });
        await expect(runtime.getChatGPTAccessToken(alice)).rejects.toMatchObject({ status: 401 });

        const info = await beginLogin(alice);
        expect(info.isNew).toBe(true);
        expect((await runtime.getChatGPTStatus(alice)).pending).toBe(true);
        expect((await runtime.getChatGPTStatus(bob)).pending).toBe(false);

        // Reject invalid callback paths, wrong state, and duplicate state params without closing the attempt.
        expect((await fetch(`${info.callback}?state=wrong`)).status).toBe(400);
        expect((await fetch(`${info.callback}?state=${info.state}&state=${info.state}`)).status).toBe(400);
        expect((await fetch(info.callback.replace('/auth/callback', '/other'))).status).toBe(404);
        expect((await runtime.getChatGPTStatus(alice)).pending).toBe(true);

        const status = await finishCallback(alice);
        expect(status).toMatchObject({
            connected: true,
            sharing: true,
            pending: false,
            maskedEmail: 'a***@example.invalid',
            error: '',
        });
        expect(JSON.stringify(status)).not.toContain('alice@example.invalid');
        expect(JSON.stringify(status)).not.toContain('mock-access');

        // Verify disk files are encrypted and omit id_token.
        const files = fs.readdirSync(vaultDir);
        const authFile = files.find(f => f.endsWith('.auth'));
        expect(authFile).toBeDefined();
        for (const f of files) {
            const rawText = fs.readFileSync(path.join(vaultDir, f)).toString('utf8');
            expect(rawText).not.toContain('mock-access');
            expect(rawText).not.toContain('mock-refresh');
            expect(rawText).not.toContain('alice@example.invalid');
        }
        const install = JSON.parse(fs.readFileSync(path.join(vaultDir, 'installation.json'), 'utf8'));
        const encrypted = fs.readFileSync(path.join(vaultDir, authFile));
        const decipher = createDecipheriv('aes-256-gcm', Buffer.from(install.key, 'base64url'), encrypted.subarray(0, 12));
        decipher.setAuthTag(encrypted.subarray(12, 28));
        decipher.setAAD(Buffer.from(path.basename(authFile, '.auth')));
        const plain = JSON.parse(Buffer.concat([decipher.update(encrypted.subarray(28)), decipher.final()]).toString('utf8'));
        expect(plain.registrations[0].session).not.toHaveProperty('idToken');
        expect(plain.registrations[0].session).not.toHaveProperty('id_token');

        // default-user survives boot timestamp changes; other users remain isolated.
        expect((await runtime.getChatGPTAccessToken(makeUser('default-user', 999))).access).toBe(providerState.validToken);
        expect((await runtime.getChatGPTStatus(bob)).connected).toBe(false);

        // A freshly created runtime instance reads the same encrypted vault seamlessly.
        const restarted = spawnRuntime();
        expect((await restarted.getChatGPTAccessToken(alice)).access).toBe(providerState.validToken);

        // Model catalog filters visibility==='list' and preserves server ordering.
        expect(await runtime.listChatGPTModels(alice)).toEqual([
            { id: 'gpt-first', name: 'GPT First', object: 'model' },
            { id: 'gpt-second', name: 'GPT Second', object: 'model' },
        ]);
    });

    test('serializes concurrent rotating refreshes across instances and handles transient vs terminal errors', async () => {
        const user = makeUser();
        await beginLogin(user);
        await finishCallback(user);

        // 401 on /models triggers one refresh and retries cleanly.
        providerState.mode = 'once401';
        await runtime.listChatGPTModels(user);
        expect(providerState.modelCalls).toBe(2);
        expect(providerState.refreshCalls).toBe(1);

        // Five concurrent 401-triggered refreshes across two runtime instances coalesce into one rotation.
        const secondInstance = spawnRuntime();
        const staleGrant = await runtime.getChatGPTAccessToken(user);
        const gate = { started: createDeferred(), release: createDeferred() };
        providerState.refreshGate = gate;
        const pendingRefreshes = Promise.all([
            runtime.getChatGPTAccessToken(user, staleGrant),
            secondInstance.getChatGPTAccessToken(user, staleGrant),
            runtime.getChatGPTAccessToken(user, staleGrant),
            secondInstance.getChatGPTAccessToken(user, staleGrant),
            runtime.getChatGPTAccessToken(user, staleGrant),
        ]);
        await gate.started.promise;
        gate.release.resolve();
        const results = await pendingRefreshes;
        expect(providerState.refreshCalls).toBe(2);
        expect(results.every(r => r.access === providerState.validToken && r.accountId === staleGrant.accountId)).toBe(true);
        expect(providerState.validToken).not.toBe(staleGrant.access);

        // Transient network / 5xx errors never leak internals or wipe local credentials.
        const latestGrant = results[0];
        providerState.mode = 'networkError';
        await expect(runtime.getChatGPTAccessToken(user, latestGrant)).rejects.toMatchObject({ status: 502 });
        providerState.mode = 'serverError';
        await expect(runtime.getChatGPTAccessToken(user, latestGrant)).rejects.toThrow(/HTTP 503/);
        expect((await runtime.getChatGPTStatus(user)).sharing).toBe(true);

        // Terminal invalid_grant clears the local session.
        providerState.mode = 'invalidGrant';
        await expect(runtime.getChatGPTAccessToken(user, latestGrant)).rejects.toMatchObject({ status: 401 });
        expect((await runtime.getChatGPTStatus(user)).connected).toBe(false);
    });

    test('supports multi-account switching without signing out other accounts and blocks cross-account 401 retries', async () => {
        const user = makeUser();
        const firstInfo = await beginLogin(user, {}, 'oaiapp_acct_a');
        const stA = await finishCallback(user);
        const tokenA = providerState.validToken;
        const refreshA = providerState.validRefresh;

        // Add a second account while keeping A's session intact.
        providerState.subject = 'sub-account-2';
        providerState.email = 'bob@example.invalid';
        await beginLogin(user, { newAccount: true }, 'oaiapp_acct_b');
        const stB = await finishCallback(user);
        const tokenB = providerState.validToken;
        const refreshB = providerState.validRefresh;

        expect(stB.accounts).toHaveLength(2);
        expect(stB.selected).not.toBe(stA.selected);
        expect(stB.accounts.every(a => a.connected && a.sharing)).toBe(true);
        expect((await runtime.getChatGPTAccessToken(user)).access).toBe(tokenB);

        // Switch back to account A without signing out B.
        const switchedToA = await runtime.switchChatGPTAccount(user, stA.selected);
        expect(switchedToA.selected).toBe(stA.selected);
        expect(switchedToA.connected).toBe(true);
        expect((await runtime.getChatGPTAccessToken(user)).access).toBe(tokenA);

        // Start a models request under A, then switch to B before the 401 returns -> must reject with 409 and never refresh B.
        providerState.validToken = tokenA;
        providerState.suspended = { calls: 0, targetCalls: 1, ready: createDeferred(), resume: createDeferred() };
        const inFlightModels = runtime.listChatGPTModels(user);
        await providerState.suspended.ready.promise;
        await runtime.switchChatGPTAccount(user, stB.selected);
        providerState.suspended.resume.resolve();
        await expect(inFlightModels).rejects.toMatchObject({ status: 409 });
        expect(providerState.refreshCalls).toBe(0);
        providerState.suspended = null;

        // Disconnect only clears B's session while preserving A's registration and session.
        providerState.expectedRevokeClient = 'oaiapp_acct_b';
        providerState.expectedRevokeToken = refreshB;
        const afterLogoutB = await runtime.disconnectChatGPT(user);
        expect(afterLogoutB.connected).toBe(false);
        expect(providerState.revokeCalls).toBe(1);

        const backToA = await runtime.switchChatGPTAccount(user, stA.selected);
        expect(backToA.connected).toBe(true);
        expect((await runtime.getChatGPTAccessToken(user)).access).toBe(tokenA);

        // Unconfirmed remote revocation still clears local session and records an actionable notice.
        providerState.mode = 'revokeFail';
        providerState.expectedRevokeClient = firstInfo.client;
        providerState.expectedRevokeToken = refreshA;
        const unconfirmed = await runtime.disconnectChatGPT(user);
        expect(unconfirmed.connected).toBe(false);
        expect(unconfirmed.error).toContain('Remote revocation was not confirmed');
        expect(providerState.revokeCalls).toBe(3); // 1 from B + 2 attempts from A
    });

    test('enforces nonce, subject binding, direct scope consent, earliest_refresh_at, and corrupted vault reset on disconnect', async () => {
        const user = makeUser();
        const initial = await beginLogin(user, {}, 'oaiapp_fixed');
        await finishCallback(user);
        providerState.expectedRevokeClient = initial.client;
        providerState.expectedRevokeToken = providerState.validRefresh;
        await runtime.disconnectChatGPT(user);

        // Reauthorization reuses issued client_id and stable hostId; rejects bad nonce or mismatched subject.
        providerState.mode = 'wrongNonce';
        const reauth = await beginLogin(user);
        expect(reauth.isNew).toBe(false);
        expect(reauth.client).toBe(initial.client);
        expect(reauth.hostId).toBe(initial.hostId);
        expect((await finishCallback(user)).connected).toBe(false);

        providerState.mode = 'ok';
        providerState.subject = 'sub-intruder';
        await beginLogin(user);
        expect((await finishCallback(user)).connected).toBe(false);

        // Missing chatgpt.tokens.use.direct marks sharing=false, blocks access tokens with 403, and adds prompt=consent on re-login.
        providerState.subject = 'sub-account-1';
        providerState.grantPlan = false;
        await beginLogin(user);
        const noPlan = await finishCallback(user);
        expect(noPlan.connected).toBe(true);
        expect(noPlan.sharing).toBe(false);
        await expect(runtime.getChatGPTAccessToken(user)).rejects.toMatchObject({ status: 403 });

        providerState.grantPlan = true;
        providerState.expiresIn = 40;
        providerState.earliestRefreshAt = Math.floor(nowMs / 1000) + 30;
        const reconsent = await beginLogin(user);
        expect(reconsent.prompt).toBe('consent');
        const withPlan = await finishCallback(user);
        expect(withPlan.sharing).toBe(true);

        // Respects earliest_refresh_at: does not refresh early while token is still valid.
        const refreshBefore = providerState.refreshCalls;
        expect((await runtime.getChatGPTAccessToken(user)).access).toBe(providerState.validToken);
        expect(providerState.refreshCalls).toBe(refreshBefore);

        // Corrupting the encrypted .auth file makes getChatGPTStatus fail, but disconnectChatGPT resets it cleanly.
        const authFile = fs.readdirSync(vaultDir).find(f => f.endsWith('.auth'));
        fs.writeFileSync(path.join(vaultDir, authFile), Buffer.from('corrupted-bytes'));
        await expect(runtime.getChatGPTStatus(user)).rejects.toMatchObject({ status: 500 });
        const recovered = await runtime.disconnectChatGPT(user);
        expect(recovered.connected).toBe(false);
        expect(recovered.accounts).toEqual([]);
    });

    test('completes sign-in via manually pasted redirect URL for self-hosted deployments', async () => {
        const user = makeUser('selfhost', 555);
        await expect(runtime.completeChatGPTLogin(user, 'http://127.0.0.1:9999/auth/callback?code=x&state=y'))
            .rejects.toMatchObject({ status: 400 });

        const info = await beginLogin(user, {}, 'oaiapp_selfhost');
        // Reject malformed link and wrong state without canceling the pending login attempt.
        await expect(runtime.completeChatGPTLogin(user, 'https://example.invalid/not-callback'))
            .rejects.toMatchObject({ status: 400 });
        await expect(runtime.completeChatGPTLogin(user, `${info.callback}?code=auth-code-1&state=wrong&client_id=${info.client}`))
            .rejects.toMatchObject({ status: 400 });
        expect((await runtime.getChatGPTStatus(user)).pending).toBe(true);

        const pastedUrl = `${info.callback}?code=auth-code-1&state=${info.state}&client_id=${info.client}`;
        const completed = await runtime.completeChatGPTLogin(user, pastedUrl);
        expect(completed).toMatchObject({
            connected: true,
            sharing: true,
            pending: false,
            maskedEmail: 'a***@example.invalid',
            error: '',
        });
        expect((await runtime.getChatGPTAccessToken(user)).access).toBe(providerState.validToken);

        // Re-submitting after completion fails cleanly.
        await expect(runtime.completeChatGPTLogin(user, pastedUrl)).rejects.toMatchObject({ status: 400 });
    });
});
