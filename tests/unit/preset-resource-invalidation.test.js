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
    /** @type {Map<string, Array<{ resolve: Function, reject: Function, signal: AbortSignal, aborted: boolean, settled: boolean }>>} */
    const attemptsByUrl = new Map();
    /** @type {Map<string, Array<{ count: number, resolve: Function }>>} */
    const attemptWaiters = new Map();

    const notifyWaiters = (key, count) => {
        const waiters = attemptWaiters.get(key);
        if (!waiters) return;
        const remaining = [];
        for (const waiter of waiters) {
            if (count >= waiter.count) waiter.resolve();
            else remaining.push(waiter);
        }
        if (remaining.length) attemptWaiters.set(key, remaining);
        else attemptWaiters.delete(key);
    };

    const fetchMock = jest.fn((url, init = {}) => new Promise((resolve, reject) => {
        const key = String(url);
        const signal = init.signal;
        const list = attemptsByUrl.get(key) || [];
        const attempt = {
            signal,
            aborted: false,
            settled: false,
            resolve: null,
            reject,
        };
        const onAbort = () => {
            attempt.aborted = true;
            attempt.settled = true;
            reject(new DOMException('The operation was aborted.', 'AbortError'));
        };
        attempt.resolve = (body) => {
            if (attempt.settled) return;
            attempt.settled = true;
            signal?.removeEventListener('abort', onAbort);
            resolve({
                ok: true,
                status: 200,
                statusText: 'OK',
                headers: new Headers({ 'content-type': 'application/json', etag: '"v1"' }),
                text: async () => JSON.stringify(body),
            });
        };
        list.push(attempt);
        attemptsByUrl.set(key, list);
        notifyWaiters(key, list.length);

        if (signal?.aborted) {
            onAbort();
            return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });
    }));

    const attempts = (key) => attemptsByUrl.get(key) || [];
    const latest = (key) => {
        const list = attempts(key);
        return list[list.length - 1];
    };
    const waitForAttempt = (key, count) => {
        if (attempts(key).length >= count) {
            return Promise.resolve();
        }
        return new Promise((resolve) => {
            const list = attemptWaiters.get(key) || [];
            list.push({ count, resolve });
            attemptWaiters.set(key, list);
        });
    };

    return { attempts, latest, waitForAttempt, fetchMock };
}

describe('targeted preset, theme, and state resource-read invalidation', () => {
    const origFetch = globalThis.fetch;

    afterEach(() => {
        resetResourceReads();
        globalThis.fetch = origFetch;
    });

    test('invalidatePresetResourceReads aborts and retries only the matching (apiId, name) envelope, extension, and state reads without interrupting unrelated presets or list reads', async () => {
        const { attempts, latest, waitForAttempt, fetchMock } = createDeferredFetchHarness();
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

        await Promise.all([
            waitForAttempt(targetEnv, 2),
            waitForAttempt(targetExt, 2),
            waitForAttempt(targetState, 2),
        ]);

        expect(attempts(targetEnv)[0].aborted).toBe(true);
        expect(attempts(targetExt)[0].aborted).toBe(true);
        expect(attempts(targetState)[0].aborted).toBe(true);

        expect(attempts(otherPreset)).toHaveLength(1);
        expect(attempts(otherPreset)[0].aborted).toBe(false);
        expect(attempts(otherApi)).toHaveLength(1);
        expect(attempts(otherApi)[0].aborted).toBe(false);
        expect(attempts(listOpenAi)).toHaveLength(1);
        expect(attempts(listOpenAi)[0].aborted).toBe(false);
        expect(attempts(listNovel)).toHaveLength(1);
        expect(attempts(listNovel)[0].aborted).toBe(false);

        // Now invalidate only openai list reads; novel list & single-preset reads survive.
        invalidatePresetListResourceReads('openai');
        await waitForAttempt(listOpenAi, 2);
        expect(attempts(listOpenAi)[0].aborted).toBe(true);
        expect(attempts(listNovel)).toHaveLength(1);
        expect(attempts(listNovel)[0].aborted).toBe(false);
        expect(attempts(otherPreset)).toHaveLength(1);
        expect(attempts(otherPreset)[0].aborted).toBe(false);
        expect(attempts(otherApi)).toHaveLength(1);
        expect(attempts(otherApi)[0].aborted).toBe(false);

        latest(targetEnv).resolve({ core: { id: 'A-fresh' } });
        latest(targetExt).resolve({ scripts: ['fresh'] });
        latest(targetState).resolve({ data: { v: 2 } });
        latest(otherPreset).resolve({ core: { id: 'B' } });
        latest(otherApi).resolve({ core: { id: 'novelA' } });
        latest(listOpenAi).resolve({ names: ['PresetA', 'PresetB'] });
        latest(listNovel).resolve({ names: ['PresetA'] });

        expect((await pTargetEnv).value).toEqual({ core: { id: 'A-fresh' } });
        expect((await pTargetExt).value).toEqual({ scripts: ['fresh'] });
        expect((await pTargetState).value).toEqual({ data: { v: 2 } });
        expect((await pOtherPreset).value).toEqual({ core: { id: 'B' } });
        expect((await pOtherApi).value).toEqual({ core: { id: 'novelA' } });
        expect((await pListOpenAi).value).toEqual({ names: ['PresetA', 'PresetB'] });
        expect((await pListNovel).value).toEqual({ names: ['PresetA'] });
    });

    test('invalidateThemeResourceReads selectively targets named theme reads and respects includeList', async () => {
        const { attempts, latest, waitForAttempt, fetchMock } = createDeferredFetchHarness();
        globalThis.fetch = fetchMock;

        const themeA = '/api/themes/get?account=u1&name=Ocean&source=user';
        const themeB = '/api/themes/get?account=u1&name=Forest&source=user';
        const themeList = '/api/themes/list?account=u1';

        const pA = readResourceJson(themeA);
        const pB = readResourceJson(themeB);
        const pList = readResourceJson(themeList);

        invalidateThemeResourceReads('Ocean', { includeList: false });
        await waitForAttempt(themeA, 2);
        expect(attempts(themeA)[0].aborted).toBe(true);
        expect(attempts(themeB)).toHaveLength(1);
        expect(attempts(themeB)[0].aborted).toBe(false);
        expect(attempts(themeList)).toHaveLength(1);
        expect(attempts(themeList)[0].aborted).toBe(false);

        invalidateThemeResourceReads('Forest', { includeList: true });
        await Promise.all([
            waitForAttempt(themeB, 2),
            waitForAttempt(themeList, 2),
        ]);
        expect(attempts(themeB)[0].aborted).toBe(true);
        expect(attempts(themeList)[0].aborted).toBe(true);

        latest(themeA).resolve({ name: 'Ocean', v: 2 });
        latest(themeB).resolve({ name: 'Forest', v: 2 });
        latest(themeList).resolve({ names: ['Ocean', 'Forest'] });

        expect((await pA).value).toEqual({ name: 'Ocean', v: 2 });
        expect((await pB).value).toEqual({ name: 'Forest', v: 2 });
        expect((await pList).value).toEqual({ names: ['Ocean', 'Forest'] });
    });

    test('invalidateStateResources matches target and namespace without triggering network bootstrap fetches', async () => {
        const { attempts, latest, waitForAttempt, fetchMock } = createDeferredFetchHarness();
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

        await invalidateStateResources('/api/characters/state/get', { avatar: 'Alice.png' }, ['rpg']);
        await invalidateStateResources('/api/state/get', {}, ['ns_a']);

        await Promise.all([
            waitForAttempt(charAliceRpg, 2),
            waitForAttempt(globalNsA, 2),
        ]);
        // No /api/bootstrap/metadata fetch was issued by invalidateStateResources
        expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/api/bootstrap/metadata'))).toBe(false);

        expect(attempts(charAliceRpg)[0].aborted).toBe(true);
        expect(attempts(globalNsA)[0].aborted).toBe(true);
        expect(attempts(charAliceOther)).toHaveLength(1);
        expect(attempts(charAliceOther)[0].aborted).toBe(false);
        expect(attempts(charBobRpg)).toHaveLength(1);
        expect(attempts(charBobRpg)[0].aborted).toBe(false);
        expect(attempts(globalNsB)).toHaveLength(1);
        expect(attempts(globalNsB)[0].aborted).toBe(false);

        latest(charAliceRpg).resolve({ ok: true, v: 'fresh-rpg' });
        latest(globalNsA).resolve({ ok: true, v: 'fresh-a' });
        latest(charAliceOther).resolve({ ok: true });
        latest(charBobRpg).resolve({ ok: true });
        latest(globalNsB).resolve({ ok: true });

        expect((await pAliceRpg).value).toEqual({ ok: true, v: 'fresh-rpg' });
        expect((await pGlobalA).value).toEqual({ ok: true, v: 'fresh-a' });
        await Promise.all([pAliceOther, pBobRpg, pGlobalB]);
    });
});
