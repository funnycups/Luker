import { describe, test, expect, jest } from '@jest/globals';
import os from 'node:os';
import {
    createSyncSession,
    consumeSyncSession,
    closeSyncSession,
    closeSyncSessionsFor,
    createPairingCredentials,
    createPairingCode,
    consumePairingCode,
    restorePairingCode,
    consumeShortPairingToken,
    peekShortPairingToken,
    restoreShortPairingToken,
    recordFailedShortTokenAttempt,
    isShortTokenLocked,
    revokePairingCodesFor,
    SYNC_SESSION_TTL_MS,
    PAIR_CODE_TTL_MS,
    PAIR_SHORT_TOKEN_HEADER,
    MAX_SHORT_TOKEN_ATTEMPTS,
} from '../../src/sync/session.js';
import { SHORT_TOKEN_MAX, parseShortToken } from '../../public/scripts/util/lan-pair-code.js';

describe('sync session tokens', () => {
    const userRoot = os.tmpdir();

    test('createSyncSession returns a 64-hex token and expiry', () => {
        const { token, expiresAt } = createSyncSession({ handle: 'alice', peerId: 'alice@phone', userRoot });
        expect(token).toMatch(/^[a-f0-9]{64}$/);
        expect(expiresAt).toBeGreaterThan(Date.now());
        expect(expiresAt).toBeLessThanOrEqual(Date.now() + SYNC_SESSION_TTL_MS + 50);
    });

    test('consumeSyncSession returns the original payload while valid', () => {
        const { token } = createSyncSession({ handle: 'alice', peerId: 'alice@phone', userRoot });
        const first = consumeSyncSession(token);
        expect(first).toEqual(expect.objectContaining({ handle: 'alice', peerId: 'alice@phone' }));
        // Multi-use: a second consume within TTL also succeeds.
        const second = consumeSyncSession(token);
        expect(second).toEqual(expect.objectContaining({ handle: 'alice', peerId: 'alice@phone' }));
    });

    test('consumeSyncSession returns null for unknown tokens', () => {
        expect(consumeSyncSession('z'.repeat(64))).toBeNull();
        expect(consumeSyncSession('not-hex')).toBeNull();
        expect(consumeSyncSession('')).toBeNull();
        expect(consumeSyncSession(null)).toBeNull();
    });

    test('closeSyncSession invalidates a token immediately', () => {
        const { token } = createSyncSession({ handle: 'alice', peerId: 'alice@phone', userRoot });
        expect(consumeSyncSession(token)).not.toBeNull();
        closeSyncSession(token);
        expect(consumeSyncSession(token)).toBeNull();
    });

    test('createSyncSession refuses payload missing userRoot', () => {
        expect(() => createSyncSession({ handle: 'alice', peerId: 'alice@phone' }))
            .toThrow(/userRoot/);
    });

    test('a session used within the TTL stays valid past its first expiry', () => {
        const start = 1_000_000;
        const clock = jest.spyOn(Date, 'now').mockReturnValue(start);
        try {
            const { token } = createSyncSession({ handle: 'u', peerId: 'u@aa', userRoot: '/tmp/u' });
            clock.mockReturnValue(start + SYNC_SESSION_TTL_MS - 1);
            expect(consumeSyncSession(token)).not.toBeNull();
            clock.mockReturnValue(start + SYNC_SESSION_TTL_MS + 10);
            expect(consumeSyncSession(token)).not.toBeNull();
            clock.mockReturnValue(start + 3 * SYNC_SESSION_TTL_MS);
            expect(consumeSyncSession(token)).toBeNull();
        } finally {
            clock.mockRestore();
        }
    });

    test('closeSyncSessionsFor ends only the sessions of that backend', () => {
        const mine = createSyncSession({ handle: 'u', peerId: 'u@aa', userRoot: '/tmp/u' }).token;
        const other = createSyncSession({ handle: 'u', peerId: 'u@bb', userRoot: '/tmp/u' }).token;
        closeSyncSessionsFor({ userRoot: '/tmp/u', peerId: 'u@aa' });
        expect(consumeSyncSession(mine)).toBeNull();
        expect(consumeSyncSession(other)).not.toBeNull();
    });

    test('closeSyncSessionsFor matches the resolved user root', () => {
        const token = createSyncSession({ handle: 'u', peerId: 'u@cc', userRoot: '/tmp/u/' }).token;
        closeSyncSessionsFor({ userRoot: '/tmp/x/../u', peerId: 'u@cc' });
        expect(consumeSyncSession(token)).toBeNull();
    });
});

describe('one-time pairing codes', () => {
    test('createPairingCode returns a 64-hex code', () => {
        const code = createPairingCode({ handle: 'alice', peerId: 'alice@phone' });
        expect(code).toMatch(/^[a-f0-9]{64}$/);
    });

    test('consumePairingCode returns the payload when binding matches', () => {
        const code = createPairingCode({ handle: 'alice', peerId: 'alice@phone' });
        const payload = consumePairingCode(code, { handle: 'alice', peerId: 'alice@phone' });
        expect(payload).toEqual(expect.objectContaining({ handle: 'alice', peerId: 'alice@phone' }));
    });

    test('consumePairingCode is single-use — a replay returns null', () => {
        const code = createPairingCode({ handle: 'alice', peerId: 'alice@phone' });
        expect(consumePairingCode(code, { handle: 'alice', peerId: 'alice@phone' })).not.toBeNull();
        expect(consumePairingCode(code, { handle: 'alice', peerId: 'alice@phone' })).toBeNull();
    });

    test('consumePairingCode rejects a mismatched peerId without burning the code', () => {
        const code = createPairingCode({ handle: 'alice', peerId: 'alice@phone' });
        expect(consumePairingCode(code, { handle: 'alice', peerId: 'alice@laptop' })).toBeNull();
        // The legitimate binding still works afterwards.
        expect(consumePairingCode(code, { handle: 'alice', peerId: 'alice@phone' })).not.toBeNull();
    });

    test('consumePairingCode rejects a mismatched handle without burning the code', () => {
        const code = createPairingCode({ handle: 'alice', peerId: 'alice@phone' });
        expect(consumePairingCode(code, { handle: 'bob', peerId: 'alice@phone' })).toBeNull();
        expect(consumePairingCode(code, { handle: 'alice', peerId: 'alice@phone' })).not.toBeNull();
    });

    test('consumePairingCode returns null for unknown or malformed codes', () => {
        expect(consumePairingCode('z'.repeat(64), { handle: 'alice', peerId: 'alice@phone' })).toBeNull();
        expect(consumePairingCode('not-hex', { handle: 'alice', peerId: 'alice@phone' })).toBeNull();
        expect(consumePairingCode('', { handle: 'alice', peerId: 'alice@phone' })).toBeNull();
        expect(consumePairingCode(null, { handle: 'alice', peerId: 'alice@phone' })).toBeNull();
    });

    test('createPairingCode refuses payload missing handle or peerId', () => {
        expect(() => createPairingCode({ peerId: 'alice@phone' })).toThrow(/handle/);
        expect(() => createPairingCode({ handle: 'alice' })).toThrow(/peerId/);
    });

    test('pairing codes live no longer than the documented link lifetime', () => {
        expect(PAIR_CODE_TTL_MS).toBe(10 * 60 * 1000);
    });

    test('a restored code is usable once more but only within its original lifetime', () => {
        const start = 5_000_000;
        const clock = jest.spyOn(Date, 'now').mockReturnValue(start);
        try {
            const binding = { handle: 'alice', peerId: 'alice@phone' };
            const code = createPairingCode(binding);
            const payload = consumePairingCode(code, binding);
            restorePairingCode(code, payload);
            expect(consumePairingCode(code, binding)).not.toBeNull();
            expect(consumePairingCode(code, binding)).toBeNull();

            const late = createPairingCode(binding);
            const latePayload = consumePairingCode(late, binding);
            clock.mockReturnValue(start + PAIR_CODE_TTL_MS - 1);
            restorePairingCode(late, latePayload);
            clock.mockReturnValue(start + PAIR_CODE_TTL_MS + 1);
            expect(consumePairingCode(late, binding)).toBeNull();
        } finally {
            clock.mockRestore();
        }
    });

    test('revokePairingCodesFor invalidates only matching (handle, peerId) codes', () => {
        const c1 = createPairingCode({ handle: 'carol', peerId: 'carol@phone' });
        const c2 = createPairingCode({ handle: 'carol', peerId: 'carol@phone' });
        const otherPeer = createPairingCode({ handle: 'carol', peerId: 'carol@tablet' });
        const otherUser = createPairingCode({ handle: 'dave', peerId: 'carol@phone' });
        expect(revokePairingCodesFor({ handle: 'carol', peerId: 'carol@phone' })).toBe(2);
        expect(consumePairingCode(c1, { handle: 'carol', peerId: 'carol@phone' })).toBeNull();
        expect(consumePairingCode(c2, { handle: 'carol', peerId: 'carol@phone' })).toBeNull();
        expect(consumePairingCode(otherPeer, { handle: 'carol', peerId: 'carol@tablet' })).not.toBeNull();
        expect(consumePairingCode(otherUser, { handle: 'dave', peerId: 'carol@phone' })).not.toBeNull();
    });
});

describe('short pairing tokens & attempt lockout', () => {
    test('exports expected short-token constants', () => {
        expect(PAIR_SHORT_TOKEN_HEADER).toBe('X-Sync-Pair-Short-Token');
        expect(MAX_SHORT_TOKEN_ATTEMPTS).toBe(5);
    });

    test('createPairingCredentials returns 64-hex pairCode and valid 7-char hex shortToken', () => {
        const creds = createPairingCredentials({ handle: 'alice', peerId: 'alice@phone' });
        expect(creds.pairCode).toMatch(/^[a-f0-9]{64}$/);
        expect(creds.shortToken).toMatch(/^[0-9a-f]{7}$/);
        const parsed = parseShortToken(creds.shortToken);
        expect(parsed).toBeGreaterThanOrEqual(0);
        expect(parsed).toBeLessThanOrEqual(SHORT_TOKEN_MAX);
        revokePairingCodesFor({ handle: 'alice', peerId: 'alice@phone' });
    });

    test('createPairingCredentials with includeShortToken false omits shortToken and registers only pairCode', () => {
        const binding = { handle: 'alice', peerId: 'alice@public-only' };
        const creds = createPairingCredentials(binding, { includeShortToken: false });
        expect(creds.pairCode).toMatch(/^[a-f0-9]{64}$/);
        expect(creds.shortToken).toBeNull();
        for (let i = 0; i < MAX_SHORT_TOKEN_ATTEMPTS; i++) {
            expect(recordFailedShortTokenAttempt().lockedPeerIds).not.toContain(binding.peerId);
        }
        expect(consumePairingCode(creds.pairCode, binding)).toEqual(expect.objectContaining({
            handle: binding.handle,
            peerId: binding.peerId,
            shortToken: null,
        }));
    });

    test('createPairingCredentials refuses payload missing handle or peerId', () => {
        expect(() => createPairingCredentials({ peerId: 'alice@phone' })).toThrow(/handle/);
        expect(() => createPairingCredentials({ handle: 'alice' })).toThrow(/peerId/);
    });

    test('peekShortPairingToken returns binding without consuming', () => {
        const binding = { handle: 'alice', peerId: 'alice@phone' };
        const { pairCode, shortToken } = createPairingCredentials(binding);
        const peeked = peekShortPairingToken(shortToken.toUpperCase());
        expect(peeked).toEqual(expect.objectContaining({
            handle: 'alice',
            peerId: 'alice@phone',
            pairCode,
            shortToken,
            createdAt: expect.any(Number),
        }));
        expect(consumeShortPairingToken(shortToken)).toEqual(expect.objectContaining({
            handle: 'alice',
            peerId: 'alice@phone',
            pairCode,
            shortToken,
        }));
    });

    test('peekShortPairingToken and consumeShortPairingToken return null for unknown or malformed tokens', () => {
        expect(peekShortPairingToken('not-hex')).toBeNull();
        expect(peekShortPairingToken('2000000')).toBeNull();
        expect(peekShortPairingToken('')).toBeNull();
        expect(peekShortPairingToken(null)).toBeNull();
        expect(consumeShortPairingToken('not-hex')).toBeNull();
        expect(consumeShortPairingToken('2000000')).toBeNull();
        expect(consumeShortPairingToken('')).toBeNull();
        expect(consumeShortPairingToken(null)).toBeNull();
    });

    test('consuming shortToken invalidates pairCode, and restoreShortPairingToken restores both', () => {
        const binding = { handle: 'alice', peerId: 'alice@phone' };
        const { pairCode, shortToken } = createPairingCredentials(binding);

        const consumed = consumeShortPairingToken(shortToken);
        expect(consumed).toEqual(expect.objectContaining({
            handle: 'alice',
            peerId: 'alice@phone',
            pairCode,
            shortToken,
        }));
        expect(consumeShortPairingToken(shortToken)).toBeNull();
        expect(consumePairingCode(pairCode, binding)).toBeNull();

        restoreShortPairingToken(consumed);
        expect(peekShortPairingToken(shortToken)).toEqual(expect.objectContaining({ pairCode, shortToken }));
        expect(consumePairingCode(pairCode, binding)).toEqual(expect.objectContaining({ pairCode, shortToken }));
        expect(consumeShortPairingToken(shortToken)).toBeNull();
    });

    test('consuming pairCode invalidates shortToken, and restorePairingCode restores both', () => {
        const binding = { handle: 'alice', peerId: 'alice@phone' };
        const { pairCode, shortToken } = createPairingCredentials(binding);

        const consumed = consumePairingCode(pairCode, binding);
        expect(consumed).not.toBeNull();
        expect(peekShortPairingToken(shortToken)).toBeNull();
        expect(consumeShortPairingToken(shortToken)).toBeNull();

        restorePairingCode(pairCode, consumed);
        expect(consumeShortPairingToken(shortToken)).toEqual(expect.objectContaining({ pairCode, shortToken }));
    });

    test('revokePairingCodesFor revokes both pairCode and shortToken', () => {
        const { pairCode, shortToken } = createPairingCredentials({ handle: 'erin', peerId: 'erin@phone' });
        const other = createPairingCredentials({ handle: 'erin', peerId: 'erin@tablet' });

        expect(revokePairingCodesFor({ handle: 'erin', peerId: 'erin@phone' })).toBe(1);
        expect(peekShortPairingToken(shortToken)).toBeNull();
        expect(consumeShortPairingToken(shortToken)).toBeNull();
        expect(consumePairingCode(pairCode, { handle: 'erin', peerId: 'erin@phone' })).toBeNull();
        expect(peekShortPairingToken(other.shortToken)).not.toBeNull();
        revokePairingCodesFor({ handle: 'erin', peerId: 'erin@tablet' });
    });

    test('shortToken expires after PAIR_CODE_TTL_MS', () => {
        const start = 8_000_000;
        const clock = jest.spyOn(Date, 'now').mockReturnValue(start);
        try {
            const binding = { handle: 'frank', peerId: 'frank@phone' };
            const { pairCode, shortToken } = createPairingCredentials(binding);
            clock.mockReturnValue(start + PAIR_CODE_TTL_MS);
            expect(peekShortPairingToken(shortToken)).toBeNull();
            expect(consumeShortPairingToken(shortToken)).toBeNull();
            expect(consumePairingCode(pairCode, binding)).toBeNull();
        } finally {
            clock.mockRestore();
        }
    });

    test('locks shortToken on 5th failed attempt while keeping 256-bit pairCode valid', () => {
        const start = 10_000_000;
        const clock = jest.spyOn(Date, 'now').mockReturnValue(start);
        try {
            const binding = { handle: 'grace', peerId: 'grace@phone' };
            const { pairCode, shortToken } = createPairingCredentials(binding);

            for (let i = 0; i < MAX_SHORT_TOKEN_ATTEMPTS - 1; i++) {
                expect(recordFailedShortTokenAttempt()).toEqual({ lockedPeerIds: [] });
                expect(isShortTokenLocked(shortToken)).toBe(false);
                expect(peekShortPairingToken(shortToken)).not.toBeNull();
            }

            expect(recordFailedShortTokenAttempt()).toEqual({ lockedPeerIds: ['grace@phone'] });
            expect(isShortTokenLocked(shortToken)).toBe(true);
            expect(isShortTokenLocked(shortToken.toUpperCase())).toBe(true);
            expect(peekShortPairingToken(shortToken)).toBeNull();
            expect(consumeShortPairingToken(shortToken)).toBeNull();

            // Locked shortToken cannot be restored, and pairCode remains usable.
            restoreShortPairingToken({ handle: 'grace', peerId: 'grace@phone', pairCode, shortToken, createdAt: start });
            expect(peekShortPairingToken(shortToken)).toBeNull();
            expect(consumePairingCode(pairCode, binding)).toEqual(expect.objectContaining({
                handle: 'grace',
                peerId: 'grace@phone',
                pairCode,
                shortToken,
            }));

            clock.mockReturnValue(start + PAIR_CODE_TTL_MS - 1);
            expect(isShortTokenLocked(shortToken)).toBe(true);
            clock.mockReturnValue(start + PAIR_CODE_TTL_MS + 1);
            expect(isShortTokenLocked(shortToken)).toBe(false);
        } finally {
            clock.mockRestore();
        }
    });

    test('tracks failed attempts independently across active pairing credentials', () => {
        const first = createPairingCredentials({ handle: 'heidi', peerId: 'heidi@phone' });
        for (let i = 0; i < 3; i++) {
            expect(recordFailedShortTokenAttempt()).toEqual({ lockedPeerIds: [] });
        }

        const second = createPairingCredentials({ handle: 'ivan', peerId: 'ivan@laptop' });
        expect(recordFailedShortTokenAttempt()).toEqual({ lockedPeerIds: [] });
        expect(recordFailedShortTokenAttempt()).toEqual({ lockedPeerIds: ['heidi@phone'] });

        expect(isShortTokenLocked(first.shortToken)).toBe(true);
        expect(isShortTokenLocked(second.shortToken)).toBe(false);
        expect(consumeShortPairingToken(second.shortToken)).not.toBeNull();

        revokePairingCodesFor({ handle: 'heidi', peerId: 'heidi@phone' });
    });

    test('isShortTokenLocked returns false for malformed or unknown tokens', () => {
        expect(isShortTokenLocked('bad')).toBe(false);
        expect(isShortTokenLocked('')).toBe(false);
        expect(isShortTokenLocked(null)).toBe(false);
        expect(isShortTokenLocked('0000000')).toBe(false);
    });
});
