// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, jest, test } from '@jest/globals';
import { estimateHeapBytes, ByteBudgetLedger, createTrackedDerivedMap } from '../src/util/byte-budget.js';
import {
    computeServerMemoryBudgets,
    detectEffectiveMemoryBytes,
    isAutoBudgetValue,
    resolveEffectiveServerMemoryBytes,
    warnIfBudgetExceedsRecommended,
} from '../src/util/memory-budget.js';
import { resolveRequestInspectorByteBudget } from '../src/request-inspector.js';
import { resolveCharacterCacheBudgetBytes } from '../src/characters/cache.js';
import { resolveDefaultDeliveryTaskByteBudget } from '../src/ws-delivery/task-store.js';
import { resolveDefaultIdempotencyMaxBytes } from '../src/middleware/idempotency.js';

describe('estimateHeapBytes', () => {
    test('primitives carry a bounded flat cost', () => {
        expect(estimateHeapBytes(null)).toBeLessThan(16);
        expect(estimateHeapBytes(undefined)).toBeLessThan(16);
        expect(estimateHeapBytes(42)).toBeLessThan(16);
        expect(estimateHeapBytes(true)).toBeLessThan(16);
    });

    test('strings count two bytes per char plus header', () => {
        expect(estimateHeapBytes('')).toBe(16);
        expect(estimateHeapBytes('abc')).toBe(16 + 3 * 2);
        // CJK content is exactly the two-byte worst case the estimate assumes.
        expect(estimateHeapBytes('中文')).toBe(16 + 2 * 2);
    });

    test('arrays and objects walk their elements', () => {
        expect(estimateHeapBytes(['ab'])).toBe(32 + (16 + 2 * 2));
        expect(estimateHeapBytes({ a: 'abcd' })).toBe(64 + (16 + 4 * 2));
        const nested = { list: [{ s: 'x' }] };
        const flat = estimateHeapBytes(nested);
        expect(flat).toBeGreaterThan(64 + 32 + 16 + 2);
    });

    test('shared references and cycles are counted once and terminate', () => {
        const shared = { v: 'shared-value' };
        // outer object header + the shared target counted exactly once
        expect(estimateHeapBytes({ a: shared, b: shared })).toBe(64 + estimateHeapBytes(shared));
        const cyclic = { name: 'c' };
        cyclic.self = cyclic;
        expect(Number.isFinite(estimateHeapBytes(cyclic))).toBe(true);
    });

    test('typed arrays count their byte length', () => {
        expect(estimateHeapBytes(new Uint8Array(1000))).toBe(64 + 1000);
    });

    test('Maps and Sets walk their contents', () => {
        const m = new Map([['k', 'value-value']]);
        expect(estimateHeapBytes(m)).toBeGreaterThan(64 + 16 + 2 * 2);
        const s = new Set(['elem']);
        expect(estimateHeapBytes(s)).toBeGreaterThan(64);
    });
});

describe('ByteBudgetLedger', () => {
    test('track / untrack keep the running total exact', () => {
        const ledger = new ByteBudgetLedger(1000);
        const a = { data: 'a'.repeat(100) }; // 64 + 16 + 200 = 280
        const b = { data: 'b'.repeat(200) }; // 64 + 16 + 400 = 480

        ledger.track(a);
        ledger.track(b);
        expect(ledger.bytes).toBe(estimateHeapBytes(a) + estimateHeapBytes(b));
        expect(ledger.isOver()).toBe(false);

        ledger.untrack(a);
        expect(ledger.bytes).toBe(estimateHeapBytes(b));
        expect(ledger.untrack(a)).toBe(0); // already untracked

        const c = { data: 'c'.repeat(400) };
        ledger.track(c);
        expect(ledger.isOver()).toBe(true);
    });

    test('retouch adjusts the delta after a mutation', () => {
        const ledger = new ByteBudgetLedger(1000);
        const entry = { data: 'x'.repeat(10) };
        const before = ledger.track(entry);

        entry.data = 'x'.repeat(100);
        const after = ledger.retouch(entry);
        expect(after).toBeGreaterThan(before);
        expect(ledger.bytes).toBe(after);

        // retouch on an untracked object behaves like track
        const fresh = { data: 'y'.repeat(5) };
        expect(ledger.retouch(fresh)).toBe(estimateHeapBytes(fresh));
        expect(ledger.bytes).toBe(after + estimateHeapBytes(fresh));
    });

    test('track is idempotent per object', () => {
        const ledger = new ByteBudgetLedger(10);
        const entry = { data: 'zz' };
        const first = ledger.track(entry);
        expect(ledger.track(entry)).toBe(first);
        expect(ledger.bytes).toBe(first);
    });

    test('reset forgets everything', () => {
        const ledger = new ByteBudgetLedger(10);
        ledger.track({ data: 'abc' });
        ledger.reset();
        expect(ledger.bytes).toBe(0);
        // previously tracked objects are gone from the WeakMap
        const old = { data: 'abc' };
        expect(ledger.track(old)).toBe(estimateHeapBytes(old));
    });
});

describe('createTrackedDerivedMap', () => {
    test('maintains incremental estimatedBytes across set, overwrite, delete, and clear', () => {
        let notifications = 0;
        const map = createTrackedDerivedMap(() => { notifications += 1; });

        expect(map.estimatedBytes).toBe(64);
        map.set('k1', 'a'.repeat(100));
        expect(map.estimatedBytes).toBe(estimateHeapBytes(map));
        expect(notifications).toBe(1);

        map.set('k1', 'b'.repeat(250));
        expect(map.estimatedBytes).toBe(estimateHeapBytes(map));
        expect(notifications).toBe(2);

        map.set('k2', { etag: 'W/"abc"' });
        expect(map.estimatedBytes).toBe(estimateHeapBytes(map));
        expect(notifications).toBe(3);

        expect(map.delete('k1')).toBe(true);
        expect(map.estimatedBytes).toBe(estimateHeapBytes(map));
        expect(notifications).toBe(4);

        map.clear();
        expect(map.estimatedBytes).toBe(64);
        expect(notifications).toBe(5);
    });
});

describe('process memory-aware server budgets', () => {
    const MIB = 1024 * 1024;
    const GIB = 1024 * MIB;

    test('detectEffectiveMemoryBytes picks minimum valid bound and ignores zero or oversized cgroup sentinels', () => {
        expect(detectEffectiveMemoryBytes({
            constrainedMemory: 512 * MIB,
            totalMem: 16 * GIB,
            heapSizeLimit: 4 * GIB,
        })).toBe(512 * MIB);

        // PAGE_COUNTER_MAX sentinel above host RAM must be ignored.
        expect(detectEffectiveMemoryBytes({
            constrainedMemory: 128 * GIB,
            totalMem: 8 * GIB,
            heapSizeLimit: 2 * GIB,
        })).toBe(2 * GIB);

        expect(detectEffectiveMemoryBytes({
            constrainedMemory: 0,
            totalMem: 1 * GIB,
            heapSizeLimit: 4 * GIB,
        })).toBe(1 * GIB);

        expect(() => detectEffectiveMemoryBytes({
            constrainedMemory: 0,
            totalMem: 0,
            heapSizeLimit: 0,
        })).toThrow(/unable to detect positive process memory ceiling/);
    });

    test('resolveEffectiveServerMemoryBytes applies embedded mobile ceilings while honoring tighter cgroup limits', () => {
        expect(resolveEffectiveServerMemoryBytes({ effectiveMemoryBytes: 4 * GIB, platform: 'ios', hasWasm: false })).toBe(512 * MIB);
        expect(resolveEffectiveServerMemoryBytes({ effectiveMemoryBytes: 256 * MIB, platform: 'ios', hasWasm: false })).toBe(256 * MIB);
        expect(resolveEffectiveServerMemoryBytes({ effectiveMemoryBytes: 4 * GIB, platform: 'android', hasWasm: true })).toBe(2 * GIB);
        expect(resolveEffectiveServerMemoryBytes({ effectiveMemoryBytes: 512 * MIB, platform: 'android', hasWasm: true })).toBe(512 * MIB);
        expect(resolveEffectiveServerMemoryBytes({ effectiveMemoryBytes: 8 * GIB, platform: 'linux', hasWasm: true })).toBe(8 * GIB);
        expect(() => resolveEffectiveServerMemoryBytes({ effectiveMemoryBytes: 0 })).toThrow(RangeError);
    });

    test('computeServerMemoryBudgets scales proportionally across container tiers and keeps aggregate share bounded', () => {
        const at256M = computeServerMemoryBudgets({ effectiveMemoryBytes: 256 * MIB, platform: 'linux', hasWasm: true });
        expect(at256M).toEqual({
            effectiveMemoryBytes: 256 * MIB,
            requestInspectorBytes: 16 * MIB,
            logCaptureBytes: 16 * MIB,
            deliveryTaskBytes: 4 * MIB,
            characterCacheBytes: 8 * MIB,
            jsonFileCacheBytes: 4 * MIB,
            idempotencyBytes: 2 * MIB,
            comfyObjectInfoBytes: 4 * MIB,
            worldListMetaCacheBytes: 2 * MIB,
        });

        const at512M = computeServerMemoryBudgets({ effectiveMemoryBytes: 512 * MIB, platform: 'linux', hasWasm: true });
        expect(at512M).toEqual({
            effectiveMemoryBytes: 512 * MIB,
            requestInspectorBytes: 32 * MIB,
            logCaptureBytes: 32 * MIB,
            deliveryTaskBytes: 8 * MIB,
            characterCacheBytes: 16 * MIB,
            jsonFileCacheBytes: 8 * MIB,
            idempotencyBytes: 4 * MIB,
            comfyObjectInfoBytes: 4 * MIB,
            worldListMetaCacheBytes: 2 * MIB,
        });

        const at4G = computeServerMemoryBudgets({ effectiveMemoryBytes: 4 * GIB, platform: 'linux', hasWasm: true });
        expect(at4G).toEqual({
            effectiveMemoryBytes: 4 * GIB,
            requestInspectorBytes: 256 * MIB,
            logCaptureBytes: 256 * MIB,
            deliveryTaskBytes: 64 * MIB,
            characterCacheBytes: 128 * MIB,
            jsonFileCacheBytes: 64 * MIB,
            idempotencyBytes: 32 * MIB,
            comfyObjectInfoBytes: 32 * MIB,
            worldListMetaCacheBytes: 16 * MIB,
        });

        // High-memory hosts clamp at upper ceilings rather than growing without bound.
        const at16G = computeServerMemoryBudgets({ effectiveMemoryBytes: 16 * GIB, platform: 'linux', hasWasm: true });
        expect(at16G.requestInspectorBytes).toBe(256 * MIB);
        expect(at16G.logCaptureBytes).toBe(256 * MIB);
        expect(at16G.deliveryTaskBytes).toBe(64 * MIB);
        expect(at16G.characterCacheBytes).toBe(128 * MIB);

        for (const budgets of [at256M, at512M, at4G]) {
            const total = budgets.requestInspectorBytes
                + budgets.logCaptureBytes
                + budgets.deliveryTaskBytes
                + budgets.characterCacheBytes
                + budgets.jsonFileCacheBytes
                + budgets.idempotencyBytes
                + budgets.comfyObjectInfoBytes
                + budgets.worldListMetaCacheBytes;
            expect(total / budgets.effectiveMemoryBytes).toBeLessThanOrEqual(0.25);
        }

        expect(resolveDefaultDeliveryTaskByteBudget({ effectiveMemoryBytes: 512 * MIB, platform: 'linux', hasWasm: true })).toBe(8 * MIB);
        expect(resolveDefaultIdempotencyMaxBytes({ effectiveMemoryBytes: 512 * MIB, platform: 'linux', hasWasm: true })).toBe(4 * MIB);
    });

    test('config resolvers honor auto and explicit overrides while warning when explicit values exceed memory-aware recommendation', () => {
        expect(isAutoBudgetValue('auto')).toBe(true);
        expect(isAutoBudgetValue(' AUTO ')).toBe(true);
        expect(isAutoBudgetValue('')).toBe(true);
        expect(isAutoBudgetValue(undefined)).toBe(true);
        expect(isAutoBudgetValue(0)).toBe(false);
        expect(isAutoBudgetValue('100mb')).toBe(false);

        const budgets512M = computeServerMemoryBudgets({ effectiveMemoryBytes: 512 * MIB, platform: 'linux', hasWasm: true });
        const budgets4G = computeServerMemoryBudgets({ effectiveMemoryBytes: 4 * GIB, platform: 'linux', hasWasm: true });

        // Auto scales down under 512 MiB without warning.
        const warnAuto = jest.fn();
        expect(resolveRequestInspectorByteBudget('auto', budgets512M, { logger: { warn: warnAuto } })).toBe(32 * MIB);
        expect(resolveCharacterCacheBudgetBytes('auto', budgets512M, { logger: { warn: warnAuto } })).toBe(16 * MIB);
        expect(resolveCharacterCacheBudgetBytes('0', budgets512M, { logger: { warn: warnAuto } })).toBe(0);
        expect(warnAuto).not.toHaveBeenCalled();

        // Legacy explicit defaults remain honored on 4 GiB without noisy warnings.
        const warn4G = jest.fn();
        expect(resolveRequestInspectorByteBudget(268435456, budgets4G, { logger: { warn: warn4G } })).toBe(268435456);
        expect(resolveCharacterCacheBudgetBytes('100mb', budgets4G, { logger: { warn: warn4G } })).toBe(100 * MIB);
        expect(warn4G).not.toHaveBeenCalled();

        // Legacy explicit defaults under 512 MiB stay honored (not silently clamped) and emit an actionable warning.
        const warn512M = jest.fn();
        expect(resolveRequestInspectorByteBudget(268435456, budgets512M, { logger: { warn: warn512M } })).toBe(268435456);
        expect(resolveCharacterCacheBudgetBytes('100mb', budgets512M, { logger: { warn: warn512M } })).toBe(100 * MIB);
        expect(warn512M).toHaveBeenCalledTimes(2);
        expect(warn512M.mock.calls[0][0]).toContain('requestInspector.byteBudgetBytes');
        expect(warn512M.mock.calls[0][0]).toContain('"auto"');
        expect(warn512M.mock.calls[1][0]).toContain('performance.memoryCacheCapacity');
        expect(warn512M.mock.calls[1][0]).toContain('"auto"');

        // Direct warning helper boundary check.
        const helperWarn = jest.fn();
        expect(warnIfBudgetExceedsRecommended({
            configKey: 'test.key',
            configuredBytes: 16 * MIB,
            recommendedBytes: 16 * MIB,
            effectiveMemoryBytes: 512 * MIB,
            logger: { warn: helperWarn },
        })).toBe(false);
        expect(helperWarn).not.toHaveBeenCalled();
    });
});
