import crypto from 'node:crypto';
import path from 'node:path';

import { Cache } from '../util.js';
import { formatShortToken, SHORT_TOKEN_MAX } from '../../public/scripts/util/lan-pair-code.js';

/**
 * Token TTL for an active LAN-sync session.
 *
 * A token may be consumed many times (one logical sync does many object
 * fetches), unlike the one-shot tokens in `src/lan-migration.js`. Every
 * use renews it, so a session expires only after this long without use.
 */
export const SYNC_SESSION_TTL_MS = 10 * 60 * 1000;

/**
 * Header carrying the shared pairing secret on cross-server
 * `/session/offer` calls. The secret is minted by the peer's
 * `/session/offer` during the pairing-code handshake, embedded in the
 * offer response, and persisted on both sides' peer registry entries. It
 * authenticates every later "Sync now" offer call; see
 * `resolveUserFromPeerSecret` in `src/endpoints/sync.js`.
 */
export const PEER_SECRET_HEADER = 'X-Sync-Peer-Secret';

/**
 * Header carrying a one-time pairing code on the FIRST cross-server
 * `/session/offer` call. The code is minted by `/pair/start`, embedded
 * in the pairing link, and exchanged for a durable peer secret. It has
 * the same 10-minute lifetime as the link itself, so a screenshot of the
 * QR code stops working shortly after pairing.
 */
export const PAIR_CODE_HEADER = 'X-Sync-Pair-Code';

/**
 * Header carrying a one-time 25-bit short pairing token derived from a
 * pairing word code on the FIRST cross-server `/session/offer` call.
 */
export const PAIR_SHORT_TOKEN_HEADER = 'X-Sync-Pair-Short-Token';

/**
 * Pairing codes live as long as the pairing link is documented to be
 * valid. Unlike sync session tokens, they are single-use: the first
 * successful `/session/offer` consumes the code and returns the durable
 * secret the two sides use from then on.
 */
export const PAIR_CODE_TTL_MS = 10 * 60 * 1000;

// downstream-limit(protocol): cryptographic online brute-force bound (5 / 2^25 < 1.5e-7) locking 25-bit one-time pairing short tokens
export const MAX_SHORT_TOKEN_ATTEMPTS = 5;

const PAIRING_CODES = new Cache(PAIR_CODE_TTL_MS);
const SHORT_PAIRING_TOKENS = new Cache(PAIR_CODE_TTL_MS);
const LOCKED_SHORT_TOKENS = new Cache(PAIR_CODE_TTL_MS);

const SESSIONS = new Cache(SYNC_SESSION_TTL_MS);
const TOKEN_PATTERN = /^[a-f0-9]{64}$/i;

function sweepExpiredEntries(cache, now = Date.now()) {
    for (const [key, entry] of cache.cache) {
        if (!entry || entry.expiry <= now) {
            cache.remove(key);
        }
    }
}

/**
 * Coerce arbitrary input to a canonical 64-hex token, or `''` if it
 * isn't one. Lowercased so a hex string typed in either case still hits
 * the same Cache key the issuer stored.
 *
 * @param {unknown} token
 * @returns {string}
 */
function normalizeToken(token) {
    const value = String(token ?? '').trim().toLowerCase();
    return TOKEN_PATTERN.test(value) ? value : '';
}

/**
 * Issue a new sync-session token bound to (handle, peerId).
 *
 * The returned token is a 32-byte hex string. `payload` is stored
 * verbatim (plus `createdAt`/`expiresAt`) and returned by every
 * subsequent `consumeSyncSession` call until it goes unused for the TTL
 * or `closeSyncSession` is invoked.
 *
 * `userRoot` is captured at issue time so token-gated routes never
 * have to look up `getUserDirectories(handle)` again — they would
 * otherwise be at the mercy of the per-handle directory cache, which
 * tests rotate per case. Binding the data root to the session also
 * keeps the protocol simple: a token IS the authority to read/write
 * that one user's shadow repo, no extra plumbing.
 *
 * @param {{ handle: string, peerId: string, userRoot: string, categories?: string[] }} payload
 * @returns {{ token: string, expiresAt: number }}
 */
export function createSyncSession(payload) {
    if (!payload?.handle || !payload?.peerId || !payload?.userRoot) {
        throw new Error('createSyncSession requires handle, peerId, and userRoot');
    }
    sweepExpiredEntries(SESSIONS);
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = Date.now() + SYNC_SESSION_TTL_MS;
    SESSIONS.set(token, { ...payload, userRoot: path.resolve(payload.userRoot), createdAt: Date.now(), expiresAt });
    return { token, expiresAt };
}

/**
 * Look up the payload bound to a session token.
 *
 * Unlike `consumeLanMigrationOffer`, this does NOT remove the token on
 * read — every hit renews it for another `SYNC_SESSION_TTL_MS`, so it
 * stays valid until it goes unused that long or `closeSyncSession` is
 * called. Returns `null` on unknown or
 * malformed tokens so callers can use a straightforward truthy check.
 *
 * @param {string} token
 * @returns {{ handle: string, peerId: string, userRoot: string, categories?: string[], createdAt: number, expiresAt: number } | null}
 */
export function consumeSyncSession(token) {
    const normalized = normalizeToken(token);
    if (!normalized) return null;
    const payload = SESSIONS.get(normalized);
    if (!payload) return null;
    SESSIONS.set(normalized, payload);
    return payload;
}

/**
 * Invalidate a session token immediately. Subsequent consumes return
 * null. Safe to call with unknown or malformed input.
 *
 * @param {string} token
 */
export function closeSyncSession(token) {
    const normalized = normalizeToken(token);
    if (normalized) SESSIONS.remove(normalized);
}

/**
 * Invalidate every session issued for a user data root, optionally scoped to
 * a single peer id. Roots compare in resolved form, as `createSyncSession`
 * stores them.
 *
 * @param {{ userRoot: string, peerId?: string | null }} args
 */
export function closeSyncSessionsFor({ userRoot, peerId = null }) {
    const root = path.resolve(userRoot);
    for (const [token, entry] of SESSIONS.cache) {
        if (entry.value?.userRoot !== root) continue;
        if (peerId != null && entry.value?.peerId !== peerId) continue;
        SESSIONS.remove(token);
    }
}

/**
 * Mint one-time pairing credentials bound to (handle, peerId).
 *
 * When `includeShortToken` is true (default), mints a linked 256-bit pairCode
 * and 25-bit shortToken pointing to the same mutable record so consuming or
 * revoking either invalidates both, while locking the short token on failed
 * guesses leaves the high-entropy pairCode intact. When false, mints and
 * registers only the 256-bit pairCode and returns `shortToken: null`.
 *
 * @param {{ handle: string, peerId: string }} payload
 * @param {{ includeShortToken?: boolean }} [options]
 * @returns {{ pairCode: string, shortToken: string | null }}
 */
export function createPairingCredentials(payload, { includeShortToken = true } = {}) {
    if (!payload?.handle || !payload?.peerId) {
        throw new Error('createPairingCredentials requires handle and peerId');
    }
    const now = Date.now();
    sweepExpiredEntries(PAIRING_CODES, now);
    sweepExpiredEntries(SHORT_PAIRING_TOKENS, now);
    sweepExpiredEntries(LOCKED_SHORT_TOKENS, now);
    const pairCode = crypto.randomBytes(32).toString('hex');
    let shortToken = null;
    if (includeShortToken) {
        do {
            shortToken = formatShortToken(crypto.randomInt(0, SHORT_TOKEN_MAX + 1));
        } while (!shortToken || SHORT_PAIRING_TOKENS.get(shortToken) || LOCKED_SHORT_TOKENS.get(shortToken));
    }

    const record = {
        ...payload,
        pairCode,
        shortToken,
        createdAt: Date.now(),
        failedAttempts: 0,
    };
    PAIRING_CODES.set(pairCode, record);
    if (shortToken) {
        SHORT_PAIRING_TOKENS.set(shortToken, record);
    }
    return { pairCode, shortToken };
}

/**
 * Mint a one-time pairing code bound to (handle, peerId).
 *
 * The code travels in the pairing link. The accepting device presents it
 * on its FIRST `/session/offer`; the offer handler verifies it against
 * this cache, then consumes it so a leaked link cannot be replayed. The
 * durable per-peer secret that replaces it is minted by the offer
 * handler itself and returned in the offer response.
 *
 * @param {{ handle: string, peerId: string }} payload
 * @returns {string}
 */
export function createPairingCode(payload) {
    return createPairingCredentials(payload, { includeShortToken: false }).pairCode;
}

/**
 * Look up an active, non-expired 256-bit pairing code without consuming it.
 *
 * @param {string} code
 * @returns {{ handle: string, peerId: string, pairCode: string, shortToken: string | null, createdAt: number } | null}
 */
export function peekPairingCode(code) {
    const normalized = normalizeToken(code);
    if (!normalized) return null;
    const payload = PAIRING_CODES.get(normalized);
    if (!payload) return null;
    if (Date.now() - payload.createdAt >= PAIR_CODE_TTL_MS) {
        PAIRING_CODES.remove(normalized);
        if (payload.shortToken) SHORT_PAIRING_TOKENS.remove(payload.shortToken);
        return null;
    }
    return payload;
}

/**
 * Verify and consume a one-time pairing code. Returns the bound payload
 * on success; `null` for unknown, malformed, already-consumed, or
 * handle/peerId-mismatched codes. Consumption is the replay gate — a
 * second offer presenting the same code fails. The handle and peerId
 * checks run BEFORE consumption so a probe with the right code but wrong
 * binding cannot burn the code for its legitimate owner.
 *
 * @param {string} code
 * @param {{ handle: string, peerId: string }} binding
 * @returns {{ handle: string, peerId: string, pairCode: string, shortToken: string, createdAt: number } | null}
 */
export function consumePairingCode(code, binding) {
    const normalized = normalizeToken(code);
    if (!normalized) return null;
    const payload = PAIRING_CODES.get(normalized);
    if (!payload) return null;
    // A restored code is re-inserted with a fresh cache expiry; the
    // creation time keeps it within the lifetime of its link.
    if (Date.now() - payload.createdAt >= PAIR_CODE_TTL_MS) {
        PAIRING_CODES.remove(normalized);
        if (payload.shortToken) SHORT_PAIRING_TOKENS.remove(payload.shortToken);
        return null;
    }
    if (!binding?.peerId || payload.peerId !== binding.peerId) return null;
    if (!binding?.handle || payload.handle !== binding.handle) return null;
    PAIRING_CODES.remove(normalized);
    if (payload.shortToken) SHORT_PAIRING_TOKENS.remove(payload.shortToken);
    return payload;
}

/**
 * Put back a code `consumePairingCode` returned, for an offer that failed
 * after consuming it. The code stays bound to the same handle and peerId
 * and still expires when its link does.
 *
 * @param {string} code
 * @param {{ handle: string, peerId: string, pairCode?: string, shortToken?: string, createdAt: number }} payload the value `consumePairingCode` returned
 */
export function restorePairingCode(code, payload) {
    const normalized = normalizeToken(code);
    if (!normalized || !payload) return;
    PAIRING_CODES.set(normalized, payload);
    if (payload.shortToken && !isShortTokenLocked(payload.shortToken)) {
        const shortToken = formatShortToken(payload.shortToken);
        if (shortToken) SHORT_PAIRING_TOKENS.set(shortToken, payload);
    }
}

/**
 * Look up an active, non-expired short pairing token without consuming it.
 *
 * @param {unknown} shortToken
 * @returns {{ handle: string, peerId: string, pairCode: string, shortToken: string, createdAt: number } | null}
 */
function lookupValidShortToken(shortToken) {
    const normalized = formatShortToken(shortToken);
    if (!normalized) return null;
    const record = SHORT_PAIRING_TOKENS.get(normalized);
    if (!record) return null;
    if (Date.now() - record.createdAt >= PAIR_CODE_TTL_MS) {
        SHORT_PAIRING_TOKENS.remove(normalized);
        if (record.pairCode) PAIRING_CODES.remove(record.pairCode);
        return null;
    }
    return record;
}

/**
 * Look up the binding for a short pairing token without consuming it.
 * Used for pre-consumption checks such as `412 HANDLE_MISMATCH`.
 *
 * @param {string} shortToken
 * @returns {{ handle: string, peerId: string, pairCode: string, shortToken: string, createdAt: number } | null}
 */
export function peekShortPairingToken(shortToken) {
    return lookupValidShortToken(shortToken);
}

/**
 * Verify and consume a one-time short pairing token, invalidating its
 * linked 256-bit pairing code as well.
 *
 * @param {string} shortToken
 * @returns {{ handle: string, peerId: string, pairCode: string, shortToken: string, createdAt: number } | null}
 */
export function consumeShortPairingToken(shortToken) {
    const record = lookupValidShortToken(shortToken);
    if (!record) return null;
    SHORT_PAIRING_TOKENS.remove(record.shortToken);
    if (record.pairCode) PAIRING_CODES.remove(record.pairCode);
    return record;
}

/**
 * Restore a previously consumed short pairing token and its linked
 * pairing code, unless expired or locked.
 *
 * @param {{ handle: string, peerId: string, pairCode: string, shortToken: string, createdAt: number }} payload
 */
export function restoreShortPairingToken(payload) {
    if (!payload) return;
    const shortToken = formatShortToken(payload.shortToken);
    if (!shortToken) return;
    if (!Number.isFinite(payload.createdAt) || Date.now() - payload.createdAt >= PAIR_CODE_TTL_MS) return;
    if (isShortTokenLocked(shortToken)) return;
    SHORT_PAIRING_TOKENS.set(shortToken, payload);
    const pairCode = normalizeToken(payload.pairCode);
    if (pairCode) PAIRING_CODES.set(pairCode, payload);
}

/**
 * Record a failed short-token pairing attempt across all active short
 * tokens. Any token reaching `MAX_SHORT_TOKEN_ATTEMPTS` is revoked and
 * recorded in `LOCKED_SHORT_TOKENS` for `PAIR_CODE_TTL_MS`, while its
 * linked 256-bit pairing code remains valid.
 *
 * @returns {{ lockedPeerIds: string[] }}
 */
export function recordFailedShortTokenAttempt() {
    const now = Date.now();
    sweepExpiredEntries(PAIRING_CODES, now);
    sweepExpiredEntries(LOCKED_SHORT_TOKENS, now);
    const lockedPeerIds = [];
    const lockedSet = new Set();
    for (const [token, entry] of SHORT_PAIRING_TOKENS.cache) {
        const record = entry?.value;
        if (!record || entry.expiry <= now || now - record.createdAt >= PAIR_CODE_TTL_MS) {
            SHORT_PAIRING_TOKENS.remove(token);
            if (record?.pairCode) PAIRING_CODES.remove(record.pairCode);
            continue;
        }
        record.failedAttempts = (record.failedAttempts ?? 0) + 1;
        if (record.failedAttempts >= MAX_SHORT_TOKEN_ATTEMPTS) {
            SHORT_PAIRING_TOKENS.remove(token);
            LOCKED_SHORT_TOKENS.set(token, {
                handle: record.handle,
                peerId: record.peerId,
                createdAt: record.createdAt,
                lockedAt: now,
            });
            if (record.peerId && !lockedSet.has(record.peerId)) {
                lockedSet.add(record.peerId);
                lockedPeerIds.push(record.peerId);
            }
        }
    }
    return { lockedPeerIds };
}

/**
 * Return whether a short pairing token is currently locked due to too
 * many failed attempts within its lockout window.
 *
 * @param {string} shortToken
 * @returns {boolean}
 */
export function isShortTokenLocked(shortToken) {
    const normalized = formatShortToken(shortToken);
    if (!normalized) return false;
    return Boolean(LOCKED_SHORT_TOKENS.get(normalized));
}

/**
 * Invalidate every unconsumed pairing code and short token bound to `handle`,
 * optionally scoped to a single `peerId`.
 *
 * @param {{ handle: string, peerId?: string | null }} args
 * @returns {number}
 */
export function revokePairingCodesFor({ handle, peerId = null } = {}) {
    if (!handle) return 0;
    let removed = 0;
    for (const [code, entry] of PAIRING_CODES.cache) {
        if (entry.value?.handle !== handle) continue;
        if (peerId != null && entry.value?.peerId !== peerId) continue;
        PAIRING_CODES.remove(code);
        if (entry.value.shortToken) SHORT_PAIRING_TOKENS.remove(entry.value.shortToken);
        removed++;
    }
    for (const [token, entry] of SHORT_PAIRING_TOKENS.cache) {
        if (entry.value?.handle !== handle) continue;
        if (peerId != null && entry.value?.peerId !== peerId) continue;
        SHORT_PAIRING_TOKENS.remove(token);
    }
    return removed;
}
