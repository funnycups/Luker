// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { readResourceJson, resetResourceReads } from '../../public/scripts/resource-read.js';
import {
    invalidatePresetListResourceReads,
    invalidatePresetResourceReads,
    invalidateThemeResourceReads,
} from '../../public/scripts/lib/preset-resource-invalidation.js';
import { invalidateStateResources } from '../../public/scripts/state-resource.js';

function createDeferredFetchHarness() {
    /** @type {Map<string, { resolve: Function, reject: Function, signal: AbortSignal }>} */
    const pending = new Map();
    const fetchMock = jest.fn((url, init = {}) => new Promise((resolve, reject) => {
        const key = String(url);
        const signal = init.signal;
        const onAbort = () => {
            pending.delete(key);
            reject(new DOMException('The operation was aborted.', 'AbortError'));
        };
        if (signal?.aborted) {
            onAbort();
            return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });
        pending.set(key, {
            signal,
            resolve: (body) => {
                signal?.removeEventListener('abort', onAbort);
                pending.delete(key);
                resolve({
                    ok: true,
                    status: 200,
                    statusText: 'OK',
                    headers: new Headers({ 'content-type': 'application/json', etag: '"v1"' }),
                    text: async () => JSON.stringify(body),
                });
            },
            reject,
        });
    }));
    return { pending, fetchMock };
}

describe('targeted preset, theme, and state resource-read invalidation', () => {
    const origFetch = globalThis.fetch;

    afterEach(() => {
        resetResourceReads();
        globalThis.fetch = origFetch;
    });

    test('invalidatePresetResourceReads aborts only the matching (apiId, name) envelope, extension, and state reads without aborting unrelated presets or list reads', async () => {
        const { pending, fetchMock } = createDeferredFetchHarness();
        globalThis.fetch = fetchMock;

        const targetEnv = '/api/presets/envelope?account=u1&apiId=openai&name=PresetA';
        const targetExt = '/api/presets/extension?account=u1&apiId=openai&name=PresetA&key=regex_scripts';
        const targetState = '/api/presets/state/get?account=u1&apiId=openai&name=PresetA&namespace=orchestrator';
        const otherPreset = '/api/presets/envelope?account=u1&apiId=openai&name=PresetB';
        const otherApi = '/api/presets/envelope?account=u1&apiId=novel&name=PresetA';
        const listOpenAi = '/api/presets/list?account=u1&apiId=openai';
        const listNovel = '/api/presets/list?account=u1&apiId=novel';

        const pTargetEnv = readResourceJson(targetEnv);
        const pTargetExt = readResourceJson(targetExt);
        const pTargetState = readResourceJson(targetState);
        const pOtherPreset = readResourceJson(otherPreset);
        const pOtherApi = readResourceJson(otherApi);
        const pListOpenAi = readResourceJson(listOpenAi);
        const pListNovel = readResourceJson(listNovel);

        invalidatePresetResourceReads('openai', 'PresetA');

        await expect(pTargetEnv).rejects.toMatchObject({ name: 'AbortError' });
        await expect(pTargetExt).rejects.toMatchObject({ name: 'AbortError' });
        await expect(pTargetState).rejects.toMatchObject({ name: 'AbortError' });

        expect(pending.has(otherPreset)).toBe(true);
        expect(pending.has(otherApi)).toBe(true);
        expect(pending.has(listOpenAi)).toBe(true);
        expect(pending.has(listNovel)).toBe(true);

        // Now invalidate only openai list reads; novel list & single-preset reads survive.
        invalidatePresetListResourceReads('openai');
        await expect(pListOpenAi).rejects.toMatchObject({ name: 'AbortError' });
        expect(pending.has(listNovel)).toBe(true);
        expect(pending.has(otherPreset)).toBe(true);
        expect(pending.has(otherApi)).toBe(true);

        pending.get(otherPreset).resolve({ core: { id: 'B' } });
        pending.get(otherApi).resolve({ core: { id: 'novelA' } });
        pending.get(listNovel).resolve({ names: ['PresetA'] });

        expect((await pOtherPreset).value).toEqual({ core: { id: 'B' } });
        expect((await pOtherApi).value).toEqual({ core: { id: 'novelA' } });
        expect((await pListNovel).value).toEqual({ names: ['PresetA'] });
    });

    test('invalidateThemeResourceReads selectively targets named theme reads and respects includeList', async () => {
        const { pending, fetchMock } = createDeferredFetchHarness();
        globalThis.fetch = fetchMock;

        const themeA = '/api/themes/get?account=u1&name=Ocean&source=user';
        const themeB = '/api/themes/get?account=u1&name=Forest&source=user';
        const themeList = '/api/themes/list?account=u1';

        const pA = readResourceJson(themeA);
        const pB = readResourceJson(themeB);
        const pList = readResourceJson(themeList);

        invalidateThemeResourceReads('Ocean', { includeList: false });
        await expect(pA).rejects.toMatchObject({ name: 'AbortError' });
        expect(pending.has(themeB)).toBe(true);
        expect(pending.has(themeList)).toBe(true);

        invalidateThemeResourceReads('Forest', { includeList: true });
        await expect(pB).rejects.toMatchObject({ name: 'AbortError' });
        await expect(pList).rejects.toMatchObject({ name: 'AbortError' });
    });

    test('invalidateStateResources matches target and namespace without triggering network bootstrap fetches', async () => {
        const { pending, fetchMock } = createDeferredFetchHarness();
        globalThis.fetch = fetchMock;

        const charAliceRpg = '/api/characters/state/get?account=u1&avatar=Alice.png&namespace=rpg';
        const charAliceOther = '/api/characters/state/get?account=u1&avatar=Alice.png&namespace=notes';
        const charBobRpg = '/api/characters/state/get?account=u1&avatar=Bob.png&namespace=rpg';
        const globalNsA = '/api/state/get?account=u1&namespace=ns_a';
        const globalNsB = '/api/state/get?account=u1&namespace=ns_b';

        const pAliceRpg = readResourceJson(charAliceRpg);
        const pAliceOther = readResourceJson(charAliceOther);
        const pBobRpg = readResourceJson(charBobRpg);
        const pGlobalA = readResourceJson(globalNsA);
        const pGlobalB = readResourceJson(globalNsB);

        const callsBefore = fetchMock.mock.calls.length;
        await invalidateStateResources('/api/characters/state/get', { avatar: 'Alice.png' }, ['rpg']);
        await invalidateStateResources('/api/state/get', {}, ['ns_a']);
        // No /api/bootstrap/metadata fetch was issued by invalidateStateResources
        expect(fetchMock.mock.calls.length).toBe(callsBefore);

        await expect(pAliceRpg).rejects.toMatchObject({ name: 'AbortError' });
        await expect(pGlobalA).rejects.toMatchObject({ name: 'AbortError' });

        expect(pending.has(charAliceOther)).toBe(true);
        expect(pending.has(charBobRpg)).toBe(true);
        expect(pending.has(globalNsB)).toBe(true);

        pending.get(charAliceOther).resolve({ ok: true });
        pending.get(charBobRpg).resolve({ ok: true });
        pending.get(globalNsB).resolve({ ok: true });

        await Promise.all([pAliceOther, pBobRpg, pGlobalB]);
    });
});
