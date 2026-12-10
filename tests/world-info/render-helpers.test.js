// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect } from '@jest/globals';
import {
    WORLD_INFO_PROGRESSIVE_BATCH_SIZE,
    WORLD_INFO_PROGRESSIVE_PREFETCH_OFFSET,
    buildWorldEntryHeaderSignature,
    updateWorldEntryKeyOptionsIndex,
    findOriginalDataEntryByUid,
    invalidateOriginalDataEntryIndex,
    computeInitialMountCount,
    computeNextBatchRange,
    getProgressiveObserverAnchorIndex,
    computeReorderedPageUids,
    batchResizeTextareas,
    runAfterPaintOrWhenHidden,
} from '../../public/scripts/lib/world-info-render-helpers.js';

describe('world-info-render-helpers', () => {
    describe('buildWorldEntryHeaderSignature', () => {
        test('changes when header-visible fields change and ignores body-only fields', () => {
            const base = {
                uid: 7,
                comment: 'Harbor Watch',
                key: ['harbor', 'watchtower'],
                keysecondary: ['storm'],
                order: 100,
                probability: 80,
                depth: 4,
                position: 4,
                role: 0,
                constant: false,
                vectorized: false,
                disable: false,
                content: 'A'.repeat(20_000),
                sticky: 2,
                cooldown: 1,
            };

            const baseSig = buildWorldEntryHeaderSignature(base);

            // Body-only changes must not invalidate the collapsed header signature.
            const contentChanged = { ...base, content: 'B'.repeat(20_000), sticky: 9, keysecondary: ['fog'] };
            expect(buildWorldEntryHeaderSignature(contentChanged)).toBe(baseSig);

            // Each header-visible field must invalidate the signature.
            expect(buildWorldEntryHeaderSignature({ ...base, comment: 'North Gate' })).not.toBe(baseSig);
            expect(buildWorldEntryHeaderSignature({ ...base, key: ['beacon'] })).not.toBe(baseSig);
            expect(buildWorldEntryHeaderSignature({ ...base, order: 101 })).not.toBe(baseSig);
            expect(buildWorldEntryHeaderSignature({ ...base, probability: 50 })).not.toBe(baseSig);
            expect(buildWorldEntryHeaderSignature({ ...base, depth: 2 })).not.toBe(baseSig);
            expect(buildWorldEntryHeaderSignature({ ...base, position: 1 })).not.toBe(baseSig);
            expect(buildWorldEntryHeaderSignature({ ...base, role: 1 })).not.toBe(baseSig);
            expect(buildWorldEntryHeaderSignature({ ...base, constant: true })).not.toBe(baseSig);
            expect(buildWorldEntryHeaderSignature({ ...base, vectorized: true })).not.toBe(baseSig);
            expect(buildWorldEntryHeaderSignature({ ...base, disable: true })).not.toBe(baseSig);
        });
    });

    describe('updateWorldEntryKeyOptionsIndex', () => {
        const getOptionId = (text) => text.toLowerCase();

        test('deduplicates, counts, sorts descending by count then alphabetically, and resets cleanly', () => {
            const cache = [];
            const indexMap = new Map();

            updateWorldEntryKeyOptionsIndex(
                cache,
                indexMap,
                ['beta', 'alpha', 'beta', 'gamma', 'alpha', 'beta'],
                { reset: true, getOptionId },
            );

            expect(cache).toEqual([
                { id: 'beta', text: 'beta', count: 3 },
                { id: 'alpha', text: 'alpha', count: 2 },
                { id: 'gamma', text: 'gamma', count: 1 },
            ]);

            updateWorldEntryKeyOptionsIndex(cache, indexMap, ['gamma', 'gamma', 'gamma'], { getOptionId });
            expect(cache[0]).toEqual({ id: 'gamma', text: 'gamma', count: 4 });

            updateWorldEntryKeyOptionsIndex(cache, indexMap, ['beta', 'beta'], { remove: true, getOptionId });
            expect(cache.find((x) => x.id === 'beta')?.count).toBe(1);

            // Reset with empty list clears stale entries from previous book.
            updateWorldEntryKeyOptionsIndex(cache, indexMap, [], { reset: true, getOptionId });
            expect(cache).toEqual([]);
            expect(indexMap.size).toBe(0);
        });
    });

    describe('findOriginalDataEntryByUid', () => {
        test('indexes originalData.entries for O(1) lookup and heals after array mutations', () => {
            const entries = Array.from({ length: 1000 }, (_, i) => ({ uid: i, comment: `entry-${i}` }));
            const data = { originalData: { entries } };

            expect(findOriginalDataEntryByUid(data, 0)).toBe(entries[0]);
            expect(findOriginalDataEntryByUid(data, 999)).toBe(entries[999]);
            expect(findOriginalDataEntryByUid(data, 1001)).toBeNull();

            // Mutate via splice (as deleteWIOriginalDataValue does)
            entries.splice(500, 1);
            expect(findOriginalDataEntryByUid(data, 500)).toBeNull();
            expect(findOriginalDataEntryByUid(data, 999)).toBe(entries[998]);

            // Mutate via in-place replacement of same length
            const replacement = { uid: 42, comment: 'replaced' };
            entries[42] = replacement;
            expect(findOriginalDataEntryByUid(data, 42)).toBe(replacement);

            invalidateOriginalDataEntryIndex(data);
            expect(findOriginalDataEntryByUid(data, 42)).toBe(replacement);
            expect(findOriginalDataEntryByUid({}, 0)).toBeNull();
        });
    });

    describe('progressive page mount calculations', () => {
        test('computeInitialMountCount respects batchSize, targetIndex, and preservePreviousCount', () => {
            expect(WORLD_INFO_PROGRESSIVE_BATCH_SIZE).toBeGreaterThan(0);
            expect(WORLD_INFO_PROGRESSIVE_PREFETCH_OFFSET).toBeGreaterThan(0);

            expect(computeInitialMountCount({ total: 0, batchSize: 30 })).toBe(0);
            expect(computeInitialMountCount({ total: 12, batchSize: 30 })).toBe(12);
            expect(computeInitialMountCount({ total: 500, batchSize: 30 })).toBe(30);

            // Navigating to uid at index 120 mounts past index 120 with trailing buffer
            expect(computeInitialMountCount({ total: 500, batchSize: 30, targetIndex: 120 })).toBe(135);
            expect(computeInitialMountCount({ total: 130, batchSize: 30, targetIndex: 120 })).toBe(130);

            // Same-page refresh preserves previously mounted depth
            expect(computeInitialMountCount({
                total: 500,
                batchSize: 30,
                previousMountedCount: 90,
                preservePreviousCount: true,
            })).toBe(90);

            // Switching page/sort resets to initial batch
            expect(computeInitialMountCount({
                total: 500,
                batchSize: 30,
                previousMountedCount: 90,
                preservePreviousCount: false,
            })).toBe(30);
        });

        test('computeNextBatchRange slices consecutive batches until total is reached', () => {
            expect(computeNextBatchRange({ mountedCount: 30, total: 80, batchSize: 30 })).toEqual({ start: 30, end: 60 });
            expect(computeNextBatchRange({ mountedCount: 60, total: 80, batchSize: 30 })).toEqual({ start: 60, end: 80 });
            expect(computeNextBatchRange({ mountedCount: 80, total: 80, batchSize: 30 })).toBeNull();
        });

        test('getProgressiveObserverAnchorIndex anchors ahead of the bottom and disables when complete', () => {
            expect(getProgressiveObserverAnchorIndex({ mountedCount: 30, total: 500, prefetchOffset: 8 })).toBe(22);
            expect(getProgressiveObserverAnchorIndex({ mountedCount: 5, total: 500, prefetchOffset: 8 })).toBe(0);
            expect(getProgressiveObserverAnchorIndex({ mountedCount: 500, total: 500, prefetchOffset: 8 })).toBe(-1);
            expect(getProgressiveObserverAnchorIndex({ mountedCount: 0, total: 500, prefetchOffset: 8 })).toBe(-1);
        });

        test('computeReorderedPageUids keeps reordered mounted prefix ahead of unmounted remainder', () => {
            const fullPageUids = ['10', '11', '12', '13', '14', '15'];
            const mountedAfterDrag = ['12', '10', '11'];
            expect(computeReorderedPageUids(mountedAfterDrag, fullPageUids)).toEqual(['12', '10', '11', '13', '14', '15']);
        });
    });

    describe('batchResizeTextareas', () => {
        test('skips scrollHeight layout reads when field-sizing: content is supported', () => {
            let scrollHeightReads = 0;
            const makeEl = (initialHeight) => ({
                style: { height: initialHeight },
                get scrollHeight() {
                    scrollHeightReads++;
                    return 50;
                },
            });
            const els = [makeEl('42px'), makeEl('')];

            batchResizeTextareas(els, { supportsFieldSizing: true });

            expect(scrollHeightReads).toBe(0);
            expect(els[0].style.height).toBe('');
            expect(els[1].style.height).toBe('');
        });

        test('batches writes before reads so fallback sizing causes at most one layout pass', () => {
            const ops = [];
            const makeEl = (id, naturalHeight) => {
                let height = '24px';
                return {
                    style: {
                        get height() {
                            return height;
                        },
                        set height(val) {
                            height = val;
                            ops.push(`write:${id}:${val}`);
                        },
                    },
                    get scrollHeight() {
                        ops.push(`read:${id}`);
                        return naturalHeight;
                    },
                };
            };

            const els = [makeEl('a', 38), makeEl('b', 64), makeEl('c', 38)];
            batchResizeTextareas(els, { supportsFieldSizing: false, extraPx: 3 });

            // All height='0px' writes happen before any scrollHeight read,
            // and all reads happen before final height writes.
            expect(ops).toEqual([
                'write:a:0px',
                'write:b:0px',
                'write:c:0px',
                'read:a',
                'read:b',
                'read:c',
                'write:a:41px',
                'write:b:67px',
                'write:c:41px',
            ]);
        });
    });

    describe('runAfterPaintOrWhenHidden', () => {
        const makeFakeDoc = (initialHidden = false) => {
            const listeners = new Set();
            return {
                hidden: initialHidden,
                listeners,
                addEventListener(type, fn) {
                    if (type === 'visibilitychange') listeners.add(fn);
                },
                removeEventListener(type, fn) {
                    if (type === 'visibilitychange') listeners.delete(fn);
                },
                setHidden(next) {
                    this.hidden = next;
                    for (const fn of [...listeners]) fn();
                },
            };
        };

        test('resolves immediately without scheduling a frame when document is already hidden', async () => {
            const doc = makeFakeDoc(true);
            let scheduled = 0;
            let ran = 0;

            const fromFrame = await runAfterPaintOrWhenHidden(() => { ran++; }, {
                doc,
                scheduleFrame: () => { scheduled++; return 1; },
                cancelFrame: () => {},
            });

            expect(fromFrame).toBe(false);
            expect(scheduled).toBe(0);
            expect(ran).toBe(0);
            expect(doc.listeners.size).toBe(0);
        });

        test('runs callback on animation frame when visible and cleans up listeners', async () => {
            const doc = makeFakeDoc(false);
            let frameCb = null;
            let cancelled = 0;
            let ran = 0;

            const promise = runAfterPaintOrWhenHidden(() => { ran++; }, {
                doc,
                scheduleFrame: (cb) => { frameCb = cb; return 42; },
                cancelFrame: () => { cancelled++; },
                fallbackDelayMs: 500,
            });

            expect(doc.listeners.size).toBe(1);
            frameCb();
            await expect(promise).resolves.toBe(true);
            expect(ran).toBe(1);
            expect(cancelled).toBe(0);
            expect(doc.listeners.size).toBe(0);
        });

        test('cancels pending frame and settles immediately when document transitions to hidden mid-wait', async () => {
            const doc = makeFakeDoc(false);
            let frameCb = null;
            const cancelledIds = [];
            let ran = 0;

            const promise = runAfterPaintOrWhenHidden(() => { ran++; }, {
                doc,
                scheduleFrame: (cb) => { frameCb = cb; return 77; },
                cancelFrame: (id) => { cancelledIds.push(id); },
                fallbackDelayMs: 500,
            });

            doc.setHidden(true);
            await expect(promise).resolves.toBe(false);
            expect(cancelledIds).toEqual([77]);
            expect(ran).toBe(1);
            expect(doc.listeners.size).toBe(0);

            // Late frame firing after cancellation must not invoke callback again.
            frameCb();
            expect(ran).toBe(1);
        });

        test('falls back and cancels stalled animation frame when WebView pauses rAF without hiding document', async () => {
            const doc = makeFakeDoc(false);
            const cancelledIds = [];
            let ran = 0;

            const fromFrame = await runAfterPaintOrWhenHidden(() => { ran++; }, {
                doc,
                scheduleFrame: () => 99,
                cancelFrame: (id) => { cancelledIds.push(id); },
                fallbackDelayMs: 15,
            });

            expect(fromFrame).toBe(false);
            expect(cancelledIds).toEqual([99]);
            expect(ran).toBe(1);
            expect(doc.listeners.size).toBe(0);
        });
    });
});
