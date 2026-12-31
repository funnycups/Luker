import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';

import storage from 'node-persist';
import bodyParser from 'body-parser';
import express from 'express';
import fetch from '../net/fetch.js';
import { RateLimiterMemory, RateLimiterRes } from 'rate-limiter-flexible';
import { getIpAddress, getRequestBaseUrl, retryAfter } from '../express-common.js';
import { color, Cache, getConfigValue } from '../util.js';
import { getAdminSettings } from '../admin-settings.js';
import { checkForNewContent, CONTENT_TYPES } from './content-manager.js';
import { KEY_PREFIX, getUserAvatar, toKey, toAvatarKey, getPasswordHash, getPasswordSalt, getAccountVersion, endAllUserSessions, setSessionUser, getAllUserHandles, getUserDirectories, ensurePublicDirectoriesExist, createBackupArchive, defaultDeviceAuthManager, sanitizeLocalRedirectPath, hasProxyForwardingHeaders, timingSafeStringEqual } from '../users.js';
import { consumeLanMigrationOffer } from '../lan-migration.js';
import { managedLanListener } from '../lan-listener.js';
import { getInitialSeenVersionFields } from '../whats-new.js';
import { assertWritable } from '../storage/read-only-mode.js';
import { isForwardedStorageError } from '../middleware/storage-errors.js';
import { evictDefaultAiUser } from '../ai/lazy-default-service.js';

function isDiscreetLoginEnabled() {
    return getConfigValue('enableDiscreetLogin', false, 'boolean');
}
const PREFER_REAL_IP_HEADER = getConfigValue('rateLimiting.preferRealIpHeader', false, 'boolean');
const LOGIN_POINTS = getConfigValue('rateLimiting.accountsLoginMaxAttempts', 5, 'number');
const RECOVER_POINTS = getConfigValue('rateLimiting.accountsRecoverMaxAttempts', 5, 'number');
const REGISTER_POINTS = getConfigValue('rateLimiting.accountsRegisterMaxAttempts', 3, 'number');
// downstream-limit(storage): bound in-memory pending password-recovery slots to prevent unbounded heap growth from pre-auth requests
const MAX_MFA_CACHE_ENTRIES = 1000;
// downstream-limit(transport): cap OAuth post-login redirect target length to 2048 characters to stay within HTTP Location header and browser URL limits
const MAX_OAUTH_REDIRECT_LENGTH = 2048;
// downstream-limit(transport): cap per-session pending OAuth states at 8 to stay within the 4096-byte browser cookie size limit in cookie-session
const MAX_SESSION_OAUTH_STATES = 8;
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const MFA_CACHE = new Cache(5 * 60 * 1000, { maxEntries: MAX_MFA_CACHE_ENTRIES });

/**
 * Drops any pending password recovery code cached for `handle`.
 * @param {string} handle
 */
export function evictMfaCacheForHandle(handle) {
    if (typeof handle === 'string' && handle.length > 0) {
        MFA_CACHE.remove(handle);
    }
}

const generateRecoveryCode = () => Array.from({ length: 6 }, () => crypto.randomInt(0, 10)).join('');

export const router = express.Router();

// Body parsing for the pre-authentication surface is size-capped: only
// the account bootstrap routes in this router are reachable before the
// login gate, and their payloads (handle / name / password) are a few
// hundred bytes. body-parser's default 100kb limit bounds what an
// unauthenticated client can make the process buffer before Basic Auth,
// the IP whitelist, host validation, and the account login gate reject
// the request. The parsers are attached per route rather than with
// `router.use`: this router is mounted at /api/users ahead of the login
// gate, and users-private / users-admin mount at the same prefix behind
// it, so a router-wide parser would also cap their large payloads (avatar
// data URLs, backups) at 100kb.
const parseAccountBody = [
    bodyParser.json({ limit: '100kb' }),
    bodyParser.urlencoded({ extended: true, limit: '100kb' }),
];

const loginLimiter = new RateLimiterMemory({
    points: LOGIN_POINTS > 0 ? LOGIN_POINTS : Number.MAX_SAFE_INTEGER,
    duration: 60,
});
const recoverLimiter = new RateLimiterMemory({
    points: RECOVER_POINTS > 0 ? RECOVER_POINTS : Number.MAX_SAFE_INTEGER,
    duration: 300,
});
const registerLimiter = new RateLimiterMemory({
    points: REGISTER_POINTS > 0 ? REGISTER_POINTS : Number.MAX_SAFE_INTEGER,
    duration: 300,
});
// downstream-limit(storage): rate-limit unauthenticated OAuth login initiations per IP to protect in-memory state cache capacity
const oauthStartLimiter = new RateLimiterMemory({
    points: 20,
    duration: 60,
});
// downstream-limit(protocol): rate-limit unauthenticated RFC 8628 device authorization requests per IP
const deviceAuthStartLimiter = new RateLimiterMemory({
    points: 20,
    duration: 60,
});
// downstream-limit(protocol): rate-limit unauthenticated RFC 8628 token polling requests per IP
const deviceAuthPollLimiter = new RateLimiterMemory({
    points: 120,
    duration: 60,
});

function getOAuthProviderSettings(provider, settings) {
    if (provider === 'github') {
        return settings?.oauth?.github;
    }

    if (provider === 'discord') {
        return settings?.oauth?.discord;
    }

    return null;
}

function toKebabHandle(value) {
    const candidate = String(value || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40);
    return candidate || 'user';
}

function sanitizeRequestedHandle(value) {
    const trimmed = String(value || '').toLowerCase().trim();
    if (!trimmed) {
        return '';
    }
    return trimmed
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40);
}

async function findUserByOAuth(provider, externalId) {
    /** @type {import('../users.js').User[]} */
    const users = await storage.values(x => x.key.startsWith(KEY_PREFIX));
    return users.find(user => String(user?.oauth?.[provider]?.id || '') === String(externalId)) || null;
}

/**
 * Resolves the OAuth provider profile to an avatar image URL.
 * @param {string} provider OAuth provider name
 * @param {object} profile Provider profile response
 * @returns {string} Avatar image URL, empty string if the profile has none
 */
function getOAuthProfileAvatarUrl(provider, profile) {
    if (provider === 'github') {
        return String(profile?.avatar_url || '');
    }

    if (provider === 'discord') {
        // https://discord.com/developers/docs/reference#image-formatting
        const avatarHash = String(profile?.avatar || '');
        if (!avatarHash) {
            return '';
        }
        const id = String(profile?.id || '');
        const extension = avatarHash.startsWith('a_') ? 'gif' : 'png';
        return `https://cdn.discordapp.com/avatars/${id}/${avatarHash}.${extension}`;
    }

    return '';
}

/**
 * Downloads an image and returns it as a data URL (the storage format
 * change-avatar uses). Returns an empty string on any failure — the
 * caller falls back to the default avatar in that case.
 * @param {string} url Absolute image URL
 * @returns {Promise<string>} Data URL or empty string
 */
async function fetchAvatarAsDataUrl(url) {
    try {
        const response = await fetch(url, {
            headers: { 'User-Agent': 'Luker OAuth' },
        });
        if (!response.ok) {
            return '';
        }
        const contentType = response.headers.get('content-type') || '';
        if (!contentType.startsWith('image/')) {
            return '';
        }
        const buffer = Buffer.from(await response.arrayBuffer());
        return `data:${contentType};base64,${buffer.toString('base64')}`;
    } catch {
        return '';
    }
}

export async function createUserFromOAuth(provider, profile, adminSettings) {
    assertWritable();
    const handles = await getAllUserHandles();
    const seed = provider === 'github'
        ? (profile?.login || profile?.name || profile?.email || 'github-user')
        : (profile?.username || profile?.global_name || profile?.email || 'discord-user');

    const baseHandle = toKebabHandle(seed);
    let handle = baseHandle;
    let suffix = 2;
    while (handles.includes(handle)) {
        handle = `${baseHandle}-${suffix++}`;
    }

    const salt = getPasswordSalt();
    const defaultQuotaBytes = Number(adminSettings?.storage?.defaultUserQuotaBytes);
    const identity = provider === 'github'
        ? {
            id: String(profile.id),
            login: String(profile.login || ''),
            email: String(profile.email || ''),
        }
        : {
            id: String(profile.id),
            username: String(profile.username || ''),
            email: String(profile.email || ''),
        };

    const initialSeen = await getInitialSeenVersionFields();

    /** @type {import('../users.js').User} */
    const newUser = {
        handle,
        name: String(profile.name || profile.username || profile.login || handle),
        created: Date.now(),
        password: '',
        salt: salt,
        admin: false,
        enabled: true,
        oauth: {
            [provider]: identity,
        },
        storageQuotaBytes: Number.isFinite(defaultQuotaBytes) && defaultQuotaBytes >= 0 ? Math.floor(defaultQuotaBytes) : undefined,
        ...initialSeen,
    };

    await storage.setItem(toKey(handle), newUser);
    await ensurePublicDirectoriesExist();
    const directories = getUserDirectories(handle);
    await checkForNewContent([directories], [CONTENT_TYPES.SETTINGS]);

    // Seed the account with the provider profile picture so OAuth users
    // don't render as a broken default on the login page. Best-effort:
    // any failure leaves the default avatar in place.
    const avatarUrl = getOAuthProfileAvatarUrl(provider, profile);
    if (avatarUrl) {
        const avatarDataUrl = await fetchAvatarAsDataUrl(avatarUrl);
        if (avatarDataUrl) {
            await storage.setItem(toAvatarKey(handle), avatarDataUrl);
        }
    }

    return newUser;
}

async function fetchGitHubProfile(accessToken) {
    const userResponse = await fetch('https://api.github.com/user', {
        headers: {
            'Authorization': `Bearer ${accessToken}`,
            'Accept': 'application/vnd.github+json',
            'User-Agent': 'Luker OAuth',
        },
    });
    if (!userResponse.ok) {
        throw new Error('Failed to fetch GitHub profile');
    }
    const user = await userResponse.json();

    if (!user.email) {
        const emailResponse = await fetch('https://api.github.com/user/emails', {
            headers: {
                'Authorization': `Bearer ${accessToken}`,
                'Accept': 'application/vnd.github+json',
                'User-Agent': 'Luker OAuth',
            },
        });

        if (emailResponse.ok) {
            const emails = await emailResponse.json();
            const primary = emails.find(x => x.primary && x.verified) || emails.find(x => x.verified) || emails[0];
            user.email = primary?.email || '';
        }
    }

    return user;
}

async function validateDiscordGuildMembership(accessToken, providerSettings) {
    if (!providerSettings?.requireGuildMembership) {
        return { ok: true };
    }

    const allowedGuildIds = Array.isArray(providerSettings.allowedGuildIds) ? providerSettings.allowedGuildIds : [];
    if (!allowedGuildIds.length) {
        return { ok: false, reason: 'Discord server allowlist is empty.' };
    }

    const guildResponse = await fetch('https://discord.com/api/users/@me/guilds', {
        headers: {
            'Authorization': `Bearer ${accessToken}`,
        },
    });

    if (!guildResponse.ok) {
        return { ok: false, reason: 'Unable to verify Discord server membership.' };
    }

    const guilds = await guildResponse.json();
    const matchedGuilds = guilds.filter(g => allowedGuildIds.includes(String(g.id)));

    if (!matchedGuilds.length) {
        return { ok: false, reason: 'Discord account is not in the required server.' };
    }

    const requiredRoleIds = Array.isArray(providerSettings.requiredRoleIds) ? providerSettings.requiredRoleIds : [];
    if (!requiredRoleIds.length) {
        return { ok: true };
    }

    for (const guild of matchedGuilds) {
        const memberResponse = await fetch(`https://discord.com/api/users/@me/guilds/${guild.id}/member`, {
            headers: {
                'Authorization': `Bearer ${accessToken}`,
            },
        });

        if (!memberResponse.ok) {
            continue;
        }

        const member = await memberResponse.json();
        const roles = Array.isArray(member?.roles) ? member.roles.map(String) : [];
        if (requiredRoleIds.some(role => roles.includes(String(role)))) {
            return { ok: true };
        }
    }

    return { ok: false, reason: 'Discord account does not have the required role.' };
}

function redirectToLoginWithError(response, reason) {
    const params = new URLSearchParams();
    if (reason) {
        params.set('error', reason);
    }
    const suffix = params.toString();
    const target = suffix ? `/login?${suffix}` : '/login';
    return response.redirect(target);
}

/**
 * Creates the single-use LAN migration backup transfer router.
 *
 * @param {{ onTransferStart?: (token: string) => void, onTransferEnd?: (token: string) => void }} [options]
 * @returns {import('express').Router} Express router serving `/transfer/backup/:token`
 */
export function createLanMigrationTransferRouter({ onTransferStart, onTransferEnd } = {}) {
    const transferRouter = express.Router();

    transferRouter.get('/transfer/backup/:token', async (request, response) => {
        const normalizedToken = String(request.params.token || '').trim().toLowerCase();
        let ended = false;
        let started = false;
        const finish = () => {
            if (ended) {
                return;
            }
            ended = true;
            onTransferEnd?.(normalizedToken);
        };

        try {
            const offer = consumeLanMigrationOffer(normalizedToken);
            if (!offer) {
                return response.status(410).send('Migration link expired or already used.');
            }

            response.once('finish', finish);
            response.once('close', finish);
            onTransferStart?.(normalizedToken);
            started = true;

            response.setHeader('Cache-Control', 'no-store');
            response.setHeader('X-Robots-Tag', 'noindex');
            await createBackupArchive(offer.handle, response, offer.selection, {
                includeGlobalExtensions: Boolean(offer.includeGlobalExtensions),
            });
        } catch (error) {
            console.error('LAN migration backup transfer failed:', error);
            if (!response.headersSent) {
                response.sendStatus(500);
            } else {
                response.end();
            }
            if (started) {
                finish();
            }
        }
    });

    return transferRouter;
}

router.use(createLanMigrationTransferRouter({
    onTransferStart: token => managedLanListener.markMigrationInFlight(token),
    onTransferEnd: token => { void managedLanListener.releaseMigrationHold(token); },
}));

router.post('/oauth/providers', parseAccountBody, async (_request, response) => {
    try {
        const settings = await getAdminSettings();
        const providers = {
            github: Boolean(settings?.oauth?.github?.enabled && settings?.oauth?.github?.clientId && settings?.oauth?.github?.clientSecret),
            discord: Boolean(settings?.oauth?.discord?.enabled && settings?.oauth?.discord?.clientId && settings?.oauth?.discord?.clientSecret),
        };

        return response.json({ providers });
    } catch (error) {
        console.error('OAuth providers request failed:', error);
        return response.sendStatus(500);
    }
});

router.post('/registration/info', parseAccountBody, async (_request, response) => {
    try {
        const settings = await getAdminSettings();
        return response.json({ enabled: Boolean(settings?.accountRegistration?.enabled) });
    } catch (error) {
        console.error('Registration info request failed:', error);
        return response.sendStatus(500);
    }
});

router.post('/register', parseAccountBody, async (request, response, next) => {
    try {
        assertWritable();
        const settings = await getAdminSettings();
        if (!settings?.accountRegistration?.enabled) {
            return response.status(403).json({ error: 'Account registration is disabled.' });
        }

        const ip = getIpAddress(request, PREFER_REAL_IP_HEADER);
        await registerLimiter.consume(ip);

        const rawHandle = String(request.body?.handle || '').trim();
        const rawName = String(request.body?.name || '').trim();
        const password = String(request.body?.password || '');

        if (!rawHandle || !rawName || !password) {
            return response.status(400).json({ error: 'Missing required fields' });
        }

        const handle = sanitizeRequestedHandle(rawHandle);
        if (!handle) {
            return response.status(400).json({ error: 'Invalid handle' });
        }

        const handles = await getAllUserHandles();
        if (handles.includes(handle)) {
            return response.status(409).json({ error: 'User already exists' });
        }

        if (!request.session) {
            console.error('Session not available');
            return response.sendStatus(500);
        }

        const salt = getPasswordSalt();
        const defaultQuotaBytes = Number(settings?.storage?.defaultUserQuotaBytes);
        const initialSeen = await getInitialSeenVersionFields();

        /** @type {import('../users.js').User} */
        const newUser = {
            handle,
            name: rawName,
            created: Date.now(),
            password: getPasswordHash(password, salt),
            salt,
            admin: false,
            enabled: true,
            storageQuotaBytes: Number.isFinite(defaultQuotaBytes) && defaultQuotaBytes >= 0 ? Math.floor(defaultQuotaBytes) : undefined,
            ...initialSeen,
        };

        await storage.setItem(toKey(handle), newUser);
        await ensurePublicDirectoriesExist();
        const directories = getUserDirectories(handle);
        await checkForNewContent([directories], [CONTENT_TYPES.SETTINGS]);

        setSessionUser(request.session, newUser);
        console.info('Registration successful:', newUser.handle, 'from', ip, 'at', new Date().toLocaleString());
        return response.json({ handle: newUser.handle });
    } catch (error) {
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        if (error instanceof RateLimiterRes) {
            console.warn('Registration failed: Rate limited from', getIpAddress(request, PREFER_REAL_IP_HEADER));
            return retryAfter(response, error).status(429).send({ error: 'Too many attempts. Try again later.' });
        }

        console.error('Registration failed:', error);
        return response.sendStatus(500);
    }
});

router.get('/oauth/start/:provider', async (request, response) => {
    try {
        const ip = getIpAddress(request, PREFER_REAL_IP_HEADER);
        await oauthStartLimiter.consume(ip);

        const provider = String(request.params.provider || '').toLowerCase();
        if (!['github', 'discord'].includes(provider)) {
            return redirectToLoginWithError(response, 'unsupported_provider');
        }

        if (!request.session) {
            return response.sendStatus(500);
        }

        const settings = await getAdminSettings();
        const providerSettings = getOAuthProviderSettings(provider, settings);
        if (!providerSettings?.enabled || !providerSettings?.clientId || !providerSettings?.clientSecret) {
            return redirectToLoginWithError(response, 'provider_not_configured');
        }

        const state = crypto.randomBytes(24).toString('hex');
        const now = Date.now();
        const rawSafeRedirect = sanitizeLocalRedirectPath(request.query.redirect);
        const safeRedirect = rawSafeRedirect && rawSafeRedirect.length <= MAX_OAUTH_REDIRECT_LENGTH
            ? rawSafeRedirect
            : null;

        const existingStates = Array.isArray(request.session.oauthStates)
            ? request.session.oauthStates.filter(item =>
                item
                && typeof item === 'object'
                && typeof item.state === 'string'
                && typeof item.provider === 'string'
                && Number.isFinite(item.issuedAt)
                && now - item.issuedAt <= OAUTH_STATE_TTL_MS,
            )
            : [];
        existingStates.push({ state, provider, issuedAt: now, redirect: safeRedirect });
        if (existingStates.length > MAX_SESSION_OAUTH_STATES) {
            existingStates.splice(0, existingStates.length - MAX_SESSION_OAUTH_STATES);
        }
        request.session.oauthStates = existingStates;

        const callbackUri = `${getRequestBaseUrl(request)}/api/users/oauth/callback/${provider}`;

        if (provider === 'github') {
            const authUrl = new URL('https://github.com/login/oauth/authorize');
            authUrl.searchParams.set('client_id', providerSettings.clientId);
            authUrl.searchParams.set('redirect_uri', callbackUri);
            authUrl.searchParams.set('scope', 'read:user user:email');
            authUrl.searchParams.set('state', state);
            return response.redirect(authUrl.toString());
        }

        const authUrl = new URL('https://discord.com/api/oauth2/authorize');
        const configuredScopes = Array.isArray(providerSettings.scopes) ? providerSettings.scopes : [];
        const scopes = new Set(['identify']);
        for (const scope of configuredScopes) {
            const normalizedScope = String(scope || '').trim().toLowerCase();
            if (normalizedScope && normalizedScope !== 'identify') {
                scopes.add(normalizedScope);
            }
        }

        if (providerSettings.requireGuildMembership) {
            scopes.add('guilds');
            if ((providerSettings.requiredRoleIds || []).length > 0) {
                scopes.add('guilds.members.read');
            }
        }

        authUrl.searchParams.set('response_type', 'code');
        authUrl.searchParams.set('client_id', providerSettings.clientId);
        authUrl.searchParams.set('redirect_uri', callbackUri);
        authUrl.searchParams.set('scope', Array.from(scopes).join(' '));
        authUrl.searchParams.set('state', state);
        return response.redirect(authUrl.toString());
    } catch (error) {
        if (error instanceof RateLimiterRes) {
            console.warn('OAuth start failed: Rate limited from', getIpAddress(request, PREFER_REAL_IP_HEADER));
            return retryAfter(response, error).status(429).send({ error: 'Too many attempts. Try again later.' });
        }
        console.error('OAuth start failed:', error);
        return redirectToLoginWithError(response, 'oauth_start_failed');
    }
});

router.get('/oauth/callback/:provider', async (request, response) => {
    try {
        const provider = String(request.params.provider || '').toLowerCase();
        const code = String(request.query.code || '');
        const state = String(request.query.state || '');

        if (!['github', 'discord'].includes(provider) || !code || !state) {
            return redirectToLoginWithError(response, 'oauth_invalid_callback');
        }

        if (!request.session) {
            return response.sendStatus(500);
        }

        const now = Date.now();
        const sessionStates = Array.isArray(request.session.oauthStates)
            ? request.session.oauthStates.filter(item =>
                item
                && typeof item === 'object'
                && typeof item.state === 'string'
                && typeof item.provider === 'string'
                && Number.isFinite(item.issuedAt)
                && now - item.issuedAt <= OAUTH_STATE_TTL_MS,
            )
            : [];
        const sessionStateIndex = sessionStates.findIndex(entry => timingSafeStringEqual(entry.state, state));
        if (sessionStateIndex === -1) {
            if (sessionStates.length > 0) {
                request.session.oauthStates = sessionStates;
            } else {
                delete request.session.oauthStates;
            }
            return redirectToLoginWithError(response, 'oauth_state_mismatch');
        }

        const matchedState = sessionStates[sessionStateIndex];
        const remainingStates = sessionStates.filter((_, idx) => idx !== sessionStateIndex);
        if (remainingStates.length > 0) {
            request.session.oauthStates = remainingStates;
        } else {
            delete request.session.oauthStates;
        }

        if (matchedState.provider !== provider) {
            return redirectToLoginWithError(response, 'oauth_state_mismatch');
        }

        const settings = await getAdminSettings();
        const providerSettings = getOAuthProviderSettings(provider, settings);
        if (!providerSettings?.enabled || !providerSettings?.clientId || !providerSettings?.clientSecret) {
            return redirectToLoginWithError(response, 'provider_not_configured');
        }

        const callbackUri = `${getRequestBaseUrl(request)}/api/users/oauth/callback/${provider}`;

        let accessToken = '';
        if (provider === 'github') {
            const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Accept': 'application/json',
                },
                body: JSON.stringify({
                    client_id: providerSettings.clientId,
                    client_secret: providerSettings.clientSecret,
                    code,
                    redirect_uri: callbackUri,
                }),
            });

            if (!tokenRes.ok) {
                return redirectToLoginWithError(response, 'oauth_token_failed');
            }

            const tokenData = await tokenRes.json();
            accessToken = String(tokenData.access_token || '');
        } else {
            const tokenRes = await fetch('https://discord.com/api/oauth2/token', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                },
                body: new URLSearchParams({
                    client_id: providerSettings.clientId,
                    client_secret: providerSettings.clientSecret,
                    grant_type: 'authorization_code',
                    code,
                    redirect_uri: callbackUri,
                }).toString(),
            });

            if (!tokenRes.ok) {
                return redirectToLoginWithError(response, 'oauth_token_failed');
            }

            const tokenData = await tokenRes.json();
            accessToken = String(tokenData.access_token || '');
        }

        if (!accessToken) {
            return redirectToLoginWithError(response, 'oauth_token_empty');
        }

        let profile = null;
        if (provider === 'github') {
            profile = await fetchGitHubProfile(accessToken);
        } else {
            const profileRes = await fetch('https://discord.com/api/users/@me', {
                headers: { 'Authorization': `Bearer ${accessToken}` },
            });

            if (!profileRes.ok) {
                return redirectToLoginWithError(response, 'oauth_profile_failed');
            }

            profile = await profileRes.json();
        }

        if (!profile?.id) {
            return redirectToLoginWithError(response, 'oauth_profile_failed');
        }

        if (provider === 'discord') {
            const membership = await validateDiscordGuildMembership(accessToken, providerSettings);
            if (!membership.ok) {
                return redirectToLoginWithError(response, 'discord_guild_check_failed');
            }
        }

        let user = await findUserByOAuth(provider, String(profile.id));

        if (!user) {
            if (!providerSettings.allowAutoCreate) {
                return redirectToLoginWithError(response, 'oauth_user_not_linked');
            }

            user = await createUserFromOAuth(provider, profile, settings);
        } else if (!user.enabled) {
            return redirectToLoginWithError(response, 'oauth_user_disabled');
        }

        if (!user.oauth || !user.oauth[provider] || String(user.oauth[provider].id) !== String(profile.id)) {
            user.oauth = user.oauth || {};
            user.oauth[provider] = provider === 'github'
                ? {
                    id: String(profile.id),
                    login: String(profile.login || ''),
                    email: String(profile.email || ''),
                }
                : {
                    id: String(profile.id),
                    username: String(profile.username || ''),
                    email: String(profile.email || ''),
                };
            await storage.setItem(toKey(user.handle), user);
        }

        setSessionUser(request.session, user);
        return response.redirect(matchedState.redirect || '/');
    } catch (error) {
        if (isForwardedStorageError(error)) {
            return response.status(503).json({ error: 'storage_read_only', message: error.message });
        }
        console.error('OAuth callback failed:', error);
        return redirectToLoginWithError(response, 'oauth_callback_failed');
    }
});

router.post('/list', parseAccountBody, async (_request, response) => {
    try {
        if (isDiscreetLoginEnabled()) {
            return response.sendStatus(204);
        }

        /** @type {import('../users.js').User[]} */
        const users = await storage.values(x => x.key.startsWith(KEY_PREFIX));

        /** @type {Promise<import('../users.js').UserViewModel>[]} */
        const viewModelPromises = users
            .filter(x => x.enabled)
            .map(user => new Promise(async (resolve) => {
                getUserAvatar(user.handle).then(avatar =>
                    resolve({
                        handle: user.handle,
                        name: user.name,
                        created: user.created,
                        avatar: avatar,
                        password: !!user.password,
                        oauthProviders: Object.keys(user.oauth || {}),
                    }),
                );
            }));

        const viewModels = await Promise.all(viewModelPromises);
        viewModels.sort((x, y) => (x.created ?? 0) - (y.created ?? 0));
        return response.json(viewModels);
    } catch (error) {
        console.error('User list failed:', error);
        return response.sendStatus(500);
    }
});

router.post('/login', parseAccountBody, async (request, response) => {
    try {
        if (!request.body.handle) {
            console.warn('Login failed: Missing required fields');
            return response.status(400).json({ error: 'Missing required fields' });
        }

        const ip = getIpAddress(request, PREFER_REAL_IP_HEADER);
        await loginLimiter.consume(ip);

        /** @type {import('../users.js').User} */
        const user = await storage.getItem(toKey(request.body.handle));

        if (!user) {
            console.error('Login failed: User', request.body.handle, 'not found');
            return response.status(403).json({ error: 'Incorrect credentials' });
        }

        if (!user.enabled) {
            console.warn('Login failed: User', user.handle, 'is disabled');
            return response.status(403).json({ error: 'User is disabled' });
        }

        // OAuth-bound accounts are created without a password. An empty
        // password field must NOT satisfy them — that would make every
        // OAuth account trivially impersonable via the password path
        // (handle-guessing + any password). Only a locally-set password
        // may pass the password check; OAuth login goes through
        // /oauth/start instead. Same generic error as an unknown user
        // so the response leaks nothing about how the account authenticates.
        if (user.oauth && !user.password) {
            console.warn('Login failed: Password login rejected for OAuth-bound user', user.handle);
            return response.status(403).json({ error: 'Incorrect credentials' });
        }

        if (!user.password && hasProxyForwardingHeaders(request)) {
            console.warn('Login failed: Refusing passwordless login for proxied request on account', user.handle);
            return response.status(403).json({
                error: 'Password login is required when accessing Luker through a reverse proxy. Use account recovery to set a password.',
                code: 'proxy_password_required',
            });
        }

        if (user.password && user.password !== getPasswordHash(request.body.password, user.salt)) {
            console.warn('Login failed: Incorrect password for', user.handle);
            return response.status(403).json({ error: 'Incorrect credentials' });
        }

        if (!request.session) {
            console.error('Session not available');
            return response.sendStatus(500);
        }

        // A successful login does not count as an attempt. Earlier failed attempts from this address still do.
        await loginLimiter.reward(ip, 1);
        setSessionUser(request.session, user);
        console.info('Login successful:', user.handle, 'from', ip, 'at', new Date().toLocaleString());
        return response.json({ handle: user.handle });
    } catch (error) {
        if (error instanceof RateLimiterRes) {
            console.error('Login failed: Rate limited from', getIpAddress(request, PREFER_REAL_IP_HEADER));
            return retryAfter(response, error).status(429).send({ error: 'Too many attempts. Try again later or recover your password.' });
        }

        console.error('Login failed:', error);
        return response.sendStatus(500);
    }
});

router.post('/recover-step1', parseAccountBody, async (request, response) => {
    try {
        if (!request.body.handle) {
            console.warn('Recover step 1 failed: Missing required fields');
            return response.status(400).json({ error: 'Missing required fields' });
        }

        const ip = getIpAddress(request, PREFER_REAL_IP_HEADER);
        await recoverLimiter.consume(ip);

        /** @type {import('../users.js').User} */
        const user = await storage.getItem(toKey(request.body.handle));

        if (!user) {
            console.error('Recover step 1 failed: User', request.body.handle, 'not found');
            return response.status(404).json({ error: 'User not found' });
        }

        if (!user.enabled) {
            console.error('Recover step 1 failed: User', user.handle, 'is disabled');
            return response.status(403).json({ error: 'User is disabled' });
        }

        const mfaCode = generateRecoveryCode();
        console.log();
        console.log(color.blue(`${user.name}, your password recovery code is: `) + color.magenta(mfaCode));
        console.log();
        MFA_CACHE.set(user.handle, {
            code: mfaCode,
            attemptsLeft: RECOVER_POINTS > 0 ? RECOVER_POINTS : Infinity,
            userCreated: user.created,
        });
        return response.sendStatus(204);
    } catch (error) {
        if (error instanceof RateLimiterRes) {
            console.error('Recover step 1 failed: Rate limited from', getIpAddress(request, PREFER_REAL_IP_HEADER));
            return retryAfter(response, error).status(429).send({ error: 'Too many attempts. Try again later or contact your admin.' });
        }

        console.error('Recover step 1 failed:', error);
        return response.sendStatus(500);
    }
});

router.post('/recover-step2', parseAccountBody, async (request, response) => {
    try {
        if (!request.body.handle || !request.body.code) {
            console.warn('Recover step 2 failed: Missing required fields');
            return response.status(400).json({ error: 'Missing required fields' });
        }

        /** @type {import('../users.js').User} */
        const user = await storage.getItem(toKey(request.body.handle));
        const ip = getIpAddress(request, PREFER_REAL_IP_HEADER);
        const rateLimit = await recoverLimiter.get(ip);

        if (rateLimit !== null && rateLimit.consumedPoints > recoverLimiter.points) {
            throw rateLimit;
        }

        if (!user) {
            console.error('Recover step 2 failed: User', request.body.handle, 'not found');
            return response.status(404).json({ error: 'User not found' });
        }

        if (!user.enabled) {
            console.warn('Recover step 2 failed: User', user.handle, 'is disabled');
            return response.status(403).json({ error: 'User is disabled' });
        }

        /** @type {{code: string, attemptsLeft: number, userCreated?: number}|undefined} */
        const recovery = MFA_CACHE.get(user.handle);

        if (recovery && recovery.userCreated !== user.created) {
            MFA_CACHE.remove(user.handle);
            console.warn('Recover step 2 failed: Stale recovery code for recreated handle', user.handle);
            return response.status(403).json({ error: 'Incorrect code' });
        }

        if (!recovery || request.body.code !== recovery.code) {
            // A code is good for a limited number of attempts, wherever they come from. After that a new one has to be requested.
            if (recovery && --recovery.attemptsLeft <= 0) {
                MFA_CACHE.remove(user.handle);
                console.warn('Recover step 2 failed: Too many incorrect codes for', user.handle, '- the recovery code was discarded');
            }
            await recoverLimiter.consume(ip);
            console.warn('Recover step 2 failed: Incorrect code');
            return response.status(403).json({ error: 'Incorrect code' });
        }

        if (request.body.newPassword) {
            const salt = getPasswordSalt();
            user.password = getPasswordHash(request.body.newPassword, salt);
            user.salt = salt;
        } else {
            user.password = '';
            user.salt = '';
        }

        endAllUserSessions(user);
        evictDefaultAiUser(user.handle);
        await storage.setItem(toKey(user.handle), user);

        if (request.session && request.session.handle === user.handle) {
            request.session.version = getAccountVersion(user);
        }

        await recoverLimiter.delete(ip);
        MFA_CACHE.remove(user.handle);
        return response.sendStatus(204);
    } catch (error) {
        if (error instanceof RateLimiterRes) {
            console.error('Recover step 2 failed: Rate limited from', getIpAddress(request, PREFER_REAL_IP_HEADER));
            return retryAfter(response, error).status(429).send({ error: 'Too many attempts. Try again later or contact your admin.' });
        }

        console.error('Recover step 2 failed:', error);
        return response.sendStatus(500);
    }
});

/**
 * RFC 8628 Section 3.1/3.2 — Device Authorization Endpoint.
 * Accepts both `application/x-www-form-urlencoded` and `application/json`.
 */
router.post('/device-auth/authorize', parseAccountBody, async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Pragma', 'no-cache');
    try {
        const ip = getIpAddress(request, PREFER_REAL_IP_HEADER);
        await deviceAuthStartLimiter.consume(ip);

        const body = request.body && typeof request.body === 'object' ? request.body : {};
        const result = defaultDeviceAuthManager.startAuthorization({
            baseUrl: getRequestBaseUrl(request),
            clientId: body.client_id,
            clientName: body.client_name,
            scope: body.scope,
            label: body.label,
            expiresInDays: body.expires_in_days ?? body.expiresInDays ?? null,
            requestIp: ip,
            userAgent: request.get('user-agent') || '',
        });
        return response.status(200).json(result);
    } catch (error) {
        if (error instanceof RateLimiterRes) {
            return retryAfter(response, error).status(429).json({
                error: 'slow_down',
                error_description: 'Too many device authorization requests from this IP. Try again later.',
            });
        }
        if (error?.oauthError) {
            const status = Number.isInteger(error.httpStatus) ? error.httpStatus : 400;
            return response.status(status).json({
                error: error.oauthError,
                error_description: error.message,
            });
        }
        console.error('Device authorization start failed:', error);
        return response.status(500).json({
            error: 'server_error',
            error_description: 'Failed to initiate device authorization.',
        });
    }
});

/**
 * RFC 8628 Section 3.4/3.5 — Device Access Token Endpoint.
 * Accepts both `application/x-www-form-urlencoded` and `application/json`.
 */
router.post('/device-auth/token', parseAccountBody, async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Pragma', 'no-cache');
    try {
        const ip = getIpAddress(request, PREFER_REAL_IP_HEADER);
        await deviceAuthPollLimiter.consume(ip);

        const body = request.body && typeof request.body === 'object' ? request.body : {};
        const outcome = defaultDeviceAuthManager.pollToken({
            grantType: body.grant_type,
            deviceCode: body.device_code,
            clientId: body.client_id,
        });
        return response.status(outcome.httpStatus).json(outcome.body);
    } catch (error) {
        if (error instanceof RateLimiterRes) {
            return retryAfter(response, error).status(429).json({
                error: 'slow_down',
                error_description: 'Too many token polling requests from this IP. Slow down.',
            });
        }
        console.error('Device token poll failed:', error);
        return response.status(500).json({
            error: 'server_error',
            error_description: 'Failed to process device token request.',
        });
    }
});
