// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups

import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
    acquireMigrationLock,
    releaseMigrationLock,
    startHeartbeat,
    stopHeartbeat,
    makeHolderId,
} from '../../../src/storage/migration/lock.js';

describe('migration lock', () => {
    let dataRoot;

    beforeEach(() => {
        dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-lock-test-'));
    });

    afterEach(() => {
        fs.rmSync(dataRoot, { recursive: true, force: true });
    });

    test('makeHolderId produces unique host:pid:nonce identifiers', () => {
        const id1 = makeHolderId();
        const id2 = makeHolderId();
        expect(id1).not.toBe(id2);
        const parts = id1.split(':');
        expect(parts.length).toBeGreaterThanOrEqual(3);
        expect(parts[1]).toBe(String(process.pid));
        expect(parts[parts.length - 1].length).toBeGreaterThan(0);
    });

    test('acquire creates lockfile with metadata, default 60s TTL, and validates required args', async () => {
        await expect(acquireMigrationLock({ holderId: 'h' })).rejects.toThrow(/dataRoot/);
        await expect(acquireMigrationLock({ dataRoot })).rejects.toThrow(/holderId/);

        const holderId = makeHolderId();
        const before = Date.now();
        const result = await acquireMigrationLock({ dataRoot, holderId });
        const after = Date.now();

        expect(result.holderId).toBe(holderId);
        expect(result.expiresAt).toBeInstanceOf(Date);
        const parsed = JSON.parse(fs.readFileSync(path.join(dataRoot, '_migration.lock'), 'utf8'));
        expect(parsed.holderId).toBe(holderId);
        expect(parsed.host.length).toBeGreaterThan(0);
        expect(parsed.pid).toBe(process.pid);
        const expiresAt = new Date(parsed.expiresAt).getTime();
        const acquiredAt = new Date(parsed.acquiredAt).getTime();
        expect(expiresAt - acquiredAt).toBeGreaterThanOrEqual(60_000 - 50);
        expect(expiresAt - acquiredAt).toBeLessThanOrEqual(60_000 + 50);
        expect(acquiredAt).toBeGreaterThanOrEqual(before);
        expect(acquiredAt).toBeLessThanOrEqual(after);
    });

    test('competing holder is rejected naming active holder; expired or corrupt lock is evicted', async () => {
        await acquireMigrationLock({ dataRoot, holderId: 'holderA', ttlMs: 50 });
        await expect(acquireMigrationLock({ dataRoot, holderId: 'holderB' }))
            .rejects.toThrow(/another holder is migrating.*holderA/);

        await new Promise((r) => setTimeout(r, 120));
        const evicted = await acquireMigrationLock({ dataRoot, holderId: 'holderB' });
        expect(evicted.holderId).toBe('holderB');

        fs.writeFileSync(path.join(dataRoot, '_migration.lock'), 'not json {');
        const recovered = await acquireMigrationLock({ dataRoot, holderId: 'holderC' });
        expect(recovered.holderId).toBe('holderC');
    });

    test('release is conditional on holderId, no-op when absent, and leaves corrupt lock untouched', async () => {
        await expect(releaseMigrationLock({ dataRoot, holderId: 'holderA' })).resolves.toBeUndefined();

        await acquireMigrationLock({ dataRoot, holderId: 'holderA' });
        await releaseMigrationLock({ dataRoot, holderId: 'holderB' });
        expect(fs.existsSync(path.join(dataRoot, '_migration.lock'))).toBe(true);

        await releaseMigrationLock({ dataRoot, holderId: 'holderA' });
        expect(fs.existsSync(path.join(dataRoot, '_migration.lock'))).toBe(false);

        fs.writeFileSync(path.join(dataRoot, '_migration.lock'), 'not json {');
        await expect(releaseMigrationLock({ dataRoot, holderId: 'holderA' })).resolves.toBeUndefined();
        expect(fs.existsSync(path.join(dataRoot, '_migration.lock'))).toBe(true);
    });

    test('same holder refreshes TTL and concurrent refreshes never expose a 0-byte window', async () => {
        const holderA = makeHolderId();
        const holderB = makeHolderId();
        const first = await acquireMigrationLock({ dataRoot, holderId: holderA, ttlMs: 1_000 });
        const second = await acquireMigrationLock({ dataRoot, holderId: holderA, ttlMs: 10_000 });
        expect(second.expiresAt.getTime()).toBeGreaterThan(first.expiresAt.getTime());

        for (let i = 0; i < 40; i++) {
            const [refreshResult, competitorResult] = await Promise.allSettled([
                acquireMigrationLock({ dataRoot, holderId: holderA, ttlMs: 10_000 }),
                acquireMigrationLock({ dataRoot, holderId: holderB, ttlMs: 10_000 }),
            ]);
            expect(refreshResult.status).toBe('fulfilled');
            expect(competitorResult.status).toBe('rejected');
            expect(competitorResult.reason?.message).toMatch(/another holder is migrating/);
        }

        const parsed = JSON.parse(fs.readFileSync(path.join(dataRoot, '_migration.lock'), 'utf8'));
        expect(parsed.holderId).toBe(holderA);
    });

    test('fresh 0-byte lock file waits briefly before evicting and respects late-finished writer', async () => {
        const lockPath = path.join(dataRoot, '_migration.lock');
        fs.writeFileSync(lockPath, '', { mode: 0o600 });

        const holderA = makeHolderId();
        const holderB = makeHolderId();
        const writerTimer = setTimeout(() => {
            const now = Date.now();
            fs.writeFileSync(lockPath, JSON.stringify({
                holderId: holderA,
                host: 'test-host',
                pid: process.pid,
                acquiredAt: new Date(now).toISOString(),
                expiresAt: new Date(now + 60_000).toISOString(),
            }, null, 2), { mode: 0o600 });
        }, 10);

        try {
            await expect(acquireMigrationLock({ dataRoot, holderId: holderB, ttlMs: 60_000 }))
                .rejects.toThrow(new RegExp(`another holder is migrating: ${holderA.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
        } finally {
            clearTimeout(writerTimer);
        }
    });

    test('heartbeat refreshes TTL past initial expiry and stopHeartbeat is null-safe', async () => {
        expect(() => stopHeartbeat(null)).not.toThrow();
        expect(() => stopHeartbeat(undefined)).not.toThrow();

        const holderId = makeHolderId();
        expect(() => startHeartbeat({ dataRoot, holderId, intervalMs: 5_000, ttlMs: 1_000 }))
            .toThrow(/intervalMs must be < ttlMs/);
        expect(() => startHeartbeat({ dataRoot, holderId, intervalMs: 1_000, ttlMs: 1_000 }))
            .toThrow(/intervalMs must be < ttlMs/);

        await acquireMigrationLock({ dataRoot, holderId, ttlMs: 180 });
        const hb = startHeartbeat({ dataRoot, holderId, intervalMs: 40, ttlMs: 180 });
        try {
            await new Promise((r) => setTimeout(r, 320));
            const data = JSON.parse(fs.readFileSync(path.join(dataRoot, '_migration.lock'), 'utf8'));
            expect(data.holderId).toBe(holderId);
            expect(new Date(data.expiresAt).getTime()).toBeGreaterThan(Date.now());
        } finally {
            stopHeartbeat(hb);
            await releaseMigrationLock({ dataRoot, holderId });
        }
    });

    test('heartbeat does not throw when lock is stolen mid-run', async () => {
        const holderId = makeHolderId();
        const otherHolderId = makeHolderId();
        await acquireMigrationLock({ dataRoot, holderId, ttlMs: 160 });
        const hb = startHeartbeat({ dataRoot, holderId, intervalMs: 40, ttlMs: 160 });
        try {
            await new Promise((r) => setTimeout(r, 90));
            const lockPath = path.join(dataRoot, '_migration.lock');
            fs.rmSync(lockPath, { force: true });
            await acquireMigrationLock({ dataRoot, holderId: otherHolderId, ttlMs: 5_000 });
            await new Promise((r) => setTimeout(r, 150));
            const data = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
            expect(data.holderId).toBe(otherHolderId);
        } finally {
            stopHeartbeat(hb);
            await releaseMigrationLock({ dataRoot, holderId: otherHolderId });
        }
    });
});
