import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { buildCharacterSourceView } from '../src/character-resource-view.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const defaultConfigPath = resolve(REPO_ROOT, 'default/config.yaml');
const CACHE_URL = pathToFileURL(resolve(REPO_ROOT, 'src/characters/cache.js')).href;
const VIEW_URL = pathToFileURL(resolve(REPO_ROOT, 'src/character-resource-view.js')).href;
const UTIL_URL = pathToFileURL(resolve(REPO_ROOT, 'src/util.js')).href;

function makeResourceEntry(raw) {
    const view = buildCharacterSourceView({ raw, account: 'u1', avatar: 'Alice.png' });
    return {
        raw,
        view,
        fieldRepresentations: new Map(),
        fieldsDirectoryRepresentation: null,
    };
}

describe('characterResourceViews Android guard and derived-representation accounting', () => {
    const previousCapacity = process.env.LUKER_PERFORMANCE_MEMORY_CACHE_CAPACITY;

    afterEach(() => {
        if (previousCapacity === undefined) {
            delete process.env.LUKER_PERFORMANCE_MEMORY_CACHE_CAPACITY;
        } else {
            process.env.LUKER_PERFORMANCE_MEMORY_CACHE_CAPACITY = previousCapacity;
        }
        jest.resetModules();
    });

    test('skips caching characterResourceViews on Android (matching memoryCache policy)', () => {
        const script = `
            Object.defineProperty(process, 'platform', { value: 'android', configurable: true });
            const util = await import(${JSON.stringify(UTIL_URL)});
            util.setConfigFilePath(${JSON.stringify(defaultConfigPath)});
            const cache = await import(${JSON.stringify(CACHE_URL)});
            const { buildCharacterSourceView } = await import(${JSON.stringify(VIEW_URL)});
            const raw = JSON.stringify({ spec: 'chara_card_v2', data: { name: 'Alice', description: 'hi' } });
            const entry = {
                raw,
                view: buildCharacterSourceView({ raw, account: 'u1', avatar: 'Alice.png' }),
                fieldRepresentations: new Map(),
                fieldsDirectoryRepresentation: null,
            };
            cache.rememberCharacterResourceView('u1', 'Alice.png', entry);
            const cached = cache.getCachedCharacterResourceView('u1', 'Alice.png');
            cache.diskCache.dispose();
            console.log(JSON.stringify({ isAndroid: cache.isAndroidPlatform(), cached: cached !== undefined }));
        `;
        const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
            cwd: REPO_ROOT,
            encoding: 'utf8',
        });
        const result = JSON.parse(out.trim().split('\n').pop());
        expect(result.isAndroid).toBe(true);
        expect(result.cached).toBe(false);
    });

    test('accounts for rawLayout, fieldRepresentations, and fieldsDirectoryRepresentation and rebalances budget on lazy population', async () => {
        // Two ~200-char entries take ~556 bytes each with rawLayout (~1112 total).
        // A 1800-byte budget fits both initially and fits entryB after building its
        // field + directory representations (~1600 bytes), but NOT both together (~2156 > 1800),
        // so LRU entryA must be evicted while entryB stays cached.
        process.env.LUKER_PERFORMANCE_MEMORY_CACHE_CAPACITY = '1800';
        jest.resetModules();

        const util = await import('../src/util.js');
        if (!util.getConfigFilePath()) {
            util.setConfigFilePath(defaultConfigPath);
            util.reloadConfigCache();
        }
        const isolatedCache = await import('../src/characters/cache.js');
        try {
            const makeSized = (name) => makeResourceEntry(
                JSON.stringify({ spec: 'chara_card_v2', data: { name, description: 'x'.repeat(200) } }),
            );
            const entryA = makeSized('A');
            const entryB = makeSized('B');

            isolatedCache.rememberCharacterResourceView('u1', 'A.png', entryA);
            isolatedCache.rememberCharacterResourceView('u1', 'B.png', entryB);
            expect(isolatedCache.getCachedCharacterResourceView('u1', 'A.png')).toBe(entryA);
            expect(isolatedCache.getCachedCharacterResourceView('u1', 'B.png')).toBe(entryB);

            // Populating representations on B pushes total over 1800 -> A (LRU) must be evicted while B stays.
            const dirRepr = isolatedCache.getCharacterFieldsDirectoryRepresentation(entryB, 'u1', 'B.png');
            expect(dirRepr.text).toContain('/data/description');
            expect(isolatedCache.getCachedCharacterResourceView('u1', 'B.png')).toBe(entryB);
            expect(isolatedCache.getCachedCharacterResourceView('u1', 'A.png')).toBeUndefined();
        } finally {
            isolatedCache.diskCache.dispose();
        }
    });

    test('shares a single combined byte budget across memoryCache and characterResourceViews', async () => {
        process.env.LUKER_PERFORMANCE_MEMORY_CACHE_CAPACITY = '1800';
        jest.resetModules();

        const util = await import('../src/util.js');
        if (!util.getConfigFilePath()) {
            util.setConfigFilePath(defaultConfigPath);
            util.reloadConfigCache();
        }
        const isolatedCache = await import('../src/characters/cache.js');
        try {
            expect(isolatedCache.getCharacterCacheBudgetBytes()).toBe(1800);

            // Prime parsed card JSON (~1000 bytes in UTF-16) into memoryCache.
            const cardA = JSON.stringify({ spec: 'chara_card_v2', data: { name: 'CardA', description: 'a'.repeat(450) } });
            await isolatedCache.primeCharacterCardCache('/virtual/CardA.png', cardA);
            expect(isolatedCache.getCharacterCacheUsageBytes().memoryCacheBytes).toBeGreaterThan(900);
            expect(isolatedCache.getCharacterCacheUsageBytes().totalBytes).toBeLessThanOrEqual(1800);

            // Adding two resource views (~556 bytes each) would push combined usage past 1800 if budgets
            // were counted separately; shared enforcement must evict so total stays <= 1800.
            const viewA = makeResourceEntry(
                JSON.stringify({ spec: 'chara_card_v2', data: { name: 'ViewA', description: 'x'.repeat(200) } }),
            );
            const viewB = makeResourceEntry(
                JSON.stringify({ spec: 'chara_card_v2', data: { name: 'ViewB', description: 'y'.repeat(200) } }),
            );
            isolatedCache.rememberCharacterResourceView('u1', 'ViewA.png', viewA);
            isolatedCache.rememberCharacterResourceView('u1', 'ViewB.png', viewB);

            const afterViews = isolatedCache.getCharacterCacheUsageBytes();
            expect(afterViews.totalBytes).toBeLessThanOrEqual(1800);
            expect(isolatedCache.getCachedCharacterResourceView('u1', 'ViewB.png')).toBe(viewB);

            // Writing another ~1000-byte parsed card into memoryCache must evict older resource views
            // to keep the combined total strictly within 1800 bytes.
            const cardB = JSON.stringify({ spec: 'chara_card_v2', data: { name: 'CardB', description: 'b'.repeat(450) } });
            await isolatedCache.primeCharacterCardCache('/virtual/CardB.png', cardB);
            const afterCardB = isolatedCache.getCharacterCacheUsageBytes();
            expect(afterCardB.totalBytes).toBeLessThanOrEqual(1800);
            expect(afterCardB.memoryCacheBytes).toBeGreaterThan(900);
        } finally {
            isolatedCache.diskCache.dispose();
        }
    });
});
