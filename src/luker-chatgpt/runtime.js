// SPDX-License-Identifier: AGPL-3.0-or-later
// Local Sign in with ChatGPT. See https://developers.openai.com/siwc/token-sharing-open-source
// This module is server-only. Never send a stored record or an access token to the WebView.
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, webcrypto } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { createLocalJWKSet, jwtVerify } from 'jose';
import fetch from 'node-fetch';

const ISSUER = 'https://auth.openai.com';
const API = 'https://api.openai.com/v1';
const TOKEN = ISSUER + '/api/accounts/oauth/token';
const AUTH = ISSUER + '/api/accounts/authorize';
const DIRECT = 'chatgpt.tokens.use.direct';
const SCOPE = 'openid profile email offline_access resource.invoke ' + DIRECT;
const DYNAMIC = 'dynamic_agent_client';
const EXPIRED_GRANT = new Set(['invalid_grant', 'invalid_refresh_token', 'token_expired',
    'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused']);
const DURATION = 15 * 60 * 1000;
const pending = new Map();
const notices = new Map();

const hash = value => createHash('sha256').update(value).digest('base64url');
const random = () => randomBytes(32).toString('base64url');
const nonempty = value => typeof value === 'string' && value.length > 0;

export class LoginError extends Error {
    constructor(message, status = 400) {
        super(message);
        this.status = status;
    }
}

function safeError(error) {
    return error instanceof LoginError ? error : new LoginError('Could not access local ChatGPT credentials. Check application storage.', 500);
}

// HAP: a sibling of luker-data and luker-runtime, outside user exports, sync and staging.
// Desktop: keep the same separation even if DATA_ROOT is inside the source repository.
function account(user) {
    const handle = user?.profile?.handle;
    const root = user?.directories?.root;
    if (!nonempty(handle) || !nonempty(root) || path.basename(root) !== handle) {
        throw new LoginError('Sign in to Luker first.', 401);
    }
    const data = path.dirname(path.resolve(root));
    // Native launchers supply an absolute data root. Never depend on a HOME
    // directory in the Harmony sandbox, even if the env and CLI roots differ.
    const nativeRoot = process.env.LUKER_DATA_ROOT;
    const embedded = process.env.LUKER_HOST_PID || data.startsWith('/data/storage/');
    const dir = embedded
        ? path.join(path.dirname(nativeRoot && path.isAbsolute(nativeRoot) ? nativeRoot : data), '.luker-chatgpt')
        : path.join(os.homedir(), '.config', 'luker', 'chatgpt', hash(data));
    // The built-in default profile uses Date.now() on every boot. Named users
    // have a persistent creation timestamp, so recreating a handle resets auth.
    const created = handle === 'default-user' ? 0 : user.profile.created;
    const key = hash(JSON.stringify([path.resolve(root), handle, created]));
    return { dir, key, file: path.join(dir, key + '.auth') };
}

function ensurePrivateDir(dir) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(dir).isDirectory()) throw new LoginError('Invalid credential storage directory.', 500);
}

function installation(dir) {
    ensurePrivateDir(dir);
    const file = path.join(dir, 'installation.json');
    if (!fs.existsSync(file)) {
        const info = { hostId: 'urn:uuid:' + randomUUID(), key: random() };
        try {
            fs.writeFileSync(file, JSON.stringify(info), { flag: 'wx', mode: 0o600 });
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
        }
    }
    if (!fs.lstatSync(file).isFile()) throw new LoginError('Invalid device registration.', 500);
    const info = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!/^urn:uuid:[0-9a-f-]{36}$/.test(info.hostId) || !/^[\w-]{43}$/.test(info.key)) {
        throw new LoginError('Device registration is corrupted. Check application storage.', 500);
    }
    return { hostId: info.hostId, key: Buffer.from(info.key, 'base64url') };
}

// The install key is protected by the app sandbox. Copying a single account's
// file between users, devices or data roots cannot transfer a bearer token.
function load(owner) {
    if (!fs.existsSync(owner.file)) return { registrations: [], selected: '', session: null };
    if (!fs.lstatSync(owner.file).isFile()) throw new LoginError('Invalid credential file.', 500);
    const data = fs.readFileSync(owner.file);
    const cipher = createDecipheriv('aes-256-gcm', installation(owner.dir).key, data.subarray(0, 12));
    cipher.setAAD(Buffer.from(owner.key));
    cipher.setAuthTag(data.subarray(12, 28));
    return JSON.parse(Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString('utf8'));
}

function save(owner, data) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', installation(owner.dir).key, iv);
    cipher.setAAD(Buffer.from(owner.key));
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
    const tmp = owner.file + '.' + randomUUID() + '.tmp';
    try {
        fs.writeFileSync(tmp, Buffer.concat([iv, cipher.getAuthTag(), encrypted]), { mode: 0o600, flag: 'wx', flush: true });
        fs.renameSync(tmp, owner.file);
    } finally {
        fs.rmSync(tmp, { force: true });
    }
}

// A process-local promise alone cannot serialize rotating refresh tokens when
// two server processes use the same data root. No lock is held during browser consent.
async function exclusive(owner, work) {
    const lock = owner.file + '.lock';
    const start = Date.now();
    try {
        ensurePrivateDir(owner.dir);
        for (;;) {
            try {
                fs.mkdirSync(lock, { mode: 0o700 });
                break;
            } catch (error) {
                if (error.code !== 'EEXIST') throw error;
                // Even the longest operation below has a shorter network deadline.
                if (Date.now() - fs.statSync(lock).mtimeMs > 120000) {
                    try { fs.rmdirSync(lock); } catch { /* another process released it */ }
                }
                if (Date.now() - start > 45000) throw new LoginError('Another ChatGPT operation is in progress. Try again later.', 409);
                await sleep(120);
            }
        }
        try {
            return await work(load(owner));
        } finally {
            fs.rmdirSync(lock);
        }
    } catch (error) {
        throw safeError(error);
    }
}

async function request(url, options = {}, timeout = 20000) {
    try {
        return await fetch(url, { ...options, redirect: 'error', size: 8 * 1024 * 1024, signal: AbortSignal.timeout(timeout) });
    } catch {
        throw new LoginError('Could not connect to OpenAI. Check your network and system proxy.', 502);
    }
}

async function json(response) {
    try {
        return await response.json();
    } catch {
        throw new LoginError('Invalid response from OpenAI. Check your network and system clock.', 502);
    }
}

async function exchange(fields) {
    const body = new URLSearchParams({ ...fields, resource: API });
    const response = await request(TOKEN, { method: 'POST', body });
    const result = await json(response);
    if (!response.ok) {
        const code = result?.error?.code || result?.error || result?.code;
        if (EXPIRED_GRANT.has(code)) {
            const error = new LoginError('ChatGPT authorization expired. Sign in again.', 401);
            error.invalidGrant = true;
            throw error;
        }
        throw new LoginError('ChatGPT authorization failed (HTTP ' + response.status + '). Try again later.', response.status);
    }
    if (!nonempty(result?.access_token) || result.token_type?.toLowerCase() !== 'bearer' ||
        !(Number(result.expires_in) > 0) || typeof result.scope !== 'string' ||
        (fields.grant_type === 'refresh_token' && !nonempty(result.refresh_token))) {
        throw new LoginError('Incomplete ChatGPT authorization response. Sign in again.', 502);
    }
    const earliest = result.earliest_refresh_at;
    const timestamp = Number(earliest) || 0;
    return {
        // The ID token is only for verification during sign-in. Never store it
        // in the session, including when the provider supplies one on refresh.
        idToken: result.id_token || '',
        session: {
            access: result.access_token,
            refresh: result.refresh_token || '',
            scopes: result.scope.split(/\s+/),
            expires: Date.now() + Number(result.expires_in) * 1000,
            earliest: timestamp ? (timestamp < 1e12 ? timestamp * 1000 : timestamp) : Date.parse(earliest) || 0,
        },
    };
}

async function verifyIdentity(idToken, client, nonce) {
    const jwks = await json(await request(ISSUER + '/.well-known/jwks.json'));
    try {
        // Some embedded Node builds expose WebCrypto only on node:crypto.
        // jose runs without WebAssembly; do not use its global-fetch JWKS path.
        if (!globalThis.crypto && webcrypto?.subtle) {
            Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
        }
        const { payload } = await jwtVerify(idToken, createLocalJWKSet(jwks), {
            algorithms: ['RS256'], issuer: ISSUER, audience: client, clockTolerance: 5,
            requiredClaims: ['iat', 'exp', 'sub', 'nonce'],
        });
        if (!nonempty(payload.sub) || payload.nonce !== nonce || payload.iat > Date.now() / 1000 + 5 ||
            (payload.azp && payload.azp !== client)) throw new Error();
        const email = payload.email_verified === true && nonempty(payload.email) ? payload.email : '';
        return {
            subject: hash(payload.sub),
            label: email && email.includes('@') ? email.slice(0, 1) + '***@' + email.split('@').pop() : '',
        };
    } catch {
        throw new LoginError('ChatGPT identity verification failed. Check your system clock and sign in again.', 401);
    }
}

async function revoke(session, client) {
    if (!session?.refresh) return true;
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const discovery = await json(await request(ISSUER + '/.well-known/openid-configuration', {}, 4500));
            if (discovery.issuer !== ISSUER || discovery.revocation_endpoint !== ISSUER + '/api/accounts/oauth/revoke') return false;
            const body = new URLSearchParams({ client_id: client, token: session.refresh, token_type_hint: 'refresh_token' });
            const result = await request(discovery.revocation_endpoint, { method: 'POST', body }, 4500);
            result.body?.resume?.();
            if (result.status === 200) return true;
            if (result.status < 500) return false;
        } catch { /* keep the local copy just long enough for a bounded retry */ }
        if (!attempt) await sleep(600);
    }
    return false;
}

function current(record) {
    return record.registrations.find(item => item.id === record.selected);
}

function summary(owner, record) {
    const s = record.session;
    const connected = Boolean(s && (s.refresh || s.expires > Date.now()));
    const sharing = connected && s.scopes.includes(DIRECT);
    return {
        connected, sharing, pending: pending.has(owner.file),
        email: '', maskedEmail: connected ? current(record)?.label || '' : '',
        error: notices.get(owner.file) || (connected && !sharing ? 'Luker does not have permission to use your ChatGPT plan. Sign in again to grant access.' : ''),
        accounts: record.registrations.map(({ id, label }, i) => ({ id, label: (label || 'ChatGPT') + ' · ' + (i + 1) })),
        selected: record.selected,
    };
}

export async function getChatGPTStatus(user) {
    const owner = account(user);
    try {
        return summary(owner, load(owner));
    } catch (error) {
        throw safeError(error);
    }
}

async function complete(owner, attempt, params) {
    if (params.has('error')) throw new LoginError('Authorization was denied. Sign-in stopped.');
    const previous = attempt.registration;
    const client = params.get('client_id') || previous?.client;
    if (!client || client === DYNAMIC || !/^[a-zA-Z0-9_.-]{5,256}$/.test(client) ||
        (previous && previous.client !== client) || params.getAll('client_id').length > 1 ||
        !params.get('code') || params.getAll('code').length !== 1) {
        throw new LoginError('Incomplete authorization callback or account mismatch. Sign in again.');
    }
    return exclusive(owner, async record => {
        if (pending.get(owner.file) !== attempt) throw new LoginError('Sign-in canceled.');
        const { idToken, session } = await exchange({
            grant_type: 'authorization_code', code: params.get('code'), client_id: client,
            code_verifier: attempt.verifier, redirect_uri: attempt.redirect,
        });
        const identity = await verifyIdentity(idToken, client, attempt.nonce);
        const known = record.registrations.find(item => item.client === client);
        if ((known && known.subject !== identity.subject) || (previous && previous.subject !== identity.subject)) {
            throw new LoginError('The signed-in identity does not match the saved account. Disconnect and select another account.', 401);
        }
        const registration = known || { id: randomUUID(), client };
        if (!known) record.registrations.push(registration);
        Object.assign(registration, identity);
        record.selected = registration.id;
        record.session = session;
        save(owner, record);
        return session.scopes.includes(DIRECT);
    });
}

function closeAttempt(owner, attempt) {
    if (pending.get(owner.file) !== attempt) return;
    pending.delete(owner.file);
    clearTimeout(attempt.timer);
    attempt.server.close();
    setTimeout(() => attempt.server.closeAllConnections(), 2000).unref();
}

function callbackPage(res, message) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', 'default-src \'none\'; style-src \'unsafe-inline\'; frame-ancestors \'none\'; base-uri \'none\'');
    // Only internal fixed text is rendered here, never callback input or provider errors.
    res.end('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<title>Luker · ChatGPT</title><style>body{font:17px/1.7 system-ui;margin:12vh auto;max-width:32em;padding:24px;color:#163a36}h1{font-size:24px}</style>' +
        '<h1>Luker · ChatGPT</h1><p>' + message + '</p><p>Return to Luker. You can close this tab.</p></html>');
}

async function callback(owner, attempt, req, res) {
    if (req.method !== 'GET' || req.headers.host !== attempt.host || attempt.used ||
        !req.url.startsWith('/auth/callback?')) {
        res.writeHead(404).end();
        return;
    }
    const params = new URLSearchParams(req.url.slice('/auth/callback?'.length));
    if (params.get('state') !== attempt.state || params.getAll('state').length !== 1) {
        res.writeHead(400).end();
        return;
    }
    attempt.used = true;
    clearTimeout(attempt.timer);
    try {
        const sharing = await complete(owner, attempt, params);
        callbackPage(res, sharing ? 'Signed in. Luker will use your ChatGPT plan. You can manage usage in ChatGPT settings.' : 'Signed in, but access to your ChatGPT plan was not granted.');
    } catch (error) {
        if (pending.get(owner.file) === attempt) notices.set(owner.file, safeError(error).message);
        callbackPage(res, 'Sign-in did not finish. See Luker for details.');
    } finally {
        closeAttempt(owner, attempt);
    }
}

export async function startChatGPTLogin(user, { newAccount = false, accountId = '' } = {}) {
    const owner = account(user);
    return exclusive(owner, async record => {
        const prior = pending.get(owner.file);
        if (prior?.used) throw new LoginError('Verifying your ChatGPT identity. Please wait.', 409);
        if (prior) closeAttempt(owner, prior);
        const selected = accountId || record.selected;
        const registration = newAccount ? null : record.registrations.find(item => item.id === selected);
        if (accountId && !registration) throw new LoginError('Select a valid account.');
        if (record.session && registration?.id !== record.selected) throw new LoginError('Disconnect the current ChatGPT account first.', 409);
        notices.delete(owner.file);
        const { hostId } = installation(owner.dir);
        const attempt = { registration, state: random(), nonce: random(), verifier: random(), used: false };
        const server = createServer((req, res) => callback(owner, attempt, req, res));
        attempt.server = server;
        server.headersTimeout = 10000;
        server.maxConnections = 12;
        await new Promise((resolve, reject) => {
            server.once('error', () => reject(new LoginError('Could not start the local sign-in callback. Try again.', 500)));
            server.listen(0, '127.0.0.1', resolve);
        });
        server.unref();
        attempt.host = '127.0.0.1:' + server.address().port;
        attempt.redirect = 'http://' + attempt.host + '/auth/callback';
        pending.set(owner.file, attempt);
        attempt.timer = setTimeout(() => {
            notices.set(owner.file, 'Sign-in timed out. Please try again.');
            closeAttempt(owner, attempt);
        }, DURATION).unref();
        const params = new URLSearchParams({
            client_id: registration?.client || DYNAMIC,
            ...(!registration ? { agent_name_hint: 'Luker' } : {}),
            ...(record.session && !record.session.scopes.includes(DIRECT) ? { prompt: 'consent' } : {}),
            ext_agent_host_id: hostId, response_type: 'code', redirect_uri: attempt.redirect,
            scope: SCOPE, resource: API, state: attempt.state, nonce: attempt.nonce,
            code_challenge_method: 'S256', code_challenge: hash(attempt.verifier),
        });
        // This URL crosses the UI boundary. Deliberately omit id_token_hint and login_hint.
        return { url: AUTH + '?' + params };
    });
}

export async function disconnectChatGPT(user) {
    const owner = account(user);
    return exclusive(owner, async record => {
        const prior = pending.get(owner.file);
        if (prior) closeAttempt(owner, prior);
        notices.delete(owner.file);
        if (record.session) {
            const revoked = await revoke(record.session, current(record).client);
            record.session = null;
            save(owner, record);
            if (!revoked) notices.set(owner.file, 'Signed out locally. Remote revocation was not confirmed. Disconnect Luker in ChatGPT settings.');
        }
        return summary(owner, record);
    });
}

function assertPlan(session) {
    if (!session) throw new LoginError('Sign in to ChatGPT in Luker first.', 401);
    if (!session.scopes.includes(DIRECT)) throw new LoginError('Luker does not have permission to use your ChatGPT plan. Sign in again to grant access.', 403);
}

/**
 * Server only. A retry must present the original grant so that a concurrent
 * account switch cannot send an in-flight request under another identity.
 * @param {object} user
 * @param {{accountId: string, access: string}} [rejectedGrant] Original grant on 401.
 * @returns {Promise<{accountId: string, access: string}>}
 */
export async function getChatGPTAccessToken(user, rejectedGrant) {
    const owner = account(user);
    return exclusive(owner, async record => {
        const s = record.session;
        assertPlan(s);
        const accountId = record.selected;
        if (rejectedGrant && rejectedGrant.accountId !== accountId) {
            throw new LoginError('The ChatGPT account changed. Start a new request.', 409);
        }
        const grant = { accountId, access: s.access };
        const rejected = rejectedGrant?.access === s.access;
        if (!rejected && s.expires > Date.now() + 90000) return grant;
        if (!s.refresh || Date.now() < s.earliest) {
            if (!rejected && s.expires > Date.now()) return grant;
            throw new LoginError('Sign in to ChatGPT again.', 401);
        }
        let rotated;
        try {
            const result = await exchange({ grant_type: 'refresh_token', client_id: current(record).client, refresh_token: s.refresh });
            rotated = result.session;
        } catch (error) {
            if (error.invalidGrant) {
                record.session = null;
                save(owner, record);
                notices.set(owner.file, error.message);
            } else if (!rejected && s.expires > Date.now() + 5000) {
                return grant;
            }
            throw error;
        }
        record.session = rotated;
        save(owner, record);
        assertPlan(rotated);
        return { accountId, access: rotated.access };
    });
}

export async function listChatGPTModels(user) {
    const list = token => request(API + '/models', { headers: { Authorization: 'Bearer ' + token } });
    const grant = await getChatGPTAccessToken(user);
    let response = await list(grant.access);
    if (response.status === 401) {
        response.body?.resume?.();
        const renewed = await getChatGPTAccessToken(user, grant);
        response = await list(renewed.access);
    }
    if (!response.ok) {
        response.body?.resume?.();
        if (response.status === 401) throw new LoginError('ChatGPT authorization expired. Sign in again.', 401);
        if (response.status === 403) throw new LoginError('ChatGPT plan access is unavailable for this account or workspace.', 403);
        throw new LoginError('Could not load ChatGPT models (HTTP ' + response.status + ').', response.status);
    }
    const catalog = await json(response);
    if (!Array.isArray(catalog?.models)) throw new LoginError('ChatGPT did not return a plan model list.', 502);
    const models = catalog.models
        .filter(m => m?.visibility === 'list' && nonempty(m.slug) && /^[\w.-]{1,100}$/.test(m.slug))
        .map(m => ({ id: m.slug, name: nonempty(m.display_name) ? m.display_name : m.slug, object: 'model' }));
    if (!models.length) throw new LoginError('No ChatGPT plan models are available for this account.', 403);
    return models;
}
