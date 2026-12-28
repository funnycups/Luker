// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect } from '@jest/globals';
import {
    WORLD_INFO_PROGRESSIVE_BATCH_SIZE,
    WORLD_INFO_PROGRESSIVE_PREFETCH_OFFSET,
    WORLD_INFO_DRAG_ACTIVATION_DISTANCE_PX,
    buildWorldEntryHeaderSignature,
    updateWorldEntryKeyOptionsIndex,
    computeInitialMountCount,
    computeNextBatchRange,
    getProgressiveObserverAnchorIndex,
    computeReorderedPageUids,
    hasCrossedDragActivationDistance,
    resolveWorldInfoIndicatorDropTarget,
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

    describe('custom-order indicator drag helpers', () => {
        test('hasCrossedDragActivationDistance filters stationary clicks and activates once movement reaches deadzone', () => {
            expect(WORLD_INFO_DRAG_ACTIVATION_DISTANCE_PX).toBeGreaterThan(0);
            expect(hasCrossedDragActivationDistance(100, 200, 100, 200)).toBe(false);
            expect(hasCrossedDragActivationDistance(100, 200, 102, 202)).toBe(false);
            expect(hasCrossedDragActivationDistance(100, 200, 100, 204)).toBe(true);
            expect(hasCrossedDragActivationDistance(100, 200, 103, 203)).toBe(true);
        });

        test('resolveWorldInfoIndicatorDropTarget keeps original slot across dragged row and adjacent half-rows', () => {
            // 5 rows with 40px height and 4px vertical gap:
            // 0: [100, 140] mid 120
            // 1: [144, 184] mid 164
            // 2: [188, 228] mid 208 (dragged)
            // 3: [232, 272] mid 252
            // 4: [276, 316] mid 296
            const rows = [
                { top: 100, bottom: 140 },
                { top: 144, bottom: 184 },
                { top: 188, bottom: 228 },
                { top: 232, bottom: 272 },
                { top: 276, bottom: 316 },
            ];
            const getEntryBounds = (i) => rows[i];

            // Stationary click on dragged row, gaps around it, lower half of row 1, upper half of row 3 => no-op.
            for (const pointerY of [164, 180, 186, 188, 208, 228, 230, 251]) {
                expect(resolveWorldInfoIndicatorDropTarget({
                    entryCount: rows.length,
                    draggedIndex: 2,
                    pointerY,
                    getEntryBounds,
                })).toEqual({ changed: false, refIndex: -1, insertBefore: true, indicatorY: null });
            }

            // Crossing above row 1's midpoint inserts before row 1.
            expect(resolveWorldInfoIndicatorDropTarget({
                entryCount: rows.length,
                draggedIndex: 2,
                pointerY: 163,
                getEntryBounds,
            })).toEqual({ changed: true, refIndex: 1, insertBefore: true, indicatorY: 144 });

            // Dragging above row 0 inserts before row 0.
            expect(resolveWorldInfoIndicatorDropTarget({
                entryCount: rows.length,
                draggedIndex: 2,
                pointerY: 50,
                getEntryBounds,
            })).toEqual({ changed: true, refIndex: 0, insertBefore: true, indicatorY: 100 });

            // Crossing past row 3's midpoint inserts after row 3.
            expect(resolveWorldInfoIndicatorDropTarget({
                entryCount: rows.length,
                draggedIndex: 2,
                pointerY: 252,
                getEntryBounds,
            })).toEqual({ changed: true, refIndex: 3, insertBefore: false, indicatorY: 272 });

            // Dragging below last row inserts after row 4.
            expect(resolveWorldInfoIndicatorDropTarget({
                entryCount: rows.length,
                draggedIndex: 2,
                pointerY: 500,
                getEntryBounds,
            })).toEqual({ changed: true, refIndex: 4, insertBefore: false, indicatorY: 316 });
        });

        test('resolveWorldInfoIndicatorDropTarget handles first, last, single-row, and O(log N) layout reads', () => {
            const rows = Array.from({ length: 500 }, (_, i) => ({ top: i * 44, bottom: i * 44 + 40 }));
            let reads = 0;
            const getEntryBounds = (i) => {
                reads++;
                return rows[i];
            };

            // First row above itself stays put.
            expect(resolveWorldInfoIndicatorDropTarget({
                entryCount: rows.length,
                draggedIndex: 0,
                pointerY: -20,
                getEntryBounds,
            })).toEqual({ changed: false, refIndex: -1, insertBefore: true, indicatorY: null });

            // Binary search over 500 rows reads only O(log N) rows.
            expect(reads).toBeLessThanOrEqual(12);

            // Last row below itself stays put.
            expect(resolveWorldInfoIndicatorDropTarget({
                entryCount: rows.length,
                draggedIndex: 499,
                pointerY: 99_999,
                getEntryBounds,
            })).toEqual({ changed: false, refIndex: -1, insertBefore: true, indicatorY: null });

            // Single-row list never changes order.
            expect(resolveWorldInfoIndicatorDropTarget({
                entryCount: 1,
                draggedIndex: 0,
                pointerY: 0,
                getEntryBounds: () => ({ top: 0, bottom: 40 }),
            })).toEqual({ changed: false, refIndex: -1, insertBefore: true, indicatorY: null });
        });
    });
});
