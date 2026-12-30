// SPDX-License-Identifier: AGPL-3.0-or-later
// Run with node --jitless tests/luker-chatgpt-runtime.mjs. All OpenAI traffic is mocked.
// Real HTTP is used only for the ephemeral 127.0.0.1 callback.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { registerHooks } from 'node:module';
import { strict as assert } from 'node:assert';
import { createDecipheriv, createHash } from 'node:crypto';
import { SignJWT, generateKeyPair, exportJWK } from 'jose';
import fetch, { Response } from 'node-fetch';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'Luker-OAuth-synthetic-'));
process.env.LUKER_DATA_ROOT = path.join(root, 'luker-data');
process.env.LUKER_HOST_PID = String(process.pid);
os.homedir = () => { throw new Error('A native launch cannot depend on HOME'); };
process.on('exit', () => {
    const vault = path.join(root, '.luker-chatgpt');
    if (fs.existsSync(vault)) {
        for (const name of fs.readdirSync(vault)) {
            if (name === 'installation.json' || /^[\w-]+\.auth$/.test(name)) fs.unlinkSync(path.join(vault, name));
        }
        fs.rmdirSync(vault);
    }
    fs.rmdirSync(root);
});

const { publicKey, privateKey } = await generateKeyPair('RS256');
const key = { ...await exportJWK(publicKey), alg: 'RS256', kid: 'mock-test-key' };
const appUrl = new URL('../src/luker-chatgpt/runtime.js', import.meta.url).href;
const regURL = 'https://auth.openai.com';
const api = 'https://api.openai.com/v1';
const response = (payload, status = 200) => new Response(payload ? JSON.stringify(payload) : null, { status });
let active;
let grant = true;
let mode = 'ok';
let getCalls = 0;
let refreshCalls = 0;
let revokeCalls = 0;
let expire = 3600;
let renewEarliest = 0;
let subject = 'fake-account-1';
let validToken = '';
let validRefresh = '';
let suspended;
const fetchURL = import.meta.resolve('node-fetch');

registerHooks({ resolve(specifier, ctx, next) {
    if (specifier === 'node-fetch') {
        const mock = `export { Response } from '${fetchURL}'; export default (...args) => globalThis.mockChatGPTServer(...args);`;
        return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(mock) };
    }
    return next(specifier, ctx);
} });
globalThis.mockChatGPTServer = async (url, opts) => {
    assert.equal(opts.redirect, 'error');
    if (suspended && (url === api + '/models' || url === api + '/responses')) {
        if (++suspended.calls === 2) suspended.ready.resolve();
        await suspended.resume.promise;
        return response('unauthorized', 401);
    }
    if (url === regURL + '/.well-known/jwks.json') return response({ keys: [key] });
    if (url === regURL + '/.well-known/openid-configuration') return response({ issuer: regURL, revocation_endpoint: regURL + '/api/accounts/oauth/revoke' });
    if (url === regURL + '/api/accounts/oauth/revoke') {
        ++revokeCalls;
        assert.equal(opts.body.get('token_type_hint'), 'refresh_token');
        assert.equal(opts.body.get('client_id'), active.client);
        assert.equal(opts.body.get('token'), validRefresh);
        return response(null, mode === 'revokeFail' ? 500 : 200);
    }
    if (url === api + '/models') {
        ++getCalls;
        assert.equal(opts.headers.Authorization, 'Bearer ' + validToken);
        if (mode === 'once401') { mode = 'ok'; return response(null, 401); }
        return response({ models: [{ slug: 'not-visible', visibility: 'hidden' }, { slug: 'gpt-demo', visibility: 'list', display_name: 'GPT Demo' }] });
    }
    if (url !== regURL + '/api/accounts/oauth/token') throw new Error('wrong endpoint');
    const form = opts.body;
    assert.equal(form.get('client_id'), active.client);
    assert.equal(form.get('resource'), api);
    const token = {
        access_token: 'mock-access-' + Math.random(),
        refresh_token: 'mock-refresh-' + Math.random(),
        scope: grant ? active.scope : 'openid profile email offline_access',
        expires_in: expire, earliest_refresh_at: renewEarliest, token_type: 'Bearer',
    };
    if (form.get('grant_type') === 'refresh_token') {
        ++refreshCalls;
        token.id_token = 'unused-replacement-id-token';
        assert.equal(form.get('refresh_token'), validRefresh);
        assert(!form.has('scope'));
        if (mode === 'invalid') return response({ error: 'invalid_grant' }, 400);
        if (mode === 'network') throw new Error('mock secret do not expose');
        if (mode === 'server') return response({ error: 'token ' + validRefresh }, 503);
        await new Promise(resolve => setTimeout(resolve, 80));
    } else {
        assert.equal(form.get('grant_type'), 'authorization_code');
        assert.equal(form.get('code'), 'signup-code');
        assert.equal(form.get('redirect_uri'), active.callback);
        assert.equal(createHash('sha256').update(form.get('code_verifier')).digest('base64url'), active.challenge);
        token.id_token = await new SignJWT({
            nonce: mode === 'wrongNonce' ? 'wrong' : active.nonce,
            email_verified: true, email: 'test@fake.invalid',
        }).setProtectedHeader({ alg: 'RS256', kid: key.kid }).setSubject(subject)
            .setIssuer(regURL).setAudience(active.client).setIssuedAt().setExpirationTime('60m').sign(privateKey);
        // Exercise the embedded Node fallback to node:crypto.webcrypto.
        if (Object.getOwnPropertyDescriptor(globalThis, 'crypto')?.configurable) delete globalThis.crypto;
    }
    validToken = token.access_token;
    validRefresh = token.refresh_token;
    return response(token);
};
const s = await import(appUrl);
const { requestPlanResponse } = await import('../src/luker-chatgpt/responses.js');

// Check the persisted schema in this test's synthetic, temporary vault.
function assertNoStoredIdentityToken() {
    const vault = path.join(root, '.luker-chatgpt');
    const { key } = JSON.parse(fs.readFileSync(path.join(vault, 'installation.json'), 'utf8'));
    const name = fs.readdirSync(vault).find(file => file.endsWith('.auth'));
    const bytes = fs.readFileSync(path.join(vault, name));
    const decipher = createDecipheriv('aes-256-gcm', Buffer.from(key, 'base64url'), bytes.subarray(0, 12));
    decipher.setAuthTag(bytes.subarray(12, 28));
    decipher.setAAD(Buffer.from(path.basename(name, '.auth')));
    const { session } = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8'));
    assert(!Object.hasOwn(session, 'idToken') && !Object.hasOwn(session, 'id_token'));
}
const mockUser = (handle = 'default-user', created = 333) => ({ profile: { handle, created }, directories: { root: path.join(process.env.LUKER_DATA_ROOT, handle) } });
const u = mockUser();
const v = mockUser('other');
const status = () => s.getChatGPTStatus(u);
const login = async (opts = {}, clientId = 'oaiapp_exampleclient') => {
    const { url } = await s.startChatGPTLogin(u, opts);
    const remote = new URL(url);
    assert.equal(remote.origin + remote.pathname, regURL + '/api/accounts/authorize');
    const p = remote.searchParams;
    const isNew = p.get('client_id') === 'dynamic_agent_client';
    assert(!p.has('id_token_hint') && !p.has('login_hint') && !url.includes('mock-access'));
    assert(p.get('ext_agent_host_id').startsWith('urn:uuid:'));
    assert(p.get('scope').includes('chatgpt.tokens.use.direct'));
    assert.equal(p.get('agent_name_hint'), isNew ? 'Luker' : null);
    assert.match(p.get('redirect_uri'), /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
    assert.equal(p.get('resource'), api);
    active = {
        isNew, host: p.get('ext_agent_host_id'), client: isNew ? clientId : p.get('client_id'),
        nonce: p.get('nonce'), state: p.get('state'), scope: p.get('scope'),
        callback: p.get('redirect_uri'), challenge: p.get('code_challenge'), prompt: p.get('prompt'),
    };
    return active;
};
const complete = async (fields = {}) => {
    const q = new URLSearchParams({ code: 'signup-code', state: active.state, ...(active.isNew ? { client_id: active.client } : {}), ...fields });
    const res = await fetch(active.callback + '?' + q);
    const html = await res.text();
    assert(!html.includes('mock-access') && !html.includes('test@fake') && !html.includes('signup-code'));
    assert.equal(res.status, 200);
    return status();
};

assert.equal((await status()).connected, false);
await assert.rejects(s.getChatGPTStatus({}), error => error.status === 401);
await assert.rejects(s.getChatGPTAccessToken(u), error => error.status === 401);
const info = await login();
assert(info.isNew);
assert((await status()).pending);
assert(!(await s.getChatGPTStatus(v)).pending);
assert.equal((await fetch(active.callback + '?state=wrong')).status, 400);
assert.equal((await fetch(active.callback + '?state=' + active.state + '&state=' + active.state)).status, 400);
assert.equal((await fetch(active.callback.replace('/auth/callback', '/callback'))).status, 404);
assert((await status()).pending);
let st = await complete();
assert(st.connected && st.sharing && !st.pending && !st.error && st.maskedEmail === 't***@fake.invalid');
assert(!JSON.stringify(st).includes('test@fake') && !JSON.stringify(st).includes('mock-access'));
assertNoStoredIdentityToken();
assert.equal((await s.getChatGPTAccessToken(u)).access, validToken);
assert.equal((await s.getChatGPTAccessToken(mockUser('default-user', 999))).access, validToken);
assert(!(await s.getChatGPTStatus(v)).connected);
const resumed = await import(appUrl + '?restart');
assert.equal((await resumed.getChatGPTAccessToken(u)).access, validToken);
for (const file of fs.readdirSync(path.join(root, '.luker-chatgpt'))) {
    const content = fs.readFileSync(path.join(root, '.luker-chatgpt', file)).toString();
    assert(!content.includes('mock-access') && !content.includes('mock-refresh') && !content.includes('test@fake'));
}
assert.deepEqual(await s.listChatGPTModels(u), [{ id: 'gpt-demo', name: 'GPT Demo', object: 'model' }]);
console.log('PASS: loopback state, PKCE, RS256, user isolation, encrypted storage, restart, list filtering');

mode = 'once401';
await s.listChatGPTModels(u);
assert.equal(getCalls, 3);
assert.equal(refreshCalls, 1);
const old = await s.getChatGPTAccessToken(u);
const values = await Promise.all([s, resumed, s, resumed, s].map(mod => mod.getChatGPTAccessToken(u, old)));
assert.equal(refreshCalls, 2);
assert(values.every(v => v.access === validToken && v.accountId === old.accountId) && validToken !== old.access);
assertNoStoredIdentityToken();
mode = 'network';
await assert.rejects(s.getChatGPTAccessToken(u, values[0]), error => error.status === 502 && !error.message.includes('mock secret'));
mode = 'server';
await assert.rejects(s.getChatGPTAccessToken(u, values[0]), error => error.status === 503 && !error.message.includes('mock-refresh'));
assert((await status()).sharing);
mode = 'invalid';
await assert.rejects(s.getChatGPTAccessToken(u, values[0]), error => error.status === 401);
assert(!(await status()).connected);
console.log('PASS: serialized rotating refresh across module instances, recoverable and terminal errors');

mode = 'wrongNonce';
const again = await login();
assert(again.client === info.client && !again.isNew && again.host === info.host);
st = await complete();
assert(!st.connected && st.error);
mode = 'ok';
subject = 'fake-account-2';
await login();
st = await complete();
assert(!st.connected && st.error);
subject = 'fake-account-1';
grant = false;
await login();
st = await complete();
assert(st.connected && !st.sharing && st.error);
await assert.rejects(s.getChatGPTAccessToken(u), error => error.status === 403);
grant = true;
expire = 40;
renewEarliest = Math.floor(Date.now() / 1000) + 30;
await login();
assert(active.prompt === 'consent');
st = await complete();
assert(st.connected && st.sharing);
const nRefresh = refreshCalls;
assert.equal((await s.getChatGPTAccessToken(u)).access, validToken);
assert.equal(refreshCalls, nRefresh);

// Both requests leave under A. Delay their 401s until B has signed in.
suspended = { calls: 0, ready: Promise.withResolvers(), resume: Promise.withResolvers() };
const pendingModels = s.listChatGPTModels(u);
const pendingReply = requestPlanResponse({ user: u, body: { stream: true } }, { input: [] });
await suspended.ready.promise;
assert(!(await s.disconnectChatGPT(u)).connected && revokeCalls === 1);
console.log('PASS: registration reuse, subject, nonce, scope and explicit reconsent, earliest refresh, remote revocation');

const firstId = st.selected;
subject = 'fake-account-2';
expire = 40;
renewEarliest = 0;
await login({ newAccount: true }, 'oaiapp_example2');
st = await complete();
assert(st.accounts.length === 2 && st.selected !== firstId);
suspended.resume.resolve();
await assert.rejects(pendingModels, error => error.status === 409);
assert.equal((await pendingReply).status, 409);
assert.equal(suspended.calls, 2);
assert.equal(refreshCalls, nRefresh);
suspended = null;
console.log('PASS: neither model listing nor generation retries under a different account');
expire = 3600;
await s.getChatGPTAccessToken(u);
assert.equal(refreshCalls, nRefresh + 1);
mode = 'revokeFail';
st = await s.disconnectChatGPT(u);
assert(!st.connected && st.error && revokeCalls === 3);
mode = 'ok';
subject = 'fake-account-1';
await login({ accountId: firstId });
assert(active.client === info.client);
st = await complete({ error: 'access_denied' });
assert(!st.connected && st.error);
await login();
assert((await status()).pending);
await s.disconnectChatGPT(u);
assert(!(await status()).pending);
console.log('PASS: account switching, auto-refresh, unconfirmed revocation, decline and pending login cancel');
