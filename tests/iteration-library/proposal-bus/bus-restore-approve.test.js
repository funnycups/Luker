// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { createBus as rawCreateBus } from '/scripts/iteration-library/proposal-bus/bus.js';
import { createTargetRegistry } from '/scripts/iteration-library/storage/target-registry.js';
import { CONFLICT_CODES, STATE_ERROR_REASONS } from '/scripts/lib/state-errors.js';
import { STR, conflictSummaryKey, rollbackFailKeyForTargetType } from '/scripts/iteration-library/ui/strings.js';
import fs, { promises as fsPromises } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('bus-restore-approve', () => {
    let root;
    beforeEach(() => { root = fs.mkdtempSync(join(tmpdir(), 'bus-codec-')); });
    afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

    let targetRegistry;
    const registerTarget = (...args) => targetRegistry.registerTarget(...args);
    const createBus = (opts = {}) => rawCreateBus({ targetRegistry, ...opts });
    beforeEach(() => { targetRegistry = createTargetRegistry(); });

    function liveHandler(initial) {
        const file = join(root, 'document.json');
        fs.writeFileSync(file, JSON.stringify(initial));
        const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
        return {
            read: jest.fn(async () => read()),
            write: jest.fn(async (_meta, next) => { await fs.promises.writeFile(file, JSON.stringify(next)); }),
            describe: () => 't',
            _get: read,
            _set: next => fs.writeFileSync(file, JSON.stringify(next)),
        };
    }

    const TARGET = { type: 'preset', name: 'P' };

    function newBus() {
        const bus = createBus();
        bus.registerKind('k', { targetType: 'preset' });
        return bus;
    }

    // Simulates a reload: the serialized blob goes through JSON (as every
    // studio persists it) and is hydrated into a fresh bus instance.
    function reload(bus) {
        const blob = JSON.parse(JSON.stringify(bus.serialize()));
        const next = newBus();
        next.hydrate(blob);
        return next;
    }

    describe('ProposalBus — approving proposals restored from a serialized session', () => {
        test('approve after reload writes the proposed state', async () => {
            const before = { a: 1, b: { c: 2 }, list: ['x', 'y', 'z'] };
            const after = { a: 1, b: { c: 3 }, d: 4, list: ['x', 'z'] };
            const handler = liveHandler(before);
            registerTarget('preset', handler);
            const bus = newBus();
            const { id } = await bus.propose({ kind: 'k', target: TARGET, before, after });

            const restored = reload(bus);
            const out = await restored.approve(id);

            expect(out).toMatchObject({ ok: true, status: 'committed' });
            expect(handler._get()).toEqual(after);
        });

        test('approve after reload keeps external edits on untouched paths', async () => {
            const before = { a: 1, b: { c: 2 } };
            const after = { a: 1, b: { c: 3 } };
            const handler = liveHandler(before);
            registerTarget('preset', handler);
            const bus = newBus();
            const { id } = await bus.propose({ kind: 'k', target: TARGET, before, after });

            const restored = reload(bus);
            handler._set({ a: 9, b: { c: 2 } });
            const out = await restored.approve(id);

            expect(out.ok).toBe(true);
            expect(handler._get()).toEqual({ a: 9, b: { c: 3 } });
        });

        test('drift on a patched path after reload parks a conflict without writing', async () => {
            const before = { a: 1, b: { c: 2 } };
            const after = { a: 1, b: { c: 3 } };
            const handler = liveHandler(before);
            registerTarget('preset', handler);
            const bus = newBus();
            const { id } = await bus.propose({ kind: 'k', target: TARGET, before, after });

            const restored = reload(bus);
            handler._set({ a: 1, b: { c: 7 } });
            handler.write.mockClear();
            const out = await restored.approve(id);

            expect(out).toMatchObject({ ok: false, status: 'conflict', reason: STATE_ERROR_REASONS.CONFLICT });
            expect(handler.write).not.toHaveBeenCalled();
            expect(handler._get()).toEqual({ a: 1, b: { c: 7 } });
            const entry = restored.listEntries().find((e) => e.id === id);
            expect(entry.conflictError).toMatchObject({ jsonPath: '/b/c' });
        });

        test('an added key that already exists after reload parks a conflict', async () => {
            const handler = liveHandler({ a: 1 });
            registerTarget('preset', handler);
            const bus = newBus();
            const { id } = await bus.propose({ kind: 'k', target: TARGET, before: { a: 1 }, after: { a: 1, d: 4 } });

            const restored = reload(bus);
            handler._set({ a: 1, d: 5 });
            handler.write.mockClear();
            const out = await restored.approve(id);

            expect(out.status).toBe('conflict');
            expect(handler.write).not.toHaveBeenCalled();
        });

        test('legacy entry without a forward patch parks as not restorable', async () => {
            const handler = liveHandler({ a: 1 });
            registerTarget('preset', handler);
            const bus = newBus();
            bus.hydrate({
                version: 3,
                entries: [{
                    id: 'k_1_legacy', kind: 'k', target: TARGET,
                    inverse: [{ op: 'replace', path: '/a', value: 1 }],
                    status: 'pending', sourceCallId: 'c1', meta: null, createdAt: 1,
                    decidedAt: null, committedAt: null, rolledBackAt: null, conflictError: null,
                }],
                outcomeQueue: [],
            });
            const out = await bus.approve('k_1_legacy');

            expect(out).toMatchObject({ ok: false, status: 'conflict', reason: STATE_ERROR_REASONS.REPLAY_BROKEN });
            expect(handler.write).not.toHaveBeenCalled();
            const entry = bus.listEntries()[0];
            expect(entry.conflictError).toMatchObject({
                reason: STATE_ERROR_REASONS.REPLAY_BROKEN,
                code: CONFLICT_CODES.NOT_RESTORABLE,
            });
            expect(conflictSummaryKey(entry.conflictError, 'preset')).toBe(STR.notRestorable_generic);
            const outcome = bus.drainOutcomes()[0];
            expect(outcome).toMatchObject({ id: 'k_1_legacy', status: 'conflict', reason: STATE_ERROR_REASONS.REPLAY_BROKEN });
        });

        test('drift conflicts keep the per-target card summary', () => {
            expect(conflictSummaryKey({ reason: STATE_ERROR_REASONS.CONFLICT }, 'preset')).toBe(STR.rollbackFail_preset);
            expect(conflictSummaryKey({ reason: STATE_ERROR_REASONS.REPLAY_BROKEN }, 'lorebook')).toBe(STR.rollbackFail_lorebook);
        });

        test('legacy entry with an empty inverse still commits a write', async () => {
            const handler = liveHandler({ a: 1 });
            registerTarget('preset', handler);
            const bus = newBus();
            bus.hydrate({
                version: 3,
                entries: [{
                    id: 'k_1_empty', kind: 'k', target: TARGET, inverse: [],
                    status: 'pending', sourceCallId: 'c1', meta: null, createdAt: 1,
                    decidedAt: null, committedAt: null, rolledBackAt: null, conflictError: null,
                }],
                outcomeQueue: [],
            });
            const out = await bus.approve('k_1_empty');

            expect(out.ok).toBe(true);
            expect(handler.write).toHaveBeenCalledTimes(1);
            expect(handler._get()).toEqual({ a: 1 });
        });

        test('a committed entry restored again still rolls back', async () => {
            const before = { a: 1, b: { c: 2 } };
            const after = { a: 1, b: { c: 3 } };
            const handler = liveHandler(before);
            registerTarget('preset', handler);
            const bus = newBus();
            const { id } = await bus.propose({ kind: 'k', target: TARGET, before, after });
            const restored = reload(bus);
            await restored.approve(id);

            const restoredAgain = reload(restored);
            const out = await restoredAgain.rollback(id);

            expect(out).toMatchObject({ ok: true, status: 'rolledBack' });
            expect(handler._get()).toEqual(before);
        });

        test('rollback right after a restored approve checks drift against the committed state', async () => {
            const before = { a: 1 };
            const after = { a: 2 };
            const handler = liveHandler(before);
            registerTarget('preset', handler);
            const bus = newBus();
            const { id } = await bus.propose({ kind: 'k', target: TARGET, before, after });
            const restored = reload(bus);
            await restored.approve(id);

            handler._set({ a: 5 });
            handler.write.mockClear();
            const out = await restored.rollback(id);

            expect(out.status).toBe('conflict');
            expect(handler.write).not.toHaveBeenCalled();
        });

        test('serialized entries carry a forward patch and no snapshot', async () => {
            registerTarget('preset', liveHandler({ a: 1 }));
            const bus = newBus();
            await bus.propose({ kind: 'k', target: TARGET, before: { a: 1 }, after: { a: 2 } });
            const [entry] = bus.serialize().entries;
            expect(entry.forward).toEqual([{ op: 'replace', path: '/a', value: 2 }]);
            expect(entry).not.toHaveProperty('_pendingAfter');
        });

        test('a restored pending entry feeds the pending chain for the next proposal', async () => {
            const handler = liveHandler({ a: 1, b: 1 });
            registerTarget('preset', handler);
            const bus = newBus();
            const first = await bus.propose({ kind: 'k', target: TARGET, before: { a: 1, b: 1 }, after: { a: 2, b: 1 } });

            const restored = reload(bus);
            const spy = jest.fn();
            restored.events.addEventListener('bus:chain-broken', spy);
            const chained = await restored.getCurrentPendingState('k', TARGET);
            expect(chained).toEqual({ a: 2, b: 1 });
            const second = await restored.propose({ kind: 'k', target: TARGET, before: chained, after: { a: 3, b: 1 } });

            expect(await restored.approve(first.id)).toMatchObject({ ok: true, status: 'committed' });
            expect(await restored.approve(second.id)).toMatchObject({ ok: true, status: 'committed' });
            expect(handler._get()).toEqual({ a: 3, b: 1 });
            expect(spy).not.toHaveBeenCalled();
        });

        test('drift under a restored pending entry breaks the chain at that entry', async () => {
            const handler = liveHandler({ a: 1 });
            registerTarget('preset', handler);
            const bus = newBus();
            await bus.propose({ kind: 'k', target: TARGET, before: { a: 1 }, after: { a: 2 } });

            const restored = reload(bus);
            handler._set({ a: 7 });
            const spy = jest.fn();
            restored.events.addEventListener('bus:chain-broken', spy);
            expect(await restored.getCurrentPendingState('k', TARGET)).toEqual({ a: 7 });
            expect(spy).toHaveBeenCalledTimes(1);
        });

        test('a legacy pending entry without a forward patch is left out of the chain', async () => {
            const handler = liveHandler({ a: 1 });
            registerTarget('preset', handler);
            const bus = newBus();
            bus.hydrate({
                version: 3,
                entries: [{
                    id: 'k_1_legacy', kind: 'k', target: TARGET,
                    inverse: [{ op: 'replace', path: '/a', value: 1 }],
                    status: 'pending', sourceCallId: 'c1', meta: null, createdAt: 1,
                    decidedAt: null, committedAt: null, rolledBackAt: null, conflictError: null,
                }],
                outcomeQueue: [],
            });
            const spy = jest.fn();
            bus.events.addEventListener('bus:chain-broken', spy);
            expect(await bus.getCurrentPendingState('k', TARGET)).toEqual({ a: 1 });
            expect(spy).not.toHaveBeenCalled();
        });

        test('re-applying forward on a path removed after reload parks a conflict', async () => {
            const handler = liveHandler({ a: 1, b: 1 });
            registerTarget('preset', handler);
            const bus = newBus();
            const { id } = await bus.propose({ kind: 'k', target: TARGET, before: { a: 1, b: 1 }, after: { a: 2, b: 1 } });

            const restored = reload(bus);
            handler._set({ b: 1 });
            handler.write.mockClear();
            const out = await restored.approve(id);

            expect(out).toMatchObject({ ok: false, status: 'conflict', reason: STATE_ERROR_REASONS.CONFLICT });
            expect(handler.write).not.toHaveBeenCalled();
            const entry = restored.listEntries().find((e) => e.id === id);
            expect(entry.conflictError).toMatchObject({ jsonPath: '/a' });
            expect(handler._get()).toEqual({ b: 1 });
        });
    });
});

describe('bus-persisted-drift', () => {
    const fs = fsPromises;
    // A synthetic JSON-file target exercises the real bus, registry and codec.
    // It does not replace any application's persistence implementation.
    let root;
    let file;
    let targetRegistry;
    const registerTarget = (...args) => targetRegistry.registerTarget(...args);
    const createBus = (opts = {}) => rawCreateBus({ targetRegistry, ...opts });
    const target = { type: 'json-fixture', name: 'document' };
    const read = async () => JSON.parse(await fs.readFile(file, 'utf8'));
    const write = async (doc) => fs.writeFile(file, JSON.stringify(doc));
    function busFor(data) {
        const bus = createBus();
        bus.registerKind('fixture', { targetType: target.type });
        if (data) bus.hydrate(JSON.parse(JSON.stringify(data)));
        return bus;
    }
    beforeEach(async () => {
        root = await fs.mkdtemp(join(tmpdir(), 'proposal-drift-'));
        file = join(root, 'document.json');
        targetRegistry = createTargetRegistry();
        registerTarget(target.type, { read, write: async (_target, doc) => write(doc), describe: () => 'fixture' });
    });
    afterEach(async () => {
        await fs.rm(root, { recursive: true, force: true });
    });

    const changes = [
        ['replace', { a: 'old', other: 1 }, { a: 'new', other: 1 }, { a: 'external', other: 1 }],
        ['add', { other: 1 }, { a: 'new', other: 1 }, { a: 'external', other: 1 }],
        ['remove', { a: 'old', other: 1 }, { other: 1 }, { a: 'external', other: 1 }],
        ['array insert', { a: ['x'], other: 1 }, { a: ['x', 'new'], other: 1 }, { a: ['x', 'external'], other: 1 }],
        ['array remove', { a: ['x', 'old'], other: 1 }, { a: ['x'], other: 1 }, { a: ['x', 'external'], other: 1 }],
        ['root', ['old'], ['new'], ['external']],
    ];
    test.each(changes)('restored approval refuses overlapping %s drift', async (_name, before, after, external) => {
        await write(before);
        const bus = busFor();
        const { id } = await bus.propose({ kind: 'fixture', target, before, after });
        await write(external);
        expect((await busFor(bus.serialize()).approve(id)).status).toBe('conflict');
        expect(await read()).toEqual(external);
    });
    test.each(changes)('restored rollback refuses overlapping %s drift through all rollback entry points', async (_name, before, after, external) => {
        for (const route of ['single', 'turn', 'messages']) {
            await write(before);
            const bus = busFor();
            const { id } = await bus.propose({ kind: 'fixture', target, before, after, sourceCallId: 'call' });
            expect((await bus.approve(id)).ok).toBe(true);
            await write(external);
            const restored = busFor(bus.serialize());
            const message = { toolCalls: [{ id: 'call' }] };
            const result = route === 'single' ? await restored.rollback(id)
                : route === 'turn' ? (await restored.rollbackAllInTurn(message)).results[0]
                    : (await restored.rollbackAllInMessages([message])).results[0];
            expect(result.status).toBe('conflict');
            expect(await read()).toEqual(external);
        }
    });
    test.each(changes.filter(([name]) => name !== 'root'))('restored %s approval and rollback preserve disjoint external edits', async (_name, before, after) => {
        await write(before);
        const bus = busFor();
        const { id } = await bus.propose({ kind: 'fixture', target, before, after });
        await write({ ...before, other: 9 });
        const restored = busFor(bus.serialize());
        expect((await restored.approve(id)).ok).toBe(true);
        expect(await read()).toEqual({ ...after, other: 9 });
        await write({ ...after, other: 10 });
        expect((await busFor(restored.serialize()).rollback(id)).ok).toBe(true);
        expect(await read()).toEqual({ ...before, other: 10 });
    });
    test('legacy array insert without expectations safely refuses approval', async () => {
        const before = { a: ['x'] };
        await write(before);
        const bus = busFor();
        const { id } = await bus.propose({ kind: 'fixture', target, before, after: { a: ['x', 'new'] } });
        const data = bus.serialize();
        delete data.entries[0].driftExpectations;
        expect((await busFor(data).approve(id)).status).toBe('conflict');
        expect(await read()).toEqual(before);
    });

    test('restored array approval chains unwind dependent commits in reverse proposal order', async () => {
        const before = { a: ['x'] };
        await write(before);
        const bus = busFor();
        const first = await bus.propose({ kind: 'fixture', target, before, after: { a: ['x', 'one'] }, sourceCallId: 'call' });
        const next = await bus.getCurrentPendingState('fixture', target);
        const second = await bus.propose({ kind: 'fixture', target, before: next, after: { a: ['x', 'one', 'two'] }, sourceCallId: 'call' });
        const restored = busFor(bus.serialize());
        expect((await restored.approve(first.id)).ok).toBe(true);
        expect((await restored.approve(second.id)).ok).toBe(true);
        const data = restored.serialize();
        for (const entry of data.entries) entry.committedAt = 1;
        expect((await busFor(data).rollbackAllInMessages([{ toolCalls: [{ id: 'call' }] }])).ok).toBe(true);
        expect(await read()).toEqual(before);
    });

    test('unknown kinds do not contribute hidden entries to turn actions', () => {
        const bus = busFor({ version: 3, entries: [{ id: 'missing', kind: 'removed', status: 'committed', sourceCallId: 'call', inverse: [{ op: 'replace', path: '/a', value: 1 }] }] });
        expect(bus.renderCardsForMessage('call')).toBe('');
        expect(bus.renderTurnActions('call')).toBe('');
    });

    test('orchestrator lorebook targets use the shared lorebook conflict category', () => {
        expect(rollbackFailKeyForTargetType('orch-lorebook')).toBe(STR.rollbackFail_lorebook);
    });

    test('pre-branch committed entries without forward or driftExpectations still roll back non-array patches and refuse array patches', async () => {
        await write({ title: 'after', other: 1 });
        const objectBus = busFor({
            version: 3,
            entries: [{
                id: 'legacy_obj_1',
                kind: 'fixture',
                target,
                status: 'committed',
                inverse: [{ op: 'replace', path: '/title', value: 'before' }],
            }],
        });
        expect((await objectBus.rollback('legacy_obj_1')).ok).toBe(true);
        expect(await read()).toEqual({ title: 'before', other: 1 });

        await write({ items: ['a', 'b'] });
        const arrayBus = busFor({
            version: 3,
            entries: [{
                id: 'legacy_arr_1',
                kind: 'fixture',
                target,
                status: 'committed',
                inverse: [{ op: 'remove', path: '/items/1' }],
            }],
        });
        expect((await arrayBus.rollback('legacy_arr_1')).status).toBe('conflict');
        expect(await read()).toEqual({ items: ['a', 'b'] });
    });
});
