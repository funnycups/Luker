/**
 * When applied, this middleware will ensure the request contains the required header for basic authentication and only
 * allow access to the endpoint after successful authentication.
 */
import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import path from 'node:path';
import storage from 'node-persist';
import { RateLimiterMemory, RateLimiterRes } from 'rate-limiter-flexible';
import { getAllUserHandles, toKey, getPasswordHash, getPasswordSalt } from '../users.js';
import { getConfigValue, safeReadFileSync } from '../util.js';
import { LAN_MIGRATION_PATH_PREFIX } from '../lan-migration.js';
import { getIpAddress } from '../express-common.js';
import { extractLukerBearerToken } from '../users/api-tokens.js';

const PER_USER_BASIC_AUTH = !!getConfigValue('perUserBasicAuth', false, 'boolean');
const ENABLE_ACCOUNTS = !!getConfigValue('enableUserAccounts', false, 'boolean');
const PREFER_REAL_IP_HEADER = !!getConfigValue('rateLimiting.preferRealIpHeader', false, 'boolean');
const BASIC_AUTH_ATTEMPTS = getConfigValue('rateLimiting.basicAuthMaxAttempts', 5, 'number');
const LAN_MIGRATION_TRANSFER_PATH_PATTERN = new RegExp(`^${LAN_MIGRATION_PATH_PREFIX}[a-f0-9]{64}$`, 'i');

/**
 * LAN-sync session endpoints carry their own bearer token (issued by
 * `src/sync/session.js`) and therefore bypass HTTP basic auth. The
 * `/api/sync/v1/health` probe reports only the protocol version and is
 * open as well, so a peer can check compatibility before pairing.
 *
 * `/api/sync/v1/session/offer` ISSUES tokens. It bypasses basic auth only
 * when it carries the one-time pairing code (`X-Sync-Pair-Code`) or the
 * shared peer secret (`X-Sync-Peer-Secret`); the route authenticates that
 * credential against the peer registry itself.
 */
const SYNC_SESSION_GET_PATH_PATTERN = /^\/api\/sync\/v1\/session\/(?:manifest\/?|object\/[a-f0-9]{40})$/i;
const SYNC_SESSION_POST_PATH_PATTERN = /^\/api\/sync\/v1\/session\/(?:object|ref|notify|close)\/?$/i;
const SYNC_OFFER_PATH_PATTERN = /^\/api\/sync\/v1\/session\/offer\/?$/i;
const SYNC_HEALTH_PATH_PATTERN = /^\/api\/sync\/v1\/health\/?$/i;
const OAUTH_METADATA_PATH_PATTERN = /^\/\.well-known\/oauth-authorization-server$/i;
const DEVICE_AUTH_PUBLIC_POST_PATH_PATTERN = /^\/api\/users\/device-auth\/(?:authorize|token)\/?$/i;
const BEARER_TOKEN_PATTERN = /^Bearer\s+[a-f0-9]{64}$/i;
const SYNC_PEER_CREDENTIAL_HEADERS = ['x-sync-peer-secret', 'x-sync-pair-code', 'x-sync-pair-short-token'];

const basicAuthLimiter = new RateLimiterMemory({
    points: BASIC_AUTH_ATTEMPTS > 0 ? BASIC_AUTH_ATTEMPTS : Number.MAX_SAFE_INTEGER,
    duration: 60,
});

/**
 * Determine whether a request should skip the Basic Auth challenge because
 * an alternative auth boundary applies (LAN-sync bearer tokens, LAN
 * migration one-shot links, etc.).
 */
export function isBasicAuthExemptRequest(request) {
    // Luker Personal Access Tokens (`Authorization: Bearer lkr_...`) authenticate
    // directly in `setUserDataMiddleware`, which runs immediately after this
    // middleware and rejects invalid/expired tokens with 401 before any route.
    if (extractLukerBearerToken(request?.headers?.authorization) !== null) {
        return true;
    }

    const requestPath = typeof request?.path === 'string'
        ? request.path
        : String(request?.originalUrl || '').split('?')[0];
    const method = String(request?.method || '').toUpperCase();

    if (method === 'GET' && SYNC_HEALTH_PATH_PATTERN.test(requestPath)) return true;

    // RFC 8414 metadata discovery and RFC 8628 device authorization handshake
    // endpoints are stateless/rate-limited bootstrap routes invoked before a
    // client has obtained a PAT. Browser approval (`/device-auth` and
    // `/api/users/device-auth/{pending,approve,deny}`) stays behind BasicAuth.
    if (method === 'GET' && OAUTH_METADATA_PATH_PATTERN.test(requestPath)) return true;
    if (method === 'POST' && DEVICE_AUTH_PUBLIC_POST_PATH_PATTERN.test(requestPath)) return true;

    // LAN-sync session endpoints carry their own bearer token, so they
    // bypass basic auth on both GET (manifest, object fetch) and POST
    // (object upload, ref update, close). Other HTTP methods on sync
    // paths still fall through to the basic-auth gate below. An offer
    // passes only with a pairing credential, which the route verifies.
    if (method === 'POST' && SYNC_OFFER_PATH_PATTERN.test(requestPath)) {
        const headers = request?.headers || {};
        return SYNC_PEER_CREDENTIAL_HEADERS.some(name => typeof headers[name] === 'string' && headers[name].trim().length > 0);
    }
    if (
        (method === 'GET' && SYNC_SESSION_GET_PATH_PATTERN.test(requestPath))
        || (method === 'POST' && SYNC_SESSION_POST_PATH_PATTERN.test(requestPath))
    ) {
        const auth = request?.headers?.authorization;
        return typeof auth === 'string' && BEARER_TOKEN_PATTERN.test(auth.trim());
    }

    // LAN-migration transfer URLs are GET-only (one-shot ZIP download).
    if (method !== 'GET') {
        return false;
    }
    return LAN_MIGRATION_TRANSFER_PATH_PATTERN.test(requestPath);
}

/**
 * Validate Basic Auth credentials on a request without sending a response.
 * Used by both the Express middleware and the WS upgrade gate so the WS
 * channel itself can serve as the auth boundary.
 *
 * @param {{ headers: Record<string, any>, ip?: string }} request
 * @returns {Promise<{ ok: boolean, reason?: string, status?: number, retryAfter?: number }>}
 */
const DUMMY_PASSWORD_SALT = getPasswordSalt();

function timingSafeStringEqual(a, b) {
    const hashA = crypto.createHash('sha256').update(String(a ?? ''), 'utf8').digest();
    const hashB = crypto.createHash('sha256').update(String(b ?? ''), 'utf8').digest();
    return crypto.timingSafeEqual(hashA, hashB);
}

export async function tryBasicAuth(request) {
    const ip = request.socket ? getIpAddress(request, PREFER_REAL_IP_HEADER) : (request.ip || 'unknown');

    const basicAuthUserName = getConfigValue('basicAuthUser.username', 'user');
    const basicAuthUserPassword = getConfigValue('basicAuthUser.password', 'password');
    const authHeader = request.headers?.authorization;

    if (!authHeader) {
        return { ok: false, reason: 'missing_authorization', status: 401 };
    }

    const [scheme, credentials] = authHeader.split(' ');

    if (scheme !== 'Basic' || !credentials) {
        return { ok: false, reason: 'invalid_scheme', status: 401 };
    }

    try {
        const rateLimit = await basicAuthLimiter.get(ip);
        if (rateLimit !== null && rateLimit.consumedPoints >= basicAuthLimiter.points) {
            throw rateLimit;
        }

        const usePerUserAuth = PER_USER_BASIC_AUTH && ENABLE_ACCOUNTS;
        const [username, ...passwordParts] = Buffer.from(credentials, 'base64')
            .toString('utf8')
            .split(':');
        const password = passwordParts.join(':');

        if (!usePerUserAuth) {
            const userMatch = timingSafeStringEqual(username, basicAuthUserName);
            const passMatch = timingSafeStringEqual(password, basicAuthUserPassword);
            if (userMatch && passMatch) {
                await basicAuthLimiter.delete(ip);
                return { ok: true };
            }
            await basicAuthLimiter.consume(ip);
            return { ok: false, reason: 'wrong_credentials', status: 401 };
        }

        const userHandles = await getAllUserHandles();
        let matchedUser = null;
        for (const userHandle of userHandles) {
            if (timingSafeStringEqual(username, userHandle)) {
                matchedUser = await storage.getItem(toKey(userHandle));
            }
        }
        const candidateHash = getPasswordHash(password, matchedUser?.salt || DUMMY_PASSWORD_SALT);
        const expectedHash = matchedUser?.password || '';
        const hashMatches = timingSafeStringEqual(candidateHash, expectedHash);
        if (matchedUser && matchedUser.enabled && matchedUser.password && hashMatches) {
            await basicAuthLimiter.delete(ip);
            return { ok: true };
        }
        await basicAuthLimiter.consume(ip);
        return { ok: false, reason: 'wrong_user_credentials', status: 401 };
    } catch (error) {
        if (error instanceof RateLimiterRes) {
            return {
                ok: false,
                reason: 'rate_limited',
                status: 429,
                retryAfter: Math.ceil(error.msBeforeNext / 1000),
            };
        }
        throw error;
    }
}

const basicAuthMiddleware = async function (request, response, callback) {
    // LAN migration tokens are one-time, high-entropy secrets with a short TTL, so this
    // public transfer route can safely rely on the token instead of a second auth challenge.
    if (isBasicAuthExemptRequest(request)) {
        return callback();
    }

    const unauthorizedResponse = (res, reason = 'no_credentials') => {
        console.warn(`[basicAuth] 401 rejected: ${reason} path=${res.req?.path} ip=${res.req?.ip}`);
        const unauthorizedWebpage = safeReadFileSync(path.join(globalThis.DATA_ROOT, '_errors', 'unauthorized.html')) ?? '';
        res.set('WWW-Authenticate', 'Basic realm="Luker", charset="UTF-8"');
        return res.status(401).send(unauthorizedWebpage);
    };

    try {
        const result = await tryBasicAuth(request);
        if (result.ok) {
            return callback();
        }
        if (result.status === 429) {
            console.error('Basic auth failed: Rate limited from', getIpAddress(request, PREFER_REAL_IP_HEADER), request.method, request.originalUrl);
            response.set('Retry-After', String(result.retryAfter ?? 60));
            return response.sendStatus(429);
        }
        return unauthorizedResponse(response, result.reason);
    } catch (error) {
        console.error('Basic auth error:', error);
        return response.sendStatus(500);
    }
};

export default basicAuthMiddleware;
