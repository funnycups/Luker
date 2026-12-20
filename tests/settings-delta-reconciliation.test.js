// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

import {
    applySettingsDeltaToLiveMirrors,
    createFlushableDebouncedSave,
    createLiveSettingsDeltaController,
    createSettingsSaveCoordinator,
    createSettingsSnapshotStore,
} from '../public/scripts/lib/settings-save-coordinator.js';
import {
    createIdempotencyHeaders,
    generateIdempotencyKey,
} from '../public/scripts/lib/idempotency.js';
import {
    commitTrashToken,
    restoreTrashToken,
} from '../public/scripts/lib/trash-client.js';
import {
    createObjectPatchWorkerState,
    handleObjectPatchWorkerMessage,
} from '../public/scripts/workers/object-patch-worker.js';
import {
    buildObjectPatchOperations,
    cleanupObjectPatchWorker,
    diffSerializedSettingsWithWorker as realDiffSerializedSettingsWithWorker,
    getActiveObjectPatchWorker,
    registerObjectPatchWorkerResetListener,
} from '../public/scripts/lib/object-patch-worker.js';
import {
    applyCommittedSnapshotOperations,
    applyPatch,
    compare as compareJsonPatch,
} from '../public/scripts/util/fast-json-patch.js';

const SERVER_IDEMPOTENCY_KEY_RE = /^[\x21-\x7e]{1,128}$/;

function createInProcessWorkerBridge(workerState) {
    const messages = [];
    const worker = {
        postMessage(msg) {
            messages.push(structuredClone(msg));
            handleObjectPatchWorkerMessage(workerState, msg);
        },
    };
    return { worker, messages };
}

function createCoordinatorHarness({ initialLive = null, withWorker = true, isSettingsReady = () => true, onEmitSettingsUpdated = null } = {}) {
    const live = initialLive ?? {
        active_character: 'Alice.png',
        tag_map: {
            'Alice.png': ['rpg'],
            'Bob.png': ['sci-fi'],
        },
        world_info_settings: {
            world_info: {
                charLore: [{ name: 'Alice', extraBooks: ['BookA'] }],
                globalSelect: ['BookA'],
            },
        },
        extension_settings: {
            note: { chara: [{ name: 'Alice.png', prompt: 'Hello' }] },
        },
        power_user: {
            theme: 'Default',
        },
        oai_settings: {
            preset_settings_openai: 'Default',
        },
    };

    const workerState = withWorker ? createObjectPatchWorkerState() : null;
    const workerBridge = withWorker ? createInProcessWorkerBridge(workerState) : null;
    const snapshotStore = createSettingsSnapshotStore();
    const scheduledDebounces = [];
    let debouncedSave;

    const rememberSettingsSnapshot = (nextSettings, opts = {}) => {
        snapshotStore.remember(nextSettings, {
            ...opts,
            worker: workerBridge?.worker ?? null,
        });
    };

    const diffSerializedSettingsWithWorker = withWorker
        ? async (previousSnapshot, nextSerialized, options = {}) => {
            const reply = handleObjectPatchWorkerMessage(workerState, {
                id: 1,
                action: 'diffSerializedSnapshot',
                snapshotKey: 'settings',
                nextSerialized,
                maxOperations: options.maxOperations ?? 4000,
                attachTests: true,
                ...snapshotStore.getWorkerSeedPayload(previousSnapshot),
            });
            snapshotStore.markWorkerSeeded();
            if (!reply?.ok) {
                throw new Error(reply?.error || 'Worker diff failed');
            }
            return {
                operations: reply.operations,
                commit() {
                    handleObjectPatchWorkerMessage(workerState, {
                        action: 'commitSnapshot',
                        stageId: 1,
                    });
                },
                discard() {
                    handleObjectPatchWorkerMessage(workerState, {
                        action: 'discardSnapshot',
                        stageId: 1,
                    });
                },
            };
        }
        : null;

    const coord = createSettingsSaveCoordinator({
        isSettingsReady,
        scheduleDebouncedSave: (lc, opts) => {
            scheduledDebounces.push({ lc, opts });
            debouncedSave(lc, opts);
        },
        flushDebouncedSave: () => debouncedSave.flush(),
        isDebouncedSavePending: () => debouncedSave.pending(),
        buildSettingsPayload: () => structuredClone(live),
        getSettingsSnapshot: () => snapshotStore.get(),
        rememberSettingsSnapshot,
        diffSerializedSettingsWithWorker,
        buildObjectPatchOperations: (prev, next) => compareJsonPatch(prev, next),
        applyCommittedSnapshotOperations,
        shouldUseSettingsPatch: (ops) => ops.length > 0,
        getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        emitSettingsUpdated: async (info) => {
            if (onEmitSettingsUpdated) {
                await onEmitSettingsUpdated(info);
            }
        },
    });

    debouncedSave = createFlushableDebouncedSave(
        (lc = 0, opts = undefined) => coord.saveSettings(lc, opts),
        5000,
    );

    return {
        live,
        coord,
        debouncedSave,
        snapshotStore,
        workerState,
        workerMessages: workerBridge?.messages ?? [],
        scheduledDebounces,
        scheduleDebouncedSave: (lc = 0, opts = undefined) => debouncedSave(lc, opts),
        clearDebounceTimer: () => debouncedSave.cancel(),
    };
}

describe('createFlushableDebouncedSave', () => {
    afterEach(() => {
        jest.useRealTimers();
    });

    test('supports pending(), cancel(), and flush() without re-invoking once cleared', () => {
        jest.useFakeTimers();
        const spy = jest.fn((a, b) => `${a}:${b}`);
        const debounced = createFlushableDebouncedSave(spy, 1000);

        expect(debounced.pending()).toBe(false);
        expect(debounced.flush()).toBeUndefined();
        expect(spy).not.toHaveBeenCalled();

        // Cancel prevents scheduled timer execution
        debounced('one', 1);
        expect(debounced.pending()).toBe(true);
        debounced.cancel();
        expect(debounced.pending()).toBe(false);
        jest.advanceTimersByTime(2000);
        expect(spy).not.toHaveBeenCalled();

        // Flush executes immediately with last arguments and clears pending state
        debounced('two', 2);
        debounced('three', 3);
        expect(debounced.pending()).toBe(true);
        expect(debounced.flush()).toBe('three:3');
        expect(debounced.pending()).toBe(false);
        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy).toHaveBeenCalledWith('three', 3);

        // Subsequent flush or timer tick is a no-op
        expect(debounced.flush()).toBeUndefined();
        jest.advanceTimersByTime(2000);
        expect(spy).toHaveBeenCalledTimes(1);

        // Natural timer fire also clears pending()
        debounced('four', 4);
        expect(debounced.pending()).toBe(true);
        jest.advanceTimersByTime(1000);
        expect(debounced.pending()).toBe(false);
        expect(spy).toHaveBeenCalledTimes(2);
        expect(spy).toHaveBeenLastCalledWith('four', 4);
    });
});

describe('flushPendingSettingsSave barrier', () => {
    let origFetch;

    beforeEach(() => {
        origFetch = globalThis.fetch;
        jest.spyOn(console, 'error').mockImplementation(() => {});
        jest.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
        globalThis.fetch = origFetch;
        jest.restoreAllMocks();
    });

    test('cancels pending debounce timer, runs dirty save immediately, and awaits in-flight save before resolving', async () => {
        const events = [];
        const fetchGates = [];
        globalThis.fetch = jest.fn((url, init) => {
            const body = JSON.parse(init.body);
            events.push(`fetch:start:${url}`);
            const gate = Promise.withResolvers();
            fetchGates.push({ url, body, resolve: gate.resolve });
            return gate.promise;
        });

        const h = createCoordinatorHarness({ withWorker: false });
        // Start an in-flight direct save first
        const inFlight = h.coord.saveSettings(0, { directSave: true });
        expect(fetchGates).toHaveLength(1);

        // Mutate live state and queue a debounced save while first save is still in-flight
        h.live.tag_map['Carol.png'] = ['fantasy'];
        h.scheduleDebouncedSave(0, { directSave: false });

        let barrierResolved = false;
        const barrierPromise = h.coord.flushPendingSettingsSave().then(() => {
            barrierResolved = true;
            events.push('barrier:resolved');
        });

        await Promise.resolve();
        await Promise.resolve();
        expect(barrierResolved).toBe(false);

        fetchGates[0].resolve({ ok: true, status: 200, statusText: 'OK' });
        await inFlight;
        while (fetchGates.length < 2) {
            await Promise.resolve();
        }
        expect(barrierResolved).toBe(false);
        expect(fetchGates[1].url).toBe('/api/settings/patch');

        fetchGates[1].resolve({ ok: true, status: 200, statusText: 'OK' });
        await barrierPromise;
        expect(barrierResolved).toBe(true);
        expect(events).toEqual([
            'fetch:start:/api/settings/save',
            'fetch:start:/api/settings/patch',
            'barrier:resolved',
        ]);
        h.clearDebounceTimer();
    });

    test('external barrier waits for an independent save suspended mid-await inside SETTINGS_UPDATED and drains follow-up saves', async () => {
        let h;
        let emitStage = 0;
        const emitPauseGate = Promise.withResolvers();
        const emitEnteredGate = Promise.withResolvers();
        const fetchGates = [];

        globalThis.fetch = jest.fn(() => {
            const gate = Promise.withResolvers();
            fetchGates.push(gate);
            return gate.promise;
        });

        h = createCoordinatorHarness({
            withWorker: false,
            onEmitSettingsUpdated: async () => {
                emitStage += 1;
                if (emitStage === 1) {
                    emitEnteredGate.resolve();
                    await emitPauseGate.promise;
                    h.live.power_user.theme = 'PostAsyncListenerTheme';
                    h.scheduleDebouncedSave(0, { asyncDiff: false });
                }
            },
        });

        const firstSave = h.coord.saveSettings(0, { directSave: true });
        while (fetchGates.length < 1) await Promise.resolve();
        fetchGates[0].resolve({ ok: true, status: 200, statusText: 'OK' });

        // Wait until Save 1 has released settingsSaveInFlight and is suspended mid-await inside SETTINGS_UPDATED
        await emitEnteredGate.promise;
        expect(h.coord.getInFlightPromise()).toBeNull();

        let barrierResolved = false;
        const externalBarrier = h.coord.flushPendingSettingsSave().then(() => {
            barrierResolved = true;
        });

        await Promise.resolve();
        await Promise.resolve();
        expect(barrierResolved).toBe(false);

        // Resume the async SETTINGS_UPDATED listener, which schedules a debounced follow-up save
        emitPauseGate.resolve();
        while (fetchGates.length < 2) await Promise.resolve();
        expect(barrierResolved).toBe(false);

        fetchGates[1].resolve({ ok: true, status: 200, statusText: 'OK' });
        await Promise.all([firstSave, externalBarrier]);
        expect(barrierResolved).toBe(true);
        expect(h.snapshotStore.get().power_user.theme).toBe('PostAsyncListenerTheme');
        h.clearDebounceTimer();
    });

    test('re-entrant flushPendingSettingsSave inside SETTINGS_UPDATED drains nested save without deadlocking', async () => {
        let h;
        let triggeredNested = false;
        let reentrantCompleted = false;
        const fetchGates = [];

        globalThis.fetch = jest.fn(() => {
            const gate = Promise.withResolvers();
            fetchGates.push(gate);
            return gate.promise;
        });

        h = createCoordinatorHarness({
            withWorker: false,
            onEmitSettingsUpdated: async () => {
                if (!triggeredNested) {
                    triggeredNested = true;
                    h.live.power_user.theme = 'ReentrantFollowup';
                    h.scheduleDebouncedSave(0, { asyncDiff: false });
                    await h.coord.flushPendingSettingsSave();
                    reentrantCompleted = true;
                }
            },
        });

        const firstSave = h.coord.saveSettings(0, { directSave: true });
        while (fetchGates.length < 1) await Promise.resolve();
        fetchGates[0].resolve({ ok: true, status: 200, statusText: 'OK' });

        while (fetchGates.length < 2) await Promise.resolve();
        fetchGates[1].resolve({ ok: true, status: 200, statusText: 'OK' });

        await firstSave;
        expect(reentrantCompleted).toBe(true);
        expect(h.snapshotStore.get().power_user.theme).toBe('ReentrantFollowup');
        h.clearDebounceTimer();
    });

    test('resolves immediately without saving when nothing is pending or in flight, and stops cleanly on deferred save', async () => {
        const fetchMock = jest.fn(async () => ({ ok: true, status: 200, statusText: 'OK' }));
        globalThis.fetch = fetchMock;

        const readyHarness = createCoordinatorHarness({ withWorker: false });
        await readyHarness.coord.flushPendingSettingsSave();
        expect(fetchMock).not.toHaveBeenCalled();

        const deferredHarness = createCoordinatorHarness({
            withWorker: false,
            isSettingsReady: () => false,
        });
        deferredHarness.scheduleDebouncedSave(0, undefined);
        await expect(deferredHarness.coord.flushPendingSettingsSave()).resolves.toBeUndefined();
        expect(fetchMock).not.toHaveBeenCalled();
        deferredHarness.clearDebounceTimer();
    });
});

describe('reconcileServerSettingsDelta, atomic live mirrors, and createLiveSettingsDeltaController', () => {
    let origFetch;

    beforeEach(() => {
        origFetch = globalThis.fetch;
        jest.spyOn(console, 'error').mockImplementation(() => {});
        jest.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
        globalThis.fetch = origFetch;
        jest.restoreAllMocks();
    });

    function createLiveControllerHarness({
        withWorker = true,
        persistedSettingsSynced = true,
        shareGlobalSelectArray = false,
        initialPersistedSettings = null,
    } = {}) {
        const h = createCoordinatorHarness({ withWorker });
        let persistedSynced = persistedSettingsSynced;
        let persistedSettings = initialPersistedSettings ?? structuredClone(h.live);

        const tagMap = h.live.tag_map;
        const worldInfo = h.live.world_info_settings.world_info;
        const selectedWorldInfo = shareGlobalSelectArray
            ? worldInfo.globalSelect
            : [...worldInfo.globalSelect];
        const extensionSettings = h.live.extension_settings;
        const powerUser = h.live.power_user;
        const oaiSettings = h.live.oai_settings;
        let activeCharacter = h.live.active_character;

        const controller = createLiveSettingsDeltaController({
            coordinator: h.coord,
            getMirrors: () => ({
                tag_map: tagMap,
                world_info: worldInfo,
                extension_settings: extensionSettings,
                power_user: powerUser,
                oai_settings: oaiSettings,
            }),
            getPrefixMirrors: () => [
                ['/world_info_settings/world_info', worldInfo],
            ],
            getScalars: () => ({
                active_character: {
                    set: (value) => {
                        activeCharacter = value;
                        h.live.active_character = value;
                    },
                },
            }),
            getSelectedWorldInfo: () => selectedWorldInfo,
            getWorldInfo: () => worldInfo,
            getPersistedSettings: () => persistedSettings,
            setPersistedSettings: (next) => { persistedSettings = next; },
            isPersistedSettingsSynced: () => persistedSynced,
            applyCommittedSnapshotOperations,
        });

        return {
            ...h,
            controller,
            tagMap,
            worldInfo,
            selectedWorldInfo,
            extensionSettings,
            powerUser,
            oaiSettings,
            getActiveCharacter: () => activeCharacter,
            getPersistedSettings: () => persistedSettings,
            setPersistedSynced: (v) => { persistedSynced = v; },
        };
    }

    test('reconciles previousSnapshot, diff worker, live mirrors, selected_world_info, and persisted settings without calling saveSettingsDebounced', async () => {
        const requests = [];
        globalThis.fetch = jest.fn(async (url, init) => {
            requests.push({ url, body: JSON.parse(init.body) });
            return { ok: true, status: 200, statusText: 'OK' };
        });

        const h = createLiveControllerHarness({ withWorker: true, persistedSettingsSynced: true });
        await h.coord.saveSettings(0, { directSave: true });
        expect(requests).toHaveLength(1);
        const debouncesBefore = h.scheduledDebounces.length;
        const workerMsgsBefore = h.workerMessages.length;

        const deltaOps = [
            { op: 'remove', path: '/tag_map/Alice.png' },
            { op: 'add', path: '/tag_map/Carol.png', value: ['mystery'] },
            { op: 'replace', path: '/power_user/theme', value: 'ReconciledTheme' },
            { op: 'add', path: '/world_info_settings/world_info/globalSelect/-', value: 'BookB' },
            { op: 'remove', path: '/world_info_settings/world_info/globalSelect/0' },
            { op: 'remove', path: '/active_character' },
        ];

        h.controller.reconcile(deltaOps);

        expect(h.scheduledDebounces).toHaveLength(debouncesBefore);
        expect(h.tagMap).toEqual({ 'Bob.png': ['sci-fi'], 'Carol.png': ['mystery'] });
        expect(h.powerUser.theme).toBe('ReconciledTheme');
        expect(h.worldInfo.globalSelect).toEqual(['BookB']);
        expect(h.selectedWorldInfo).toEqual(['BookB']);
        expect(h.getActiveCharacter()).toBeUndefined();
        expect(h.getPersistedSettings().tag_map).toEqual({ 'Bob.png': ['sci-fi'], 'Carol.png': ['mystery'] });
        expect(h.getPersistedSettings().power_user.theme).toBe('ReconciledTheme');
        expect(h.getPersistedSettings().active_character).toBeUndefined();

        const setSnapshotMsgs = h.workerMessages.slice(workerMsgsBefore).filter((m) => m.action === 'setSnapshot');
        expect(setSnapshotMsgs).toHaveLength(1);
        expect(JSON.parse(setSnapshotMsgs[0].serialized).tag_map).toEqual({
            'Bob.png': ['sci-fi'],
            'Carol.png': ['mystery'],
        });
        expect(h.workerState.snapshots.get('settings').tag_map).toEqual({
            'Bob.png': ['sci-fi'],
            'Carol.png': ['mystery'],
        });

        await h.coord.saveSettings(0, { asyncDiff: true });
        expect(requests).toHaveLength(1);
    });

    test('handles shared selected_world_info === world_info.globalSelect, skips persisted settings patch when unsynced, and supports applyToMemory directly', () => {
        const sharedHarness = createLiveControllerHarness({
            withWorker: false,
            persistedSettingsSynced: false,
            shareGlobalSelectArray: true,
        });
        const initialPersistedRef = sharedHarness.getPersistedSettings();

        sharedHarness.controller.reconcile([
            { op: 'add', path: '/world_info_settings/world_info/globalSelect/-', value: 'BookB' },
            { op: 'remove', path: '/world_info_settings/world_info/globalSelect/0' },
        ]);
        expect(sharedHarness.worldInfo.globalSelect).toBe(sharedHarness.selectedWorldInfo);
        expect(sharedHarness.selectedWorldInfo).toEqual(['BookB']);
        expect(sharedHarness.getPersistedSettings()).toBe(initialPersistedRef);

        // applyToMemory mutates mirrors and syncs separate selected_world_info without requiring snapshot
        const separateHarness = createLiveControllerHarness({ withWorker: false });
        separateHarness.controller.applyToMemory([
            { op: 'replace', path: '/world_info_settings/world_info/globalSelect', value: ['RestoredBook'] },
        ]);
        expect(separateHarness.worldInfo.globalSelect).toEqual(['RestoredBook']);
        expect(separateHarness.selectedWorldInfo).toEqual(['RestoredBook']);
    });

    test('subsequent saveSettings after reconcile([{ op: remove, path: /tag_map/Alice.png }]) produces zero redundant remove ops even when another setting changes', async () => {
        const requests = [];
        globalThis.fetch = jest.fn(async (url, init) => {
            requests.push({ url, body: JSON.parse(init.body) });
            return { ok: true, status: 200, statusText: 'OK' };
        });

        const h = createLiveControllerHarness({ withWorker: true });
        await h.coord.saveSettings(0, { directSave: true });

        h.controller.reconcile([{ op: 'remove', path: '/tag_map/Alice.png' }]);

        h.powerUser.theme = 'Midnight';
        const outcome = await h.coord.saveSettings(0, { asyncDiff: true });
        expect(outcome.ok).toBe(true);
        expect(requests).toHaveLength(2);
        expect(requests[1].url).toBe('/api/settings/patch');
        expect(requests[1].body.operations).toEqual([
            { op: 'test', path: '/power_user/theme', value: 'Default' },
            { op: 'replace', path: '/power_user/theme', value: 'Midnight' },
        ]);
        expect(requests[1].body.operations.some((op) => op.path === '/tag_map/Alice.png')).toBe(false);
    });

    test('reconcileServerSettingsDelta keeps worker seed updated when worker was not yet initialized and leaves null snapshot null', () => {
        const h = createCoordinatorHarness({ withWorker: false });

        h.coord.reconcileServerSettingsDelta([{ op: 'remove', path: '/tag_map/Alice.png' }]);
        expect(h.snapshotStore.get()).toBeNull();

        h.snapshotStore.remember(structuredClone(h.live), {
            serialized: JSON.stringify(h.live),
            syncWorker: true,
            worker: null,
        });
        h.coord.reconcileServerSettingsDelta([{ op: 'remove', path: '/tag_map/Alice.png' }]);
        const seed = h.snapshotStore.getWorkerSeedPayload(h.snapshotStore.get());
        expect(JSON.parse(seed.previousSerialized).tag_map).toEqual({ 'Bob.png': ['sci-fi'] });
    });

    test('atomic rollback: failed mid-batch operation leaves snapshot, worker, live mirrors, selected_world_info, and persisted settings untouched', async () => {
        globalThis.fetch = jest.fn(async () => ({ ok: true, status: 200, statusText: 'OK' }));

        // 1. Standalone applySettingsDeltaToLiveMirrors rolls back earlier ops if a later op fails
        const tagMap = { 'Alice.png': ['rpg'] };
        const worldInfo = { globalSelect: ['BookA'] };
        expect(() => applySettingsDeltaToLiveMirrors([
            { op: 'add', path: '/tag_map/Carol.png', value: ['fantasy'] },
            { op: 'remove', path: '/world_info/globalSelect/99' },
        ], {
            mirrors: { tag_map: tagMap, world_info: worldInfo },
        })).toThrow(/out of bounds/i);
        expect(tagMap).toEqual({ 'Alice.png': ['rpg'] });

        // 2. Full controller fails when later op misses persisted settings container -> snapshot, worker, mirrors, selectedWorldInfo, and persistedSettings stay unchanged
        const h = createLiveControllerHarness({
            withWorker: true,
            persistedSettingsSynced: true,
            initialPersistedSettings: {
                tag_map: { 'Alice.png': ['rpg'], 'Bob.png': ['sci-fi'] },
                world_info_settings: { world_info: { charLore: [], globalSelect: ['BookA'] } },
                power_user: {},
            },
        });
        await h.coord.saveSettings(0, { directSave: true });
        const baselineSnapshot = structuredClone(h.snapshotStore.get());
        const baselineWorker = structuredClone(h.workerState.snapshots.get('settings'));
        const baselinePersisted = structuredClone(h.getPersistedSettings());

        // Op 1 would succeed everywhere, Op 2 succeeds on snapshot & live powerUser.theme,
        // but fails on persistedSettings because persistedSettings.power_user has no theme property for `replace`
        expect(() => h.controller.reconcile([
            { op: 'add', path: '/tag_map/Carol.png', value: ['mystery'] },
            { op: 'add', path: '/world_info_settings/world_info/globalSelect/-', value: 'BookB' },
            { op: 'replace', path: '/power_user/theme', value: 'ShouldRollback' },
        ])).toThrow(/replace/i);

        expect(h.tagMap).toEqual({ 'Alice.png': ['rpg'], 'Bob.png': ['sci-fi'] });
        expect(h.worldInfo.globalSelect).toEqual(['BookA']);
        expect(h.selectedWorldInfo).toEqual(['BookA']);
        expect(h.powerUser.theme).toBe('Default');
        expect(h.snapshotStore.get()).toEqual(baselineSnapshot);
        expect(h.workerState.snapshots.get('settings')).toEqual(baselineWorker);
        expect(h.getPersistedSettings()).toEqual(baselinePersisted);
    });

    test('applySettingsDeltaToLiveMirrors preserves ESM object identities, handles RFC 6902 arrays and ~0/~1 escapes, and rejects prototype pollution', () => {
        const tagMap = { 'Alice.png': ['rpg'] };
        const worldInfo = {
            charLore: [{ name: 'Alice', extraBooks: ['WorldA', 'WorldC'] }],
            globalSelect: ['WorldA'],
        };
        const extensionSettings = { note: { chara: [] } };
        const powerUser = { theme: 'Default', theme_overrides: {} };
        const oaiSettings = { preset_settings_openai: 'Default' };
        let activeCharacter = 'Alice.png';
        const selectedWorldInfo = ['WorldA'];

        const mirrors = {
            tag_map: tagMap,
            world_info: worldInfo,
            extension_settings: extensionSettings,
            power_user: powerUser,
            oai_settings: oaiSettings,
        };
        const prefixMirrors = [
            ['/world_info_settings/world_info', worldInfo],
        ];
        const scalars = {
            active_character: {
                set: (v) => { activeCharacter = v; },
            },
        };

        const ops = [
            { op: 'add', path: '/tag_map/foo~1bar~0baz.png', value: ['escaped'] },
            { op: 'add', path: '/world_info_settings/world_info/charLore/0/extraBooks/1', value: 'WorldB' },
            { op: 'add', path: '/world_info_settings/world_info/globalSelect/-', value: 'WorldB' },
            { op: 'remove', path: '/world_info_settings/world_info/globalSelect/0' },
            { op: 'add', path: '/extension_settings/note/chara/0', value: { name: 'Alice.png', prompt: 'Note' } },
            { op: 'replace', path: '/power_user/theme', value: 'Restored' },
            { op: 'replace', path: '/oai_settings/preset_settings_openai', value: 'Custom' },
            { op: 'remove', path: '/active_character' },
        ];

        applySettingsDeltaToLiveMirrors(ops, {
            mirrors,
            prefixMirrors,
            scalars,
            onMutation: () => {
                selectedWorldInfo.splice(0, selectedWorldInfo.length, ...(worldInfo.globalSelect || []));
            },
        });

        expect(mirrors.tag_map).toBe(tagMap);
        expect(mirrors.world_info).toBe(worldInfo);
        expect(mirrors.extension_settings).toBe(extensionSettings);
        expect(mirrors.power_user).toBe(powerUser);
        expect(mirrors.oai_settings).toBe(oaiSettings);

        expect(tagMap['foo/bar~baz.png']).toEqual(['escaped']);
        expect(worldInfo.charLore[0].extraBooks).toEqual(['WorldA', 'WorldB', 'WorldC']);
        expect(worldInfo.globalSelect).toEqual(['WorldB']);
        expect(selectedWorldInfo).toEqual(['WorldB']);
        expect(extensionSettings.note.chara).toEqual([{ name: 'Alice.png', prompt: 'Note' }]);
        expect(powerUser.theme).toBe('Restored');
        expect(oaiSettings.preset_settings_openai).toBe('Custom');
        expect(activeCharacter).toBeUndefined();

        applySettingsDeltaToLiveMirrors([
            { op: 'replace', path: '/tag_map', value: { 'Reset.png': ['fresh'] } },
        ], { mirrors, prefixMirrors, scalars });
        expect(mirrors.tag_map).toBe(tagMap);
        expect(tagMap).toEqual({ 'Reset.png': ['fresh'] });

        for (const badPath of [
            '/__proto__/polluted',
            '/power_user/__proto__/polluted',
            '/power_user/constructor/prototype/polluted',
            '/tag_map/prototype',
        ]) {
            expect(() => applySettingsDeltaToLiveMirrors([
                { op: 'add', path: badPath, value: true },
            ], { mirrors, prefixMirrors, scalars })).toThrow(/unsafe/i);
        }
        expect(({}).polluted).toBeUndefined();
        expect(tagMap).toEqual({ 'Reset.png': ['fresh'] });
    });

    test('prepareSettingsDeltaToLiveMirrors deduplicates aliased dual-container world_info ops while preserving legacy world_info-only patches', () => {
        const dualSnapshot = {
            world_info_settings: {
                world_info: {
                    charLore: [{ name: 'Alice.png', extraBooks: ['BookA'] }],
                    globalSelect: ['BookA', 'KeepBook'],
                    pinnedWorlds: ['KeepBook', 'BookA'],
                },
            },
            world_info: {
                charLore: [{ name: 'Alice.png', extraBooks: ['BookA'] }],
                globalSelect: ['BookA', 'KeepBook'],
                pinnedWorlds: ['BookA', 'KeepBook'],
            },
        };
        const liveWorldInfo = structuredClone(dualSnapshot.world_info_settings.world_info);
        const selectedWorldInfo = ['BookA', 'KeepBook'];
        let persisted = structuredClone(dualSnapshot);
        const store = createSettingsSnapshotStore();
        store.remember(structuredClone(dualSnapshot));
        const coord = createSettingsSaveCoordinator({
            buildSettingsPayload: () => ({ world_info_settings: { world_info: liveWorldInfo } }),
            getSettingsSnapshot: () => store.get(),
            rememberSettingsSnapshot: (snap) => store.remember(snap),
            onAfterSave: () => {},
            eventSource: { emit: async () => {} },
            eventTypes: {},
        });
        const ctrl = createLiveSettingsDeltaController({
            coordinator: coord,
            getMirrors: () => ({ world_info: liveWorldInfo }),
            getPrefixMirrors: () => [['/world_info_settings/world_info', liveWorldInfo]],
            getSelectedWorldInfo: () => selectedWorldInfo,
            getWorldInfo: () => liveWorldInfo,
            getPersistedSettings: () => persisted,
            setPersistedSettings: (next) => { persisted = next; },
            isPersistedSettingsSynced: () => true,
            applyCommittedSnapshotOperations,
        });

        // Dual-container delete emits removals on both /world_info_settings/world_info/* and /world_info/*
        // including drifted indices (pinnedWorlds/1 vs pinnedWorlds/0) and 1-element charLore/0 removals
        ctrl.reconcile([
            { op: 'remove', path: '/world_info_settings/world_info/charLore/0' },
            { op: 'remove', path: '/world_info_settings/world_info/globalSelect/0' },
            { op: 'remove', path: '/world_info_settings/world_info/pinnedWorlds/1' },
            { op: 'remove', path: '/world_info/charLore/0' },
            { op: 'remove', path: '/world_info/globalSelect/0' },
            { op: 'remove', path: '/world_info/pinnedWorlds/0' },
        ]);

        expect(liveWorldInfo.charLore).toEqual([]);
        expect(liveWorldInfo.globalSelect).toEqual(['KeepBook']);
        expect(liveWorldInfo.pinnedWorlds).toEqual(['KeepBook']);
        expect(selectedWorldInfo).toEqual(['KeepBook']);
        expect(store.get().world_info.charLore).toEqual([]);
        expect(store.get().world_info.pinnedWorlds).toEqual(['KeepBook']);

        // Dual-container trash restore emits duplicate additions; live mirror must not insert twice
        ctrl.reconcile([
            { op: 'add', path: '/world_info_settings/world_info/charLore/0', value: { name: 'Alice.png', extraBooks: ['BookA'] } },
            { op: 'add', path: '/world_info_settings/world_info/globalSelect/0', value: 'BookA' },
            { op: 'add', path: '/world_info_settings/world_info/pinnedWorlds/1', value: 'BookA' },
            { op: 'add', path: '/world_info/charLore/0', value: { name: 'Alice.png', extraBooks: ['BookA'] } },
            { op: 'add', path: '/world_info/globalSelect/0', value: 'BookA' },
            { op: 'add', path: '/world_info/pinnedWorlds/0', value: 'BookA' },
        ]);

        expect(liveWorldInfo.charLore).toEqual([{ name: 'Alice.png', extraBooks: ['BookA'] }]);
        expect(liveWorldInfo.globalSelect).toEqual(['BookA', 'KeepBook']);
        expect(liveWorldInfo.pinnedWorlds).toEqual(['KeepBook', 'BookA']);
        expect(selectedWorldInfo).toEqual(['BookA', 'KeepBook']);

        // Legacy settings containing ONLY /world_info (no /world_info_settings/world_info op in batch) still update cleanly
        const legacyWorldInfo = { charLore: [], globalSelect: ['LegacyA', 'LegacyB'], pinnedWorlds: ['LegacyA'] };
        applySettingsDeltaToLiveMirrors([
            { op: 'remove', path: '/world_info/globalSelect/0' },
            { op: 'remove', path: '/world_info/pinnedWorlds/0' },
        ], {
            mirrors: { world_info: legacyWorldInfo },
            prefixMirrors: [['/world_info_settings/world_info', legacyWorldInfo]],
        });
        expect(legacyWorldInfo.globalSelect).toEqual(['LegacyB']);
        expect(legacyWorldInfo.pinnedWorlds).toEqual([]);
    });

    test('container materialization { op: add, value: {} } preserves existing extension_settings keys and explicit replace still replaces', () => {
        const otherExt = { enabled: true, nested: { a: 1 } };
        const extensionSettings = {
            otherExt,
            gallery: { keepSetting: 42 },
        };
        const mirrors = { extension_settings: extensionSettings };

        applySettingsDeltaToLiveMirrors([
            { op: 'add', path: '/extension_settings', value: {} },
            { op: 'add', path: '/extension_settings/gallery', value: {} },
            { op: 'add', path: '/extension_settings/gallery/folders', value: { 'a.png': 'old' } },
        ], { mirrors });

        expect(mirrors.extension_settings).toBe(extensionSettings);
        expect(extensionSettings.otherExt).toBe(otherExt);
        expect(extensionSettings.otherExt).toEqual({ enabled: true, nested: { a: 1 } });
        expect(extensionSettings.gallery).toEqual({
            keepSetting: 42,
            folders: { 'a.png': 'old' },
        });

        // Explicit replace at container path still replaces the container cleanly.
        applySettingsDeltaToLiveMirrors([
            { op: 'replace', path: '/extension_settings', value: { freshOnly: true } },
        ], { mirrors });
        expect(extensionSettings).toEqual({ freshOnly: true });
    });

    test('untouched sibling keys containing functions, Date, Map, and class instances survive verbatim without JSON round-trip clobbering', () => {
        class RuntimeWidget {
            constructor(id) {
                this.id = id;
            }
        }
        const fn = () => 'runtime-handler';
        const createdAt = new Date('2026-12-17T00:00:00.000Z');
        const map = new Map([['k', 'v']]);
        const widget = new RuntimeWidget('w-1');
        const otherExt = { fn, createdAt, map, widget };
        const keepNestedFn = () => 'keep-nested';
        const extensionSettings = {
            otherExt,
            gallery: { keepNestedFn, folders: { 'old.png': 'Old' } },
        };
        const mirrors = { extension_settings: extensionSettings };

        // Touch only /extension_settings/gallery/folders/new.png
        applySettingsDeltaToLiveMirrors([
            { op: 'add', path: '/extension_settings/gallery/folders/new.png', value: 'New' },
        ], { mirrors });

        expect(extensionSettings.otherExt).toBe(otherExt);
        expect(extensionSettings.otherExt.fn).toBe(fn);
        expect(extensionSettings.otherExt.createdAt).toBe(createdAt);
        expect(extensionSettings.otherExt.map).toBe(map);
        expect(extensionSettings.otherExt.widget).toBe(widget);
        expect(extensionSettings.otherExt.widget instanceof RuntimeWidget).toBe(true);
        expect(extensionSettings.gallery.keepNestedFn).toBe(keepNestedFn);
        expect(extensionSettings.gallery.folders).toEqual({ 'old.png': 'Old', 'new.png': 'New' });

        // Failed batch leaves both touched and non-JSON sibling values unmutated.
        expect(() => applySettingsDeltaToLiveMirrors([
            { op: 'add', path: '/extension_settings/gallery/folders/abort.png', value: 'Abort' },
            { op: 'remove', path: '/extension_settings/missingArray/99' },
        ], { mirrors })).toThrow();
        expect(extensionSettings.gallery.folders).toEqual({ 'old.png': 'Old', 'new.png': 'New' });
        expect(extensionSettings.otherExt.fn).toBe(fn);
    });

    test('root /world_info_settings add/replace without world_info sub-object does not suppress /world_info/* deltas', () => {
        const liveWorldInfo = {
            globalSelect: ['BookA', 'BookB'],
            pinnedWorlds: ['BookA'],
        };

        applySettingsDeltaToLiveMirrors([
            { op: 'add', path: '/world_info_settings', value: {} },
            { op: 'remove', path: '/world_info/globalSelect/0' },
            { op: 'remove', path: '/world_info/pinnedWorlds/0' },
        ], {
            mirrors: { world_info: liveWorldInfo },
            prefixMirrors: [['/world_info_settings/world_info', liveWorldInfo]],
        });

        expect(liveWorldInfo.globalSelect).toEqual(['BookB']);
        expect(liveWorldInfo.pinnedWorlds).toEqual([]);

        // Also when /world_info_settings carries unrelated sibling properties without world_info
        applySettingsDeltaToLiveMirrors([
            { op: 'replace', path: '/world_info_settings', value: { someFlag: true } },
            { op: 'add', path: '/world_info/globalSelect/-', value: 'BookC' },
        ], {
            mirrors: { world_info: liveWorldInfo },
            prefixMirrors: [['/world_info_settings/world_info', liveWorldInfo]],
        });

        expect(liveWorldInfo.globalSelect).toEqual(['BookB', 'BookC']);
    });
});

describe('concurrent saveSettings and reconcileServerSettingsDelta interleavings (T1..T5)', () => {
    let origFetch;
    let origWorker;

    beforeEach(() => {
        origFetch = globalThis.fetch;
        origWorker = globalThis.Worker;
        cleanupObjectPatchWorker();
        jest.spyOn(console, 'error').mockImplementation(() => {});
        jest.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
        cleanupObjectPatchWorker();
        globalThis.fetch = origFetch;
        if (origWorker === undefined) {
            delete globalThis.Worker;
        } else {
            globalThis.Worker = origWorker;
        }
        jest.restoreAllMocks();
    });

    function createConcurrentStack({ enableWorker = true, interceptWorkerReply = null } = {}) {
        const workerState = createObjectPatchWorkerState();
        const postedToWorker = [];

        if (enableWorker) {
            globalThis.Worker = class InProcessObjectPatchWorker {
                constructor() {
                    this.listeners = new Map();
                    this.terminated = false;
                }

                addEventListener(type, fn) {
                    if (!this.listeners.has(type)) {
                        this.listeners.set(type, new Set());
                    }
                    this.listeners.get(type).add(fn);
                }

                postMessage(data) {
                    if (this.terminated) {
                        return;
                    }
                    const cloned = structuredClone(data);
                    postedToWorker.push(cloned);
                    const reply = handleObjectPatchWorkerMessage(workerState, cloned);
                    if (!reply) {
                        return;
                    }
                    const deliver = () => {
                        if (this.terminated) {
                            return;
                        }
                        for (const listener of this.listeners.get('message') || []) {
                            listener({ data: structuredClone(reply) });
                        }
                    };
                    if (typeof interceptWorkerReply === 'function') {
                        interceptWorkerReply({ request: cloned, reply, deliver });
                    } else {
                        queueMicrotask(deliver);
                    }
                }

                terminate() {
                    this.terminated = true;
                }
            };
        } else {
            delete globalThis.Worker;
        }

        const initialDoc = {
            active_character: 'Alice.png',
            amount_gen: 80,
            tag_map: {
                'Alice.png': ['rpg'],
                'Bob.png': ['sci-fi'],
            },
            world_info_settings: {
                world_info: {
                    charLore: [{ name: 'Alice', extraBooks: ['BookA'] }],
                    globalSelect: ['BookA'],
                },
            },
            extension_settings: {
                note: { chara: [{ name: 'Alice.png', prompt: 'Hello' }] },
            },
            power_user: {
                theme: 'Default',
            },
            oai_settings: {
                preset_settings_openai: 'Default',
            },
        };

        let serverDoc = structuredClone(initialDoc);
        const live = structuredClone(initialDoc);
        let persistedSettings = structuredClone(initialDoc);
        let persistedSynced = true;
        const selectedWorldInfo = [...live.world_info_settings.world_info.globalSelect];
        const saveErrors = [];
        const updatedEvents = [];

        const snapshotStore = createSettingsSnapshotStore();
        const unregisterReset = registerObjectPatchWorkerResetListener(() => snapshotStore.markWorkerReset());

        const rememberSettingsSnapshot = (nextSettings, opts = {}) => {
            snapshotStore.remember(nextSettings, {
                ...opts,
                worker: getActiveObjectPatchWorker(),
            });
        };

        const coordinator = createSettingsSaveCoordinator({
            buildSettingsPayload: () => structuredClone(live),
            getSettingsSnapshot: () => snapshotStore.get(),
            rememberSettingsSnapshot,
            onSettingsPersisted: (nextSnapshot) => {
                persistedSettings = nextSnapshot;
                persistedSynced = true;
            },
            applyPersistedSettingsPatch: (operations, serialized) => {
                if (persistedSynced && persistedSettings && typeof persistedSettings === 'object') {
                    persistedSettings = applyCommittedSnapshotOperations(structuredClone(persistedSettings), operations);
                } else {
                    persistedSettings = JSON.parse(serialized);
                    persistedSynced = true;
                }
            },
            diffSerializedSettingsWithWorker: (previousSnapshot, nextSerialized, options = {}) =>
                realDiffSerializedSettingsWithWorker(previousSnapshot, nextSerialized, {
                    ...options,
                    snapshotStore,
                }),
            buildObjectPatchOperations,
            applyCommittedSnapshotOperations,
            shouldUseSettingsPatch: (ops) => ops.length > 0 && !(ops.length === 1 && ops[0].op === 'replace' && ops[0].path === ''),
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            emitSettingsUpdated: async (payload) => {
                updatedEvents.push(payload);
            },
            notifySaveError: (err) => {
                saveErrors.push(err);
            },
        });

        const deltaController = createLiveSettingsDeltaController({
            coordinator,
            getMirrors: () => ({
                tag_map: live.tag_map,
                world_info: live.world_info_settings.world_info,
                extension_settings: live.extension_settings,
                power_user: live.power_user,
                oai_settings: live.oai_settings,
            }),
            getPrefixMirrors: () => [
                ['/world_info_settings/world_info', live.world_info_settings.world_info],
            ],
            getScalars: () => ({
                active_character: {
                    set: (v) => { live.active_character = v; },
                },
                amount_gen: {
                    set: (v) => { live.amount_gen = v; },
                },
            }),
            getSelectedWorldInfo: () => selectedWorldInfo,
            getWorldInfo: () => live.world_info_settings.world_info,
            getPersistedSettings: () => persistedSettings,
            setPersistedSettings: (next) => { persistedSettings = next; },
            isPersistedSettingsSynced: () => persistedSynced,
            applyCommittedSnapshotOperations,
        });

        const requests = [];
        const gates = [];
        const gateWaiters = new Map();
        let holdPatchRequests = false;

        const waitForGate = (index) => {
            if (gates.length > index) {
                return Promise.resolve(gates[index]);
            }
            const waiter = Promise.withResolvers();
            gateWaiters.set(index, waiter.resolve);
            return waiter.promise;
        };

        const executeAgainstServer = (url, body) => {
            if (url === '/api/settings/save') {
                serverDoc = structuredClone(body);
                return {
                    ok: true,
                    status: 200,
                    statusText: 'OK',
                    json: async () => ({ ok: true }),
                };
            }
            if (url === '/api/settings/patch') {
                try {
                    const patched = applyPatch(structuredClone(serverDoc), body.operations, true, false);
                    serverDoc = patched.newDocument;
                    return {
                        ok: true,
                        status: 200,
                        statusText: 'OK',
                        json: async () => ({ ok: true }),
                    };
                } catch (error) {
                    return {
                        ok: false,
                        status: 409,
                        statusText: 'Conflict',
                        json: async () => ({
                            code: 'patch_test_failed',
                            error: 'Settings patch test conflict.',
                            details: String(error?.message || error),
                        }),
                    };
                }
            }
            throw new Error(`Unexpected settings endpoint: ${url}`);
        };

        globalThis.fetch = jest.fn((url, init) => {
            const body = JSON.parse(init.body);
            requests.push({ url, body });
            if (!holdPatchRequests || url !== '/api/settings/patch') {
                return Promise.resolve(executeAgainstServer(url, body));
            }
            const gate = Promise.withResolvers();
            const index = gates.length;
            const entry = {
                url,
                body,
                releaseServerResponse: () => gate.resolve(executeAgainstServer(url, body)),
                resolveCustom: (resp) => gate.resolve(resp),
            };
            gates.push(entry);
            const notify = gateWaiters.get(index);
            if (notify) {
                gateWaiters.delete(index);
                notify(entry);
            }
            return gate.promise;
        });

        const applyAtomicServerMutation = (operations, { reconcileClient = true } = {}) => {
            serverDoc = applyCommittedSnapshotOperations(structuredClone(serverDoc), operations);
            if (reconcileClient) {
                deltaController.reconcile(operations);
            }
        };

        return {
            live,
            coordinator,
            deltaController,
            snapshotStore,
            workerState,
            postedToWorker,
            requests,
            saveErrors,
            updatedEvents,
            getServerDoc: () => serverDoc,
            getPersistedSettings: () => persistedSettings,
            setHoldPatchRequests: (hold) => { holdPatchRequests = Boolean(hold); },
            waitForGate,
            applyAtomicServerMutation,
            dispose: unregisterReset,
        };
    }

    test('T1: in-flight async worker /api/settings/patch + concurrent reconcileServerSettingsDelta merges both without tearing or resurrecting deleted keys', async () => {
        const stack = createConcurrentStack({ enableWorker: true });
        try {
            // Prime baseline across server, main-thread snapshotStore, and worker
            expect((await stack.coordinator.saveSettings(0, { directSave: true })).ok).toBe(true);
            // Seed worker via initial incremental save
            stack.live.amount_gen = 100;
            expect((await stack.coordinator.saveSettings(0, { asyncDiff: true })).ok).toBe(true);
            expect(stack.workerState.snapshots.get('settings')).toEqual(stack.snapshotStore.get());

            // Start an in-flight patch modifying power_user.theme
            stack.setHoldPatchRequests(true);
            stack.live.power_user.theme = 'Midnight';
            const inFlightSave = stack.coordinator.saveSettings(0, { asyncDiff: true });
            const gate0 = await stack.waitForGate(0);

            // While /api/settings/patch is in flight, server atomically deletes Alice.png and adds Carol.png
            stack.applyAtomicServerMutation([
                { op: 'remove', path: '/tag_map/Alice.png' },
                { op: 'add', path: '/tag_map/Carol.png', value: ['mystery'] },
            ]);
            // setSnapshot from reconcile cleared worker staged state while patch was still in flight
            expect(stack.workerState.staged.size).toBe(0);

            // Release the in-flight /api/settings/patch 200 OK
            gate0.releaseServerResponse();
            const outcome1 = await inFlightSave;
            expect(outcome1.ok).toBe(true);

            // Main-thread snapshot, worker snapshot, persisted view, and server doc must all converge identically
            const expectedState = stack.getServerDoc();
            expect(expectedState.power_user.theme).toBe('Midnight');
            expect(expectedState.tag_map).toEqual({
                'Bob.png': ['sci-fi'],
                'Carol.png': ['mystery'],
            });
            expect(stack.snapshotStore.get()).toEqual(expectedState);
            expect(stack.workerState.snapshots.get('settings')).toEqual(expectedState);
            expect(stack.getPersistedSettings()).toEqual(expectedState);
            expect(outcome1.payload.tag_map['Alice.png']).toBeUndefined();

            // Next saveSettings round must generate accurate test guards against Midnight with zero dead-key ops and zero spurious 409
            stack.setHoldPatchRequests(false);
            stack.live.power_user.theme = 'Solarized';
            const outcome2 = await stack.coordinator.saveSettings(0, { asyncDiff: true });
            expect(outcome2.ok).toBe(true);
            const lastPatch = stack.requests.at(-1);
            expect(lastPatch.url).toBe('/api/settings/patch');
            expect(lastPatch.body.operations).toEqual([
                { op: 'test', path: '/power_user/theme', value: 'Midnight' },
                { op: 'replace', path: '/power_user/theme', value: 'Solarized' },
            ]);
            expect(stack.snapshotStore.get()).toEqual(stack.getServerDoc());
            expect(stack.workerState.snapshots.get('settings')).toEqual(stack.getServerDoc());
        } finally {
            stack.dispose();
        }
    });

    test('T2: multiple back-to-back reconcileServerSettingsDelta calls during a synchronous-diff in-flight patch discard precomputed snapshot and keep lazy worker seed aligned', async () => {
        const stack = createConcurrentStack({ enableWorker: false });
        try {
            expect((await stack.coordinator.saveSettings(0, { directSave: true })).ok).toBe(true);

            // Synchronous diff precomputes `nextSnapshot` before fetch('/api/settings/patch') awaits
            stack.setHoldPatchRequests(true);
            stack.live.oai_settings.preset_settings_openai = 'Precise';
            const inFlightSyncSave = stack.coordinator.saveSettings(0, { asyncDiff: false });
            const gate0 = await stack.waitForGate(0);

            // Two sequential server deltas arrive during the single in-flight patch window
            stack.applyAtomicServerMutation([
                { op: 'remove', path: '/tag_map/Alice.png' },
                { op: 'replace', path: '/world_info_settings/world_info/globalSelect', value: ['BookB'] },
            ]);
            stack.applyAtomicServerMutation([
                { op: 'remove', path: '/tag_map/Bob.png' },
                { op: 'add', path: '/tag_map/Bob_v2.png', value: ['sci-fi', 'space'] },
            ]);

            gate0.releaseServerResponse();
            const outcome = await inFlightSyncSave;
            expect(outcome.ok).toBe(true);

            const expected = stack.getServerDoc();
            expect(expected.oai_settings.preset_settings_openai).toBe('Precise');
            expect(expected.tag_map).toEqual({ 'Bob_v2.png': ['sci-fi', 'space'] });
            expect(expected.world_info_settings.world_info.globalSelect).toEqual(['BookB']);
            expect(stack.snapshotStore.get()).toEqual(expected);
            expect(stack.getPersistedSettings()).toEqual(expected);

            // Lazy worker seed payload must also reflect the merged post-reconcile snapshot (zero dead keys)
            const seedPayload = stack.snapshotStore.getWorkerSeedPayload(stack.snapshotStore.get());
            expect(JSON.parse(seedPayload.previousSerialized)).toEqual(expected);

            // Follow-up save succeeds cleanly with zero spurious 409
            stack.setHoldPatchRequests(false);
            stack.live.amount_gen = 256;
            const followUp = await stack.coordinator.saveSettings(0, { asyncDiff: false });
            expect(followUp.ok).toBe(true);
            expect(stack.requests.at(-1).url).toBe('/api/settings/patch');
            expect(stack.snapshotStore.get()).toEqual(stack.getServerDoc());
        } finally {
            stack.dispose();
        }
    });

    test('T3: reconcileServerSettingsDelta occurring inside the async worker diff window (before fetch is dispatched) still re-syncs worker and main-thread snapshots', async () => {
        let heldDiffReply = null;
        const diffIntercepted = Promise.withResolvers();
        const stack = createConcurrentStack({
            enableWorker: true,
            interceptWorkerReply: (info) => {
                if (info.request.action === 'diffSerializedSnapshot' && !heldDiffReply) {
                    heldDiffReply = info;
                    diffIntercepted.resolve(info);
                    return;
                }
                queueMicrotask(info.deliver);
            },
        });

        try {
            expect((await stack.coordinator.saveSettings(0, { directSave: true })).ok).toBe(true);

            // Trigger save whose worker diff reply pauses in transit before reaching the main thread
            stack.live.power_user.theme = 'Twilight';
            const savePromise = stack.coordinator.saveSettings(0, { asyncDiff: true });
            const intercepted = await diffIntercepted.promise;

            // Server delta reconciles BEFORE diffSerializedSettingsWithWorker resolves on main thread
            stack.applyAtomicServerMutation([
                { op: 'remove', path: '/tag_map/Alice.png' },
            ]);

            // Now deliver the worker diff reply so saveSettingsInternal proceeds to POST /api/settings/patch
            intercepted.deliver();
            const outcome = await savePromise;
            expect(outcome.ok).toBe(true);

            expect(stack.getServerDoc().tag_map['Alice.png']).toBeUndefined();
            expect(stack.getServerDoc().power_user.theme).toBe('Twilight');
            expect(stack.snapshotStore.get()).toEqual(stack.getServerDoc());
            expect(stack.workerState.snapshots.get('settings')).toEqual(stack.getServerDoc());

            // Next worker diff save sees Twilight and omitted Alice.png with zero spurious 409
            stack.live.power_user.theme = 'Dawn';
            const nextOutcome = await stack.coordinator.saveSettings(0, { asyncDiff: true });
            expect(nextOutcome.ok).toBe(true);
            expect(stack.snapshotStore.get()).toEqual(stack.getServerDoc());
            expect(stack.workerState.snapshots.get('settings')).toEqual(stack.getServerDoc());
        } finally {
            stack.dispose();
        }
    });

    test('T4: queued Save 2 captured before an in-flight reconcile rebases server delta instead of re-adding deleted keys', async () => {
        const stack = createConcurrentStack({ enableWorker: true });
        try {
            expect((await stack.coordinator.saveSettings(0, { directSave: true })).ok).toBe(true);

            stack.setHoldPatchRequests(true);
            // Save 1 modifies theme and enters in-flight /api/settings/patch
            stack.live.power_user.theme = 'Midnight';
            const save1 = stack.coordinator.saveSettings(0, { asyncDiff: true });
            const gate0 = await stack.waitForGate(0);

            // Save 2 modifies preset and synchronously captures live payload (which still has Alice.png) while queued behind Save 1
            stack.live.oai_settings.preset_settings_openai = 'Creative';
            const save2 = stack.coordinator.saveSettings(0, { asyncDiff: true });

            // Reconcile removes Alice.png while Save 1 is in flight and Save 2 is already queued
            stack.applyAtomicServerMutation([
                { op: 'remove', path: '/tag_map/Alice.png' },
            ]);

            // Complete Save 1 -> Save 2 dequeues and dispatches its own /api/settings/patch
            gate0.releaseServerResponse();
            await expect(save1).resolves.toMatchObject({ ok: true });

            const gate1 = await stack.waitForGate(1);
            // Save 2 must NOT re-add /tag_map/Alice.png!
            expect(gate1.body.operations.some((op) => op.path.startsWith('/tag_map/Alice.png'))).toBe(false);
            expect(gate1.body.operations).toEqual([
                { op: 'test', path: '/oai_settings/preset_settings_openai', value: 'Default' },
                { op: 'replace', path: '/oai_settings/preset_settings_openai', value: 'Creative' },
            ]);

            gate1.releaseServerResponse();
            await expect(save2).resolves.toMatchObject({ ok: true });

            expect(stack.getServerDoc().tag_map).toEqual({ 'Bob.png': ['sci-fi'] });
            expect(stack.getServerDoc().power_user.theme).toBe('Midnight');
            expect(stack.getServerDoc().oai_settings.preset_settings_openai).toBe('Creative');
            expect(stack.snapshotStore.get()).toEqual(stack.getServerDoc());
            expect(stack.workerState.snapshots.get('settings')).toEqual(stack.getServerDoc());

            // Follow-up Save 3 passes cleanly with zero 409
            stack.setHoldPatchRequests(false);
            stack.live.amount_gen = 160;
            await expect(stack.coordinator.saveSettings(0, { asyncDiff: true })).resolves.toMatchObject({ ok: true });
            expect(stack.snapshotStore.get()).toEqual(stack.getServerDoc());
            expect(stack.workerState.snapshots.get('settings')).toEqual(stack.getServerDoc());
        } finally {
            stack.dispose();
        }
    });

    test('T5: 409 patch_test_failed never falls back to full /api/settings/save overwrite and invalidates both main-thread and worker baselines cleanly even across concurrent reconcile', async () => {
        const stack = createConcurrentStack({ enableWorker: true });
        try {
            expect((await stack.coordinator.saveSettings(0, { directSave: true })).ok).toBe(true);
            const requestsAfterBaseline = stack.requests.length;

            // External tab/process modifies /power_user/theme AND deletes /tag_map/Alice.png on server without local reconcile
            stack.applyAtomicServerMutation([
                { op: 'remove', path: '/tag_map/Alice.png' },
                { op: 'replace', path: '/power_user/theme', value: 'ExternalTabTheme' },
            ], { reconcileClient: false });

            stack.setHoldPatchRequests(true);
            const onSaved = jest.fn();
            stack.live.power_user.theme = 'ConflictingLocalTheme';
            const conflictingSave = stack.coordinator.saveSettings(0, { asyncDiff: true, onSaved });
            const gate0 = await stack.waitForGate(0);

            // Concurrent reconcile for another key arrives while the doomed patch is in flight
            stack.applyAtomicServerMutation([
                { op: 'add', path: '/tag_map/Carol.png', value: ['horror'] },
            ], { reconcileClient: true });

            // Server rejects the stale test(/power_user/theme === 'Default') with 409 patch_test_failed
            gate0.releaseServerResponse();
            const failedOutcome = await conflictingSave;

            expect(failedOutcome).toMatchObject({
                ok: false,
                status: 'failed',
            });
            expect(failedOutcome.error).toContain('patch_test_failed');
            // Strictly 1 /api/settings/patch request and ZERO /api/settings/save fallback!
            expect(stack.requests.slice(requestsAfterBaseline).map((r) => r.url)).toEqual(['/api/settings/patch']);
            // Server document preserved ExternalTabTheme and kept Alice.png deleted!
            expect(stack.getServerDoc().power_user.theme).toBe('ExternalTabTheme');
            expect(stack.getServerDoc().tag_map['Alice.png']).toBeUndefined();
            expect(stack.getServerDoc().tag_map['Carol.png']).toEqual(['horror']);

            // Both main-thread snapshotStore and worker snapshot are invalidated in lockstep (no split brain)
            expect(stack.snapshotStore.get()).toBeNull();
            expect(stack.workerState.snapshots.has('settings')).toBe(false);
            expect(onSaved).not.toHaveBeenCalled();
            expect(stack.saveErrors).toHaveLength(1);
        } finally {
            stack.dispose();
        }
    });
});

describe('idempotency client utilities', () => {
    const origCryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');

    afterEach(() => {
        if (origCryptoDescriptor) {
            Object.defineProperty(globalThis, 'crypto', origCryptoDescriptor);
        }
        jest.restoreAllMocks();
    });

    test('generateIdempotencyKey uses crypto.randomUUID when available and falls back to crypto.getRandomValues on non-secure HTTP', () => {
        const key1 = generateIdempotencyKey();
        expect(key1).toMatch(SERVER_IDEMPOTENCY_KEY_RE);

        const getRandomValuesSpy = jest.fn((arr) => {
            for (let i = 0; i < arr.length; i++) {
                arr[i] = (i * 17 + 5) & 0xff;
            }
            return arr;
        });
        Object.defineProperty(globalThis, 'crypto', {
            configurable: true,
            value: {
                getRandomValues: getRandomValuesSpy,
            },
        });

        const key2 = generateIdempotencyKey();
        expect(getRandomValuesSpy).toHaveBeenCalledTimes(1);
        expect(key2).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        expect(key2).toMatch(SERVER_IDEMPOTENCY_KEY_RE);
    });

    test('createIdempotencyHeaders attaches X-Idempotency-Key without mutating input headers and validates explicit keys', () => {
        const base = { 'Content-Type': 'application/json', 'X-CSRF-Token': 'csrf-123' };
        const withAuto = createIdempotencyHeaders(base);
        expect(base).not.toHaveProperty('X-Idempotency-Key');
        expect(withAuto['Content-Type']).toBe('application/json');
        expect(withAuto['X-CSRF-Token']).toBe('csrf-123');
        expect(withAuto['X-Idempotency-Key']).toMatch(SERVER_IDEMPOTENCY_KEY_RE);

        const withExplicit = createIdempotencyHeaders({ ...base, 'x-idempotency-key': 'old-key' }, 'custom-key-42');
        expect(withExplicit['x-idempotency-key']).toBeUndefined();
        expect(withExplicit['X-Idempotency-Key']).toBe('custom-key-42');

        const freshOverStaleHeader = createIdempotencyHeaders({ ...base, 'x-idempotency-key': 'stale-caller-header-key' });
        expect(freshOverStaleHeader['x-idempotency-key']).toBeUndefined();
        expect(freshOverStaleHeader['X-Idempotency-Key']).not.toBe('stale-caller-header-key');
        expect(freshOverStaleHeader['X-Idempotency-Key']).toMatch(SERVER_IDEMPOTENCY_KEY_RE);

        const hdrInstance = new Headers({ 'Content-Type': 'application/json', 'X-Idempotency-Key': 'stale-from-headers' });
        const freshFromHeaders = createIdempotencyHeaders(hdrInstance);
        expect(freshFromHeaders['X-Idempotency-Key']).not.toBe('stale-from-headers');
        expect(freshFromHeaders['X-Idempotency-Key']).toMatch(SERVER_IDEMPOTENCY_KEY_RE);

        expect(() => createIdempotencyHeaders(base, 'invalid key with space')).toThrow();
        expect(() => createIdempotencyHeaders(base, '')).toThrow();
        expect(() => createIdempotencyHeaders(base, 'a'.repeat(129))).toThrow();

        // null / empty / whitespace existing header values are treated as absent and replaced by a fresh generated key.
        for (const absentHeaderVal of [null, undefined, '', '   ']) {
            const withAbsentHeader = createIdempotencyHeaders({ ...base, 'X-Idempotency-Key': absentHeaderVal });
            expect(withAbsentHeader['X-Idempotency-Key']).not.toBe('null');
            expect(withAbsentHeader['X-Idempotency-Key']).toMatch(SERVER_IDEMPOTENCY_KEY_RE);
        }
    });
});

describe('trash client (restoreTrashToken and commitTrashToken)', () => {
    let origFetch;

    beforeEach(() => {
        origFetch = globalThis.fetch;
    });

    afterEach(() => {
        globalThis.fetch = origFetch;
        jest.restoreAllMocks();
    });

    test('restoreTrashToken sends POST /api/trash/restore with X-Idempotency-Key and returns parsed payload', async () => {
        const calls = [];
        globalThis.fetch = jest.fn(async (url, init) => {
            calls.push({ url, init, body: JSON.parse(init.body) });
            return {
                ok: true,
                status: 200,
                text: async () => JSON.stringify({
                    ok: true,
                    kind: 'character',
                    settingsDelta: { operations: [{ op: 'add', path: '/tag_map/Alice.png', value: ['rpg'] }] },
                }),
            };
        });

        const result = await restoreTrashToken('tok-abc-123', {
            getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'tok' }),
        });

        expect(result.ok).toBe(true);
        expect(result.settingsDelta.operations).toHaveLength(1);
        expect(calls).toHaveLength(1);
        expect(calls[0].url).toBe('/api/trash/restore');
        expect(calls[0].init.method).toBe('POST');
        expect(calls[0].init.headers['X-CSRF-Token']).toBe('tok');
        expect(calls[0].init.headers['X-Idempotency-Key']).toMatch(SERVER_IDEMPOTENCY_KEY_RE);
        expect(calls[0].body).toEqual({ tokenId: 'tok-abc-123' });

        await restoreTrashToken('tok-abc-123', {
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            idempotencyKey: 'retry-key-99',
        });
        expect(calls[1].init.headers['X-Idempotency-Key']).toBe('retry-key-99');
    });

    test('restoreTrashToken and commitTrashToken reject invalid JSON or non-object payloads on 2xx instead of silently returning {}', async () => {
        globalThis.fetch = jest.fn(async () => ({
            ok: true,
            status: 200,
            text: async () => '<html><body>Login Required</body></html>',
        }));
        await expect(restoreTrashToken('tok-html')).rejects.toMatchObject({
            status: 200,
            code: 'invalid_trash_response',
        });

        globalThis.fetch = jest.fn(async () => ({
            ok: true,
            status: 200,
            text: async () => '{"ok": true',
        }));
        await expect(commitTrashToken('tok-truncated')).rejects.toMatchObject({
            status: 200,
            code: 'invalid_trash_response',
        });

        for (const badJsonBody of ['', '[]', 'null', '"ok"']) {
            globalThis.fetch = jest.fn(async () => ({
                ok: true,
                status: 200,
                text: async () => badJsonBody,
            }));
            await expect(restoreTrashToken('tok-non-obj')).rejects.toMatchObject({
                status: 200,
                code: 'invalid_trash_response',
            });
        }

        // Also cover .json()-only mock throwing parse error on 2xx
        globalThis.fetch = jest.fn(async () => ({
            ok: true,
            status: 200,
            json: async () => { throw new SyntaxError('Unexpected token <'); },
        }));
        await expect(restoreTrashToken('tok-json-err')).rejects.toMatchObject({
            status: 200,
            code: 'invalid_trash_response',
        });
    });

    test('restoreTrashToken enriches non-OK errors with status, code, conflicts, and payload', async () => {
        globalThis.fetch = jest.fn(async () => ({
            ok: false,
            status: 409,
            statusText: 'Conflict',
            text: async () => JSON.stringify({
                code: 'restore_collision',
                error: 'Restore target already exists.',
                conflicts: [{ kind: 'character', target: 'Alice.png', reason: 'target_exists' }],
            }),
        }));

        await expect(restoreTrashToken('tok-409', {
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        })).rejects.toMatchObject({
            status: 409,
            code: 'restore_collision',
            conflicts: [{ kind: 'character', target: 'Alice.png', reason: 'target_exists' }],
            payload: {
                code: 'restore_collision',
                error: 'Restore target already exists.',
                conflicts: [{ kind: 'character', target: 'Alice.png', reason: 'target_exists' }],
            },
        });

        globalThis.fetch = jest.fn(async () => ({
            ok: false,
            status: 404,
            statusText: 'Not Found',
            text: async () => JSON.stringify({
                code: 'trash_not_found',
                error: 'Trash entry has expired.',
            }),
        }));

        await expect(restoreTrashToken('tok-404')).rejects.toMatchObject({
            status: 404,
            code: 'trash_not_found',
            conflicts: [],
        });

        globalThis.fetch = jest.fn(async () => ({
            ok: false,
            status: 503,
            statusText: 'Service Unavailable',
            text: async () => JSON.stringify({
                error: 'storage_read_only',
                message: 'Storage is temporarily read-only during migration.',
            }),
        }));

        await expect(restoreTrashToken('tok-503')).rejects.toMatchObject({
            status: 503,
            code: 'storage_read_only',
            message: 'Storage is temporarily read-only during migration.',
            conflicts: [],
        });

        // Plain-text non-OK error body still maps cleanly without throwing JSON parse error
        globalThis.fetch = jest.fn(async () => ({
            ok: false,
            status: 404,
            statusText: 'Not Found',
            text: async () => 'Not Found',
        }));

        await expect(restoreTrashToken('tok-404-text')).rejects.toMatchObject({
            status: 404,
            code: 'trash_not_found',
            message: 'Not Found',
            payload: null,
        });
    });

    test('commitTrashToken sends POST /api/trash/commit and returns parsed response', async () => {
        const calls = [];
        globalThis.fetch = jest.fn(async (url, init) => {
            calls.push({ url, init, body: JSON.parse(init.body) });
            return {
                ok: true,
                status: 200,
                text: async () => JSON.stringify({ ok: true, alreadyPurged: false }),
            };
        });

        const result = await commitTrashToken('tok-commit-1', {
            getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'csrf' }),
        });

        expect(result).toEqual({ ok: true, alreadyPurged: false });
        expect(calls).toHaveLength(1);
        expect(calls[0].url).toBe('/api/trash/commit');
        expect(calls[0].init.method).toBe('POST');
        expect(calls[0].init.headers['X-CSRF-Token']).toBe('csrf');
        expect(calls[0].init.headers['X-Idempotency-Key']).toBeUndefined();
        expect(calls[0].body).toEqual({ tokenId: 'tok-commit-1' });
    });
});
