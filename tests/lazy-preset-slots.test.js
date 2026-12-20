// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, test, expect, jest } from '@jest/globals';
import {
    cloneLazyPresetArray,
    getLazyPresetSlotName,
    hasLazyPresetSlots,
    installLazyPresetSlots,
    peekPresetSlot,
    readPresetDocumentSync,
    removeLazyPresetSlot,
    renameLazyPresetSlot,
    setPresetSlotHydrated,
} from '../public/scripts/util/lazy-preset-slots.js';
import {
    hydrateIndexedPresetEntries,
    hydrateOrderedPresetEntries,
    listHydratedIndexedPresetNames,
    listHydratedOrderedPresetNames,
    synthesizeCardBoundPresetList,
} from '../public/scripts/util/preset-hydration.js';

describe('lazy preset slots', () => {
    test('unhydrated slots stay untouched by internal peek, list, re-hydrate, and card-bound synthesis', () => {
        const loadSync = jest.fn(() => ({ temperature: 0.9 }));
        const { names, bodies } = hydrateIndexedPresetEntries({
            nextNamesInput: ['Active', 'LazyA', 'LazyB'],
            nextBodiesInput: [JSON.stringify({ temperature: 0.5 }), null, null],
            lazy: { apiId: 'openai', loadSync },
        });

        expect(Array.isArray(bodies)).toBe(true);
        expect(peekPresetSlot(bodies, 0)).toEqual({ temperature: 0.5 });
        expect(peekPresetSlot(bodies, 1)).toBeNull();
        expect(peekPresetSlot(bodies, 2)).toBeNull();
        expect(hasLazyPresetSlots(bodies)).toBe(true);
        expect(hasLazyPresetSlots([{ temperature: 0.5 }])).toBe(false);
        expect(getLazyPresetSlotName(bodies, 0)).toBeNull();
        expect(getLazyPresetSlotName(bodies, 1)).toBe('LazyA');
        expect(getLazyPresetSlotName(bodies, 2)).toBe('LazyB');
        expect(getLazyPresetSlotName([{ temperature: 0.5 }], 0)).toBeNull();
        expect(listHydratedIndexedPresetNames(names, bodies)).toEqual(['Active']);

        const synthesized = synthesizeCardBoundPresetList(
            { presets: bodies, preset_names: names, settings: {} },
            { name: 'CardPreset', body: { temperature: 0.3 } },
        );
        expect(synthesized.presets).toHaveLength(4);
        expect(peekPresetSlot(synthesized.presets, 1)).toBeNull();
        expect(peekPresetSlot(synthesized.presets, 3)).toEqual({ temperature: 0.3 });

        const preserved = hydrateIndexedPresetEntries({
            currentNames: names,
            currentBodies: bodies,
            nextNamesInput: ['Active', 'LazyA', 'LazyB'],
            nextBodiesInput: [null, null, null],
            preserveExisting: true,
            lazy: { apiId: 'openai', loadSync },
        });
        expect(listHydratedIndexedPresetNames(preserved.names, preserved.bodies)).toEqual(['Active']);
        expect(loadSync).not.toHaveBeenCalled();
    });

    test('synchronous index read hydrates exactly once and returns a mutable plain property', () => {
        const loadSync = jest.fn((apiId, name) => ({ apiId, name, temperature: 0.77 }));
        const { names, bodies } = hydrateIndexedPresetEntries({
            nextNamesInput: ['Active', 'Other'],
            nextBodiesInput: [JSON.stringify({ temperature: 0.5 }), null],
            lazy: { apiId: 'openai', loadSync },
        });

        const first = bodies[names.Other];
        expect(first).toEqual({ apiId: 'openai', name: 'Other', temperature: 0.77 });
        expect(loadSync).toHaveBeenCalledTimes(1);
        expect(loadSync).toHaveBeenCalledWith('openai', 'Other');

        first.customFlag = true;
        const second = bodies[names.Other];
        expect(second).toBe(first);
        expect(second.customFlag).toBe(true);
        expect(loadSync).toHaveBeenCalledTimes(1);
        expect(peekPresetSlot(bodies, names.Other)).toBe(first);
        expect(Object.getOwnPropertyDescriptor(bodies, names.Other)?.get).toBeUndefined();
    });

    test('direct assignment or setPresetSlotHydrated populates slot without calling loadSync', () => {
        const loadSync = jest.fn(() => {
            throw new Error('loadSync should not be called');
        });
        const { names, bodies } = hydrateOrderedPresetEntries({
            nextNamesInput: ['Selected', 'Deferred'],
            nextBodiesInput: [JSON.stringify({ temp: 1 }), null],
            lazy: { apiId: 'textgenerationwebui', loadSync },
        });

        expect(listHydratedOrderedPresetNames(names, bodies)).toEqual(['Selected']);

        const asyncFetched = { temp: 2 };
        bodies[1] = asyncFetched;
        expect(loadSync).not.toHaveBeenCalled();
        expect(peekPresetSlot(bodies, 1)).toBe(asyncFetched);
        expect(bodies[1]).toBe(asyncFetched);
        expect(listHydratedOrderedPresetNames(names, bodies)).toEqual(['Selected', 'Deferred']);

        setPresetSlotHydrated(bodies, 1, { temp: 3 });
        expect(bodies[1]).toEqual({ temp: 3 });
    });

    test('cloned lazy array still lazily hydrates unhydrated indices when read synchronously', () => {
        const loadSync = jest.fn((apiId, name) => ({ apiId, name, value: 42 }));
        const raw = [null, { value: 1 }];
        installLazyPresetSlots(raw, {
            apiId: 'openai',
            nameForIndex: (i) => (i === 0 ? 'Deferred' : 'Loaded'),
            loadSync,
        });

        const cloned = cloneLazyPresetArray(raw, { append: { value: 99 } });
        expect(loadSync).not.toHaveBeenCalled();
        const loaded = cloned[0];
        expect(loaded).toEqual({ apiId: 'openai', name: 'Deferred', value: 42 });
        expect(loadSync).toHaveBeenCalledTimes(1);
        expect(cloned[2]).toEqual({ value: 99 });

        // Write-through: underlying source array must now hold the hydrated document
        // so subsequent reads and clones never issue redundant synchronous XHRs.
        expect(peekPresetSlot(raw, 0)).toBe(loaded);
        expect(hasLazyPresetSlots(raw)).toBe(false);
        expect(raw[0]).toBe(loaded);

        const secondClone = cloneLazyPresetArray(raw, { append: { value: 100 } });
        expect(peekPresetSlot(secondClone, 0)).toBe(loaded);
        expect(secondClone[0]).toBe(loaded);
        expect(loadSync).toHaveBeenCalledTimes(1);
    });

    test('chained lazy clones cascade write-through back to root and reuse async-hydrated root slots', () => {
        const loadSync = jest.fn((apiId, name) => ({ apiId, name, hydratedBy: 'sync' }));
        const raw = [null, null];
        installLazyPresetSlots(raw, {
            apiId: 'openai',
            nameForIndex: (i) => (i === 0 ? 'First' : 'Second'),
            loadSync,
        });

        const clone1 = cloneLazyPresetArray(raw);
        const clone2 = cloneLazyPresetArray(clone1);

        const first = clone2[0];
        expect(first).toEqual({ apiId: 'openai', name: 'First', hydratedBy: 'sync' });
        expect(peekPresetSlot(clone1, 0)).toBe(first);
        expect(peekPresetSlot(raw, 0)).toBe(first);
        expect(loadSync).toHaveBeenCalledTimes(1);

        // If root slot 1 is hydrated asynchronously before clone2[1] is read, clone2 reuses it without calling loadSync.
        const asyncDoc = { temperature: 0.65, hydratedBy: 'async' };
        raw[1] = asyncDoc;
        expect(clone2[1]).toBe(asyncDoc);
        expect(peekPresetSlot(clone2, 1)).toBe(asyncDoc);
        expect(loadSync).toHaveBeenCalledTimes(1);
    });

    test('lazy clone respects source removal/shift without corrupting shifted slots or re-fetching cleared slots', () => {
        const loadSync = jest.fn((apiId, name) => ({ apiId, name }));

        // Case 1: source array shifted via removeLazyPresetSlot after clone creation.
        const shiftedSource = [null, null];
        installLazyPresetSlots(shiftedSource, {
            apiId: 'textgenerationwebui',
            nameForIndex: (i) => (i === 0 ? 'Alpha' : 'Beta'),
            loadSync,
        });
        const staleClone = cloneLazyPresetArray(shiftedSource);
        removeLazyPresetSlot(shiftedSource, 0); // index 0 in shiftedSource is now 'Beta'

        const alphaFromStaleClone = staleClone[0];
        expect(alphaFromStaleClone).toEqual({ apiId: 'textgenerationwebui', name: 'Alpha' });
        // Shifted source slot 0 must still be lazy 'Beta', NOT overwritten by 'Alpha'!
        expect(getLazyPresetSlotName(shiftedSource, 0)).toBe('Beta');
        expect(shiftedSource[0]).toEqual({ apiId: 'textgenerationwebui', name: 'Beta' });

        // Case 2: source slot explicitly cleared to undefined (indexed deletion) before clone read.
        loadSync.mockClear();
        const clearedSource = [null];
        installLazyPresetSlots(clearedSource, {
            apiId: 'openai',
            nameForIndex: () => 'DeletedPreset',
            loadSync,
        });
        const cloneBeforeClear = cloneLazyPresetArray(clearedSource);
        setPresetSlotHydrated(clearedSource, 0, undefined);

        expect(cloneBeforeClear[0]).toBeNull();
        expect(loadSync).not.toHaveBeenCalled();
    });

    test('readPresetDocumentSync issues synchronous GET with account query and handles 200, 404, and 500', () => {
        const calls = [];
        function makeXhrCtor(status, responseText) {
            return class FakeXHR {
                open(method, url, asyncFlag) {
                    calls.push({ method, url, asyncFlag });
                }
                setRequestHeader(k, v) {
                    calls[calls.length - 1].headers = { ...(calls[calls.length - 1].headers || {}), [k]: v };
                }
                send() {
                    this.status = status;
                    this.responseText = responseText;
                }
            };
        }

        const ok = readPresetDocumentSync('openai', 'My Preset', {
            getAccount: () => 'alice',
            XMLHttpRequestCtor: makeXhrCtor(200, JSON.stringify({ temperature: 0.8 })),
        });
        expect(ok).toEqual({ temperature: 0.8 });
        expect(calls[0]).toEqual({
            method: 'GET',
            url: '/api/presets/get?account=alice&apiId=openai&name=My+Preset',
            asyncFlag: false,
            headers: { Accept: 'application/json' },
        });

        const missing = readPresetDocumentSync('openai', 'Gone', {
            getAccount: () => 'alice',
            XMLHttpRequestCtor: makeXhrCtor(404, '{"code":"not_found"}'),
        });
        expect(missing).toBeNull();

        expect(() => readPresetDocumentSync('openai', 'Broken', {
            getAccount: () => 'alice',
            XMLHttpRequestCtor: makeXhrCtor(500, 'boom'),
        })).toThrow(/500/);
    });

    test('removeLazyPresetSlot shifts remaining lazy and hydrated slots without firing getters', () => {
        const loadSync = jest.fn((apiId, name) => ({ apiId, name }));
        const { names, bodies } = hydrateOrderedPresetEntries({
            nextNamesInput: ['A', 'B', 'C', 'D'],
            nextBodiesInput: [JSON.stringify({ id: 'A' }), null, null, JSON.stringify({ id: 'D' })],
            lazy: { apiId: 'textgenerationwebui', loadSync },
        });

        names.splice(1, 1);
        removeLazyPresetSlot(bodies, 1);

        expect(loadSync).not.toHaveBeenCalled();
        expect(bodies).toHaveLength(3);
        expect(peekPresetSlot(bodies, 0)).toEqual({ id: 'A' });
        expect(peekPresetSlot(bodies, 1)).toBeNull();
        expect(peekPresetSlot(bodies, 2)).toEqual({ id: 'D' });
        expect(bodies[1]).toEqual({ apiId: 'textgenerationwebui', name: 'C' });
        expect(loadSync).toHaveBeenCalledTimes(1);
        expect(loadSync).toHaveBeenCalledWith('textgenerationwebui', 'C');
    });

    test('renameLazyPresetSlot updates unhydrated slot name without firing sync XHR and hydrates with new name', () => {
        const loadSync = jest.fn((apiId, name) => ({ apiId, name, temperature: 0.6 }));
        const { names, bodies } = hydrateIndexedPresetEntries({
            nextNamesInput: ['Active', 'OldLazy'],
            nextBodiesInput: [JSON.stringify({ temperature: 0.5 }), null],
            lazy: { apiId: 'openai', loadSync },
        });

        const idx = names.OldLazy;
        delete names.OldLazy;
        names.NewLazy = idx;

        expect(peekPresetSlot(bodies, idx)).toBeNull();
        expect(renameLazyPresetSlot(bodies, idx, 'NewLazy')).toBe(true);
        expect(loadSync).not.toHaveBeenCalled();
        expect(getLazyPresetSlotName(bodies, idx)).toBe('NewLazy');
        expect(peekPresetSlot(bodies, idx)).toBeNull();

        // Reading the renamed slot hydrates using the new canonical name, never the old name.
        expect(bodies[idx]).toEqual({ apiId: 'openai', name: 'NewLazy', temperature: 0.6 });
        expect(loadSync).toHaveBeenCalledTimes(1);
        expect(loadSync).toHaveBeenCalledWith('openai', 'NewLazy');

        // Calling rename on an already-hydrated slot is a no-op returning false.
        expect(renameLazyPresetSlot(bodies, idx, 'AnotherName')).toBe(false);
    });
});
