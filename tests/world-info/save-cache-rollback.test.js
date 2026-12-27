// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { StructuredCloneMap } from '../../public/scripts/util/StructuredCloneMap.js';
import {
    createWorldInfoPersistenceCoordinator,
    invalidateWorldInfoResourceReads,
    normalizeEmbeddedWorldBookName,
} from '../../public/scripts/lib/world-info-cache-coordinator.js';
import { readWorldInfoDocument } from '../../public/scripts/named-resource-read.js';
import { resetResourceReads } from '../../public/scripts/resource-read.js';
import { prepareWorldInfoEntriesFromBook } from '../../public/scripts/lib/world-info-entry-prep.js';

describe('world-info-cache-coordinator saveWorldInfo cache rollback and delete fencing', () => {
    let origFetch;
    let worldInfoCache;
    let coordinator;

    beforeEach(() => {
        origFetch = globalThis.fetch;
        worldInfoCache = new StructuredCloneMap({ cloneOnGet: true, cloneOnSet: true });
        coordinator = createWorldInfoPersistenceCoordinator({
            worldInfoCache,
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            buildObjectPatchOperationsAsync: async () => [{ op: 'replace', path: '/entries', value: {} }],
            readWorldInfoDocument: async () => null,
            debounce: (fn) => {
                const wrapped = (...args) => fn(...args);
                wrapped.cancel = () => {};
                return wrapped;
            },
            cancelDebounce: () => {},
            debounceTimeoutMs: 10,
        });
    });

    afterEach(() => {
        globalThis.fetch = origFetch;
    });

    const saveWorldInfo = (...args) => coordinator.saveWorldInfo(...args);
    const loadWorldInfo = (...args) => coordinator.loadWorldInfo(...args);
    const deleteWorldInfo = async (name, opts) => (await coordinator.deleteWorldInfoRecord(name, opts)).deleted;

    test('restores previous worldInfoCache entry when immediate save fails (HTTP 500)', async () => {
        const previous = { entries: { 0: { uid: 0, content: 'persisted' } } };
        worldInfoCache.set('BookA', previous);

        globalThis.fetch = jest.fn(async () => ({ ok: false, status: 500 }));

        const unpersisted = { entries: { 0: { uid: 0, content: 'poisoned' } } };
        await expect(saveWorldInfo('BookA', unpersisted, true)).rejects.toThrow(/Failed to save world info: 500/);

        expect(worldInfoCache.get('BookA')).toEqual(previous);
    });

    test('evicts worldInfoCache entry when immediate save fails for an uncached book', async () => {
        globalThis.fetch = jest.fn(async () => {
            throw new TypeError('network down');
        });

        await expect(saveWorldInfo('UncachedBook', { entries: { 1: { uid: 1, content: 'draft' } } }, true))
            .rejects.toThrow('network down');

        expect(worldInfoCache.has('UncachedBook')).toBe(false);
    });

    test('does not clobber a newer successful save when an earlier save fails', async () => {
        let releaseFirst;
        const firstGate = new Promise((res) => { releaseFirst = res; });
        let callIndex = 0;

        globalThis.fetch = jest.fn(async () => {
            callIndex += 1;
            if (callIndex === 1) {
                await firstGate;
                return { ok: false, status: 500 };
            }
            return { ok: true, status: 200 };
        });

        worldInfoCache.set('BookRace', { entries: { 0: { uid: 0, content: 'v0' } } });

        const firstSave = saveWorldInfo('BookRace', { entries: { 0: { uid: 0, content: 'v1-fails' } } }, true);
        const secondSave = saveWorldInfo('BookRace', { entries: { 0: { uid: 0, content: 'v2-wins' } } }, true);

        releaseFirst();
        await expect(firstSave).rejects.toThrow(/Failed to save world info: 500/);
        await secondSave;

        expect(worldInfoCache.get('BookRace')).toEqual({ entries: { 0: { uid: 0, content: 'v2-wins' } } });
    });

    test('restores persisted v0 (never unpersisted v1) when two overlapping saves both fail', async () => {
        let releaseFirst;
        const firstGate = new Promise((res) => { releaseFirst = res; });
        let callIndex = 0;

        globalThis.fetch = jest.fn(async () => {
            callIndex += 1;
            if (callIndex === 1) {
                await firstGate;
            }
            return { ok: false, status: 500 };
        });

        const v0 = { entries: { 0: { uid: 0, content: 'v0-persisted' } } };
        worldInfoCache.set('BookOverlap', v0);

        const firstSave = saveWorldInfo('BookOverlap', { entries: { 0: { uid: 0, content: 'v1-unpersisted' } } }, true);
        const secondSave = saveWorldInfo('BookOverlap', { entries: { 0: { uid: 0, content: 'v2-unpersisted' } } }, true);

        releaseFirst();
        await expect(firstSave).rejects.toThrow(/Failed to save world info: 500/);
        await expect(secondSave).rejects.toThrow(/Failed to save world info: 500/);

        expect(worldInfoCache.get('BookOverlap')).toEqual(v0);
    });

    test('evicts cache entry (never leaves unpersisted v1) when two overlapping saves both fail for an uncached book', async () => {
        let releaseFirst;
        const firstGate = new Promise((res) => { releaseFirst = res; });
        let callIndex = 0;

        globalThis.fetch = jest.fn(async () => {
            callIndex += 1;
            if (callIndex === 1) {
                await firstGate;
            }
            return { ok: false, status: 500 };
        });

        const firstSave = saveWorldInfo('BookUncachedOverlap', { entries: { 0: { uid: 0, content: 'v1-unpersisted' } } }, true);
        const secondSave = saveWorldInfo('BookUncachedOverlap', { entries: { 0: { uid: 0, content: 'v2-unpersisted' } } }, true);

        releaseFirst();
        await expect(firstSave).rejects.toThrow(/Failed to save world info: 500/);
        await expect(secondSave).rejects.toThrow(/Failed to save world info: 500/);

        expect(worldInfoCache.has('BookUncachedOverlap')).toBe(false);
    });

    test('updates rollback baseline after a save succeeds so a later failure rolls back to the last persisted state', async () => {
        const v0 = { entries: { 0: { uid: 0, content: 'v0' } } };
        const v1 = { entries: { 0: { uid: 0, content: 'v1-persisted' } } };
        worldInfoCache.set('BookAfterSuccess', v0);

        globalThis.fetch = jest.fn(async () => ({ ok: true, status: 200 }));
        await saveWorldInfo('BookAfterSuccess', v1, true);
        expect(worldInfoCache.get('BookAfterSuccess')).toEqual(v1);

        globalThis.fetch = jest.fn(async () => ({ ok: false, status: 500 }));
        await expect(saveWorldInfo('BookAfterSuccess', { entries: { 0: { uid: 0, content: 'v2-fails' } } }, true))
            .rejects.toThrow(/Failed to save world info: 500/);

        expect(worldInfoCache.get('BookAfterSuccess')).toEqual(v1);
    });

    test('restores unmutated persisted state when caller mutates previously cached object in place before a failed save', async () => {
        const book = { entries: { 0: { uid: 0, content: 'persisted-clean' } } };
        globalThis.fetch = jest.fn(async () => ({ ok: true, status: 200 }));
        await saveWorldInfo('BookInPlace', book, true);

        book.entries[0].content = 'poisoned-in-place';
        globalThis.fetch = jest.fn(async () => ({ ok: false, status: 500 }));
        await expect(saveWorldInfo('BookInPlace', book, true)).rejects.toThrow(/Failed to save world info: 500/);

        expect(worldInfoCache.get('BookInPlace')).toEqual({
            entries: { 0: { uid: 0, content: 'persisted-clean' } },
        });
    });

    test('does not poison worldInfoSnapshotCache when loadWorldInfo reads an unpersisted queued save', async () => {
        let releaseBlocker;
        const blockerGate = new Promise((res) => { releaseBlocker = res; });
        const savedRequests = [];

        globalThis.fetch = jest.fn(async (url, init) => {
            const body = init?.body ? JSON.parse(init.body) : {};
            savedRequests.push({ url, body });
            if (body.name === 'BlockerBook') {
                await blockerGate;
            }
            return { ok: true, status: 200 };
        });

        const blockerSave = saveWorldInfo('BlockerBook', { entries: { 0: { uid: 0, content: 'block' } } }, true);
        const queuedNewBook = { entries: { 1: { uid: 1, content: 'must-persist' } } };
        const newBookSave = saveWorldInfo('QueuedNewBook', queuedNewBook, true);

        const loaded = await loadWorldInfo('QueuedNewBook');
        expect(loaded).toEqual(queuedNewBook);

        releaseBlocker();
        await blockerSave;
        await newBookSave;

        const persistedNewBook = savedRequests.find((req) => req.body.name === 'QueuedNewBook');
        expect(persistedNewBook).toBeDefined();
        expect(persistedNewBook.url).toBe('/api/worldinfo/edit');
        expect(persistedNewBook.body.data).toEqual(queuedNewBook);
    });

    test('does not regress newer optimistic cache write when an earlier overlapping save succeeds, and rolls back to that persisted save if the newer save fails', async () => {
        let releaseFirst;
        const firstGate = new Promise((res) => { releaseFirst = res; });
        let releaseSecond;
        const secondGate = new Promise((res) => { releaseSecond = res; });
        let callIndex = 0;

        globalThis.fetch = jest.fn(async () => {
            callIndex += 1;
            if (callIndex === 1) {
                await firstGate;
                return { ok: true, status: 200 };
            }
            await secondGate;
            return { ok: false, status: 500 };
        });

        const v1 = { entries: { 0: { uid: 0, content: 'v1-persisted' } } };
        const v2 = { entries: { 0: { uid: 0, content: 'v2-fails' } } };
        const firstSave = saveWorldInfo('BookOverlapKeepNewer', v1, true);
        const secondSave = saveWorldInfo('BookOverlapKeepNewer', v2, true);

        releaseFirst();
        await firstSave;
        expect(worldInfoCache.get('BookOverlapKeepNewer')).toEqual(v2);

        releaseSecond();
        await expect(secondSave).rejects.toThrow(/Failed to save world info: 500/);
        expect(worldInfoCache.get('BookOverlapKeepNewer')).toEqual(v1);
    });

    test('in-flight save completing after deleteWorldInfo does not re-seed snapshot cache and block recreating with identical content', async () => {
        let releaseInitialSave;
        const initialSaveGate = new Promise((res) => { releaseInitialSave = res; });
        const editCalls = [];

        globalThis.fetch = jest.fn(async (url, init) => {
            const body = init?.body ? JSON.parse(init.body) : {};
            if (url === '/api/worldinfo/edit') {
                editCalls.push(body);
                if (editCalls.length === 1) {
                    await initialSaveGate;
                }
                return { ok: true, status: 200 };
            }
            if (url === '/api/worldinfo/delete') {
                return { ok: true, status: 200 };
            }
            return { ok: true, status: 200, json: async () => ({ world_names: [] }) };
        });

        const v1 = { entries: { 0: { uid: 0, content: 'recreated-content' } } };
        const initialSave = saveWorldInfo('BookDeletedMidSave', v1, true);
        await deleteWorldInfo('BookDeletedMidSave');

        releaseInitialSave();
        await initialSave;

        await saveWorldInfo('BookDeletedMidSave', v1, true);
        expect(editCalls).toHaveLength(2);
        expect(editCalls[1]).toEqual({ name: 'BookDeletedMidSave', data: v1 });
    });

    test('pre-delete in-flight save does not poison snapshot cache or rollback baseline when a post-delete recreate queues before it settles', async () => {
        let releaseInitialSave;
        const initialSaveGate = new Promise((res) => { releaseInitialSave = res; });
        const editCalls = [];

        globalThis.fetch = jest.fn(async (url, init) => {
            const body = init?.body ? JSON.parse(init.body) : {};
            if (url === '/api/worldinfo/edit') {
                editCalls.push(body);
                if (editCalls.length === 1) {
                    await initialSaveGate;
                }
                return { ok: true, status: 200 };
            }
            if (url === '/api/worldinfo/delete') {
                return { ok: true, status: 200 };
            }
            return { ok: true, status: 200, json: async () => ({ world_names: [] }) };
        });

        const v1 = { entries: { 0: { uid: 0, content: 'undo-same-content' } } };
        const initialSave = saveWorldInfo('BookDeletedBeforeRecreate', v1, true);
        await deleteWorldInfo('BookDeletedBeforeRecreate');

        const recreateSave = saveWorldInfo('BookDeletedBeforeRecreate', v1, true);
        releaseInitialSave();
        await Promise.all([initialSave, recreateSave]);

        expect(editCalls).toHaveLength(2);
        expect(editCalls[1]).toEqual({ name: 'BookDeletedBeforeRecreate', data: v1 });

        let releasePreDelete2;
        const preDelete2Gate = new Promise((res) => { releasePreDelete2 = res; });
        let editCount2 = 0;
        globalThis.fetch = jest.fn(async (url) => {
            if (url === '/api/worldinfo/edit') {
                editCount2 += 1;
                if (editCount2 === 1) {
                    await preDelete2Gate;
                    return { ok: true, status: 200 };
                }
                return { ok: false, status: 500 };
            }
            if (url === '/api/worldinfo/delete') {
                return { ok: true, status: 200 };
            }
            return { ok: true, status: 200, json: async () => ({ world_names: [] }) };
        });

        const preSave2 = saveWorldInfo('BookDeletedFailRecreate', v1, true);
        await deleteWorldInfo('BookDeletedFailRecreate');
        const failedRecreate = saveWorldInfo('BookDeletedFailRecreate', { entries: { 0: { uid: 0, content: 'v2-fails' } } }, true);
        releasePreDelete2();
        await preSave2;
        await expect(failedRecreate).rejects.toThrow(/Failed to save world info: 500/);
        expect(worldInfoCache.has('BookDeletedFailRecreate')).toBe(false);
    });

    test('queued pre-delete save on worldInfoSaveChain aborts without calling /api/worldinfo/edit after deleteWorldInfo', async () => {
        let releaseBlocker;
        const blockerGate = new Promise((res) => { releaseBlocker = res; });
        const editNames = [];

        globalThis.fetch = jest.fn(async (url, init) => {
            const body = init?.body ? JSON.parse(init.body) : {};
            if (url === '/api/worldinfo/edit') {
                editNames.push(body.name);
                if (body.name === 'QueueBlockerBook') {
                    await blockerGate;
                }
                return { ok: true, status: 200 };
            }
            if (url === '/api/worldinfo/delete') {
                return { ok: true, status: 200 };
            }
            return { ok: true, status: 200, json: async () => ({ world_names: [] }) };
        });

        const blocker = saveWorldInfo('QueueBlockerBook', { entries: { 0: { uid: 0, content: 'hold' } } }, true);
        const queuedPreDelete = saveWorldInfo('BookDeletedWhileQueued', { entries: { 0: { uid: 0, content: 'stale' } } }, true);

        await deleteWorldInfo('BookDeletedWhileQueued');
        releaseBlocker();
        await Promise.all([blocker, queuedPreDelete]);

        expect(editNames).toEqual(['QueueBlockerBook']);
        expect(worldInfoCache.has('BookDeletedWhileQueued')).toBe(false);
    });

    test('loadWorldInfoBatch bounds concurrency and resolves single-book waiters independently of slow siblings', async () => {
        let releaseSlow;
        const slowGate = new Promise((resolve) => { releaseSlow = resolve; });
        let inFlight = 0;
        let maxInFlight = 0;
        const readCalls = [];

        const batchCache = new StructuredCloneMap({ cloneOnGet: true, cloneOnSet: true });
        const batchCoordinator = createWorldInfoPersistenceCoordinator({
            worldInfoCache: batchCache,
            readWorldInfoDocument: async (name) => {
                readCalls.push(name);
                inFlight += 1;
                maxInFlight = Math.max(maxInFlight, inFlight);
                try {
                    if (name === 'SlowBook') {
                        await slowGate;
                    } else {
                        await new Promise((resolve) => setTimeout(resolve, 1));
                    }
                    return { entries: { 0: { uid: 0, content: name } } };
                } finally {
                    inFlight -= 1;
                }
            },
            debounce: (fn) => fn,
        });

        const batchPromise = batchCoordinator.loadWorldInfoBatch(['FastBook', 'SlowBook']);
        const singleFastPromise = batchCoordinator.loadWorldInfo('FastBook');

        const fastResult = await singleFastPromise;
        expect(fastResult).toEqual({ entries: { 0: { uid: 0, content: 'FastBook' } } });
        expect(readCalls.filter((name) => name === 'FastBook')).toHaveLength(1);

        releaseSlow();
        const batchResult = await batchPromise;
        expect(batchResult.get('SlowBook')).toEqual({ entries: { 0: { uid: 0, content: 'SlowBook' } } });

        const manyNames = Array.from({ length: 80 }, (_, index) => `BulkBook_${index}`);
        inFlight = 0;
        maxInFlight = 0;
        const manyResults = await batchCoordinator.loadWorldInfoBatch(manyNames);
        expect(manyResults.size).toBe(80);
        expect(maxInFlight).toBeGreaterThan(1);
        expect(maxInFlight).toBeLessThanOrEqual(64);
    });

    test('supports zero-clone prefetch and read-only batch loads while keeping external loadWorldInfo isolated', async () => {
        const sourceBook = { entries: { 0: { uid: 0, content: 'clean-doc' } } };
        const readCalls = [];
        const cache = new StructuredCloneMap({ cloneOnGet: true, cloneOnSet: true });
        const coord = createWorldInfoPersistenceCoordinator({
            worldInfoCache: cache,
            readWorldInfoDocument: async (name) => {
                readCalls.push(name);
                return structuredClone(sourceBook);
            },
            debounce: (fn) => fn,
        });

        // Prefetch warms cache without returning cloned data
        const prefetched = await coord.loadWorldInfoBatch(['BookPrefetch'], { prefetchOnly: true });
        expect(prefetched.size).toBe(0);
        expect(cache.has('BookPrefetch')).toBe(true);
        expect(readCalls).toEqual(['BookPrefetch']);

        // Read-only load returns cached reference directly without cloning
        const ro1 = await coord.loadWorldInfoBatch(['BookPrefetch'], { clone: false });
        const ro2 = await coord.loadWorldInfoBatch(['BookPrefetch'], { clone: false });
        expect(ro1.get('BookPrefetch')).toBe(ro2.get('BookPrefetch'));
        expect(ro1.get('BookPrefetch')).toBe(cache.peek('BookPrefetch'));

        // External loadWorldInfo returns an isolated clone
        const external = await coord.loadWorldInfo('BookPrefetch');
        expect(external).not.toBe(cache.peek('BookPrefetch'));
        external.entries[0].content = 'mutated-externally';
        expect(cache.peek('BookPrefetch').entries[0].content).toBe('clean-doc');
    });

    test('debounced save isolates cache from in-place caller edits, refreshes scan metadata, and rolls back on failure', async () => {
        const persisted = { entries: { 0: { uid: 0, content: 'persisted-v0' } } };
        const cache = new StructuredCloneMap({ cloneOnGet: true, cloneOnSet: true });
        let flushDebounced = null;
        const patchCalls = [];
        const coord = createWorldInfoPersistenceCoordinator({
            worldInfoCache: cache,
            readWorldInfoDocument: async () => structuredClone(persisted),
            buildObjectPatchOperationsAsync: async (prev, next, opts) => {
                patchCalls.push({ prev, next, opts });
                return [{ op: 'replace', path: '/entries/0/content', value: next.entries[0].content }];
            },
            debounce: (fn) => {
                const wrapped = () => {
                    flushDebounced = fn;
                };
                wrapped.cancel = () => {
                    flushDebounced = null;
                };
                return wrapped;
            },
        });

        await coord.loadWorldInfo('BookDebounce');

        const draft = { entries: { 0: { uid: 0, content: '@@activate\ntyping-1' } } };
        await coord.saveWorldInfo('BookDebounce', draft, false);

        // Warm WeakMap scan metadata on read-only cached book
        const ro1 = (await coord.loadWorldInfoBatch(['BookDebounce'], { clone: false })).get('BookDebounce');
        const prepared1 = prepareWorldInfoEntriesFromBook(ro1, 'BookDebounce');
        expect(prepared1[0].content).toBe('typing-1');
        expect(prepared1[0].decorators).toEqual(['@@activate']);

        // Uncommitted in-place mutation must NOT alias into worldInfoCache
        draft.entries[0].content = 'uncommitted-leak';
        expect(cache.peek('BookDebounce').entries[0].content).toBe('@@activate\ntyping-1');

        // Saving the mutated draft creates fresh immutable cache entries so WeakMap metadata recomputes
        draft.entries[0].content = '@@dont_activate\ntyping-2';
        await coord.saveWorldInfo('BookDebounce', draft, false);

        const ro2 = (await coord.loadWorldInfoBatch(['BookDebounce'], { clone: false })).get('BookDebounce');
        const prepared2 = prepareWorldInfoEntriesFromBook(ro2, 'BookDebounce');
        expect(prepared2[0].content).toBe('typing-2');
        expect(prepared2[0].decorators).toEqual(['@@dont_activate']);
        expect(prepared2[0].hash).not.toBe(prepared1[0].hash);

        // Flush fails -> rolls back cleanly to persisted-v0
        globalThis.fetch = jest.fn(async () => ({ ok: false, status: 500 }));
        await flushDebounced();
        expect(patchCalls).toHaveLength(1);
        expect(patchCalls[0].opts?.alreadyNormalized).toBe(true);
        expect(cache.get('BookDebounce')).toEqual(persisted);
    });

    test('onWorldInfoUpdated receives an isolated payload so listener mutations cannot corrupt cache or scan metadata', async () => {
        const cache = new StructuredCloneMap({ cloneOnGet: true, cloneOnSet: true });
        let receivedPayload = null;
        const coord = createWorldInfoPersistenceCoordinator({
            worldInfoCache: cache,
            buildObjectPatchOperationsAsync: async () => [{ op: 'replace', path: '/entries', value: {} }],
            debounce: (fn) => fn,
            onWorldInfoUpdated: async (_name, payload) => {
                receivedPayload = payload;
                payload.entries[0].content = 'mutated-by-listener';
            },
        });

        globalThis.fetch = jest.fn(async () => ({ ok: true, status: 200 }));
        await coord.saveWorldInfo('BookListenerIso', { entries: { 0: { uid: 0, content: '@@activate\nclean-saved' } } }, true);

        expect(receivedPayload).not.toBe(cache.peek('BookListenerIso'));
        expect(cache.peek('BookListenerIso').entries[0].content).toBe('@@activate\nclean-saved');
        expect(coord.getWorldInfoSnapshot('BookListenerIso').entries[0].content).toBe('@@activate\nclean-saved');

        const ro = (await coord.loadWorldInfoBatch(['BookListenerIso'], { clone: false })).get('BookListenerIso');
        const prepared = prepareWorldInfoEntriesFromBook(ro, 'BookListenerIso');
        expect(prepared[0].content).toBe('clean-saved');
        expect(prepared[0].decorators).toEqual(['@@activate']);
    });

    test('background prefetchOnly shares in-flight requests with immediate loadWorldInfo and yields to concurrent saves', async () => {
        let releaseBookA;
        let releaseBookB;
        const gateA = new Promise((resolve) => { releaseBookA = resolve; });
        const gateB = new Promise((resolve) => { releaseBookB = resolve; });
        const readCalls = [];
        const cache = new StructuredCloneMap({ cloneOnGet: true, cloneOnSet: true });
        const coord = createWorldInfoPersistenceCoordinator({
            worldInfoCache: cache,
            readWorldInfoDocument: async (name) => {
                readCalls.push(name);
                if (name === 'BookA') {
                    await gateA;
                    return { entries: { 0: { uid: 0, content: 'from-prefetch-a' } } };
                }
                await gateB;
                return { entries: { 0: { uid: 0, content: 'stale-prefetch-b' } } };
            },
            buildObjectPatchOperationsAsync: async () => [],
            debounce: (fn) => fn,
        });

        // Fire-and-forget prefetch (mirrors non-blocking CHAT_CHANGED preload)
        const prefetchPromise = coord.loadWorldInfoBatch(['BookA', 'BookB'], { prefetchOnly: true });

        // Subsequent listener immediately requesting BookA reuses the same in-flight fetch
        const immediateRead = coord.loadWorldInfo('BookA');
        expect(readCalls).toEqual(['BookA', 'BookB']);

        // Subsequent listener saving BookB while prefetch is still in flight wins over stale prefetch
        globalThis.fetch = jest.fn(async () => ({ ok: true, status: 200 }));
        const savedBookB = { entries: { 0: { uid: 0, content: 'saved-b' } } };
        await coord.saveWorldInfo('BookB', savedBookB, true);

        releaseBookA();
        releaseBookB();
        await prefetchPromise;

        expect(await immediateRead).toEqual({ entries: { 0: { uid: 0, content: 'from-prefetch-a' } } });
        expect(readCalls).toEqual(['BookA', 'BookB']);
        expect(cache.get('BookB')).toEqual(savedBookB);
    });

    test('surfaces server JSON error, JSON message, and plain-text error details on failed save', async () => {
        globalThis.fetch = jest.fn(async () => ({
            ok: false,
            status: 400,
            text: async () => JSON.stringify({ error: 'name exceeds 128 bytes' }),
        }));
        await expect(saveWorldInfo('TooLongBook', { entries: {} }, true))
            .rejects.toThrow('Failed to save world info: 400 - name exceeds 128 bytes');

        globalThis.fetch = jest.fn(async () => ({
            ok: false,
            status: 503,
            text: async () => JSON.stringify({ error: 'storage_read_only', message: 'Storage is read-only' }),
        }));
        await expect(saveWorldInfo('ReadOnlyBook', { entries: {} }, true))
            .rejects.toThrow('Failed to save world info: 503 - Storage is read-only');

        globalThis.fetch = jest.fn(async () => ({
            ok: false,
            status: 400,
            text: async () => 'Is not a valid world info file',
        }));
        await expect(saveWorldInfo('BadPayloadBook', { entries: {} }, true))
            .rejects.toThrow('Failed to save world info: 400 - Is not a valid world info file');
    });

    test('deleteWorldInfoRecord flushes pending settings save, sends X-Idempotency-Key, and reconciles X-Settings-Delta operations', async () => {
        const cache = new StructuredCloneMap({ cloneOnGet: true, cloneOnSet: true });
        cache.set('LegacyCoordBook', { entries: {} });
        let flushed = 0;
        const reconciledOps = [];
        const coord = createWorldInfoPersistenceCoordinator({
            worldInfoCache: cache,
            debounce: (fn) => fn,
            getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-Idempotency-Key': 'stale-key' }),
            flushPendingSettingsSave: async () => {
                flushed += 1;
            },
            reconcileServerSettingsDelta: (ops) => {
                reconciledOps.push(...ops);
            },
        });

        const serverOps = [{ op: 'remove', path: '/world_info_settings/world_info/globalSelect/0' }];
        const encodedDelta = Buffer.from(JSON.stringify(serverOps), 'utf8').toString('base64');
        const fetchCalls = [];
        globalThis.fetch = jest.fn(async (url, init) => {
            fetchCalls.push({ url, init, flushedAtFetch: flushed });
            return {
                ok: true,
                status: 200,
                headers: {
                    get: (name) => (String(name).toLowerCase() === 'x-settings-delta' ? encodedDelta : null),
                },
            };
        });

        const outcome = await coord.deleteWorldInfoRecord('LegacyCoordBook');
        expect(outcome).toEqual({
            deleted: true,
            resolvedName: 'LegacyCoordBook',
            settingsDelta: { operations: serverOps },
        });
        expect(fetchCalls).toHaveLength(1);
        expect(fetchCalls[0].flushedAtFetch).toBe(1);
        expect(fetchCalls[0].init.headers['X-Idempotency-Key']).toBeDefined();
        expect(fetchCalls[0].init.headers['X-Idempotency-Key']).not.toBe('stale-key');
        expect(reconciledOps).toEqual(serverOps);
        expect(cache.has('LegacyCoordBook')).toBe(false);
    });
});

describe('normalizeEmbeddedWorldBookName', () => {
    test('preserves trailing dots verbatim while normalizing unsafe embedded book names', () => {
        const fallback = 'Alice\'s Lorebook';
        expect(normalizeEmbeddedWorldBookName('Story...', fallback)).toBe('Story...');
        expect(normalizeEmbeddedWorldBookName('  Chapter 1.  ', fallback)).toBe('Chapter 1.');
        expect(normalizeEmbeddedWorldBookName('World: Part 1?', fallback)).toBe('World Part 1');
        expect(normalizeEmbeddedWorldBookName('MyBook.json', fallback)).toBe('MyBook');
        expect(normalizeEmbeddedWorldBookName('...', fallback)).toBe(fallback);
        expect(normalizeEmbeddedWorldBookName('CON', fallback)).toBe(fallback);
        const tooLong = '字'.repeat(50);
        const normalizedLong = normalizeEmbeddedWorldBookName(tooLong, fallback);
        expect(Buffer.byteLength(normalizedLong, 'utf8')).toBeLessThanOrEqual(128);
        expect(normalizedLong.length).toBeGreaterThan(0);
    });
});

describe('world-info-cache-coordinator evictWorldInfoCache', () => {
    let origFetch;

    beforeEach(() => {
        origFetch = globalThis.fetch;
    });

    afterEach(() => {
        globalThis.fetch = origFetch;
    });

    test('evicts cache and snapshot so a subsequent save sends full /api/worldinfo/edit instead of diffing stale snapshot', async () => {
        const worldInfoCache = new StructuredCloneMap({ cloneOnGet: true, cloneOnSet: true });
        const buildPatch = jest.fn(async () => []);
        const onInvalidateSearch = jest.fn();
        const coordinator = createWorldInfoPersistenceCoordinator({
            worldInfoCache,
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            buildObjectPatchOperationsAsync: buildPatch,
            readWorldInfoDocument: async () => null,
            onInvalidateSearch,
            debounce: (fn) => {
                const wrapped = (...args) => fn(...args);
                wrapped.cancel = () => {};
                return wrapped;
            },
            cancelDebounce: () => {},
            debounceTimeoutMs: 10,
        });

        const v1 = { entries: { 0: { uid: 0, content: 'v1' } } };
        coordinator.cacheWorldInfoData('LoreMain', v1);
        expect(coordinator.getWorldInfoSnapshot('LoreMain')).toEqual(v1);

        const prevGen = coordinator.getWorldInfoRequestGeneration('LoreMain');
        coordinator.evictWorldInfoCache('LoreMain');

        expect(worldInfoCache.has('LoreMain')).toBe(false);
        expect(coordinator.getWorldInfoSnapshot('LoreMain')).toBeNull();
        expect(coordinator.getWorldInfoRequestGeneration('LoreMain')).toBeGreaterThan(prevGen);
        expect(onInvalidateSearch).toHaveBeenCalledTimes(1);

        globalThis.fetch = jest.fn(async () => ({ ok: true, status: 200 }));
        await coordinator.saveWorldInfo('LoreMain', v1, true);

        expect(buildPatch).not.toHaveBeenCalled();
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);
        expect(String(globalThis.fetch.mock.calls[0][0])).toContain('/api/worldinfo/edit');
    });

    test('evicting with empty name clears snapshots and bumps request generation for all books', () => {
        const worldInfoCache = new StructuredCloneMap({ cloneOnGet: true, cloneOnSet: true });
        const coordinator = createWorldInfoPersistenceCoordinator({
            worldInfoCache,
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            debounce: (fn) => fn,
        });

        coordinator.cacheWorldInfoData('BookOne', { entries: { 0: { uid: 0, content: 'a' } } });
        coordinator.cacheWorldInfoData('BookTwo', { entries: { 0: { uid: 0, content: 'b' } } });
        const genOne = coordinator.getWorldInfoRequestGeneration('BookOne');
        const genTwo = coordinator.getWorldInfoRequestGeneration('BookTwo');

        coordinator.evictWorldInfoCache('');

        expect(worldInfoCache.size).toBe(0);
        expect(coordinator.getWorldInfoSnapshot('BookOne')).toBeNull();
        expect(coordinator.getWorldInfoSnapshot('BookTwo')).toBeNull();
        expect(coordinator.getWorldInfoRequestGeneration('BookOne')).toBeGreaterThan(genOne);
        expect(coordinator.getWorldInfoRequestGeneration('BookTwo')).toBeGreaterThan(genTwo);
    });
});

describe('world-info-cache-coordinator targeted resource-read invalidation', () => {
    let origFetch;

    beforeEach(() => {
        origFetch = globalThis.fetch;
        resetResourceReads();
    });

    afterEach(() => {
        resetResourceReads();
        globalThis.fetch = origFetch;
    });

    function jsonResourceResponse(value) {
        return {
            ok: true,
            status: 200,
            headers: {
                get: (name) => (String(name).toLowerCase() === 'content-type' ? 'application/json' : null),
            },
            text: async () => JSON.stringify(value),
        };
    }

    function gateFetchForNamedReads() {
        const started = new Map();
        const startedWaiters = new Map();
        const attemptsByName = new Map();
        const attemptWaiters = new Map();
        const readUrls = [];
        for (const name of ['人设保持', '人设保持2', 'BookA', 'BookB']) {
            started.set(name, new Promise((resolve) => {
                startedWaiters.set(name, resolve);
            }));
            attemptsByName.set(name, []);
        }
        const notifyAttemptWaiters = (name, count) => {
            const waiters = attemptWaiters.get(name);
            if (!waiters) return;
            const remaining = [];
            for (const waiter of waiters) {
                if (count >= waiter.count) waiter.resolve();
                else remaining.push(waiter);
            }
            if (remaining.length) attemptWaiters.set(name, remaining);
            else attemptWaiters.delete(name);
        };
        globalThis.fetch = jest.fn(async (url, init = {}) => {
            const href = String(url);
            if (href === '/api/bootstrap/metadata') {
                return { ok: true, status: 200, json: async () => ({ account: 'tester' }) };
            }
            if (href === '/api/worldinfo/edit') {
                return { ok: true, status: 200 };
            }
            if (href.startsWith('/api/worldinfo/get?')) {
                readUrls.push(href);
                const name = new URLSearchParams(href.slice('/api/worldinfo/get?'.length)).get('name');
                const list = attemptsByName.get(name) || [];
                const attemptIndex = list.length;
                const record = { aborted: false, release: null };
                list.push(record);
                attemptsByName.set(name, list);
                if (attemptIndex === 0) {
                    startedWaiters.get(name)?.();
                }
                notifyAttemptWaiters(name, list.length);
                return await new Promise((resolve, reject) => {
                    const onAbort = () => {
                        record.aborted = true;
                        reject(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' }));
                    };
                    if (init.signal?.aborted) {
                        onAbort();
                        return;
                    }
                    init.signal?.addEventListener('abort', onAbort, { once: true });
                    record.release = (content = `${name}-content`) => {
                        init.signal?.removeEventListener('abort', onAbort);
                        resolve(jsonResourceResponse({
                            entries: { 0: { uid: 0, content } },
                        }));
                    };
                });
            }
            throw new Error(`Unexpected fetch: ${href}`);
        });
        return {
            started,
            attempts: (name) => attemptsByName.get(name) || [],
            waitForAttempt: (name, count) => {
                if ((attemptsByName.get(name)?.length || 0) >= count) return Promise.resolve();
                return new Promise((resolve) => {
                    const waiters = attemptWaiters.get(name) || [];
                    waiters.push({ count, resolve });
                    attemptWaiters.set(name, waiters);
                });
            },
            release: (name, content) => {
                const list = attemptsByName.get(name) || [];
                list[list.length - 1]?.release?.(content);
            },
            readUrls,
        };
    }

    test('saving one book does not abort an in-flight load of another book', async () => {
        const gates = gateFetchForNamedReads();
        const onLoadError = jest.fn();
        const cache = new StructuredCloneMap({ cloneOnGet: true, cloneOnSet: true });
        const coordinator = createWorldInfoPersistenceCoordinator({
            worldInfoCache: cache,
            readWorldInfoDocument: (name) => readWorldInfoDocument(name),
            buildObjectPatchOperationsAsync: async () => [],
            debounce: (fn) => fn,
            onLoadError,
        });

        const loadBookB = coordinator.loadWorldInfo('BookB');
        await gates.started.get('BookB');
        await coordinator.saveWorldInfo('BookA', { entries: {} }, true);
        gates.release('BookB');

        await expect(loadBookB).resolves.toEqual({
            entries: { 0: { uid: 0, content: 'BookB-content' } },
        });
        expect(onLoadError).not.toHaveBeenCalled();
        expect(gates.readUrls).toEqual([expect.stringContaining('name=BookB')]);
    });

    test('invalidates only exact matching worldinfo GET reads and leaves sibling names in flight', async () => {
        const gates = gateFetchForNamedReads();

        const pendingMain = readWorldInfoDocument('人设保持');
        const pendingPrefixed = readWorldInfoDocument('人设保持2');
        await Promise.all([gates.started.get('人设保持'), gates.started.get('人设保持2')]);

        invalidateWorldInfoResourceReads(['人设保持']);
        await gates.waitForAttempt('人设保持', 2);

        expect(gates.attempts('人设保持')[0].aborted).toBe(true);
        expect(gates.attempts('人设保持2')).toHaveLength(1);
        expect(gates.attempts('人设保持2')[0].aborted).toBe(false);

        gates.release('人设保持', '人设保持-fresh');
        gates.release('人设保持2');
        await expect(pendingMain).resolves.toEqual({
            entries: { 0: { uid: 0, content: '人设保持-fresh' } },
        });
        await expect(pendingPrefixed).resolves.toEqual({
            entries: { 0: { uid: 0, content: '人设保持2-content' } },
        });
    });

    test('saving a book invalidates an in-flight read of that book so it retries for fresh content', async () => {
        const gates = gateFetchForNamedReads();
        const cache = new StructuredCloneMap({ cloneOnGet: true, cloneOnSet: true });
        const coordinator = createWorldInfoPersistenceCoordinator({
            worldInfoCache: cache,
            readWorldInfoDocument: (name) => readWorldInfoDocument(name),
            buildObjectPatchOperationsAsync: async () => [],
            debounce: (fn) => fn,
        });

        const pendingLoad = readWorldInfoDocument('BookA');
        await gates.started.get('BookA');
        await coordinator.saveWorldInfo('BookA', { entries: { 0: { uid: 0, content: 'saved' } } }, true);
        await gates.waitForAttempt('BookA', 2);

        expect(gates.attempts('BookA')[0].aborted).toBe(true);
        gates.release('BookA', 'saved');

        await expect(pendingLoad).resolves.toEqual({
            entries: { 0: { uid: 0, content: 'saved' } },
        });
    });
});
