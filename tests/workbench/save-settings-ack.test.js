// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { applyCommittedSnapshotOperations, compare } from '../../public/scripts/util/fast-json-patch.js';
import { buildObjectPatchOperations } from '../../public/scripts/lib/object-patch-worker.js';
import { createSettingsSaveCoordinator, createSettingsSnapshotStore } from '../../public/scripts/lib/settings-save-coordinator.js';
import { saveSettingsChecked } from '../../public/scripts/lens-shared/model/patch.js';

describe('settings-save-coordinator saveSettings onSaved ack chain', () => {
    let origFetch;
    let extensionSettings;
    let coordinator;

    beforeEach(() => {
        origFetch = globalThis.fetch;
        extensionSettings = {};
        jest.spyOn(console, 'error').mockImplementation(() => {});
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        coordinator = createSettingsSaveCoordinator({
            buildSettingsPayload: () => structuredClone({ extension_settings: extensionSettings }),
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        });
    });

    afterEach(() => {
        globalThis.fetch = origFetch;
        jest.restoreAllMocks();
    });

    test('invokes onSaved when /api/settings/save succeeds so saveSettingsChecked resolves', async () => {
        const calls = [];
        globalThis.fetch = jest.fn(async (url) => {
            calls.push(url);
            return { ok: true, status: 200, statusText: 'OK' };
        });

        await expect(saveSettingsChecked({
            saveSettings: (lc, opts) => coordinator.saveSettings(lc, { ...opts, directSave: true }),
        })).resolves.toBeUndefined();
        expect(calls).toEqual(['/api/settings/save']);
    });

    test('does not invoke onSaved when /api/settings/save returns 500 or throws, so saveSettingsChecked rejects', async () => {
        globalThis.fetch = jest.fn(async () => ({ ok: false, status: 500, statusText: 'Internal Server Error' }));
        await expect(saveSettingsChecked({
            saveSettings: (lc, opts) => coordinator.saveSettings(lc, { ...opts, directSave: true }),
        })).rejects.toMatchObject({ code: 'write-failed' });

        globalThis.fetch = jest.fn(async () => { throw new Error('network down'); });
        await expect(saveSettingsChecked({
            saveSettings: (lc, opts) => coordinator.saveSettings(lc, { ...opts, directSave: true }),
        })).rejects.toMatchObject({ code: 'write-failed' });
    });

    test('coalesces overlapping saveSettings attempts into one trailing batch and invokes each onSaved callback in completion order', async () => {
        const deferred = [];
        const started = Array.from({ length: 2 }, () => Promise.withResolvers());
        const fetchCalls = [];
        globalThis.fetch = jest.fn((url, init) => {
            fetchCalls.push({ url, body: JSON.parse(init.body) });
            let resolve;
            const promise = new Promise((r) => { resolve = r; });
            deferred.push({ resolve });
            started[deferred.length - 1]?.resolve();
            return promise;
        });

        const order = [];
        const p1 = coordinator.saveSettings(0, { directSave: true, onSaved: () => order.push('ack1') });
        expect(fetchCalls).toHaveLength(1);

        extensionSettings.wb_queued = { step: 2 };
        const p2 = coordinator.saveSettings(0, { directSave: true, onSaved: () => order.push('ack2') });
        extensionSettings.wb_queued = { step: 3 };
        const p3 = coordinator.saveSettings(0, { directSave: true, onSaved: () => order.push('ack3') });

        expect(fetchCalls).toHaveLength(1);

        deferred[0].resolve({ ok: true, status: 200, statusText: 'OK' });
        await p1;
        await started[1].promise;
        expect(order).toEqual(['ack1']);
        expect(fetchCalls).toHaveLength(2);
        expect(fetchCalls[1].body.extension_settings.wb_queued).toEqual({ step: 3 });

        deferred[1].resolve({ ok: true, status: 200, statusText: 'OK' });
        const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
        expect(order).toEqual(['ack1', 'ack2', 'ack3']);
        expect(fetchCalls).toHaveLength(2);
        expect(r1.ok).toBe(true);
        expect(r2.ok).toBe(true);
        expect(r3.ok).toBe(true);
        expect(r2.payload.extension_settings.wb_queued).toEqual({ step: 3 });
        expect(r3.payload.extension_settings.wb_queued).toEqual({ step: 3 });
    });

    test('coalesced trailing batch failure does not invoke any waiter onSaved callbacks', async () => {
        const deferred = [];
        const started = Array.from({ length: 2 }, () => Promise.withResolvers());
        globalThis.fetch = jest.fn(() => {
            let resolve;
            const promise = new Promise((r) => { resolve = r; });
            deferred.push({ resolve });
            started[deferred.length - 1]?.resolve();
            return promise;
        });

        const order = [];
        const p1 = coordinator.saveSettings(0, { directSave: true, onSaved: () => order.push('ack1') });
        extensionSettings.wb_queued_fail = { step: 2 };
        const p2 = coordinator.saveSettings(0, { directSave: true, onSaved: () => order.push('ack2') });
        const p3 = coordinator.saveSettings(0, { directSave: true, onSaved: () => order.push('ack3') });

        deferred[0].resolve({ ok: true, status: 200, statusText: 'OK' });
        await p1;
        await started[1].promise;
        expect(order).toEqual(['ack1']);

        deferred[1].resolve({ ok: false, status: 500, statusText: 'Server Error' });
        const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
        expect(order).toEqual(['ack1']);
        expect(r1.ok).toBe(true);
        expect(r2).toMatchObject({ ok: false, status: 'failed' });
        expect(r3).toMatchObject({ ok: false, status: 'failed' });
    });
});

describe('settings-save-coordinator patch authority, deferrals, and refusal contracts', () => {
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

    function createStatefulHarness(overrides = {}) {
        const live = { extension_settings: { ledger: { value: 'baseline' } }, oai_settings: { extensions: {} } };
        let snapshot = null;
        let persisted = null;
        let ready = true;
        let blocked = false;
        let tempOverridden = false;
        let readPublications = 0;
        const scheduled = [];
        const notifications = [];
        const events = [];
        let restoredTemp = 0;

        const coord = createSettingsSaveCoordinator({
            isBlockedForImport: () => blocked,
            isSettingsReady: () => ready,
            scheduleDebouncedSave: (lc, opts) => scheduled.push({ lc, opts }),
            isTempResponseLengthCustomized: () => tempOverridden,
            restoreTempResponseLength: () => {
                restoredTemp += 1;
                tempOverridden = false;
            },
            buildSettingsPayload: () => JSON.parse(JSON.stringify(live)),
            getSettingsSnapshot: () => snapshot,
            rememberSettingsSnapshot: (next) => {
                snapshot = next ? JSON.parse(JSON.stringify(next)) : null;
            },
            onSettingsPersisted: (next) => {
                persisted = next;
            },
            buildObjectPatchOperations: (prev, next) => compare(prev, next, { leftAlreadyNormalized: true }),
            applyCommittedSnapshotOperations,
            shouldUseSettingsPatch: (ops) => ops.length > 0,
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            incrementReadPublication: () => { readPublications += 1; },
            emitSettingsUpdated: async (info) => {
                events.push(info);
                if (overrides.onEmitSettingsUpdated) {
                    await overrides.onEmitSettingsUpdated(info);
                }
            },
            notifySaveError: (err) => notifications.push(err),
            ...overrides,
        });

        return {
            live,
            coord,
            getSnapshot: () => snapshot,
            getPersisted: () => persisted,
            setReady: (v) => { ready = v; },
            setBlocked: (v) => { blocked = v; },
            setTempOverridden: (v) => { tempOverridden = v; },
            getRestoredTemp: () => restoredTemp,
            getReadPublications: () => readPublications,
            scheduled,
            notifications,
            events,
        };
    }

    test('defers with not_ready, data_import, and temporary_response_length without firing onSaved', async () => {
        const h = createStatefulHarness();
        const fetchMock = jest.fn(async () => ({ ok: true, status: 200, statusText: 'OK' }));
        globalThis.fetch = fetchMock;
        const onSaved = jest.fn();

        h.setBlocked(true);
        await expect(h.coord.saveSettings(0, { onSaved })).resolves.toEqual({ ok: false, status: 'deferred', reason: 'data_import' });
        h.setBlocked(false);

        h.setReady(false);
        await expect(h.coord.saveSettings(0, { onSaved })).resolves.toEqual({ ok: false, status: 'deferred', reason: 'not_ready' });
        expect(h.scheduled).toHaveLength(1);
        h.setReady(true);

        h.setTempOverridden(true);
        await expect(h.coord.saveSettings(0, { onSaved })).resolves.toEqual({ ok: false, status: 'deferred', reason: 'temporary_response_length' });
        expect(h.scheduled).toHaveLength(2);
        expect(h.scheduled[1].lc).toBe(1);
        expect(onSaved).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();

        // Reaching retry limit restores temporary override and persists normally.
        const finalOutcome = await h.coord.saveSettings(3, { onSaved });
        expect(h.getRestoredTemp()).toBe(1);
        expect(finalOutcome.ok).toBe(true);
        expect(onSaved).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    test('preserves repeated/shared object references and isolates returned payloads from stored snapshot', async () => {
        const h = createStatefulHarness();
        const requests = [];
        globalThis.fetch = jest.fn(async (url, init) => {
            requests.push({ url, body: JSON.parse(init.body) });
            return { ok: true, status: 200, statusText: 'OK' };
        });

        const schema = { type: 'object', properties: { ledger: { type: 'string' } } };
        h.live.extension_settings.shared = { first: schema, second: schema };

        const baseline = await h.coord.saveSettings(0, { directSave: true });
        expect(baseline.ok).toBe(true);
        expect(baseline.payload.extension_settings.shared).toEqual({ first: schema, second: schema });
        expect(requests[0].url).toBe('/api/settings/save');

        // Mutating caller's returned outcome.payload or onSettingsPersisted copy must not corrupt coordinator baseline.
        baseline.payload.oai_settings.extensions.sibling = 'tampered';
        h.getPersisted().oai_settings.extensions.sibling = 'tampered-persisted';
        h.live.oai_settings.extensions.sibling = 'tampered';

        const next = await h.coord.saveSettings(0, { asyncDiff: false });
        expect(next.ok).toBe(true);
        expect(requests[1].url).toBe('/api/settings/patch');
        expect(requests[1].body.operations).toContainEqual({ op: 'add', path: '/oai_settings/extensions/sibling', value: 'tampered' });

        // Explicit directSave persists unchanged payload rather than treating it as a no-op.
        const forced = await h.coord.saveSettings(0, { directSave: true });
        expect(forced.ok).toBe(true);
        expect(requests[2].url).toBe('/api/settings/save');

        // Unchanged patch save resolves ok and runs onSaved without hitting the network or emitting SETTINGS_UPDATED.
        const eventsBeforeNoop = h.events.length;
        const onSavedNoop = jest.fn();
        const noop = await h.coord.saveSettings(0, { onSaved: onSavedNoop });
        expect(noop.ok).toBe(true);
        expect(onSavedNoop).toHaveBeenCalledTimes(1);
        expect(requests).toHaveLength(3);
        expect(h.events).toHaveLength(eventsBeforeNoop);
    });

    test('lost response invalidates snapshot so next write sends full /api/settings/save even when reverting to baseline', async () => {
        const h = createStatefulHarness();
        const calls = [];
        let failNext = false;
        globalThis.fetch = jest.fn(async (url, init) => {
            calls.push({ url, body: JSON.parse(init.body) });
            if (failNext) {
                failNext = false;
                throw new Error('ConnectionReset');
            }
            return { ok: true, status: 200, statusText: 'OK' };
        });

        // Establish baseline snapshot.
        expect((await h.coord.saveSettings(0, { directSave: true })).ok).toBe(true);
        expect(calls[0].url).toBe('/api/settings/save');

        // Patch request fails after network drop -> snapshot authority cleared.
        h.live.extension_settings.ledger = { value: 'committed' };
        failNext = true;
        const failed = await h.coord.saveSettings(0, { asyncDiff: false });
        expect(failed).toMatchObject({ ok: false, status: 'failed' });
        expect(calls[1].url).toBe('/api/settings/patch');
        expect(h.getSnapshot()).toBeNull();

        // Reverting live state to baseline must send a full /api/settings/save rather than a no-op.
        h.live.extension_settings.ledger = { value: 'baseline' };
        const repaired = await h.coord.saveSettings(0, { asyncDiff: false });
        expect(repaired.ok).toBe(true);
        expect(calls[2].url).toBe('/api/settings/save');
        expect(calls[2].body.extension_settings.ledger).toEqual({ value: 'baseline' });
    });

    test('409 patch conflicts abort without full-save overwrite: world_deleted preserves snapshot while patch_test_failed invalidates dirty baseline', async () => {
        const h = createStatefulHarness();
        const urls = [];
        const queue = [
            async () => ({ ok: true, status: 200, statusText: 'OK' }),
            // Typed world_deleted 409 -> refuses immediately without full-save retry and preserves snapshot
            async () => ({ ok: false, status: 409, statusText: 'Conflict', json: async () => ({ code: 'world_deleted', details: { name: 'owned-book' } }) }),
            // Typed world_deletion_unknown 409 -> refuses immediately without full-save retry and preserves snapshot
            async () => ({ ok: false, status: 409, statusText: 'Conflict', json: async () => ({ code: 'world_deletion_unknown', details: { name: 'owned-book' } }) }),
            // 409 patch_test_failed -> refuses immediately without full-save overwrite and clears stale baseline
            async () => ({
                ok: false,
                status: 409,
                statusText: 'Conflict',
                json: async () => ({
                    code: 'patch_test_failed',
                    error: 'Settings patch test conflict.',
                    details: 'JSON Patch test failed at path /extension_settings/ledger/value',
                }),
            }),
        ];
        globalThis.fetch = jest.fn(async (url) => {
            urls.push(url);
            return queue.shift()();
        });

        expect((await h.coord.saveSettings(0, { directSave: true })).ok).toBe(true);
        const ackBeforeRefusal = structuredClone(h.getSnapshot());
        const pubsBeforeRefusal = h.getReadPublications();

        h.live.extension_settings.ledger = { value: 'dangling-1' };
        const deletedRes = await h.coord.saveSettings(0, { asyncDiff: false });
        expect(deletedRes).toMatchObject({ ok: false, status: 'failed' });
        expect(deletedRes.error).toContain('owned-book');
        expect(urls).toEqual(['/api/settings/save', '/api/settings/patch']);
        expect(h.getSnapshot()).toEqual(ackBeforeRefusal);
        expect(h.getReadPublications()).toBe(pubsBeforeRefusal + 1);

        h.live.extension_settings.ledger = { value: 'dangling-2' };
        const unknownRes = await h.coord.saveSettings(0, { asyncDiff: false });
        expect(unknownRes).toMatchObject({ ok: false, status: 'failed' });
        expect(unknownRes.error).toContain('owned-book');
        expect(urls).toEqual(['/api/settings/save', '/api/settings/patch', '/api/settings/patch']);
        expect(h.getSnapshot()).toEqual(ackBeforeRefusal);

        const onSaved = jest.fn();
        const notificationsBeforeConflict = h.notifications.length;
        const eventsBeforeConflict = h.events.length;
        h.live.extension_settings.ledger = { value: 'stale-conflict' };
        const conflictRes = await h.coord.saveSettings(0, { asyncDiff: false, onSaved });
        expect(conflictRes).toMatchObject({ ok: false, status: 'failed' });
        expect(conflictRes.error).toContain('patch_test_failed');
        expect(urls).toEqual(['/api/settings/save', '/api/settings/patch', '/api/settings/patch', '/api/settings/patch']);
        expect(h.getSnapshot()).toBeNull();
        expect(onSaved).not.toHaveBeenCalled();
        expect(h.events).toHaveLength(eventsBeforeConflict);
        expect(h.notifications).toHaveLength(notificationsBeforeConflict + 1);
    });

    test('coalesces mixed patch/direct options with OR directSave semantics, preserves unowned cardPresetSave captures, and allows recursive SETTINGS_UPDATED saves', async () => {
        let triggeredNested = false;
        let nestedOutcome = null;
        const h = createStatefulHarness({
            captureCharacterBoundSettingsSave: (oai, owner) => ({
                body: { marker: h.live.extension_settings.ledger.value },
                owner: owner ?? null,
            }),
            onEmitSettingsUpdated: async () => {
                if (triggeredNested) return;
                triggeredNested = true;
                h.live.extension_settings.ledger = { value: 'nested' };
                nestedOutcome = await h.coord.saveSettings(0);
            },
        });

        const urls = [];
        globalThis.fetch = jest.fn(async (url) => {
            urls.push(url);
            return { ok: true, status: 200, statusText: 'OK' };
        });

        // Prime baseline and trigger recursive save inside SETTINGS_UPDATED without deadlocking.
        const outer = await h.coord.saveSettings(0, { directSave: true });
        expect(outer.ok).toBe(true);
        expect(nestedOutcome.ok).toBe(true);
        expect(nestedOutcome.payload.extension_settings.ledger).toEqual({ value: 'nested' });

        // Queue mixed options while first write is in flight.
        urls.length = 0;
        h.events.length = 0;
        const gates = [];
        globalThis.fetch = jest.fn((url) => {
            urls.push(url);
            const gate = Promise.withResolvers();
            gates.push(gate);
            return gate.promise;
        });

        h.live.extension_settings.ledger = { value: 'first-patch' };
        const p1 = h.coord.saveSettings(0, { directSave: false });
        h.live.extension_settings.ledger = { value: 'queued-patch' };
        const p2 = h.coord.saveSettings(0, { directSave: false, cardPresetOwner: { source: 'owner-2' } });
        h.live.extension_settings.ledger = { value: 'queued-direct' };
        const p3 = h.coord.saveSettings(0, { directSave: true });
        h.live.extension_settings.ledger = { value: 'coalesced-final' };
        const p4 = h.coord.saveSettings(0, { directSave: false, cardPresetOwner: { source: 'owner-4' } });

        for (let i = 0; i < 2; i++) {
            while (gates.length <= i) await Promise.resolve();
            gates[i].resolve({ ok: true, status: 200, statusText: 'OK' });
            await Promise.resolve();
        }
        const results = await Promise.all([p1, p2, p3, p4]);
        expect(urls).toEqual(['/api/settings/patch', '/api/settings/save']);
        expect(results.map(r => r.payload.extension_settings.ledger.value)).toEqual([
            'first-patch',
            'coalesced-final',
            'coalesced-final',
            'coalesced-final',
        ]);
        // Waiter p3's unowned cardPresetSave must still be emitted even though p4 had an owner.
        expect(h.events.some(evt => evt.cardPresetSave?.body?.marker === 'queued-direct' && evt.cardPresetSave?.owner === null)).toBe(true);
    });

    test('incremental patch saves transfer path-copied snapshot ownership, avoid full JSON serialization/parsing, and materialize outcome.payload lazily', async () => {
        const largeBlob = 'x'.repeat(10_000);
        const live = {
            extension_settings: {
                large: { content: largeBlob },
                counter: 0,
            },
            oai_settings: { extensions: {} },
        };
        let snapshot = null;
        let persisted = null;
        const rememberMeta = [];
        const patchUpdates = [];
        const fullUpdates = [];

        const coord = createSettingsSaveCoordinator({
            buildSettingsPayload: () => live,
            getSettingsSnapshot: () => snapshot,
            rememberSettingsSnapshot: (next, meta) => {
                rememberMeta.push(meta);
                snapshot = next ? (meta?.takeOwnership ? next : structuredClone(next)) : null;
            },
            onSettingsPersisted: (next) => {
                fullUpdates.push(next);
                persisted = next;
            },
            applyPersistedSettingsPatch: (ops) => {
                patchUpdates.push(ops);
                persisted = applyCommittedSnapshotOperations(persisted, ops);
            },
            buildObjectPatchOperations,
            applyCommittedSnapshotOperations,
            shouldUseSettingsPatch: (ops) => ops.length > 0,
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        });

        globalThis.fetch = jest.fn(async () => ({ ok: true, status: 200, statusText: 'OK' }));

        // Initial full save establishes baseline and persisted view.
        const first = await coord.saveSettings(0, { directSave: true });
        expect(first.ok).toBe(true);
        expect(fullUpdates).toHaveLength(1);
        expect(rememberMeta[0]).toEqual({ takeOwnership: true });

        // Incremental patch save: mutating live after invoking saveSettings must not leak into frozen snapshot,
        // and neither JSON.parse nor full-document JSON.stringify runs on the hot path.
        const parseSpy = jest.spyOn(JSON, 'parse');
        const stringifySpy = jest.spyOn(JSON, 'stringify');
        live.extension_settings.counter = 1;
        const p2 = coord.saveSettings(0);
        live.extension_settings.counter = 999;
        const second = await p2;

        expect(second.ok).toBe(true);
        expect(patchUpdates).toHaveLength(1);
        expect(fullUpdates).toHaveLength(1);
        expect(rememberMeta[1]).toEqual({ takeOwnership: true });
        expect(persisted.extension_settings.counter).toBe(1);
        expect(snapshot.extension_settings.counter).toBe(1);
        expect(persisted).not.toBe(snapshot);
        expect(parseSpy).not.toHaveBeenCalled();
        expect(stringifySpy.mock.calls.some(([arg]) => arg === live || arg === snapshot)).toBe(false);

        // Reading outcome.payload lazily builds structure-sharing shells with zero JSON.parse,
        // sharing the large string pointer while remaining mutation-isolated from baseline.
        expect(second.payload.extension_settings.counter).toBe(1);
        expect(second.payload.extension_settings.large.content).toBe(largeBlob);
        expect(parseSpy).not.toHaveBeenCalled();
        second.payload.extension_settings.counter = -1;
        expect(snapshot.extension_settings.counter).toBe(1);
        expect(persisted.extension_settings.counter).toBe(1);
    });

    test('passes full /api/settings/save requests through compressRequest before calling fetch', async () => {
        const compressedBytes = new Uint8Array([31, 139, 8, 0]);
        const compressRequest = jest.fn(async (req) => ({
            ...req,
            headers: { ...(req.headers || {}), 'Content-Encoding': 'gzip' },
            body: compressedBytes,
        }));
        const fetchCalls = [];
        globalThis.fetch = jest.fn(async (url, init) => {
            fetchCalls.push({ url, init });
            return { ok: true, status: 200, statusText: 'OK' };
        });

        const h = createStatefulHarness({ compressRequest });
        const outcome = await h.coord.saveSettings(0, { directSave: true });

        expect(outcome.ok).toBe(true);
        expect(compressRequest).toHaveBeenCalledTimes(1);
        expect(compressRequest.mock.calls[0][0]).toMatchObject({
            method: 'POST',
            cache: 'no-cache',
        });
        expect(typeof compressRequest.mock.calls[0][0].body).toBe('string');
        expect(fetchCalls).toHaveLength(1);
        expect(fetchCalls[0].url).toBe('/api/settings/save');
        expect(fetchCalls[0].init.headers['Content-Encoding']).toBe('gzip');
        expect(fetchCalls[0].init.body).toBe(compressedBytes);
    });
});

describe('createSettingsSnapshotStore', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('isolates container shells while sharing immutable strings, supports takeOwnership, and clears on null', () => {
        const store = createSettingsSnapshotStore();
        const largeText = 'x'.repeat(20_000);
        const baseline = { power_user: { message_complete_notification: false }, large: largeText };

        const stringifySpy = jest.spyOn(JSON, 'stringify');
        store.remember(baseline);
        expect(stringifySpy).not.toHaveBeenCalled();
        expect(store.getEpoch()).toBe(1);

        // Snapshot container shells are isolated from caller mutations while string values stay shared.
        baseline.power_user.message_complete_notification = true;
        expect(store.get().power_user.message_complete_notification).toBe(false);
        expect(store.get().large).toBe(largeText);

        // Ownership transfer stores the reference directly without re-cloning.
        const owned = { a: 1, large: largeText };
        store.remember(owned, { takeOwnership: true });
        expect(store.get()).toBe(owned);
        expect(store.getEpoch()).toBe(2);

        // Invalidating snapshot clears stored baseline and advances epoch.
        store.remember(null);
        expect(store.get()).toBeNull();
        expect(store.getEpoch()).toBe(3);
    });
});
