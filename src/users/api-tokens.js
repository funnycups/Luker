import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';

import storage from 'node-persist';

import { DEFAULT_USER } from '../constants.js';
import { InvalidArgumentError } from '../storage/errors.js';
import { getUserDirectories } from './directories.js';
import { toKey } from './storage.js';

export const API_TOKEN_PREFIX = 'lkr_';
// downstream-limit(storage): bound PAT labels stored in global node-persist index against unbounded metadata writes
export const MAX_API_TOKEN_LABEL_LENGTH = 128;
// downstream-limit(protocol): ECMA-262 Date maximum timestamp (8.64e15 ms) prevents Infinity -> null JSON coercion
const MAX_ECMA_DATE_MS = 8_640_000_000_000_000;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const TOKEN_KEY_PREFIX = 'api_token:';
const TOKEN_INDEX_PREFIX = 'api_token_index:';
const TOKEN_BODY_REGEX = /^lkr_([a-f0-9]{16})\.([a-f0-9]{64})$/;
// Structural throttle window (60s) avoiding redundant node-persist writes on rapid sequential requests
const LAST_USED_TOUCH_INTERVAL_MS = 60_000;

/** @type {Map<string, Promise<unknown>>} */
const handleWriteQueues = new Map();
/** @type {Map<string, Promise<unknown>>} */
const tokenIoQueues = new Map();

function enqueueHandleWrite(handle, fn) {
    const prev = handleWriteQueues.get(handle) || Promise.resolve();
    const run = prev.catch(() => undefined).then(() => fn());
    const tracked = run.catch(() => undefined).finally(() => {
        if (handleWriteQueues.get(handle) === tracked) {
            handleWriteQueues.delete(handle);
        }
    });
    handleWriteQueues.set(handle, tracked);
    return run;
}

function withTokenIoLock(tokenId, fn) {
    const prev = tokenIoQueues.get(tokenId) || Promise.resolve();
    const run = prev.catch(() => undefined).then(() => fn());
    const tracked = run.catch(() => undefined).finally(() => {
        if (tokenIoQueues.get(tokenId) === tracked) {
            tokenIoQueues.delete(tokenId);
        }
    });
    tokenIoQueues.set(tokenId, tracked);
    return run;
}

function tokenStorageKey(id) {
    return `${TOKEN_KEY_PREFIX}${id}`;
}

function indexStorageKey(handle) {
    return `${TOKEN_INDEX_PREFIX}${handle}`;
}

function hashSecret(secretHex) {
    return crypto.createHash('sha256').update(secretHex, 'utf8').digest('hex');
}

function timingSafeHexEqual(aHex, bHex) {
    if (typeof aHex !== 'string' || typeof bHex !== 'string' || aHex.length !== bHex.length) {
        return false;
    }
    try {
        const aBuf = Buffer.from(aHex, 'hex');
        const bBuf = Buffer.from(bHex, 'hex');
        if (aBuf.length === 0 || aBuf.length !== bBuf.length) {
            return false;
        }
        return crypto.timingSafeEqual(aBuf, bBuf);
    } catch {
        return false;
    }
}

function toPublicTokenRecord(record) {
    return {
        id: record.id,
        label: record.label,
        prefix: record.prefix,
        createdAt: record.createdAt,
        lastUsedAt: record.lastUsedAt ?? null,
        expiresAt: record.expiresAt ?? null,
    };
}

/**
 * Extract a Luker PAT (`lkr_...`) from an HTTP `Authorization` header.
 * Returns `null` when the header is absent or uses a different scheme/prefix
 * (e.g. Basic auth or LAN sync peer tokens).
 *
 * @param {string | undefined} authHeader
 * @returns {string | null}
 */
export function extractLukerBearerToken(authHeader) {
    if (typeof authHeader !== 'string') {
        return null;
    }
    const trimmed = authHeader.trim();
    if (!/^Bearer\s+/i.test(trimmed)) {
        return null;
    }
    const credential = trimmed.replace(/^Bearer\s+/i, '').trim();
    if (!credential.startsWith(API_TOKEN_PREFIX)) {
        return null;
    }
    return credential;
}

/**
 * Create and persist a new Personal Access Token for `handle`.
 * Returns the public metadata plus the one-time plaintext `token`.
 *
 * @param {string} handle
 * @param {{ label?: string, expiresInDays?: number | null }} [options]
 */
export async function createApiToken(handle, { label = '', expiresInDays = null } = {}) {
    if (typeof handle !== 'string' || !handle.trim()) {
        throw new InvalidArgumentError('User handle is required');
    }
    const cleanHandle = handle.trim();
    const cleanLabel = String(label ?? '').trim();
    if (!cleanLabel) {
        throw new InvalidArgumentError('Token label is required');
    }
    if (cleanLabel.length > MAX_API_TOKEN_LABEL_LENGTH) {
        throw new InvalidArgumentError(`Token label must be at most ${MAX_API_TOKEN_LABEL_LENGTH} characters`);
    }

    let expiresAt = null;
    if (expiresInDays !== null && expiresInDays !== undefined && expiresInDays !== '') {
        const days = Number(expiresInDays);
        if (!Number.isFinite(days) || days < 1) {
            throw new InvalidArgumentError('expiresInDays must be a finite number of at least 1 day');
        }
        const deltaMs = Math.round(days * MS_PER_DAY);
        const computed = Date.now() + deltaMs;
        if (!Number.isFinite(deltaMs) || deltaMs <= 0 || !Number.isSafeInteger(computed) || computed > MAX_ECMA_DATE_MS) {
            throw new InvalidArgumentError('expiresInDays exceeds the maximum representable expiration date');
        }
        expiresAt = computed;
    }

    const id = crypto.randomBytes(8).toString('hex');
    const secretHex = crypto.randomBytes(32).toString('hex');
    const plaintext = `${API_TOKEN_PREFIX}${id}.${secretHex}`;
    const record = {
        version: 1,
        id,
        handle: cleanHandle,
        label: cleanLabel,
        prefix: `${API_TOKEN_PREFIX}${id}`,
        tokenHash: hashSecret(secretHex),
        createdAt: Date.now(),
        lastUsedAt: null,
        expiresAt,
    };

    await enqueueHandleWrite(cleanHandle, async () => {
        await withTokenIoLock(id, () => storage.setItem(tokenStorageKey(id), record));
        const existing = await storage.getItem(indexStorageKey(cleanHandle));
        const ids = Array.isArray(existing) ? existing.filter(x => typeof x === 'string' && x !== id) : [];
        ids.push(id);
        await storage.setItem(indexStorageKey(cleanHandle), ids);
    });

    return {
        ...toPublicTokenRecord(record),
        token: plaintext,
    };
}

/**
 * List public metadata for all API tokens owned by `handle` (newest first).
 *
 * @param {string} handle
 */
export async function listApiTokens(handle) {
    if (typeof handle !== 'string' || !handle.trim()) {
        return [];
    }
    const cleanHandle = handle.trim();
    const ids = await storage.getItem(indexStorageKey(cleanHandle));
    if (!Array.isArray(ids) || ids.length === 0) {
        return [];
    }
    const records = await Promise.all(ids.map(id => withTokenIoLock(id, () => storage.getItem(tokenStorageKey(id)))));
    return records
        .filter(rec => rec && typeof rec === 'object' && rec.handle === cleanHandle)
        .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))
        .map(toPublicTokenRecord);
}

/**
 * Revoke a single API token owned by `handle`.
 *
 * @param {string} handle
 * @param {string} tokenId
 * @returns {Promise<boolean>} True if a token was found and revoked
 */
export async function revokeApiToken(handle, tokenId) {
    if (typeof handle !== 'string' || !handle.trim() || typeof tokenId !== 'string' || !/^[a-f0-9]{16}$/.test(tokenId)) {
        return false;
    }
    const cleanHandle = handle.trim();
    return await enqueueHandleWrite(cleanHandle, async () => {
        const removed = await withTokenIoLock(tokenId, async () => {
            const record = await storage.getItem(tokenStorageKey(tokenId));
            if (!record || record.handle !== cleanHandle) {
                return false;
            }
            await storage.removeItem(tokenStorageKey(tokenId));
            return true;
        });
        if (!removed) {
            return false;
        }
        const existing = await storage.getItem(indexStorageKey(cleanHandle));
        if (Array.isArray(existing)) {
            const next = existing.filter(id => id !== tokenId);
            if (next.length === 0) {
                await storage.removeItem(indexStorageKey(cleanHandle));
            } else {
                await storage.setItem(indexStorageKey(cleanHandle), next);
            }
        }
        return true;
    });
}

/**
 * Permanently revoke all API tokens belonging to `handle` (used on account deletion).
 *
 * @param {string} handle
 * @returns {Promise<number>} Number of revoked tokens
 */
export async function revokeAllApiTokensForHandle(handle) {
    if (typeof handle !== 'string' || !handle.trim()) {
        return 0;
    }
    const cleanHandle = handle.trim();
    return await enqueueHandleWrite(cleanHandle, async () => {
        const existing = await storage.getItem(indexStorageKey(cleanHandle));
        const ids = Array.isArray(existing) ? existing.filter(x => typeof x === 'string') : [];
        let removed = 0;
        for (const id of ids) {
            const deleted = await withTokenIoLock(id, async () => {
                const rec = await storage.getItem(tokenStorageKey(id));
                if (rec && rec.handle === cleanHandle) {
                    await storage.removeItem(tokenStorageKey(id));
                    return true;
                }
                return false;
            });
            if (deleted) {
                removed += 1;
            }
        }
        await storage.removeItem(indexStorageKey(cleanHandle));
        return removed;
    });
}

async function touchLastUsed(record) {
    const now = Date.now();
    if (record.lastUsedAt && now - record.lastUsedAt < LAST_USED_TOUCH_INTERVAL_MS) {
        return;
    }
    const live = await storage.getItem(tokenStorageKey(record.id));
    if (!live || live.handle !== record.handle) {
        return;
    }
    await storage.setItem(tokenStorageKey(record.id), { ...live, lastUsedAt: now });
}

/**
 * Verify a Luker PAT (`lkr_...`) from an incoming HTTP request.
 *
 * Returns `{ matched: false }` when the request does not carry a Luker PAT,
 * `{ matched: true, valid: false, reason }` when a Luker PAT is present but
 * invalid/expired/disabled, and `{ matched: true, valid: true, user, tokenId }`
 * on success.
 *
 * @param {import('express').Request} request
 * @param {{ enableAccounts: boolean }} options
 */
export async function resolveUserFromApiToken(request, { enableAccounts }) {
    const raw = extractLukerBearerToken(request?.headers?.authorization);
    if (raw === null) {
        return { matched: false };
    }

    const match = TOKEN_BODY_REGEX.exec(raw);
    if (!match) {
        return { matched: true, valid: false, reason: 'malformed_token' };
    }

    const [, tokenId, secretHex] = match;
    return await withTokenIoLock(tokenId, async () => {
        const record = await storage.getItem(tokenStorageKey(tokenId));
        if (!record || typeof record !== 'object' || typeof record.tokenHash !== 'string' || typeof record.handle !== 'string') {
            return { matched: true, valid: false, reason: 'invalid_token' };
        }

        if (!timingSafeHexEqual(hashSecret(secretHex), record.tokenHash)) {
            return { matched: true, valid: false, reason: 'invalid_token' };
        }

        if (record.expiresAt && Date.now() > Number(record.expiresAt)) {
            return { matched: true, valid: false, reason: 'expired_token' };
        }

        if (!enableAccounts) {
            if (record.handle !== DEFAULT_USER.handle) {
                return { matched: true, valid: false, reason: 'invalid_token' };
            }
            await touchLastUsed(record);
            return {
                matched: true,
                valid: true,
                tokenId: record.id,
                user: {
                    profile: DEFAULT_USER,
                    directories: getUserDirectories(DEFAULT_USER.handle),
                },
            };
        }

        const user = await storage.getItem(toKey(record.handle));
        if (!user || !user.enabled) {
            return { matched: true, valid: false, reason: 'account_disabled' };
        }

        await touchLastUsed(record);
        return {
            matched: true,
            valid: true,
            tokenId: record.id,
            user: {
                profile: user,
                directories: getUserDirectories(record.handle),
            },
        };
    });
}
