import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { read as readCard, write as writeCard } from '../src/character-card-parser.js';
import { buildCharacterProjection, buildCharacterSourceView } from '../src/character-resource-view.js';
import {
    diskCache,
    getCacheKey,
    getCachedCharacterResourceView,
    getCharacterFieldRepresentation,
    getCharacterFieldsDirectoryRepresentation,
    getCharacterProjectionRepresentation,
    getOrStartResourceViewLoad,
    invalidateAllCharacterCaches,
    invalidateCharacterCardMemoryCache,
    invalidateCharacterResourceView,
    isAndroidPlatform,
    isDiskCacheEnabled,
    primeCharacterCardCache,
    queueDiskCacheSync,
    readCharacterData,
    rememberCharacterResourceView,
    useShallowCharactersDefault,
} from '../src/characters/cache.js';

const seedPath = fileURLToPath(new URL('../default/content/default_Seraphina.png', import.meta.url));
const defaultConfigPath = fileURLToPath(new URL('../default/config.yaml', import.meta.url));

function makeResourceEntry(raw, { name = 'Alice', dateLastChat = 1234 } = {}) {
    const parsed = JSON.parse(raw);
    const view = buildCharacterSourceView({ raw, account: 'u1', avatar: 'Alice.png' });
    const character = {
        avatar: 'Alice.png',
        spec: parsed.spec,
        data: parsed.data,
        name,
        json_data: raw,
        date_last_chat: dateLastChat,
    };
    const projection = buildCharacterProjection({ raw, character });
    return {
        raw,
        view,
        projection,
        projectionText: JSON.stringify(projection),
        dateLastChat,
        fieldRepresentations: new Map(),
        projectionRepresentation: null,
        fieldsDirectoryRepresentation: null,
    };
}

describe('src/characters/cache.js', () => {
    let previousDataRoot;
    let tempRoot;
    let charsDir;

    beforeAll(() => {
        previousDataRoot = globalThis.DATA_ROOT;
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-characters-cache-'));
        charsDir = path.join(tempRoot, 'characters');
        fs.mkdirSync(charsDir, { recursive: true });
        globalThis.DATA_ROOT = tempRoot;
    });

    beforeEach(() => {
        jest.restoreAllMocks();
        diskCache.syncQueue.clear();
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    afterAll(() => {
        diskCache.dispose();
        diskCache.dispose();
        globalThis.DATA_ROOT = previousDataRoot;
        fs.rmSync(tempRoot, { recursive: true, force: true });
    });

    test('exposes platform/config flags and resolves DiskCache paths and keys', () => {
        expect(typeof isAndroidPlatform()).toBe('boolean');
        expect(typeof useShallowCharactersDefault()).toBe('boolean');
        expect(typeof isDiskCacheEnabled()).toBe('boolean');
        expect(diskCache.cachePath).toBe(path.join(tempRoot, '_cache', 'characters'));

        const targetPath = path.join(charsDir, 'KeyCheck.png');
        expect(getCacheKey(targetPath)).toBe(`card-v2:${targetPath}`);

        fs.copyFileSync(seedPath, targetPath);
        const stat = fs.statSync(targetPath);
        expect(getCacheKey(targetPath)).toBe(`card-v2:${targetPath}-${stat.mtimeMs}`);
    });

    test('readCharacterData parses seed PNG, hits memoryCache, and refreshes after invalidation or file update', async () => {
        const cardPath = path.join(charsDir, 'Seraphina.png');
        fs.copyFileSync(seedPath, cardPath);
        const expectedInitial = readCard(fs.readFileSync(cardPath));

        const instanceSpy = jest.spyOn(diskCache, 'instance');
        const readFileSyncSpy = jest.spyOn(fs, 'readFileSync');

        const first = await readCharacterData(cardPath);
        expect(first).toBe(expectedInitial);
        expect(JSON.parse(first).name || JSON.parse(first).data?.name).toBe('Seraphina');
        expect(readFileSyncSpy).toHaveBeenCalledWith(cardPath);
        expect(instanceSpy).toHaveBeenCalled();

        instanceSpy.mockClear();
        readFileSyncSpy.mockClear();

        // Warm read must be served straight from memoryCache without touching diskCache or fs.readFileSync.
        const warm = await readCharacterData(cardPath);
        expect(warm).toBe(first);
        expect(instanceSpy).not.toHaveBeenCalled();
        expect(readFileSyncSpy).not.toHaveBeenCalled();

        // Invalidate memoryCache only -> falls back to diskCache (calling diskCache.instance), not fs.readFileSync.
        invalidateCharacterCardMemoryCache([cardPath]);
        const afterMemInvalidation = await readCharacterData(cardPath);
        expect(afterMemInvalidation).toBe(first);
        expect(instanceSpy).toHaveBeenCalledTimes(1);
        expect(readFileSyncSpy).not.toHaveBeenCalled();

        // Modify file on disk (advancing mtime deterministically) -> cache key changes, triggering fresh parse.
        const updatedJson = JSON.stringify({
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: {
                name: 'Seraphina Updated',
                description: 'Updated card payload',
            },
        });
        const updatedPng = writeCard(fs.readFileSync(seedPath), updatedJson);
        const oldStat = fs.statSync(cardPath);
        fs.writeFileSync(cardPath, updatedPng);
        const nextTime = new Date(oldStat.mtimeMs + 2000);
        fs.utimesSync(cardPath, nextTime, nextTime);

        const expectedUpdated = readCard(updatedPng);
        instanceSpy.mockClear();
        readFileSyncSpy.mockClear();

        const reparsed = await readCharacterData(cardPath);
        expect(reparsed).toBe(expectedUpdated);
        expect(JSON.parse(reparsed).data.name).toBe('Seraphina Updated');
        expect(readFileSyncSpy).toHaveBeenCalledWith(cardPath);

        // Warm read after re-parse hits memoryCache again.
        instanceSpy.mockClear();
        readFileSyncSpy.mockClear();
        expect(await readCharacterData(cardPath)).toBe(expectedUpdated);
        expect(instanceSpy).not.toHaveBeenCalled();
        expect(readFileSyncSpy).not.toHaveBeenCalled();
    });

    test('invalidateCharacterCardMemoryCache ignores non-iterables and preserves sibling keys', async () => {
        const alphaPath = path.join(charsDir, 'Alpha.png');
        const betaPath = path.join(charsDir, 'Beta.png');
        fs.copyFileSync(seedPath, alphaPath);
        fs.copyFileSync(seedPath, betaPath);

        const alphaData = await readCharacterData(alphaPath);
        const betaData = await readCharacterData(betaPath);

        invalidateCharacterCardMemoryCache(null);
        invalidateCharacterCardMemoryCache(alphaPath);
        invalidateCharacterCardMemoryCache(['', null]);

        const instanceSpy = jest.spyOn(diskCache, 'instance');
        expect(await readCharacterData(alphaPath)).toBe(alphaData);
        expect(await readCharacterData(betaPath)).toBe(betaData);
        expect(instanceSpy).not.toHaveBeenCalled();

        invalidateCharacterCardMemoryCache(new Set([alphaPath]));

        // Alpha missed memoryCache -> hits diskCache; Beta remained in memoryCache.
        await readCharacterData(betaPath);
        expect(instanceSpy).not.toHaveBeenCalled();

        await readCharacterData(alphaPath);
        expect(instanceSpy).toHaveBeenCalledTimes(1);
    });

    test('primeCharacterCardCache stores preferred payload in both memoryCache and diskCache', async () => {
        const primedPath = path.join(charsDir, 'Primed.png');
        fs.copyFileSync(seedPath, primedPath);
        const preferredData = JSON.stringify({
            spec: 'chara_card_v3',
            spec_version: '3.0',
            data: { name: 'Primed Card' },
        });

        await primeCharacterCardCache(primedPath, preferredData);

        const instanceSpy = jest.spyOn(diskCache, 'instance');
        const readFileSyncSpy = jest.spyOn(fs, 'readFileSync');

        const fromMemory = await readCharacterData(primedPath);
        expect(fromMemory).toBe(preferredData);
        expect(instanceSpy).not.toHaveBeenCalled();
        expect(readFileSyncSpy).not.toHaveBeenCalled();

        // Clearing memoryCache still serves the primed preferred payload from diskCache.
        invalidateCharacterCardMemoryCache([primedPath]);
        const fromDisk = await readCharacterData(primedPath);
        expect(fromDisk).toBe(preferredData);
        expect(instanceSpy).toHaveBeenCalledTimes(1);
        expect(readFileSyncSpy).not.toHaveBeenCalled();
    });

    test('queueDiskCacheSync and diskCache.verify track handles and prune stale disk entries', async () => {
        const verifyDir = path.join(tempRoot, 'verify-chars');
        fs.mkdirSync(verifyDir, { recursive: true });
        const keepPath = path.join(verifyDir, 'Keep.png');
        const stalePath = path.join(verifyDir, 'Stale.png');
        fs.copyFileSync(seedPath, keepPath);
        fs.copyFileSync(seedPath, stalePath);

        await readCharacterData(keepPath);
        await readCharacterData(stalePath);

        const cache = await diskCache.instance();
        const keepKey = getCacheKey(keepPath);
        const staleKey = getCacheKey(stalePath);
        expect(await cache.getItem(keepKey)).toBeTruthy();
        expect(await cache.getItem(staleKey)).toBeTruthy();

        fs.unlinkSync(stalePath);
        await diskCache.verify([{ characters: verifyDir }]);

        expect(await cache.getItem(keepKey)).toBeTruthy();
        expect(await cache.getItem(staleKey)).toBeUndefined();

        queueDiskCacheSync('');
        queueDiskCacheSync(null);
        queueDiskCacheSync('sync-user');
        expect(diskCache.syncQueue.has('sync-user')).toBe(true);
    });

    test('getOrStartResourceViewLoad deduplicates concurrent loads and cleans up safely', async () => {
        let invocationCount = 0;
        let resolveFirst;
        const gate = new Promise((resolve) => {
            resolveFirst = resolve;
        });

        const loader = jest.fn(async () => {
            invocationCount += 1;
            await gate;
            return { id: invocationCount };
        });

        const p1 = getOrStartResourceViewLoad('user-1', 'Alice.png', loader);
        const p2 = getOrStartResourceViewLoad('user-1', 'Alice.png', loader);
        const otherHandlePromise = getOrStartResourceViewLoad('user-2', 'Alice.png', async () => ({ id: 'other' }));

        expect(loader).toHaveBeenCalledTimes(1);
        expect(await otherHandlePromise).toEqual({ id: 'other' });

        resolveFirst();
        const [r1, r2] = await Promise.all([p1, p2]);
        expect(r1).toBe(r2);
        expect(r1).toEqual({ id: 1 });

        // Once settled, a subsequent load runs the loader again.
        const r3 = await getOrStartResourceViewLoad('user-1', 'Alice.png', async () => ({ id: 2 }));
        expect(r3).toEqual({ id: 2 });

        // Failed loads clean up their pending entry so future calls can retry.
        await expect(
            getOrStartResourceViewLoad('user-1', 'Failing.png', async () => {
                throw new Error('load failed');
            }),
        ).rejects.toThrow('load failed');
        const recovered = await getOrStartResourceViewLoad('user-1', 'Failing.png', async () => ({ recovered: true }));
        expect(recovered).toEqual({ recovered: true });

        // Invalidating mid-flight must not allow the stale promise's finally block to delete a newer load.
        let releaseStale;
        const staleGate = new Promise((resolve) => {
            releaseStale = resolve;
        });
        let releaseFresh;
        const freshGate = new Promise((resolve) => {
            releaseFresh = resolve;
        });

        const staleLoad = getOrStartResourceViewLoad('user-1', 'Race.png', () => staleGate);
        invalidateCharacterResourceView('user-1', 'Race.png');

        const freshLoader = jest.fn(() => freshGate);
        const freshLoad1 = getOrStartResourceViewLoad('user-1', 'Race.png', freshLoader);
        releaseStale({ stale: true });
        await staleLoad;

        const freshLoad2 = getOrStartResourceViewLoad('user-1', 'Race.png', freshLoader);
        expect(freshLoader).toHaveBeenCalledTimes(1);

        releaseFresh({ fresh: true });
        const [f1, f2] = await Promise.all([freshLoad1, freshLoad2]);
        expect(f1).toBe(f2);
        expect(f1).toEqual({ fresh: true });
    });

    test('reuses cached field, projection, and directory representations with zero repeat SHA-256 hashes', () => {
        const raw = JSON.stringify({
            spec: 'chara_card_v2',
            data: {
                name: 'Alice',
                description: 'A calm scholar',
                extensions: { custom: { enabled: true } },
            },
        });
        const entry = makeResourceEntry(raw, { name: 'Alice' });
        const hashSpy = jest.spyOn(crypto, 'createHash');

        const directory1 = getCharacterFieldsDirectoryRepresentation(entry, 'u1', 'Alice.png');
        const field1 = getCharacterFieldRepresentation(entry, 'u1', 'Alice.png', '/data/description');
        const projection1 = getCharacterProjectionRepresentation(entry, 'u1', 'Alice.png');
        expect(hashSpy).toHaveBeenCalled();

        hashSpy.mockClear();

        const directory2 = getCharacterFieldsDirectoryRepresentation(entry, 'u1', 'Alice.png');
        const field2 = getCharacterFieldRepresentation(entry, 'u1', 'Alice.png', '/data/description');
        const projection2 = getCharacterProjectionRepresentation(entry, 'u1', 'Alice.png');

        expect(directory2).toBe(directory1);
        expect(field2).toBe(field1);
        expect(projection2).toBe(projection1);
        expect(hashSpy).not.toHaveBeenCalled();
    });

    test('invalidateAllCharacterCaches clears both memoryCache and resource views for targeted handle and avatars', async () => {
        const targetPath = path.join(charsDir, 'InvalidateBoth.png');
        fs.copyFileSync(seedPath, targetPath);
        await readCharacterData(targetPath);

        const raw = JSON.stringify({ spec: 'chara_card_v2', data: { name: 'Alice', description: 'hi' } });
        const aliceEntry = makeResourceEntry(raw, { name: 'Alice' });
        const bobEntry = makeResourceEntry(raw, { name: 'Bob' });
        const otherUserEntry = makeResourceEntry(raw, { name: 'Alice' });

        rememberCharacterResourceView('u1', 'Alice.png', aliceEntry);
        rememberCharacterResourceView('u1', 'Bob.png', bobEntry);
        rememberCharacterResourceView('u2', 'Alice.png', otherUserEntry);

        expect(getCachedCharacterResourceView('u1', 'Alice.png')).toBe(aliceEntry);

        invalidateAllCharacterCaches('u1', {
            filePaths: [targetPath],
            avatars: ['Alice.png'],
        });

        expect(getCachedCharacterResourceView('u1', 'Alice.png')).toBeUndefined();
        expect(getCachedCharacterResourceView('u1', 'Bob.png')).toBe(bobEntry);
        expect(getCachedCharacterResourceView('u2', 'Alice.png')).toBe(otherUserEntry);

        // memoryCache was invalidated for targetPath -> readCharacterData must touch diskCache.instance().
        const instanceSpy = jest.spyOn(diskCache, 'instance');
        await readCharacterData(targetPath);
        expect(instanceSpy).toHaveBeenCalledTimes(1);
    });

    test('rememberCharacterResourceView enforces byte budget and preserves LRU recency', async () => {
        const previousCapacity = process.env.LUKER_PERFORMANCE_MEMORY_CACHE_CAPACITY;
        let isolatedCache;
        try {
            process.env.LUKER_PERFORMANCE_MEMORY_CACHE_CAPACITY = '1024';
            jest.resetModules();

            const util = await import('../src/util.js');
            if (!util.getConfigFilePath()) {
                util.setConfigFilePath(defaultConfigPath);
                util.reloadConfigCache();
            }
            isolatedCache = await import('../src/characters/cache.js');

            const makeSizedEntry = (label, padLength) => makeResourceEntry(
                JSON.stringify({
                    spec: 'chara_card_v2',
                    data: { name: label, description: 'x'.repeat(padLength) },
                }),
                { name: label },
            );

            // Each ~100-char payload yields ~450-500 bytes total across raw + values + projectionText.
            const entryA = makeSizedEntry('A', 60);
            const entryB = makeSizedEntry('B', 60);
            const entryC = makeSizedEntry('C', 60);
            const oversized = makeSizedEntry('TooBig', 800);

            isolatedCache.rememberCharacterResourceView('u1', 'A.png', entryA);
            isolatedCache.rememberCharacterResourceView('u1', 'B.png', entryB);
            expect(isolatedCache.getCachedCharacterResourceView('u1', 'A.png')).toBe(entryA);
            expect(isolatedCache.getCachedCharacterResourceView('u1', 'B.png')).toBe(entryB);

            // Touch A so B becomes the least-recently-used entry, then insert C to trigger eviction.
            expect(isolatedCache.getCachedCharacterResourceView('u1', 'A.png')).toBe(entryA);
            isolatedCache.rememberCharacterResourceView('u1', 'C.png', entryC);

            expect(isolatedCache.getCachedCharacterResourceView('u1', 'B.png')).toBeUndefined();
            expect(isolatedCache.getCachedCharacterResourceView('u1', 'A.png')).toBe(entryA);
            expect(isolatedCache.getCachedCharacterResourceView('u1', 'C.png')).toBe(entryC);

            // An entry larger than the entire budget must not be cached and evicts any prior version of its key.
            isolatedCache.rememberCharacterResourceView('u1', 'A.png', oversized);
            expect(isolatedCache.getCachedCharacterResourceView('u1', 'A.png')).toBeUndefined();
        } finally {
            isolatedCache?.diskCache?.dispose();
            if (previousCapacity === undefined) {
                delete process.env.LUKER_PERFORMANCE_MEMORY_CACHE_CAPACITY;
            } else {
                process.env.LUKER_PERFORMANCE_MEMORY_CACHE_CAPACITY = previousCapacity;
            }
            jest.resetModules();
        }
    });
});
