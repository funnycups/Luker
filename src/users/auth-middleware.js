import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import path from 'node:path';

import ipMatching from 'ip-matching';
import storage from 'node-persist';

import { DEFAULT_USER } from '../constants.js';
import { getIpFromRequest } from '../express-common.js';
import { serverDirectory } from '../server-directory.js';
import { color } from '../util.js';
import {
    getAccountVersion,
    getPasswordHash,
    getPasswordSalt,
    getSessionTimeoutMs,
    isSessionExpired,
    setSessionUser,
} from './crypto.js';
import { getUserDirectories } from './directories.js';
import { getAllUserHandles, toKey } from './storage.js';
import { resolveUserFromApiToken } from './api-tokens.js';
import { sanitizeLocalRedirectPath } from './device-auth.js';

const DUMMY_BASIC_AUTH_SALT = getPasswordSalt();
const PROXY_FORWARDING_HEADERS = [
    'x-forwarded-for',
    'x-real-ip',
    'cf-connecting-ip',
    'x-forwarded-host',
    'x-forwarded-proto',
    'forwarded',
];

export function hasProxyForwardingHeaders(request) {
    const headers = request?.headers;
    if (!headers || typeof headers !== 'object') {
        return false;
    }
    for (const [key, value] of Object.entries(headers)) {
        if (!PROXY_FORWARDING_HEADERS.includes(key.toLowerCase())) {
            continue;
        }
        if (Array.isArray(value)) {
            if (value.some(item => String(item ?? '').trim().length > 0)) {
                return true;
            }
        } else if (typeof value === 'string' && value.trim().length > 0) {
            return true;
        }
    }
    return false;
}

export function timingSafeStringEqual(a, b) {
    const hashA = crypto.createHash('sha256').update(String(a ?? ''), 'utf8').digest();
    const hashB = crypto.createHash('sha256').update(String(b ?? ''), 'utf8').digest();
    return crypto.timingSafeEqual(hashA, hashB);
}

/**
 * Walks the basic-auth credential list without touching the request session.
 * Returns the matching user's profile + directories on success, or null when
 * the credentials do not resolve to an enabled account. I/O errors from the
 * underlying user store still propagate to the caller — the helper does not
 * mask infrastructure faults as auth misses.
 * @param {import('express').Request} request Request object
 * @returns {Promise<{ profile: import('../users.js').User, directories: import('../users.js').UserDirectoryList } | null>}
 */
export async function resolveUserFromBasicAuth(request) {
    const authHeader = request.headers?.authorization;

    if (!authHeader) {
        return null;
    }

    const [scheme, credentials] = authHeader.split(' ');

    if (scheme !== 'Basic' || !credentials) {
        return null;
    }

    const decoded = Buffer.from(credentials, 'base64').toString('utf8');
    const colonIndex = decoded.indexOf(':');
    if (colonIndex === -1) {
        return null;
    }
    const username = decoded.slice(0, colonIndex);
    const password = decoded.slice(colonIndex + 1);

    const userHandles = await getAllUserHandles();
    let matchedUser = null;
    let matchedHandle = '';
    for (const userHandle of userHandles) {
        if (timingSafeStringEqual(username, userHandle)) {
            matchedHandle = userHandle;
            matchedUser = await storage.getItem(toKey(userHandle));
        }
    }
    const candidateHash = getPasswordHash(password, matchedUser?.salt || DUMMY_BASIC_AUTH_SALT);
    const hashMatches = timingSafeStringEqual(candidateHash, matchedUser?.password || '');
    if (matchedUser && matchedUser.enabled && matchedUser.password && hashMatches) {
        return {
            profile: matchedUser,
            directories: getUserDirectories(matchedHandle),
        };
    }

    return null;
}

export function requireLoginMiddleware(request, response, next) {
    if (!request.user) {
        return response.sendStatus(403);
    }

    return next();
}

/**
 * Verifies that the current user is an admin.
 * @param {import('express').Request} request Request object
 * @param {import('express').Response} response Response object
 * @param {import('express').NextFunction} next Next function
 * @returns {any}
 */
export function requireAdminMiddleware(request, response, next) {
    if (!request.user) {
        return response.sendStatus(403);
    }

    if (request.user.profile.admin) {
        return next();
    }

    console.warn('Unauthorized access to admin endpoint:', request.originalUrl);
    return response.sendStatus(403);
}

/**
 * Binds auth middleware and login helpers to a module-evaluation config snapshot.
 * @param {{ enableAccounts: boolean, autheliaAuth: boolean, authentikAuth: boolean, perUserBasicAuth: boolean, trustedProxies: string[] }} userConfig Config snapshot
 */
export function createAuthMiddleware(userConfig) {
    const {
        enableAccounts,
        autheliaAuth,
        authentikAuth,
        perUserBasicAuth,
        trustedProxies,
    } = userConfig;

    /**
     * Checks if the user should be redirected to the login page.
     * @param {import('express').Request} request Request object
     * @returns {boolean} Whether the user should be redirected to the login page
     */
    function shouldRedirectToLogin(request) {
        return enableAccounts && !request.user;
    }

    /**
     * Tries auto-login if there is only one user and it's not password protected.
     * @param {import('express').Request} request Request object
     * @returns {Promise<boolean>} Whether auto-login was performed
     */
    async function singleUserLogin(request) {
        if (!request.session) {
            return false;
        }

        const userHandles = await getAllUserHandles();
        if (userHandles.length === 1) {
            const user = await storage.getItem(toKey(userHandles[0]));
            if (user && !user.password) {
                if (hasProxyForwardingHeaders(request)) {
                    console.warn(color.yellow('Refusing passwordless single-user auto-login for proxied request. Set a password for the account before exposing Luker through a reverse proxy.'));
                    return false;
                }
                setSessionUser(request.session, user);
                return true;
            }
        }
        return false;
    }

    /**
     * Attempts auto-login using an Authelia header.
     * https://www.authelia.com/integration/trusted-header-sso/introduction/
     * @param {import('express').Request} request Request object
     * @returns {Promise<boolean>} Whether auto-login was performed
     */
    async function autheliaUserLogin(request) {
        return headerUserLogin(request, 'Remote-User');
    }

    /**
     * Attempts auto-login using an Authentik header.
     * https://docs.goauthentik.io/add-secure-apps/providers/proxy/forward_auth/
     * @param {import('express').Request} request Request object
     * @returns {Promise<boolean>} Whether auto-login was performed
     */
    async function authentikUserLogin(request) {
        return headerUserLogin(request, 'X-Authentik-Username');
    }

    /**
     * Check if the request can authenticate SSO users based on the trusted proxies configuration and the request's IP address.
     * @param {string} ip The IP address of the request
     * @return {boolean} If the request is from a trusted proxy based on the configuration
     */
    function isRequestFromTrustedProxy(ip) {
        if (!Array.isArray(trustedProxies)) {
            console.warn(color.yellow('sso.trustedProxies is not an array. Please check your config.yaml. SSO auto-login will not work.'));
            return false;
        }

        // Bypass magic value check if the user explicitly configured
        if (trustedProxies.length === 1 && trustedProxies[0] === '*') {
            console.warn(color.yellow('sso.trustedProxies is set to accept all IPs. This is not recommended for production environments.'));
            return true;
        }

        // If the IP is missing or unknown, we can't trust it
        if (!ip || ip === 'unknown') {
            return false;
        }

        // At least one entry in the trusted proxies list must match the request IP for it to be considered trusted
        for (const entry of trustedProxies) {
            try {
                // This will throw if the entry is not a valid IP or CIDR
                const match = ipMatching.getMatch(entry);
                if (ipMatching.matches(ip, match)) {
                    return true;
                }
            } catch (e) {
                continue;
            }
        }

        return false;
    }

    /**
     * Tries auto-login with a given header.
     * @param {import('express').Request} request Request object
     * @param {string} [header='Remote-User'] The header to use for the trusted user
     * @returns {Promise<boolean>} Whether auto-login was performed
     */
    async function headerUserLogin(request, header = 'Remote-User') {
        if (!request.session) {
            return false;
        }

        const remoteUser = request.get(header);
        if (!remoteUser) {
            return false;
        }
        console.debug(`Attempting auto-login for user from header ${header}: ${remoteUser}`);

        const ip = getIpFromRequest(request);
        const isTrusted = isRequestFromTrustedProxy(ip);
        if (!isTrusted) {
            console.warn(color.yellow(`Received ${header} header from untrusted IP ${ip}. Ignoring for auto-login.`));
            return false;
        }

        const userHandles = await getAllUserHandles();
        for (const userHandle of userHandles) {
            if (remoteUser.toLowerCase() === userHandle) {
                const user = await storage.getItem(toKey(userHandle));
                if (user && user.enabled) {
                    setSessionUser(request.session, user);
                    return true;
                }
            }
        }
        return false;
    }

    /**
     * Tries auto-login with basic auth username.
     * @param {import('express').Request} request Request object
     * @returns {Promise<boolean>} Whether auto-login was performed
     */
    async function basicUserLogin(request) {
        if (!request.session) {
            return false;
        }

        const resolved = await resolveUserFromBasicAuth(request);
        if (!resolved) {
            return false;
        }

        setSessionUser(request.session, resolved.profile);
        return true;
    }

    /**
     * Tries auto-login if there is only one user and it's not password protected.
     * or another configured method such authlia or basic
     * @param {import('express').Request} request Request object
     * @param {boolean} basicAuthMode If Basic auth mode is enabled
     * @returns {Promise<boolean>} Whether auto-login was performed
     */
    async function tryAutoLogin(request, basicAuthMode) {
        if (!enableAccounts || request.user || !request.session) {
            return false;
        }

        if (!request.query.noauto) {
            if (await singleUserLogin(request)) {
                return true;
            }

            if (autheliaAuth && await autheliaUserLogin(request)) {
                return true;
            }

            if (authentikAuth && await authentikUserLogin(request)) {
                return true;
            }

            if (basicAuthMode && perUserBasicAuth && await basicUserLogin(request)) {
                return true;
            }
        }

        return false;
    }

    /**
     * Middleware to add user data to the request object.
     * @param {import('express').Request} request Request object
     * @param {import('express').Response} response Response object
     * @param {import('express').NextFunction} next Next function
     */
    async function setUserDataMiddleware(request, response, next) {
        const apiTokenAuth = await resolveUserFromApiToken(request, { enableAccounts });
        if (apiTokenAuth.matched) {
            if (!apiTokenAuth.valid) {
                return response.status(401).json({
                    error: apiTokenAuth.reason || 'invalid_token',
                    message: 'Invalid, expired, or disabled API token.',
                });
            }
            request.user = apiTokenAuth.user;
            request.authMethod = 'bearer';
            request.apiTokenId = apiTokenAuth.tokenId;
            return next();
        }

        // If user accounts are disabled, use the default user
        if (!enableAccounts) {
            const handle = DEFAULT_USER.handle;
            const directories = getUserDirectories(handle);
            request.user = {
                profile: DEFAULT_USER,
                directories: directories,
            };
            return next();
        }

        if (!request.session) {
            console.error('Session not available');
            return response.sendStatus(500);
        }

        // If user accounts are enabled, get the user from the session
        let handle = request.session?.handle;

        // If we have the only user and it's not password protected, use it
        if (!handle) {
            return next();
        }

        /** @type {import('../users.js').User} */
        const user = await storage.getItem(toKey(handle));

        if (!user) {
            console.error('User not found:', handle);
            return next();
        }

        if (!user.enabled) {
            console.error('User is disabled:', handle);
            return next();
        }

        if (Object.hasOwn(request.session, 'version')) {
            if (request.session.version !== getAccountVersion(user)) {
                console.warn('User data has changed since the session was created. Invalidating session for user:', handle);
                request.session.handle = null;
                request.session.csrfToken = null;
                request.session.version = null;
                request.session = null;
                return response.sendStatus(403);
            }
        } else if (!user.password) {
            request.session.version = getAccountVersion(user);
        } else {
            console.warn('Session version is missing for password-protected user. Invalidating session for user:', handle);
            request.session.handle = null;
            request.session.csrfToken = null;
            request.session = null;
            return response.sendStatus(403);
        }

        // The server enforces sessionTimeout itself instead of relying on the cookie expiry alone.
        if (isSessionExpired(request.session, getSessionTimeoutMs())) {
            console.info('Session expired for user:', handle);
            request.session.handle = null;
            request.session.csrfToken = null;
            request.session.version = null;
            request.session.touch = null;
            return next();
        }

        const directories = getUserDirectories(handle);
        request.user = {
            profile: user,
            directories: directories,
        };

        // Touch the session if loading the home page
        if (request.method === 'GET' && request.path === '/') {
            request.session.touch = Date.now();
        }

        return next();
    }

    /**
     * Middleware to host the login page.
     * @param {import('express').Request} request Request object
     * @param {import('express').Response} response Response object
     */
    async function loginPageMiddleware(request, response) {
        const safeRedirect = sanitizeLocalRedirectPath(request?.query?.redirect) || '/';

        if (!enableAccounts) {
            console.log('User accounts are disabled. Redirecting to index page.');
            return response.redirect(safeRedirect);
        }

        try {
            const { basicAuthMode } = globalThis.COMMAND_LINE_ARGS;
            const autoLogin = await tryAutoLogin(request, basicAuthMode);

            if (autoLogin) {
                return response.redirect(safeRedirect);
            }
        } catch (error) {
            console.error('Error during auto-login:', error);
        }

        return response.sendFile('login.html', { root: path.join(serverDirectory, 'public') });
    }

    /**
     * Returns true when the request belongs to an admin, or when user accounts are disabled
     * (single-user mode is implicitly admin).
     * @param {import('express').Request} request Request
     * @returns {boolean}
     */
    function isRequestAdmin(request) {
        if (!enableAccounts) {
            return true;
        }
        return Boolean(request?.user?.profile?.admin);
    }

    return {
        shouldRedirectToLogin,
        tryAutoLogin,
        setUserDataMiddleware,
        loginPageMiddleware,
        isRequestAdmin,
    };
}
