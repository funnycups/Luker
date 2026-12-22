import { describe, expect, jest, test } from '@jest/globals';

import {
    getLazyPresetSlotName,
    renameLazyPresetSlot,
} from '../../public/scripts/util/lazy-preset-slots.js';
import {
    clearDeletedPresetTombstones,
    clearPresetDeleted,
    getTrackedPresetApplicationPromise,
    hydrateIndexedPresetEntries,
    hydrateOrderedPresetEntries,
    hydrateSummaryTemplateList,
    listHydratedIndexedPresetNames,
    listHydratedOrderedPresetNames,
    markPresetDeleted,
    syncIndexedPresetSelectOptionValues,
    synthesizeCardBoundPresetList,
    trackPresetApplication,
} from '../../public/scripts/util/preset-hydration.js';

describe('preset hydration helpers', () => {
    test('preserves already-hydrated indexed preset objects when complete preload skips re-fetching them', () => {
        const bootstrap = hydrateIndexedPresetEntries({
            currentNames: undefined,
            currentBodies: undefined,
            nextNamesInput: ['Alpha', 'Active', 'Omega'],
            nextBodiesInput: [null, JSON.stringify({ temperature: 0.7 }), null],
        });

        expect(bootstrap.names).toEqual({ Alpha: 0, Active: 1, Omega: 2 });
        expect(bootstrap.bodies).toEqual([null, { temperature: 0.7 }, null]);

        // Simulate in-memory migration after bootstrap before warm preload completes
        bootstrap.bodies[1].migrated = true;

        expect(listHydratedIndexedPresetNames(bootstrap.names, bootstrap.bodies)).toEqual(['Active']);

        const completed = hydrateIndexedPresetEntries({
            currentNames: bootstrap.names,
            currentBodies: bootstrap.bodies,
            nextNamesInput: ['Alpha', 'Active', 'Omega'],
            nextBodiesInput: [
                JSON.stringify({ temperature: 0.2 }),
                null,
                JSON.stringify({ temperature: 0.9 }),
            ],
            preserveExisting: true,
        });

        expect(completed.names).toEqual({ Alpha: 0, Active: 1, Omega: 2 });
        expect(completed.bodies[0]).toEqual({ temperature: 0.2 });
        expect(completed.bodies[1]).toBe(bootstrap.bodies[1]);
        expect(completed.bodies[1]).toEqual({ temperature: 0.7, migrated: true });
        expect(completed.bodies[2]).toEqual({ temperature: 0.9 });
    });

    test('replaces indexed preset objects when preserveExisting is false', () => {
        const initial = hydrateIndexedPresetEntries({
            nextNamesInput: ['Active'],
            nextBodiesInput: [JSON.stringify({ temperature: 0.7 })],
        });

        const replaced = hydrateIndexedPresetEntries({
            currentNames: initial.names,
            currentBodies: initial.bodies,
            nextNamesInput: ['Active'],
            nextBodiesInput: [null],
            preserveExisting: false,
        });

        expect(replaced.bodies).toEqual([null]);
    });

    test('preserves already-hydrated ordered preset objects when preserveExisting is true', () => {
        const bootstrap = hydrateOrderedPresetEntries({
            nextNamesInput: ['First', 'Selected'],
            nextBodiesInput: [null, JSON.stringify({ temp: 0.5 })],
        });

        expect(listHydratedOrderedPresetNames(bootstrap.names, bootstrap.bodies)).toEqual(['Selected']);

        const completed = hydrateOrderedPresetEntries({
            currentNames: bootstrap.names,
            currentBodies: bootstrap.bodies,
            nextNamesInput: ['First', 'Selected'],
            nextBodiesInput: [JSON.stringify({ temp: 0.1 }), null],
            preserveExisting: true,
        });

        expect(completed.names).toEqual(['First', 'Selected']);
        expect(completed.bodies[0]).toEqual({ temp: 0.1 });
        expect(completed.bodies[1]).toBe(bootstrap.bodies[1]);
    });

    test('retains indexed presets created in memory during warm preload and keeps in-memory edits over stale disk strings', () => {
        const currentNames = { Default: 0, NewlyCreated: 1 };
        const editedDefault = { temperature: 0.88, savedInMemory: true };
        const createdPreset = { temperature: 0.42, extensions: { regex_scripts: [{ id: 'rx-new' }] } };
        const currentBodies = [editedDefault, createdPreset];

        const completed = hydrateIndexedPresetEntries({
            currentNames,
            currentBodies,
            nextNamesInput: ['Alpha', 'Default'],
            nextBodiesInput: [JSON.stringify({ temperature: 0.25 }), JSON.stringify({ temperature: 1.0 })],
            preserveExisting: true,
        });

        expect(completed.names).toEqual({
            Alpha: 0,
            Default: 1,
            NewlyCreated: 2,
        });
        expect(completed.bodies[completed.names.Alpha]).toEqual({ temperature: 0.25 });
        expect(completed.bodies[completed.names.Default]).toBe(editedDefault);
        expect(completed.bodies[completed.names.NewlyCreated]).toBe(createdPreset);
    });

    test('retains ordered presets created in memory during warm preload and keeps in-memory edits over stale disk strings', () => {
        const editedSelected = { temp: 0.77 };
        const createdOrdered = { temp: 0.33 };
        const completed = hydrateOrderedPresetEntries({
            currentNames: ['Selected', 'CreatedDuringPreload'],
            currentBodies: [editedSelected, createdOrdered],
            nextNamesInput: ['First', 'Selected'],
            nextBodiesInput: [JSON.stringify({ temp: 0.1 }), JSON.stringify({ temp: 0.5 })],
            preserveExisting: true,
        });

        expect(completed.names).toEqual(['First', 'Selected', 'CreatedDuringPreload']);
        expect(completed.bodies[0]).toEqual({ temp: 0.1 });
        expect(completed.bodies[1]).toBe(editedSelected);
        expect(completed.bodies[2]).toBe(createdOrdered);
    });

    test('synthesizeCardBoundPresetList appends a non-colliding ghost without mutating raw arrays', () => {
        const globalBody = { temperature: 0.7 };
        const raw = {
            presets: [globalBody],
            preset_names: { Default: 0 },
            settings: { temperature: 0.5 },
        };
        const ghostBody = { temperature: 0.42 };

        const synthesized = synthesizeCardBoundPresetList(raw, { name: 'CardOnly', body: ghostBody });

        expect(synthesized.preset_names).toEqual({ Default: 0, CardOnly: 1 });
        expect(synthesized.presets[0]).toBe(globalBody);
        expect(synthesized.presets[1]).toBe(ghostBody);
        expect(raw.presets).toEqual([globalBody]);
        expect(raw.preset_names).toEqual({ Default: 0 });
    });

    test('synthesizeCardBoundPresetList prefers active card-bound ghost over both null and hydrated colliding global slots', () => {
        const ghostBody = { temperature: 0.35, source: 'card' };

        const unhydratedRaw = {
            presets: [null, { temperature: 0.7 }],
            preset_names: { SharedName: 0, Default: 1 },
            settings: {},
        };
        const withNullSlot = synthesizeCardBoundPresetList(unhydratedRaw, { name: 'SharedName', body: ghostBody });
        expect(withNullSlot.preset_names).toEqual({ SharedName: 0, Default: 1 });
        expect(withNullSlot.presets[0]).toBe(ghostBody);
        expect(unhydratedRaw.presets[0]).toBeNull();

        const globalBody = { temperature: 0.99, source: 'global' };
        const hydratedRaw = {
            presets: [globalBody, { temperature: 0.7 }],
            preset_names: { SharedName: 0, Default: 1 },
            settings: {},
        };
        const withHydratedSlot = synthesizeCardBoundPresetList(hydratedRaw, { name: 'SharedName', body: ghostBody });
        expect(withHydratedSlot.preset_names).toEqual({ SharedName: 0, Default: 1 });
        expect(withHydratedSlot.presets[0]).toBe(ghostBody);
        expect(hydratedRaw.presets[0]).toBe(globalBody);
    });

    test('trackPresetApplication tracks latest promise per API, normalizes koboldhorde, and cleans up on settle', async () => {
        await expect(getTrackedPresetApplicationPromise('novel')).resolves.toBeUndefined();

        let resolveFirst;
        let resolveSecond;
        const first = new Promise((r) => { resolveFirst = r; });
        const second = new Promise((r) => { resolveSecond = r; });

        trackPresetApplication('kobold', first);
        let firstDone = false;
        const waitFirst = getTrackedPresetApplicationPromise('koboldhorde').then(() => { firstDone = true; });
        await Promise.resolve();
        expect(firstDone).toBe(false);

        trackPresetApplication('kobold', second);
        resolveFirst();
        await waitFirst;
        expect(firstDone).toBe(true);

        // First settling must not clear the newer tracked promise.
        let secondDone = false;
        const waitSecond = getTrackedPresetApplicationPromise('kobold').then(() => { secondDone = true; });
        await Promise.resolve();
        expect(secondDone).toBe(false);

        resolveSecond();
        await waitSecond;
        expect(secondDone).toBe(true);
    });

    test('hydrateSummaryTemplateList fetches only summary stubs, preserves concurrent edits, and skips 404/422', async () => {
        const list = [
            { name: 'AlreadyHydrated', prefix: '<t>', suffix: '</t>' },
            { name: 'StubA', _summary: true },
            { name: 'EditedMidFlight', _summary: true },
            { name: 'MissingDoc', _summary: true },
        ];
        const readCalls = [];
        const readDocument = jest.fn(async (name) => {
            readCalls.push(name);
            if (name === 'StubA') {
                return { prefix: '<a>', suffix: '</a>' };
            }
            if (name === 'EditedMidFlight') {
                list[2] = { name: 'EditedMidFlight', prefix: '<user-edit>', suffix: '</user-edit>' };
                return { prefix: '<stale>', suffix: '</stale>' };
            }
            if (name === 'MissingDoc') {
                const err = new Error('Not found');
                err.status = 404;
                throw err;
            }
            throw new Error(`Unexpected ${name}`);
        });

        await hydrateSummaryTemplateList(list, { readDocument, concurrency: 2 });

        expect(readCalls).toEqual(['StubA', 'EditedMidFlight', 'MissingDoc']);
        expect(list[0]).toEqual({ name: 'AlreadyHydrated', prefix: '<t>', suffix: '</t>' });
        expect(list[1]).toEqual({ name: 'StubA', prefix: '<a>', suffix: '</a>' });
        expect(list[2]).toEqual({ name: 'EditedMidFlight', prefix: '<user-edit>', suffix: '</user-edit>' });
        expect(list[3]).toEqual({ name: 'MissingDoc', _summary: true });
    });

    test('prevents locally deleted indexed presets from resurrecting during preserveExisting preload and clears tombstones on recreate, undo, or full reload', () => {
        clearDeletedPresetTombstones('openai');
        clearDeletedPresetTombstones('kobold');

        const activeBody = { temperature: 0.7 };
        markPresetDeleted('openai', 'DeletedDuringPreload');

        const merged = hydrateIndexedPresetEntries({
            currentNames: { Active: 0, KeptUnhydrated: 2 },
            currentBodies: [activeBody, undefined, null],
            nextNamesInput: ['Active', 'DeletedDuringPreload', 'KeptUnhydrated'],
            nextBodiesInput: [
                JSON.stringify({ temperature: 0.1 }),
                JSON.stringify({ temperature: 0.9 }),
                JSON.stringify({ temperature: 0.5 }),
            ],
            preserveExisting: true,
            lazy: { apiId: 'openai' },
        });

        expect(merged.names).toEqual({ Active: 0, KeptUnhydrated: 1 });
        expect(merged.bodies).toHaveLength(2);
        expect(merged.bodies[0]).toBe(activeBody);
        expect(merged.bodies[1]).toEqual({ temperature: 0.5 });

        // Alias normalization: koboldhorde deletion blocks kobold preload resurrection.
        markPresetDeleted('koboldhorde', 'GoneKobold');
        const koboldMerged = hydrateIndexedPresetEntries({
            currentNames: { Keep: 0 },
            currentBodies: [{ temp: 0.8 }],
            nextNamesInput: ['GoneKobold', 'Keep'],
            nextBodiesInput: [JSON.stringify({ temp: 0.2 }), JSON.stringify({ temp: 0.8 })],
            preserveExisting: true,
            lazy: { apiId: 'kobold' },
        });
        expect(koboldMerged.names).toEqual({ Keep: 0 });
        expect(koboldMerged.bodies).toHaveLength(1);

        // Undo restore puts the preset back into currentNames/currentBodies -> preserved and tombstone cleared.
        const restoredBody = { temperature: 0.91, restored: true };
        const afterUndo = hydrateIndexedPresetEntries({
            currentNames: { Active: 0, DeletedDuringPreload: 1 },
            currentBodies: [activeBody, restoredBody],
            nextNamesInput: ['Active', 'DeletedDuringPreload'],
            nextBodiesInput: [JSON.stringify({ temperature: 0.1 }), JSON.stringify({ temperature: 0.9 })],
            preserveExisting: true,
            lazy: { apiId: 'openai' },
        });
        expect(afterUndo.names).toEqual({ Active: 0, DeletedDuringPreload: 1 });
        expect(afterUndo.bodies[1]).toBe(restoredBody);

        // Explicit clearPresetDeleted allows recreated preset to load.
        markPresetDeleted('openai', 'Recreated');
        clearPresetDeleted('openai', 'Recreated');
        const recreated = hydrateIndexedPresetEntries({
            currentNames: { Active: 0 },
            currentBodies: [activeBody],
            nextNamesInput: ['Active', 'Recreated'],
            nextBodiesInput: [null, JSON.stringify({ temperature: 0.4 })],
            preserveExisting: true,
            lazy: { apiId: 'openai' },
        });
        expect(recreated.names).toEqual({ Active: 0, Recreated: 1 });
        expect(recreated.bodies[1]).toEqual({ temperature: 0.4 });

        // Authoritative full reload (preserveExisting: false) resets tombstones for that API.
        markPresetDeleted('openai', 'ReloadReset');
        const fullReload = hydrateIndexedPresetEntries({
            nextNamesInput: ['ReloadReset'],
            nextBodiesInput: [JSON.stringify({ temperature: 0.6 })],
            preserveExisting: false,
            lazy: { apiId: 'openai' },
        });
        expect(fullReload.names).toEqual({ ReloadReset: 0 });
        expect(fullReload.bodies).toEqual([{ temperature: 0.6 }]);
    });

    test('prevents locally deleted ordered presets from resurrecting during preserveExisting preload', () => {
        clearDeletedPresetTombstones('textgenerationwebui');
        const keepBody = { temp: 0.6 };
        markPresetDeleted('textgenerationwebui', 'RemovedTG');

        const merged = hydrateOrderedPresetEntries({
            currentNames: ['KeepTG'],
            currentBodies: [keepBody],
            nextNamesInput: ['RemovedTG', 'KeepTG', 'FreshTG'],
            nextBodiesInput: [
                JSON.stringify({ temp: 0.1 }),
                JSON.stringify({ temp: 0.2 }),
                JSON.stringify({ temp: 0.3 }),
            ],
            preserveExisting: true,
            lazy: { apiId: 'textgenerationwebui' },
        });

        expect(merged.names).toEqual(['KeepTG', 'FreshTG']);
        expect(merged.bodies).toHaveLength(2);
        expect(merged.bodies[0]).toBe(keepBody);
        expect(merged.bodies[1]).toEqual({ temp: 0.3 });
    });

    test('syncIndexedPresetSelectOptionValues remaps option values, skips special options, and keeps selected preset by name', () => {
        const makeOption = (value, text, { selected = false, groupHeader = false, charBound = false } = {}) => ({
            value,
            textContent: text,
            selected,
            dataset: groupHeader ? { presetGroupHeader: 'true' } : {},
            getAttribute: (attr) => (attr === 'data-luker-char-bound' && charBound ? '1' : null),
        });

        const optGui = makeOption('gui', 'GUI KoboldAI Settings');
        const optHeader = makeOption('__header__', 'Group 1', { groupHeader: true });
        const optBound = makeOption('__luker_card__::a::b', 'Default', { charBound: true });
        const optDefault = makeOption('0', '\u00A0\u00A0Default', { selected: true });
        const optCustom = makeOption('1', 'Custom');
        const options = [optGui, optHeader, optBound, optDefault, optCustom];

        let selectValue = '0';
        const selectEl = {
            querySelectorAll: () => options,
            get selectedOptions() {
                return options.filter((o) => o.selected);
            },
            get value() {
                return selectValue;
            },
            set value(next) {
                selectValue = String(next);
                for (const opt of options) {
                    opt.selected = opt.value === selectValue;
                }
            },
        };

        const updatedVal = syncIndexedPresetSelectOptionValues(
            selectEl,
            { Alpha: 0, Default: 1, Custom: 2 },
            { skipOption: (opt) => opt.value === 'gui' },
        );

        expect(updatedVal).toBe('1');
        expect(optGui.value).toBe('gui');
        expect(optHeader.value).toBe('__header__');
        expect(optBound.value).toBe('__luker_card__::a::b');
        expect(optDefault.value).toBe('1');
        expect(optCustom.value).toBe('2');
        expect(selectEl.value).toBe('1');
        expect(optDefault.selected).toBe(true);
    });

    test('keeps names and bodies indices aligned when preserveExisting runs without nextBodiesInput', () => {
        const editedDefault = { temperature: 0.8 };
        const createdLocal = { temperature: 0.4 };
        const indexed = hydrateIndexedPresetEntries({
            currentNames: { Default: 0, CreatedLocal: 1 },
            currentBodies: [editedDefault, createdLocal],
            nextNamesInput: ['Alpha', 'Default'],
            nextBodiesInput: undefined,
            preserveExisting: true,
        });

        expect(indexed.names).toEqual({
            Alpha: 0,
            Default: 1,
            CreatedLocal: 2,
        });
        expect(indexed.bodies).toEqual([null, editedDefault, createdLocal]);

        const orderedDefault = { temp: 0.7 };
        const orderedCreated = { temp: 0.3 };
        const ordered = hydrateOrderedPresetEntries({
            currentNames: ['Selected', 'CreatedOrdered'],
            currentBodies: [orderedDefault, orderedCreated],
            nextNamesInput: ['First', 'Selected'],
            nextBodiesInput: undefined,
            preserveExisting: true,
        });

        expect(ordered.names).toEqual(['First', 'Selected', 'CreatedOrdered']);
        expect(ordered.bodies).toEqual([null, orderedDefault, orderedCreated]);
    });

    test('preserves unhydrated lazy presets renamed in memory while background preload was in flight', () => {
        clearDeletedPresetTombstones('openai');
        clearDeletedPresetTombstones('textgenerationwebui');

        const loadSync = jest.fn((_apiId, name) => ({ hydratedName: name }));
        const bootIndexed = hydrateIndexedPresetEntries({
            nextNamesInput: ['Default', 'Alpha'],
            nextBodiesInput: [JSON.stringify({ temperature: 0.7 }), null],
            lazy: { apiId: 'openai', loadSync },
        });

        // Simulate user renaming unhydrated 'Alpha' -> 'AlphaRenamed' while T0 preload was in flight
        markPresetDeleted('openai', 'Alpha');
        const alphaIdx = bootIndexed.names.Alpha;
        delete bootIndexed.names.Alpha;
        bootIndexed.names.AlphaRenamed = alphaIdx;
        expect(renameLazyPresetSlot(bootIndexed.bodies, alphaIdx, 'AlphaRenamed')).toBe(true);

        const completedIndexed = hydrateIndexedPresetEntries({
            currentNames: bootIndexed.names,
            currentBodies: bootIndexed.bodies,
            nextNamesInput: ['Default', 'Alpha'],
            nextBodiesInput: [
                JSON.stringify({ temperature: 0.7 }),
                JSON.stringify({ temperature: 0.3 }),
            ],
            preserveExisting: true,
            lazy: { apiId: 'openai', loadSync },
        });

        expect(completedIndexed.names).toEqual({ Default: 0, AlphaRenamed: 1 });
        expect(getLazyPresetSlotName(completedIndexed.bodies, 1)).toBe('AlphaRenamed');
        expect(completedIndexed.bodies[1]).toEqual({ hydratedName: 'AlphaRenamed' });
        expect(loadSync).toHaveBeenCalledWith('openai', 'AlphaRenamed');

        // Same contract for ordered presets (textgenerationwebui)
        const loadOrderedSync = jest.fn((_apiId, name) => ({ hydratedName: name }));
        const bootOrdered = hydrateOrderedPresetEntries({
            nextNamesInput: ['DefaultTG', 'ColdTG'],
            nextBodiesInput: [JSON.stringify({ temp: 0.5 }), null],
            lazy: { apiId: 'textgenerationwebui', loadSync: loadOrderedSync },
        });
        markPresetDeleted('textgenerationwebui', 'ColdTG');
        bootOrdered.names[1] = 'ColdTGRenamed';
        expect(renameLazyPresetSlot(bootOrdered.bodies, 1, 'ColdTGRenamed')).toBe(true);

        const completedOrdered = hydrateOrderedPresetEntries({
            currentNames: bootOrdered.names,
            currentBodies: bootOrdered.bodies,
            nextNamesInput: ['DefaultTG', 'ColdTG'],
            nextBodiesInput: [JSON.stringify({ temp: 0.5 }), JSON.stringify({ temp: 0.2 })],
            preserveExisting: true,
            lazy: { apiId: 'textgenerationwebui', loadSync: loadOrderedSync },
        });

        expect(completedOrdered.names).toEqual(['DefaultTG', 'ColdTGRenamed']);
        expect(getLazyPresetSlotName(completedOrdered.bodies, 1)).toBe('ColdTGRenamed');
        expect(completedOrdered.bodies[1]).toEqual({ hydratedName: 'ColdTGRenamed' });
    });
});
