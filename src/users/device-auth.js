// SPDX-License-Identifier: AGPL-3.0-or-later

import crypto from 'node:crypto';
import { Buffer } from 'node:buffer';

export const DEVICE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code';
export const DEFAULT_DEVICE_CLIENT_ID = 'luker-cli';
export const DEFAULT_DEVICE_SCOPE = 'full';

// RFC 8628 Section 6.1 recommended unambiguous consonant alphabet
const USER_CODE_ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ';
const USER_CODE_GROUP_LENGTH = 4;
const USER_CODE_GROUPS = 2;

// downstream-limit(protocol): RFC 8628 Section 3.2 short-lived device authorization window (10 minutes)
const DEFAULT_EXPIRES_IN_SECONDS = 600;
const DEFAULT_POLL_INTERVAL_SECONDS = 2;
const SLOW_DOWN_INCREMENT_SECONDS = 2;
// downstream-limit(storage): bound unauthenticated in-memory pending device-auth slots against OOM DoS
const MAX_PENDING_RECORDS = 500;
// downstream-limit(storage): bound untrusted RFC 8628 metadata strings stored in memory per pending slot
const MAX_DEVICE_METADATA_LENGTH = 128;
// downstream-limit(storage): bound HTTP User-Agent string retained in pending device-auth records
const MAX_USER_AGENT_LENGTH = 512;
// downstream-limit(protocol): ECMA-262 Date maximum timestamp (8.64e15 ms) prevents Infinity -> null JSON coercion
const MAX_ECMA_DATE_MS = 8_640_000_000_000_000;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Strip ASCII control characters and surrounding whitespace from untrusted metadata fields.
 *
 * @param {unknown} raw
 * @param {number} [maxLength]
 * @returns {string}
 */
export function sanitizeDeviceMetadata(raw, maxLength = MAX_DEVICE_METADATA_LENGTH) {
    if (typeof raw !== 'string') {
        return '';
    }
    const cleaned = raw.replace(/[\x00-\x1F\x7F]+/g, ' ').replace(/\s+/g, ' ').trim();
    return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
}

/**
 * Normalize a human-entered RFC 8628 `user_code` by removing hyphens/spaces and uppercasing.
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeUserCode(raw) {
    if (typeof raw !== 'string') {
        return '';
    }
    const clean = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (clean.length !== USER_CODE_GROUP_LENGTH * USER_CODE_GROUPS) {
        return '';
    }
    return `${clean.slice(0, USER_CODE_GROUP_LENGTH)}-${clean.slice(USER_CODE_GROUP_LENGTH)}`;
}

/**
 * Validate a relative same-origin redirect path (e.g. `/device-auth?user_code=BCDF-GHJK`)
 * to prevent open redirects after login.
 *
 * @param {unknown} raw
 * @returns {string | null}
 */
export function sanitizeLocalRedirectPath(raw) {
    if (typeof raw !== 'string') {
        return null;
    }
    const trimmed = raw.trim();
    if (!trimmed || !trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
        return null;
    }
    if (/[\x00-\x1F\x7F]/.test(trimmed)) {
        return null;
    }
    try {
        const parsed = new URL(trimmed, 'http://luker.local');
        if (parsed.origin !== 'http://luker.local' || !parsed.pathname.startsWith('/') || parsed.pathname.startsWith('//')) {
            return null;
        }
        return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    } catch {
        return null;
    }
}

function generateUserCode() {
    const chars = [];
    const total = USER_CODE_GROUP_LENGTH * USER_CODE_GROUPS;
    for (let i = 0; i < total; i += 1) {
        chars.push(USER_CODE_ALPHABET[crypto.randomInt(0, USER_CODE_ALPHABET.length)]);
    }
    return `${chars.slice(0, USER_CODE_GROUP_LENGTH).join('')}-${chars.slice(USER_CODE_GROUP_LENGTH).join('')}`;
}

function generateDeviceCode() {
    return crypto.randomBytes(32).toString('hex');
}

function timingSafeEqualString(a, b) {
    const bufA = Buffer.from(String(a ?? ''), 'utf8');
    const bufB = Buffer.from(String(b ?? ''), 'utf8');
    if (bufA.length !== bufB.length) {
        return false;
    }
    return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Build RFC 8414 OAuth 2.0 Authorization Server Metadata for Luker's
 * Device Authorization Grant endpoints.
 *
 * @param {string} baseUrl
 */
export function buildOAuthServerMetadata(baseUrl) {
    const issuer = String(baseUrl || '').replace(/\/+$/, '');
    return {
        issuer,
        device_authorization_endpoint: `${issuer}/api/users/device-auth/authorize`,
        token_endpoint: `${issuer}/api/users/device-auth/token`,
        grant_types_supported: [DEVICE_GRANT_TYPE],
        response_types_supported: [],
        token_endpoint_auth_methods_supported: ['none'],
        scopes_supported: [DEFAULT_DEVICE_SCOPE],
    };
}

/**
 * Create an in-memory RFC 8628 OAuth 2.0 Device Authorization state manager.
 *
 * `client_id` is treated strictly as an untrusted public-client label: it is
 * bound between `/authorize` and `/token` per RFC 8628 Section 3.4 and displayed
 * on the human approval screen, but never bypasses confirmation or elevates privilege.
 *
 * @param {{
 *   expiresInSeconds?: number,
 *   pollIntervalSeconds?: number,
 *   slowDownIncrementSeconds?: number,
 *   maxPendingRecords?: number,
 *   now?: () => number,
 * }} [options]
 */
export function createDeviceAuthManager({
    expiresInSeconds = DEFAULT_EXPIRES_IN_SECONDS,
    pollIntervalSeconds = DEFAULT_POLL_INTERVAL_SECONDS,
    slowDownIncrementSeconds = SLOW_DOWN_INCREMENT_SECONDS,
    maxPendingRecords = MAX_PENDING_RECORDS,
    now = () => Date.now(),
} = {}) {
    /** @type {Map<string, any>} */
    const byDeviceCode = new Map();
    /** @type {Map<string, string>} */
    const deviceCodeByUserCode = new Map();

    function removeRecord(record) {
        if (!record) return;
        byDeviceCode.delete(record.deviceCode);
        if (deviceCodeByUserCode.get(record.userCode) === record.deviceCode) {
            deviceCodeByUserCode.delete(record.userCode);
        }
    }

    function pruneExpired() {
        const current = now();
        for (const record of byDeviceCode.values()) {
            if (current >= record.expiresAt) {
                removeRecord(record);
            }
        }
    }

    function startAuthorization({
        baseUrl,
        clientId = DEFAULT_DEVICE_CLIENT_ID,
        clientName = '',
        scope = DEFAULT_DEVICE_SCOPE,
        label = '',
        expiresInDays = null,
        requestIp = '',
        userAgent = '',
    }) {
        pruneExpired();

        if (byDeviceCode.size >= maxPendingRecords) {
            const err = new Error('Too many pending device authorization requests. Try again shortly.');
            err.oauthError = 'temporarily_unavailable';
            err.httpStatus = 503;
            throw err;
        }

        const cleanClientId = sanitizeDeviceMetadata(clientId) || DEFAULT_DEVICE_CLIENT_ID;
        const cleanClientName = sanitizeDeviceMetadata(clientName) || cleanClientId;
        const cleanScope = sanitizeDeviceMetadata(scope) || DEFAULT_DEVICE_SCOPE;
        const cleanLabel = sanitizeDeviceMetadata(label) || cleanClientName;

        let parsedExpiresDays = null;
        if (expiresInDays !== null && expiresInDays !== undefined && expiresInDays !== '') {
            const num = Number(expiresInDays);
            const deltaMs = Math.round(num * MS_PER_DAY);
            const computed = now() + deltaMs;
            if (!Number.isFinite(num) || num < 1 || !Number.isFinite(deltaMs) || deltaMs <= 0 || !Number.isSafeInteger(computed) || computed > MAX_ECMA_DATE_MS) {
                const err = new Error('expires_in_days must be a finite number of at least 1 day within the valid date range');
                err.oauthError = 'invalid_request';
                throw err;
            }
            parsedExpiresDays = num;
        }

        let userCode = generateUserCode();
        while (deviceCodeByUserCode.has(userCode)) {
            userCode = generateUserCode();
        }
        const deviceCode = generateDeviceCode();
        const createdAt = now();
        const expiresAt = createdAt + expiresInSeconds * 1000;

        const record = {
            deviceCode,
            userCode,
            clientId: cleanClientId,
            clientName: cleanClientName,
            scope: cleanScope,
            label: cleanLabel,
            expiresInDays: parsedExpiresDays,
            requestIp: sanitizeDeviceMetadata(requestIp),
            userAgent: sanitizeDeviceMetadata(userAgent, MAX_USER_AGENT_LENGTH),
            status: 'pending',
            createdAt,
            expiresAt,
            intervalSeconds: pollIntervalSeconds,
            lastPolledAt: 0,
            issued: null,
        };

        byDeviceCode.set(deviceCode, record);
        deviceCodeByUserCode.set(userCode, deviceCode);

        const cleanBase = String(baseUrl || '').replace(/\/+$/, '');
        const verificationUri = `${cleanBase}/device-auth`;
        const verificationUriComplete = `${verificationUri}?user_code=${encodeURIComponent(userCode)}`;

        return {
            device_code: deviceCode,
            user_code: userCode,
            verification_uri: verificationUri,
            verification_uri_complete: verificationUriComplete,
            expires_in: expiresInSeconds,
            interval: pollIntervalSeconds,
        };
    }

    function getPendingByUserCode(rawUserCode) {
        pruneExpired();
        const normalized = normalizeUserCode(rawUserCode);
        if (!normalized) {
            return null;
        }
        const deviceCode = deviceCodeByUserCode.get(normalized);
        if (!deviceCode) {
            return null;
        }
        const record = byDeviceCode.get(deviceCode);
        if (!record) {
            return null;
        }
        const current = now();
        if (current >= record.expiresAt) {
            removeRecord(record);
            return null;
        }
        return {
            user_code: record.userCode,
            client_id: record.clientId,
            client_name: record.clientName,
            scope: record.scope,
            label: record.label,
            expires_in_days: record.expiresInDays,
            request_ip: record.requestIp,
            user_agent: record.userAgent,
            status: record.status,
            created_at: record.createdAt,
            expires_at: record.expiresAt,
            expires_in: Math.max(0, Math.ceil((record.expiresAt - current) / 1000)),
        };
    }

    function approveByUserCode(rawUserCode, issuedPayload) {
        pruneExpired();
        const normalized = normalizeUserCode(rawUserCode);
        if (!normalized) {
            return { ok: false, reason: 'not_found' };
        }
        const deviceCode = deviceCodeByUserCode.get(normalized);
        const record = deviceCode ? byDeviceCode.get(deviceCode) : null;
        if (!record) {
            return { ok: false, reason: 'not_found' };
        }
        if (now() >= record.expiresAt) {
            removeRecord(record);
            return { ok: false, reason: 'expired' };
        }
        if (record.status !== 'pending') {
            return { ok: false, reason: 'already_resolved', status: record.status };
        }
        record.status = 'approved';
        record.issued = {
            access_token: issuedPayload.token,
            token_type: 'Bearer',
            scope: record.scope,
            token_id: issuedPayload.id,
            handle: issuedPayload.handle,
            is_admin: Boolean(issuedPayload.isAdmin),
            ...(issuedPayload.expiresAt
                ? { expires_in: Math.max(1, Math.floor((Number(issuedPayload.expiresAt) - now()) / 1000)) }
                : {}),
        };
        return {
            ok: true,
            user_code: record.userCode,
            client_id: record.clientId,
            client_name: record.clientName,
            token_id: issuedPayload.id,
        };
    }

    function denyByUserCode(rawUserCode) {
        pruneExpired();
        const normalized = normalizeUserCode(rawUserCode);
        if (!normalized) {
            return { ok: false, reason: 'not_found' };
        }
        const deviceCode = deviceCodeByUserCode.get(normalized);
        const record = deviceCode ? byDeviceCode.get(deviceCode) : null;
        if (!record) {
            return { ok: false, reason: 'not_found' };
        }
        if (now() >= record.expiresAt) {
            removeRecord(record);
            return { ok: false, reason: 'expired' };
        }
        if (record.status !== 'pending') {
            return { ok: false, reason: 'already_resolved', status: record.status };
        }
        record.status = 'denied';
        record.issued = null;
        return { ok: true, user_code: record.userCode };
    }

    function pollToken({ grantType, deviceCode, clientId = '' }) {
        pruneExpired();

        if (grantType !== DEVICE_GRANT_TYPE) {
            return {
                httpStatus: 400,
                body: {
                    error: 'unsupported_grant_type',
                    error_description: `grant_type must be "${DEVICE_GRANT_TYPE}"`,
                },
            };
        }

        const rawCode = typeof deviceCode === 'string' ? deviceCode.trim() : '';
        if (!rawCode) {
            return {
                httpStatus: 400,
                body: {
                    error: 'invalid_request',
                    error_description: 'device_code is required',
                },
            };
        }

        const record = byDeviceCode.get(rawCode);
        if (!record || !timingSafeEqualString(record.deviceCode, rawCode)) {
            return {
                httpStatus: 400,
                body: {
                    error: 'expired_token',
                    error_description: 'The device code is invalid, already consumed, or expired.',
                },
            };
        }

        const current = now();
        if (current >= record.expiresAt) {
            removeRecord(record);
            return {
                httpStatus: 400,
                body: {
                    error: 'expired_token',
                    error_description: 'The device code has expired.',
                },
            };
        }

        const cleanClientId = sanitizeDeviceMetadata(clientId);
        if (!cleanClientId) {
            return {
                httpStatus: 400,
                body: {
                    error: 'invalid_request',
                    error_description: 'client_id is required for device token requests.',
                },
            };
        }
        if (cleanClientId !== record.clientId) {
            return {
                httpStatus: 400,
                body: {
                    error: 'invalid_grant',
                    error_description: 'client_id does not match the device authorization request.',
                },
            };
        }

        if (record.status === 'denied') {
            removeRecord(record);
            return {
                httpStatus: 400,
                body: {
                    error: 'access_denied',
                    error_description: 'The user denied the authorization request.',
                },
            };
        }

        if (record.status === 'approved' && record.issued) {
            const payload = { ...record.issued };
            // One-time retrieval: immediately erase plaintext access_token from memory.
            record.issued = null;
            removeRecord(record);
            return {
                httpStatus: 200,
                body: payload,
            };
        }

        // RFC 8628 Section 3.5: enforce minimum polling interval with `slow_down`
        if (record.lastPolledAt > 0 && current - record.lastPolledAt < record.intervalSeconds * 1000) {
            record.intervalSeconds += slowDownIncrementSeconds;
            record.lastPolledAt = current;
            return {
                httpStatus: 400,
                body: {
                    error: 'slow_down',
                    error_description: `Polling too quickly; wait at least ${record.intervalSeconds} seconds between requests.`,
                    interval: record.intervalSeconds,
                },
            };
        }

        record.lastPolledAt = current;
        return {
            httpStatus: 400,
            body: {
                error: 'authorization_pending',
                error_description: 'The authorization request is still pending user approval.',
            },
        };
    }

    function clear() {
        byDeviceCode.clear();
        deviceCodeByUserCode.clear();
    }

    return {
        startAuthorization,
        getPendingByUserCode,
        approveByUserCode,
        denyByUserCode,
        pollToken,
        clear,
    };
}

export const defaultDeviceAuthManager = createDeviceAuthManager();
