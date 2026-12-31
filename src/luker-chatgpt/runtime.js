// SPDX-License-Identifier: AGPL-3.0-or-later
// Local Sign in with ChatGPT runtime following OpenAI's open-source token-sharing flow:
// https://developers.openai.com/siwc/token-sharing-open-source
// Server-only module: never expose stored records or bearer tokens to the browser.

import { randomUUID, webcrypto } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

import { createLocalJWKSet, jwtVerify } from 'jose';
import rawFetch from '../net/fetch.js';

import { guardAbortedFetch } from '../net/abort.js';
import { destroyResponseBody } from '../net/read-response-body.js';
import {
    ChatGPTAuthError,
    ensureInstallation,
    isNonEmptyString,
    loadVault,
    randomToken,
    resolveVaultOwner,
    saveVault,
    sha256Base64Url,
    toSafeAuthError,
    withVaultLock,
} from './store.js';

export { ChatGPTAuthError } from './store.js';

export const CHATGPT_ISSUER = 'https://auth.openai.com';
export const CHATGPT_API_BASE = 'https://api.openai.com/v1';
export const CHATGPT_AUTHORIZE_URL = `${CHATGPT_ISSUER}/api/accounts/authorize`;
export const CHATGPT_TOKEN_URL = `${CHATGPT_ISSUER}/api/accounts/oauth/token`;
export const CHATGPT_REVOKE_URL = `${CHATGPT_ISSUER}/api/accounts/oauth/revoke`;
export const CHATGPT_JWKS_URL = `${CHATGPT_ISSUER}/.well-known/jwks.json`;
export const CHATGPT_DISCOVERY_URL = `${CHATGPT_ISSUER}/.well-known/openid-configuration`;
export const CHATGPT_DIRECT_SCOPE = 'chatgpt.tokens.use.direct';
export const CHATGPT_OAUTH_SCOPE = `openid profile email offline_access resource.invoke ${CHATGPT_DIRECT_SCOPE}`;
export const CHATGPT_DYNAMIC_CLIENT_ID = 'dynamic_agent_client';

const TERMINAL_REFRESH_ERRORS = new Set([
    'invalid_grant',
    'invalid_refresh_token',
    'token_expired',
    'refresh_token_expired',
    'refresh_token_invalidated',
    'refresh_token_reused',
    'invalid_client',
]);

const CALLBACK_TTL_MS = 15 * 60 * 1000;
const REFRESH_LEEWAY_MS = 90 * 1000;
const DEFAULT_HTTP_TIMEOUT_MS = 20_000;
const DEFAULT_REVOKE_TIMEOUT_MS = 4_500;
const DEFAULT_REVOKE_RETRY_DELAY_MS = 600;
const OAUTH_RESPONSE_MAX_BYTES = 8 * 1024 * 1024;

function maskEmailAddress(email) {
    if (!isNonEmptyString(email) || !email.includes('@')) return '';
    const [local, domain] = email.split('@');
    if (!local || !domain) return '';
    return `${local.slice(0, 1)}***@${domain}`;
}

function parseEarliestRefreshMs(rawValue) {
    if (rawValue === undefined || rawValue === null || rawValue === '') return 0;
    const numeric = Number(rawValue);
    if (Number.isFinite(numeric) && numeric > 0) {
        return numeric < 1e12 ? numeric * 1000 : numeric;
    }
    const parsed = Date.parse(String(rawValue));
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function findSelectedRegistration(record) {
    return record.registrations.find(item => item.id === record.selected) || null;
}

function hasLiveSession(session, nowMs) {
    return Boolean(session && (isNonEmptyString(session.refresh) || Number(session.expires) > nowMs));
}

function renderCallbackHtml(res, message) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', 'default-src \'none\'; style-src \'unsafe-inline\'; frame-ancestors \'none\'; base-uri \'none\'');
    // Only fixed internal text is written here; never echo callback query parameters or provider errors.
    res.end(
        '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
        + '<title>Luker · ChatGPT</title>'
        + '<style>body{font:17px/1.7 system-ui;margin:12vh auto;max-width:32em;padding:24px;color:#163a36}h1{font-size:24px}</style>'
        + `<h1>Luker · ChatGPT</h1><p>${message}</p><p>Return to Luker. You can close this tab.</p></html>`,
    );
}

/**
 * Create an isolated ChatGPT SIWC runtime instance. Dependencies can be injected
 * cleanly for deterministic tests without module-loader hooks or wall-clock sleeps.
 *
 * @param {{
 *   fetchImpl?: typeof rawFetch,
 *   now?: () => number,
 *   sleepImpl?: (ms: number) => Promise<void>,
 *   vaultDir?: string,
 *   callbackTtlMs?: number,
 *   requestTimeoutMs?: number,
 *   revokeTimeoutMs?: number,
 *   revokeRetryDelayMs?: number,
 *   endpoints?: Partial<{
 *     issuer: string,
 *     apiBase: string,
 *     authorizeUrl: string,
 *     tokenUrl: string,
 *     revokeUrl: string,
 *     jwksUrl: string,
 *     discoveryUrl: string,
 *   }>,
 * }} [config]
 */
export function createChatGPTRuntime(config = {}) {
    const fetchSafe = guardAbortedFetch(config.fetchImpl ?? rawFetch);
    const now = config.now ?? (() => Date.now());
    const sleepImpl = config.sleepImpl ?? (ms => sleep(ms));
    const vaultDir = config.vaultDir;
    const callbackTtlMs = config.callbackTtlMs ?? CALLBACK_TTL_MS;
    const requestTimeoutMs = config.requestTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    const revokeTimeoutMs = config.revokeTimeoutMs ?? DEFAULT_REVOKE_TIMEOUT_MS;
    const revokeRetryDelayMs = config.revokeRetryDelayMs ?? DEFAULT_REVOKE_RETRY_DELAY_MS;

    const issuer = config.endpoints?.issuer ?? CHATGPT_ISSUER;
    const apiBase = config.endpoints?.apiBase ?? CHATGPT_API_BASE;
    const authorizeUrl = config.endpoints?.authorizeUrl ?? `${issuer}/api/accounts/authorize`;
    const tokenUrl = config.endpoints?.tokenUrl ?? `${issuer}/api/accounts/oauth/token`;
    const expectedRevokeUrl = config.endpoints?.revokeUrl ?? `${issuer}/api/accounts/oauth/revoke`;
    const jwksUrl = config.endpoints?.jwksUrl ?? `${issuer}/.well-known/jwks.json`;
    const discoveryUrl = config.endpoints?.discoveryUrl ?? `${issuer}/.well-known/openid-configuration`;

    /** @type {Map<string, any>} */
    const pendingAttempts = new Map();
    /** @type {Map<string, string>} */
    const notices = new Map();

    const ownerOf = user => resolveVaultOwner(user, { vaultDir });
    const lockOptions = (extra = {}) => ({ now, sleepImpl, ...extra });

    async function oauthRequest(url, options = {}, timeoutMs = requestTimeoutMs) {
        try {
            // downstream-limit(transport): OAuth control-plane calls (JWKS, token exchange, revocation, model catalog) run inside the credential lock and must not wedge the lock indefinitely on stalled sockets.
            const signal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
            return await fetchSafe(url, {
                ...options,
                redirect: 'error',
                size: OAUTH_RESPONSE_MAX_BYTES,
                ...(signal ? { signal } : {}),
            });
        } catch {
            throw new ChatGPTAuthError('Could not connect to OpenAI. Check your network and system proxy.', 502);
        }
    }

    async function parseJson(response) {
        try {
            return await response.json();
        } catch {
            throw new ChatGPTAuthError('Invalid response from OpenAI. Check your network and system clock.', 502);
        }
    }

    async function exchangeToken(fields) {
        const body = new URLSearchParams({ ...fields, resource: apiBase });
        const response = await oauthRequest(tokenUrl, { method: 'POST', body });
        const result = await parseJson(response);
        if (!response.ok) {
            const code = result?.error?.code || result?.error || result?.code || '';
            if (TERMINAL_REFRESH_ERRORS.has(code)) {
                throw new ChatGPTAuthError('ChatGPT authorization expired. Sign in again.', 401, {
                    code,
                    invalidGrant: true,
                });
            }
            throw new ChatGPTAuthError(
                `ChatGPT authorization failed (HTTP ${response.status}). Try again later.`,
                response.status,
                { code: isNonEmptyString(code) ? code : undefined },
            );
        }
        if (
            !isNonEmptyString(result?.access_token)
            || result.token_type?.toLowerCase() !== 'bearer'
            || !(Number(result.expires_in) > 0)
            || typeof result.scope !== 'string'
            || (fields.grant_type === 'refresh_token' && !isNonEmptyString(result.refresh_token))
        ) {
            throw new ChatGPTAuthError('Incomplete ChatGPT authorization response. Sign in again.', 502);
        }
        return {
            // The ID token is validated during sign-in and never persisted on disk.
            idToken: isNonEmptyString(result.id_token) ? result.id_token : '',
            session: {
                access: result.access_token,
                refresh: isNonEmptyString(result.refresh_token) ? result.refresh_token : '',
                scopes: result.scope.trim().split(/\s+/).filter(Boolean),
                expires: now() + Number(result.expires_in) * 1000,
                earliest: parseEarliestRefreshMs(result.earliest_refresh_at),
            },
        };
    }

    async function verifyIdToken(idToken, clientId, expectedNonce) {
        if (!isNonEmptyString(idToken)) {
            throw new ChatGPTAuthError('ChatGPT identity token is missing. Sign in again.', 401);
        }
        const jwksResponse = await oauthRequest(jwksUrl);
        if (!jwksResponse.ok) {
            throw new ChatGPTAuthError('Could not load OpenAI signing keys. Try again later.', 502);
        }
        const jwks = await parseJson(jwksResponse);
        try {
            // Some embedded Node builds expose WebCrypto only on node:crypto.
            if (!globalThis.crypto && webcrypto?.subtle) {
                Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
            }
            const { payload } = await jwtVerify(idToken, createLocalJWKSet(jwks), {
                algorithms: ['RS256'],
                issuer,
                audience: clientId,
                clockTolerance: 5,
                currentDate: new Date(now()),
                requiredClaims: ['iat', 'exp', 'sub', 'nonce'],
            });
            if (
                !isNonEmptyString(payload.sub)
                || payload.nonce !== expectedNonce
                || Number(payload.iat) > now() / 1000 + 5
                || (payload.azp && payload.azp !== clientId)
            ) {
                throw new Error('Invalid ID token claims');
            }
            const email = payload.email_verified === true && isNonEmptyString(payload.email) ? payload.email : '';
            return {
                subject: sha256Base64Url(payload.sub),
                label: maskEmailAddress(email),
            };
        } catch {
            throw new ChatGPTAuthError('ChatGPT identity verification failed. Check your system clock and sign in again.', 401);
        }
    }

    async function revokeRefreshToken(session, clientId) {
        if (!isNonEmptyString(session?.refresh) || !isNonEmptyString(clientId)) {
            return true;
        }
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                const discoveryResp = await oauthRequest(discoveryUrl, {}, revokeTimeoutMs);
                if (!discoveryResp.ok) {
                    destroyResponseBody(discoveryResp);
                    if (discoveryResp.status < 500) return false;
                } else {
                    const discovery = await parseJson(discoveryResp);
                    if (discovery?.issuer !== issuer || discovery?.revocation_endpoint !== expectedRevokeUrl) {
                        return false;
                    }
                    const body = new URLSearchParams({
                        client_id: clientId,
                        token: session.refresh,
                        token_type_hint: 'refresh_token',
                    });
                    const revokeResp = await oauthRequest(discovery.revocation_endpoint, { method: 'POST', body }, revokeTimeoutMs);
                    destroyResponseBody(revokeResp);
                    if (revokeResp.status === 200) return true;
                    if (revokeResp.status < 500) return false;
                }
            } catch {
                // Retry once on transient network errors while the refresh token is still held in memory.
            }
            if (attempt === 0 && revokeRetryDelayMs > 0) {
                await sleepImpl(revokeRetryDelayMs);
            }
        }
        return false;
    }

    function buildStatusSummary(owner, record) {
        const currentNow = now();
        const selectedReg = findSelectedRegistration(record);
        const session = selectedReg?.session || null;
        const connected = hasLiveSession(session, currentNow);
        const sharing = connected && Array.isArray(session?.scopes) && session.scopes.includes(CHATGPT_DIRECT_SCOPE);
        return {
            connected,
            sharing,
            pending: pendingAttempts.has(owner.file),
            maskedEmail: selectedReg?.label || '',
            error: notices.get(owner.file)
                || (connected && !sharing
                    ? 'Luker does not have permission to use your ChatGPT plan. Sign in again to grant access.'
                    : ''),
            accounts: record.registrations.map((reg, index) => ({
                id: reg.id,
                label: `${reg.label || 'ChatGPT'} · ${index + 1}`,
                connected: hasLiveSession(reg.session, currentNow),
                sharing: hasLiveSession(reg.session, currentNow)
                    && Array.isArray(reg.session?.scopes)
                    && reg.session.scopes.includes(CHATGPT_DIRECT_SCOPE),
            })),
            selected: record.selected,
        };
    }

    function closeAttempt(owner, attempt) {
        if (pendingAttempts.get(owner.file) !== attempt) return;
        pendingAttempts.delete(owner.file);
        clearTimeout(attempt.timer);
        attempt.server.close();
        setTimeout(() => attempt.server.closeAllConnections?.(), 2000).unref();
    }

    async function completeCallback(owner, attempt, params) {
        if (params.has('error')) {
            throw new ChatGPTAuthError('Authorization was denied. Sign-in stopped.');
        }
        const previous = attempt.registration;
        const clientId = params.get('client_id') || previous?.client || '';
        if (
            !clientId
            || clientId === CHATGPT_DYNAMIC_CLIENT_ID
            || !/^[a-zA-Z0-9_.-]{5,256}$/.test(clientId)
            || (previous && previous.client !== clientId)
            || params.getAll('client_id').length > 1
            || !params.get('code')
            || params.getAll('code').length !== 1
        ) {
            throw new ChatGPTAuthError('Incomplete authorization callback or account mismatch. Sign in again.');
        }
        return withVaultLock(owner, async record => {
            if (pendingAttempts.get(owner.file) !== attempt) {
                throw new ChatGPTAuthError('Sign-in canceled.');
            }
            const { idToken, session } = await exchangeToken({
                grant_type: 'authorization_code',
                code: params.get('code'),
                client_id: clientId,
                code_verifier: attempt.verifier,
                redirect_uri: attempt.redirect,
            });
            const identity = await verifyIdToken(idToken, clientId, attempt.nonce);
            const existing = record.registrations.find(item => item.client === clientId) || null;
            if ((existing && existing.subject && existing.subject !== identity.subject)
                || (previous && previous.subject && previous.subject !== identity.subject)) {
                throw new ChatGPTAuthError(
                    'The signed-in identity does not match the saved account. Select or add another account.',
                    401,
                );
            }
            const registration = existing || { id: randomUUID(), client: clientId, subject: '', label: '', session: null };
            if (!existing) {
                record.registrations.push(registration);
            }
            registration.subject = identity.subject;
            registration.label = identity.label || registration.label;
            registration.session = session;
            record.selected = registration.id;
            saveVault(owner, record);
            return session.scopes.includes(CHATGPT_DIRECT_SCOPE);
        }, lockOptions());
    }

    function parseManualCallbackParams(rawInput) {
        if (!isNonEmptyString(rawInput)) {
            throw new ChatGPTAuthError('Paste the full redirected URL from your browser first.', 400);
        }
        const trimmed = rawInput.trim();
        let params;
        if (/^https?:\/\//i.test(trimmed)) {
            let parsed;
            try {
                parsed = new URL(trimmed);
            } catch {
                throw new ChatGPTAuthError('That link is invalid. Copy the full address from your browser after approving sign-in.', 400);
            }
            if (parsed.pathname !== '/auth/callback') {
                throw new ChatGPTAuthError('That link does not look like the ChatGPT redirect URL. Copy the full address from your browser after approving sign-in.', 400);
            }
            params = parsed.searchParams;
        } else if (trimmed.includes('code=') || trimmed.includes('error=')) {
            params = new URLSearchParams(trimmed.replace(/^[?#]/, ''));
        } else {
            throw new ChatGPTAuthError('That link does not look like the ChatGPT redirect URL. Copy the full address from your browser after approving sign-in.', 400);
        }
        return params;
    }

    async function completeChatGPTLogin(user, rawCallbackUrl) {
        const owner = ownerOf(user);
        const attempt = pendingAttempts.get(owner.file);
        if (!attempt) {
            throw new ChatGPTAuthError('No sign-in is in progress. Click Continue with ChatGPT first.', 400);
        }
        if (attempt.used) {
            throw new ChatGPTAuthError('Verifying your ChatGPT identity. Please wait.', 409);
        }
        const params = parseManualCallbackParams(rawCallbackUrl);
        if (params.get('state') !== attempt.state || params.getAll('state').length !== 1) {
            throw new ChatGPTAuthError('That link is invalid or expired. Try signing in again.', 400);
        }

        attempt.used = true;
        clearTimeout(attempt.timer);
        try {
            await completeCallback(owner, attempt, params);
            notices.delete(owner.file);
            closeAttempt(owner, attempt);
            return buildStatusSummary(owner, loadVault(owner));
        } catch (error) {
            const safe = toSafeAuthError(error);
            notices.set(owner.file, safe.message);
            throw safe;
        } finally {
            closeAttempt(owner, attempt);
        }
    }

    async function handleCallbackRequest(owner, attempt, req, res) {
        if (
            req.method !== 'GET'
            || req.headers.host !== attempt.host
            || attempt.used
            || !req.url?.startsWith('/auth/callback?')
        ) {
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
            const sharing = await completeCallback(owner, attempt, params);
            renderCallbackHtml(
                res,
                sharing
                    ? 'Signed in. Luker will use your ChatGPT plan. You can manage usage in ChatGPT settings.'
                    : 'Signed in, but access to your ChatGPT plan was not granted.',
            );
        } catch (error) {
            if (pendingAttempts.get(owner.file) === attempt) {
                notices.set(owner.file, toSafeAuthError(error).message);
            }
            renderCallbackHtml(res, 'Sign-in did not finish. See Luker for details.');
        } finally {
            closeAttempt(owner, attempt);
        }
    }

    function assertPlanSession(session) {
        if (!session) {
            throw new ChatGPTAuthError('Sign in to ChatGPT in Luker first.', 401);
        }
        if (!Array.isArray(session.scopes) || !session.scopes.includes(CHATGPT_DIRECT_SCOPE)) {
            throw new ChatGPTAuthError(
                'Luker does not have permission to use your ChatGPT plan. Sign in again to grant access.',
                403,
            );
        }
    }

    async function getChatGPTStatus(user) {
        const owner = ownerOf(user);
        try {
            return buildStatusSummary(owner, loadVault(owner));
        } catch (error) {
            throw toSafeAuthError(error);
        }
    }

    async function startChatGPTLogin(user, { newAccount = false, accountId = '' } = {}) {
        const owner = ownerOf(user);
        return withVaultLock(owner, async record => {
            const prior = pendingAttempts.get(owner.file);
            if (prior?.used) {
                throw new ChatGPTAuthError('Verifying your ChatGPT identity. Please wait.', 409);
            }
            if (prior) closeAttempt(owner, prior);

            const targetId = isNonEmptyString(accountId) ? accountId : record.selected;
            const registration = newAccount
                ? null
                : (record.registrations.find(item => item.id === targetId) || null);
            if (isNonEmptyString(accountId) && !registration) {
                throw new ChatGPTAuthError('Select a valid account.', 400);
            }

            notices.delete(owner.file);
            const { hostId } = ensureInstallation(owner.dir);
            const attempt = {
                registration,
                state: randomToken(),
                nonce: randomToken(),
                verifier: randomToken(),
                used: false,
                server: null,
                host: '',
                redirect: '',
                timer: null,
            };
            const server = createServer((req, res) => {
                void handleCallbackRequest(owner, attempt, req, res);
            });
            attempt.server = server;
            server.headersTimeout = 10_000;
            // downstream-limit(transport): ephemeral loopback callback only handles the single browser redirect plus browser prefetch/favicon requests.
            server.maxConnections = 12;

            await new Promise((resolve, reject) => {
                server.once('error', () => reject(new ChatGPTAuthError('Could not start the local sign-in callback. Try again.', 500)));
                server.listen(0, '127.0.0.1', resolve);
            });
            server.unref();

            const address = server.address();
            const port = typeof address === 'object' && address ? address.port : 0;
            attempt.host = `127.0.0.1:${port}`;
            attempt.redirect = `http://${attempt.host}/auth/callback`;
            pendingAttempts.set(owner.file, attempt);
            attempt.timer = setTimeout(() => {
                notices.set(owner.file, 'Sign-in timed out. Please try again.');
                closeAttempt(owner, attempt);
            }, callbackTtlMs);
            attempt.timer.unref?.();

            const needsPlanConsent = Boolean(
                registration?.session
                && hasLiveSession(registration.session, now())
                && (!Array.isArray(registration.session.scopes) || !registration.session.scopes.includes(CHATGPT_DIRECT_SCOPE)),
            );

            const params = new URLSearchParams({
                client_id: registration?.client || CHATGPT_DYNAMIC_CLIENT_ID,
                ...(!registration ? { agent_name_hint: 'Luker' } : {}),
                ...(needsPlanConsent ? { prompt: 'consent' } : {}),
                ext_agent_host_id: hostId,
                response_type: 'code',
                redirect_uri: attempt.redirect,
                scope: CHATGPT_OAUTH_SCOPE,
                resource: apiBase,
                state: attempt.state,
                nonce: attempt.nonce,
                code_challenge_method: 'S256',
                code_challenge: sha256Base64Url(attempt.verifier),
            });
            // This URL crosses into the UI/browser boundary; deliberately omit id_token_hint and login_hint.
            return { url: `${authorizeUrl}?${params}` };
        }, lockOptions());
    }

    async function switchChatGPTAccount(user, accountId) {
        const owner = ownerOf(user);
        if (!isNonEmptyString(accountId)) {
            throw new ChatGPTAuthError('Select a valid account.', 400);
        }
        return withVaultLock(owner, async record => {
            const target = record.registrations.find(item => item.id === accountId);
            if (!target) {
                throw new ChatGPTAuthError('Select a valid account.', 400);
            }
            const prior = pendingAttempts.get(owner.file);
            if (prior && !prior.used) {
                closeAttempt(owner, prior);
            }
            notices.delete(owner.file);
            record.selected = target.id;
            saveVault(owner, record);
            return buildStatusSummary(owner, record);
        }, lockOptions());
    }

    async function disconnectChatGPT(user) {
        const owner = ownerOf(user);
        return withVaultLock(owner, async record => {
            const prior = pendingAttempts.get(owner.file);
            if (prior) closeAttempt(owner, prior);
            notices.delete(owner.file);
            const selectedReg = findSelectedRegistration(record);
            if (selectedReg?.session) {
                const revoked = await revokeRefreshToken(selectedReg.session, selectedReg.client);
                selectedReg.session = null;
                saveVault(owner, record);
                if (!revoked) {
                    notices.set(
                        owner.file,
                        'Signed out locally. Remote revocation was not confirmed. Disconnect Luker in ChatGPT settings.',
                    );
                }
            }
            return buildStatusSummary(owner, record);
        }, lockOptions({ allowCorrupted: true }));
    }

    /**
     * Server-only access token retrieval with serialized rotation and account-switch guard.
     * @param {any} user
     * @param {{ accountId: string, access: string }} [rejectedGrant]
     * @returns {Promise<{ accountId: string, access: string }>}
     */
    async function getChatGPTAccessToken(user, rejectedGrant) {
        const owner = ownerOf(user);
        return withVaultLock(owner, async record => {
            const selectedReg = findSelectedRegistration(record);
            const session = selectedReg?.session || null;
            if (rejectedGrant && rejectedGrant.accountId !== record.selected) {
                throw new ChatGPTAuthError('The ChatGPT account changed. Start a new request.', 409);
            }
            assertPlanSession(session);
            const accountId = selectedReg.id;
            const currentGrant = { accountId, access: session.access };
            const currentNow = now();
            const rejected = rejectedGrant?.access === session.access;

            if (!rejected && session.expires > currentNow + REFRESH_LEEWAY_MS) {
                return currentGrant;
            }
            if (!isNonEmptyString(session.refresh) || currentNow < Number(session.earliest || 0)) {
                if (!rejected && session.expires > currentNow) {
                    return currentGrant;
                }
                throw new ChatGPTAuthError('Sign in to ChatGPT again.', 401);
            }

            let rotated;
            try {
                const exchanged = await exchangeToken({
                    grant_type: 'refresh_token',
                    client_id: selectedReg.client,
                    refresh_token: session.refresh,
                });
                rotated = exchanged.session;
            } catch (error) {
                if (error?.invalidGrant) {
                    selectedReg.session = null;
                    saveVault(owner, record);
                    notices.set(owner.file, error.message);
                } else if (!rejected && session.expires > currentNow + 5_000) {
                    return currentGrant;
                }
                throw error;
            }

            selectedReg.session = rotated;
            saveVault(owner, record);
            assertPlanSession(rotated);
            return { accountId, access: rotated.access };
        }, lockOptions());
    }

    async function listChatGPTModels(user) {
        const fetchModels = token => oauthRequest(`${apiBase}/models`, {
            headers: { Authorization: `Bearer ${token}` },
        });

        const grant = await getChatGPTAccessToken(user);
        let response = await fetchModels(grant.access);
        if (response.status === 401) {
            destroyResponseBody(response);
            const renewed = await getChatGPTAccessToken(user, grant);
            response = await fetchModels(renewed.access);
        }
        if (!response.ok) {
            destroyResponseBody(response);
            if (response.status === 401) {
                throw new ChatGPTAuthError('ChatGPT authorization expired. Sign in again.', 401);
            }
            if (response.status === 403) {
                throw new ChatGPTAuthError('ChatGPT plan access is unavailable for this account or workspace.', 403);
            }
            throw new ChatGPTAuthError(`Could not load ChatGPT models (HTTP ${response.status}).`, response.status);
        }

        const catalog = await parseJson(response);
        if (!Array.isArray(catalog?.models)) {
            throw new ChatGPTAuthError('ChatGPT did not return a plan model list.', 502);
        }
        const models = catalog.models
            .filter(m => m?.visibility === 'list' && isNonEmptyString(m.slug) && /^[\w.-]{1,100}$/.test(m.slug))
            .map(m => ({
                id: m.slug,
                name: isNonEmptyString(m.display_name) ? m.display_name : m.slug,
                object: 'model',
            }));
        if (!models.length) {
            throw new ChatGPTAuthError('No ChatGPT plan models are available for this account.', 403);
        }
        return models;
    }

    function dispose() {
        for (const [key, attempt] of pendingAttempts.entries()) {
            pendingAttempts.delete(key);
            clearTimeout(attempt.timer);
            attempt.server.close();
            attempt.server.closeAllConnections?.();
        }
        notices.clear();
    }

    return {
        getChatGPTStatus,
        startChatGPTLogin,
        completeChatGPTLogin,
        switchChatGPTAccount,
        disconnectChatGPT,
        getChatGPTAccessToken,
        listChatGPTModels,
        dispose,
    };
}

const defaultRuntime = createChatGPTRuntime();

export const getChatGPTStatus = (...args) => defaultRuntime.getChatGPTStatus(...args);
export const startChatGPTLogin = (...args) => defaultRuntime.startChatGPTLogin(...args);
export const completeChatGPTLogin = (...args) => defaultRuntime.completeChatGPTLogin(...args);
export const switchChatGPTAccount = (...args) => defaultRuntime.switchChatGPTAccount(...args);
export const disconnectChatGPT = (...args) => defaultRuntime.disconnectChatGPT(...args);
export const getChatGPTAccessToken = (...args) => defaultRuntime.getChatGPTAccessToken(...args);
export const listChatGPTModels = (...args) => defaultRuntime.listChatGPTModels(...args);
