// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { createBus as rawCreateBus } from '/scripts/iteration-library/proposal-bus/bus.js';
import { createTargetRegistry } from '/scripts/iteration-library/storage/target-registry.js';
import { STATE_ERROR_REASONS } from '/scripts/lib/state-errors.js';
import { skillAuthor } from '/scripts/iteration-library/proposal-bus/kinds/skill-author.js';
import { customToolAuthor } from '/scripts/iteration-library/proposal-bus/kinds/custom-tool-author.js';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('bus-rollback', () => {
    let targetRegistry;
    const registerTarget = (...args) => targetRegistry.registerTarget(...args);
    const createBus = (opts = {}) => rawCreateBus({ targetRegistry, ...opts });
    beforeEach(() => { targetRegistry = createTargetRegistry(); });

    function liveHandler(initial) {
        let s = JSON.parse(JSON.stringify(initial));
        return {
            read: jest.fn(async () => JSON.parse(JSON.stringify(s))),
            write: jest.fn(async (_meta, next) => { s = JSON.parse(JSON.stringify(next)); }),
            describe: () => 'thing',
            _get: () => s,
        };
    }

    describe('bus.rollback (patch-based)', () => {
        test('rollback applies inverse patch to live', async () => {
            const h = liveHandler({ a: 1 });
            registerTarget('preset', h);
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            const { id } = await bus.propose({
                kind: 'k', target: { type: 'preset' }, before: { a: 1 }, after: { a: 2 },
            });
            await bus.approve(id);
            expect(h._get()).toEqual({ a: 2 });
            const out = await bus.rollback(id);
            expect(out.ok).toBe(true);
            expect(out.status).toBe('rolledBack');
            expect(h._get()).toEqual({ a: 1 });
        });

        test('rollback on unrelated external change: succeeds and preserves the change', async () => {
            const h = liveHandler({ a: 1, b: 'orig' });
            registerTarget('preset', h);
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            const { id } = await bus.propose({
                kind: 'k', target: { type: 'preset' },
                before: { a: 1, b: 'orig' }, after: { a: 2, b: 'orig' },
            });
            await bus.approve(id);
            // External edit on a path not touched by the turn:
            await h.write({ type: 'preset' }, { a: 2, b: 'externally-edited' });
            const out = await bus.rollback(id);
            expect(out.ok).toBe(true);
            expect(h._get()).toEqual({ a: 1, b: 'externally-edited' });
        });

        test('rollback when patched path was externally mutated → conflict + event', async () => {
            const h = liveHandler({ a: 1 });
            registerTarget('preset', h);
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            const { id } = await bus.propose({
                kind: 'k', target: { type: 'preset' }, before: { a: 1 }, after: { a: 2 },
            });
            await bus.approve(id);
            await h.write({ type: 'preset' }, { a: 99 });
            const eventSpy = jest.fn();
            bus.events.addEventListener('bus:rollback-failed', eventSpy);
            const out = await bus.rollback(id);
            expect(out.ok).toBe(false);
            expect(out.status).toBe('conflict');
            expect(eventSpy).toHaveBeenCalledTimes(1);
            const evt = eventSpy.mock.calls[0][0];
            expect(evt.detail.entryId).toBe(id);
            expect(evt.detail.error.targetType).toBe('preset');
            expect(evt.detail.error.jsonPath).toBe('/a');
        });

        test('rollback on pending entry → no-op (status unchanged)', async () => {
            const h = liveHandler({ a: 1 });
            registerTarget('preset', h);
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            const { id } = await bus.propose({
                kind: 'k', target: { type: 'preset' }, before: { a: 1 }, after: { a: 2 },
            });
            const out = await bus.rollback(id);
            expect(out.ok).toBe(false);
            expect(out.status).toBe('pending');
        });

        test.each([
            ['VALIDATION_ARGS on read', 'read', Object.assign(new Error('bad args'), { reason: STATE_ERROR_REASONS.VALIDATION_ARGS, hint: 'bad args' }), STATE_ERROR_REASONS.VALIDATION_ARGS],
            ['VALIDATION_TARGET on read', 'read', Object.assign(new Error('missing target'), { reason: STATE_ERROR_REASONS.VALIDATION_TARGET, hint: 'missing target' }), STATE_ERROR_REASONS.VALIDATION_TARGET],
            ['HTTP_ERROR on write', 'write', Object.assign(new Error('server error'), { status: 503, statusText: 'Service Unavailable' }), STATE_ERROR_REASONS.HTTP_ERROR],
            ['TRANSPORT_ERROR on write (AbortError)', 'write', Object.assign(new Error('network aborted'), { name: 'AbortError' }), STATE_ERROR_REASONS.TRANSPORT_ERROR],
        ])('rollback preserves non-conflict error reason: %s', async (_label, op, thrownErr, expectedReason) => {
            let state = { a: 1 };
            let failNow = false;
            registerTarget('preset', {
                read: jest.fn(async () => {
                    if (failNow && op === 'read') throw thrownErr;
                    return JSON.parse(JSON.stringify(state));
                }),
                write: jest.fn(async (_meta, next) => {
                    if (failNow && op === 'write') throw thrownErr;
                    state = JSON.parse(JSON.stringify(next));
                }),
                describe: () => 'thing',
            });
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            const { id } = await bus.propose({
                kind: 'k', target: { type: 'preset' }, before: { a: 1 }, after: { a: 2 },
            });
            await bus.approve(id);
            bus.drainOutcomes();
            failNow = true;

            const eventSpy = jest.fn();
            bus.events.addEventListener('bus:rollback-failed', eventSpy);
            const out = await bus.rollback(id);
            expect(out).toMatchObject({ ok: false, status: 'conflict', reason: expectedReason });
            expect(bus.listEntries()[0].conflictError.reason).toBe(expectedReason);
            expect(bus.drainOutcomes()[0].reason).toBe(expectedReason);
            expect(eventSpy).toHaveBeenCalledTimes(1);
            expect(eventSpy.mock.calls[0][0].detail.error).toBe(thrownErr);
        });
    });

    describe('bus.rollbackAllInMessages & bus.discardEntries (turn truncation)', () => {
        test('discardEntries isolates proposals and outcomes when tool-call ids repeat', () => {
            let changes = 0;
            const bus = createBus({ onChange: () => { changes++; } });
            bus.hydrate({
                version: 3,
                entries: [
                    { id: 'kept_pending', status: 'pending' },
                    { id: 'dropped_pending', status: 'pending' },
                    { id: 'kept_outcome', status: 'rejected' },
                    { id: 'dropped_outcome', status: 'rejected' },
                ].map(entry => ({
                    ...entry,
                    kind: 'k',
                    target: { type: 'preset' },
                    sourceCallId: 'reused_call',
                    forward: [{ op: 'replace', path: '/a', value: 2 }],
                    inverse: [{ op: 'replace', path: '/a', value: 1 }],
                })),
                outcomeQueue: ['kept_outcome', 'dropped_outcome'].map(id => ({
                    id, kind: 'k', status: 'rejected', target: 'preset', sourceCallId: 'reused_call',
                })),
            });
            const beforeDiscard = changes;

            expect(typeof bus.discardEntries).toBe('function');
            const summary = bus.discardEntries(['dropped_pending', 'dropped_outcome']);
            expect(summary).toEqual({ rejected: 1, prunedOutcomes: 1 });
            expect(bus.listEntries().find(entry => entry.id === 'kept_pending').status).toBe('pending');
            expect(bus.listEntries().find(entry => entry.id === 'dropped_pending').status).toBe('rejected');
            expect(bus.drainOutcomes().map(outcome => outcome.id)).toEqual(['kept_outcome']);
            expect(changes).toBe(beforeDiscard);
        });

        test('rollbackAllInMessages unwinds live without firing onChange or enqueueing outcomes', async () => {
            const h = liveHandler({ a: 1 });
            registerTarget('preset', h);
            const onChange = jest.fn();
            const bus = createBus({ onChange });
            bus.registerKind('k', { targetType: 'preset' });
            const { id } = await bus.propose({
                kind: 'k', target: { type: 'preset' }, before: { a: 1 }, after: { a: 2 }, sourceCallId: 'c1',
            });
            await bus.approve(id);
            bus.drainOutcomes();
            onChange.mockClear();

            const out = await bus.rollbackAllInMessages([{ toolCalls: [{ id: 'c1' }] }]);
            expect(out.ok).toBe(true);
            expect(h._get()).toEqual({ a: 1 });
            expect(bus.drainOutcomes()).toEqual([]);
            expect(onChange).not.toHaveBeenCalled();
        });

        test('rollbackAllInMessages conflict notifies onChange to render conflict without enqueueing outcome', async () => {
            const h = liveHandler({ a: 1 });
            registerTarget('preset', h);
            const onChange = jest.fn();
            const bus = createBus({ onChange });
            bus.registerKind('k', { targetType: 'preset' });
            const { id } = await bus.propose({
                kind: 'k', target: { type: 'preset' }, before: { a: 1 }, after: { a: 2 }, sourceCallId: 'c1',
            });
            await bus.approve(id);
            bus.drainOutcomes();
            await h.write({ type: 'preset' }, { a: 99 });
            onChange.mockClear();

            const out = await bus.rollbackAllInMessages([{ toolCalls: [{ id: 'c1' }] }]);
            expect(out.ok).toBe(false);
            expect(out.failedAt.status).toBe('conflict');
            expect(onChange).toHaveBeenCalledTimes(1);
            expect(bus.drainOutcomes()).toEqual([]);
        });
    });
});

describe('bus-conflict', () => {
    let targetRegistry;
    const registerTarget = (...args) => targetRegistry.registerTarget(...args);
    const createBus = (opts = {}) => rawCreateBus({ targetRegistry, ...opts });
    beforeEach(() => { targetRegistry = createTargetRegistry(); });

    function liveHandler(initial) {
        let s = JSON.parse(JSON.stringify(initial));
        return {
            read: jest.fn(async () => JSON.parse(JSON.stringify(s))),
            write: jest.fn(async (_meta, next) => { s = JSON.parse(JSON.stringify(next)); }),
            describe: () => 't',
            _get: () => s,
            _set: (next) => { s = JSON.parse(JSON.stringify(next)); },
        };
    }

    describe('ProposalBus — conflict detection (patch-based)', () => {
        test('path-overlap drift flips status to conflict and skips write', async () => {
            const handler = liveHandler({ a: 1 });
            registerTarget('preset', handler);
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            const { id } = await bus.propose({
                kind: 'k', target: { type: 'preset' }, before: { a: 1 }, after: { a: 2 },
            });
            // External mutation on the touched path.
            await handler.write({ type: 'preset' }, { a: 99 });
            handler.write.mockClear();
            const out = await bus.approve(id);
            expect(out.ok).toBe(false);
            expect(out.status).toBe('conflict');
            expect(handler.write).not.toHaveBeenCalled();
            const entry = bus.listEntries().find((e) => e.id === id);
            expect(entry.status).toBe('conflict');
            expect(entry.conflictError).toMatchObject({
                targetType: 'preset',
                jsonPath: '/a',
            });
        });

        test('conflict entry does NOT count as outstanding (write was dropped, AI notified via outcome)', async () => {
            const handler = liveHandler({ a: 1 });
            registerTarget('preset', handler);
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            const { id } = await bus.propose({
                kind: 'k', target: { type: 'preset' }, before: { a: 1 }, after: { a: 2 },
            });
            await handler.write({ type: 'preset' }, { a: 99 });
            await bus.approve(id);
            // The auto-continue loop checks hasOutstanding to decide whether
            // to fire another round. Treating conflicts as outstanding
            // strands the loop indefinitely because the user has no useful
            // action — the conflict outcome is already in the queue.
            expect(bus.hasOutstanding()).toBe(false);
        });

        test('write-throw flips status to conflict and records error', async () => {
            const handler = {
                read: async () => ({ a: 1 }),
                write: jest.fn(async () => { throw new Error('network broke'); }),
                describe: () => 't',
            };
            registerTarget('preset', handler);
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            const { id } = await bus.propose({
                kind: 'k', target: { type: 'preset' }, before: { a: 1 }, after: { a: 2 },
            });
            const out = await bus.approve(id);
            expect(out.ok).toBe(false);
            expect(out.status).toBe('conflict');
            expect(out.error).toContain('network broke');
            const entry = bus.listEntries().find((e) => e.id === id);
            expect(entry.status).toBe('conflict');
            expect(entry.conflictError.reason).toBe('CONFLICT');
            expect(entry.conflictError.hint).toContain('network broke');
        });

        test('read-throw also goes to conflict', async () => {
            const handler = {
                read: async () => { throw new Error('disk gone'); },
                write: jest.fn(),
                describe: () => 't',
            };
            registerTarget('preset', handler);
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            const { id } = await bus.propose({
                kind: 'k', target: { type: 'preset' }, before: { a: 1 }, after: { a: 2 },
            });
            const out = await bus.approve(id);
            expect(out.ok).toBe(false);
            expect(out.status).toBe('conflict');
            expect(out.error).toContain('disk gone');
        });

        test('re-approving a conflict entry retries and can succeed once disk converges', async () => {
            const handler = liveHandler({ a: 1 });
            registerTarget('preset', handler);
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            const { id } = await bus.propose({
                kind: 'k', target: { type: 'preset' }, before: { a: 1 }, after: { a: 2 },
            });
            // Drift first
            await handler.write({ type: 'preset' }, { a: 99 });
            let out = await bus.approve(id);
            expect(out.status).toBe('conflict');
            // Converge live back to the propose-time before, then retry
            await handler.write({ type: 'preset' }, { a: 1 });
            out = await bus.approve(id);
            expect(out.status).toBe('committed');
        });
    });
});

describe('bus-conflict-actions', () => {
    // The patch-storage spec promised two user-facing escape hatches on
    // conflict-state cards: "Discard this step anyway" and "Export change
    // details". Before this fix, render-card.js rendered both buttons but
    // the event-router silently ignored them and the bus exposed no
    // matching methods — so clicks went into the void.
    //
    // This file pins:
    //   - bus.forceDiscard(id) transitions a conflict entry to rolledBack
    //     without writing to ST live (the user has decided the drift is
    //     real and the turn should not be applied).
    //   - bus.exportRecord(id) dispatches `bus:export-record` with the raw
    //     inverse patch + target so popups can surface a copy dialog.
    //   - The event-router dispatches both data-proposal-action values to
    //     the new bus methods.

    let targetRegistry;
    const registerTarget = (...args) => targetRegistry.registerTarget(...args);
    const createBus = (opts = {}) => rawCreateBus({ targetRegistry, ...opts });
    beforeEach(() => { targetRegistry = createTargetRegistry(); });

    function liveHandler(initial) {
        let s = JSON.parse(JSON.stringify(initial));
        return {
            read: jest.fn(async () => JSON.parse(JSON.stringify(s))),
            write: jest.fn(async (_meta, next) => { s = JSON.parse(JSON.stringify(next)); }),
            describe: () => 't',
            _get: () => s,
        };
    }

    async function parkInConflict(bus, target = { type: 'preset' }) {
        // Propose, then mutate the live state externally on the touched
        // path so approve fails the path-overlap drift check.
        const { id } = await bus.propose({
            kind: 'k', target, before: { a: 1 }, after: { a: 2 },
        });
        return id;
    }

    function fakeClick({ action, proposalId } = {}) {
        const target = {
            getAttribute: jest.fn((k) => {
                if (k === 'data-proposal-action') return action ?? null;
                if (k === 'data-proposal-id') return proposalId ?? null;
                return null;
            }),
            closest: jest.fn(function (sel) {
                if (sel === '[data-proposal-action]' && action) return this;
                return null;
            }),
        };
        return {
            target,
            preventDefault: jest.fn(),
            stopPropagation: jest.fn(),
        };
    }

    describe('ProposalBus — forceDiscard', () => {
        test('transitions a conflict entry to rolledBack without writing to ST live', async () => {
            const handler = liveHandler({ a: 1 });
            registerTarget('preset', handler);
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            const id = await parkInConflict(bus);
            // External mutation drives the approve into conflict status.
            await handler.write({ type: 'preset' }, { a: 99 });
            handler.write.mockClear();
            await bus.approve(id);
            const before = bus.listEntries().find((e) => e.id === id);
            expect(before.status).toBe('conflict');

            const result = bus.forceDiscard(id);
            expect(result).toEqual({ ok: true, status: 'rolledBack' });

            const after = bus.listEntries().find((e) => e.id === id);
            expect(after.status).toBe('rolledBack');
            expect(after.rolledBackAt).toEqual(expect.any(Number));
            // The whole point of force-discard: do NOT write to ST. The user
            // has decided the drift is real and the turn should not apply.
            expect(handler.write).not.toHaveBeenCalled();
        });

        test('rejects an entry that is not in conflict status', () => {
            const bus = createBus();
            expect(bus.forceDiscard('nope')).toEqual({ ok: false, status: 'unknown' });
        });

        test('fires onChange so the popup re-renders the card out of conflict chrome', async () => {
            const handler = liveHandler({ a: 1 });
            registerTarget('preset', handler);
            const onChange = jest.fn();
            const bus = createBus({ onChange });
            bus.registerKind('k', { targetType: 'preset' });
            const id = await parkInConflict(bus);
            await handler.write({ type: 'preset' }, { a: 99 });
            await bus.approve(id);
            onChange.mockClear();
            bus.forceDiscard(id);
            expect(onChange).toHaveBeenCalledTimes(1);
        });
    });

    describe('ProposalBus — exportRecord', () => {
        test('dispatches bus:export-record with entryId, target, and inverse patch', async () => {
            const handler = liveHandler({ a: 1 });
            registerTarget('preset', handler);
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            const id = await parkInConflict(bus);
            await handler.write({ type: 'preset' }, { a: 99 });
            await bus.approve(id);

            const events = [];
            bus.events.addEventListener('bus:export-record', (e) => events.push(e.detail));

            const result = bus.exportRecord(id);
            expect(result.ok).toBe(true);
            expect(events).toHaveLength(1);
            expect(events[0]).toMatchObject({
                entryId: id,
                kind: 'k',
                target: { type: 'preset' },
                inverse: expect.any(Array),
                status: 'conflict',
                conflictError: expect.objectContaining({ jsonPath: '/a' }),
            });
            // Inverse is a defensive copy so consumers can't mutate the
            // stored entry by chaining .push / .splice on the detail.
            expect(events[0].inverse).not.toBe(handler.read.mock.results[0]);
        });

        test('returns ok:false when the entry id is unknown', () => {
            const bus = createBus();
            expect(bus.exportRecord('does-not-exist')).toEqual({ ok: false, status: 'unknown' });
        });
    });

    describe('ProposalBus — event router wires conflict-state buttons', () => {
        test('force-discard click routes to bus.forceDiscard and consumes event', async () => {
            const handler = liveHandler({ a: 1 });
            registerTarget('preset', handler);
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            const id = await parkInConflict(bus);
            await handler.write({ type: 'preset' }, { a: 99 });
            await bus.approve(id);

            const evt = fakeClick({ action: 'force-discard', proposalId: id });
            const consumed = await bus.handleClick(evt);
            expect(consumed).toBe(true);
            expect(evt.preventDefault).toHaveBeenCalled();
            expect(bus.listEntries().find((e) => e.id === id).status).toBe('rolledBack');
        });

        test('export-record click routes to bus.exportRecord and dispatches the event', async () => {
            const handler = liveHandler({ a: 1 });
            registerTarget('preset', handler);
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            const id = await parkInConflict(bus);
            await handler.write({ type: 'preset' }, { a: 99 });
            await bus.approve(id);

            const events = [];
            bus.events.addEventListener('bus:export-record', (e) => events.push(e.detail));

            const evt = fakeClick({ action: 'export-record', proposalId: id });
            const consumed = await bus.handleClick(evt);
            expect(consumed).toBe(true);
            expect(events).toHaveLength(1);
            expect(events[0].entryId).toBe(id);
        });
    });
});

describe('bus-irreversible-rollback', () => {
    let root;
    let targetRegistry;
    const registerTarget = (...args) => targetRegistry.registerTarget(...args);
    const createBus = (opts = {}) => rawCreateBus({ targetRegistry, ...opts });
    beforeEach(() => {
        targetRegistry = createTargetRegistry();
        root = fs.mkdtempSync(join(tmpdir(), 'bus-irreversible-'));
    });
    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    const fmt = (_s, ...args) => args.join('|');

    // Synthetic JSON documents exercise bus policy, not application profile/skill targets.
    function documentHandler(name, initial) {
        const file = join(root, `${name}.json`);
        fs.writeFileSync(file, JSON.stringify(initial));
        const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
        return {
            read: async () => read(),
            write: jest.fn(async (_target, next) => { await fs.promises.writeFile(file, JSON.stringify(next)); }),
            describe: () => name,
            get: read,
        };
    }

    const SKILL_SHAPE = { skillName: 'reef-watch', scope: { kind: 'global' }, path: 'SKILL.md' };

    function skillProposal(sourceCallId) {
        return {
            kind: 'irreversible-document',
            target: { type: 'irreversible-document' },
            before: SKILL_SHAPE,
            after: { ...SKILL_SHAPE, committed: true },
            sourceCallId,
        };
    }

    function message(id, callIds) {
        return { id, toolCalls: callIds.map((cid) => ({ id: cid })) };
    }

    describe('irreversible proposal kinds', () => {
        test('skill and custom-tool descriptors opt out of rollback', () => {
            expect(skillAuthor.inverseAvailable).toBe(false);
            expect(customToolAuthor.inverseAvailable).toBe(false);
        });

        test('rollback of a committed irreversible document does not write again', async () => {
            const skill = documentHandler('irreversible', SKILL_SHAPE);
            registerTarget('irreversible-document', skill);
            const bus = createBus();
            bus.registerKind('irreversible-document', { targetType: 'irreversible-document', inverseAvailable: false });
            const { id } = await bus.propose(skillProposal('c1'));
            await bus.approve(id);
            expect(skill.write).toHaveBeenCalledTimes(1);
            expect(skill.get()).toEqual({ ...SKILL_SHAPE, committed: true });
            expect(await bus.rollback(id)).toEqual({ ok: false, status: 'committed', reason: 'not_reversible' });
            expect(skill.write).toHaveBeenCalledTimes(1);
            expect(bus.listEntries()[0].status).toBe('committed');
        });

        test('an empty inverse on a reversible kind is skipped as well', async () => {
            const profile = documentHandler('reversible', { v: 1 });
            registerTarget('document', profile);
            const bus = createBus();
            bus.registerKind('k', { targetType: 'document' });
            const { id } = await bus.propose({ kind: 'k', target: { type: 'document' }, before: { v: 1 }, after: { v: 1 }, sourceCallId: 'c1' });
            await bus.approve(id);
            profile.write.mockClear();
            expect(await bus.rollback(id)).toEqual({ ok: false, status: 'committed', reason: 'not_reversible' });
            expect(profile.write).not.toHaveBeenCalled();
        });

        test('rollbackAllInMessages unwinds reversible documents and leaves irreversible commits alone', async () => {
            const skill = documentHandler('irreversible', SKILL_SHAPE);
            const profile = documentHandler('reversible', { v: 0 });
            registerTarget('irreversible-document', skill);
            registerTarget('document', profile);
            const bus = createBus();
            bus.registerKind('irreversible-document', { targetType: 'irreversible-document', inverseAvailable: false });
            bus.registerKind('document-edit', { targetType: 'document' });
            const s = await bus.propose(skillProposal('c1'));
            const p = await bus.propose({ kind: 'document-edit', target: { type: 'document' }, before: { v: 0 }, after: { v: 1 }, sourceCallId: 'c2' });
            await bus.approve(s.id);
            await bus.approve(p.id);
            const msgs = [message('m1', ['c1', 'c2'])];
            expect(bus.countCommittedInMessages(msgs)).toBe(1);
            const out = await bus.rollbackAllInMessages(msgs);
            expect(out.ok).toBe(true);
            expect(out.results.map((r) => r.id)).toEqual([p.id]);
            expect(profile.get()).toEqual({ v: 0 });
            expect(skill.write).toHaveBeenCalledTimes(1);
            expect(bus.countCommittedInMessages(msgs)).toBe(0);
        });

        test('rollbackAllInTurn and the turn row count only reversible entries', async () => {
            const skill = documentHandler('irreversible', SKILL_SHAPE);
            const profile = documentHandler('reversible', { v: 0 });
            registerTarget('irreversible-document', skill);
            registerTarget('document', profile);
            const bus = createBus({ i18n: fmt });
            bus.registerKind('irreversible-document', { targetType: 'irreversible-document', inverseAvailable: false });
            bus.registerKind('document-edit', { targetType: 'document' });
            const ids = [];
            ids.push((await bus.propose(skillProposal('c1'))).id);
            ids.push((await bus.propose({ kind: 'document-edit', target: { type: 'document' }, before: { v: 0 }, after: { v: 1 }, sourceCallId: 'c2' })).id);
            ids.push((await bus.propose({ kind: 'document-edit', target: { type: 'document' }, before: { v: 1 }, after: { v: 2 }, sourceCallId: 'c3' })).id);
            for (const id of ids) {
                await bus.approve(id);
            }
            const msg = message('m1', ['c1', 'c2', 'c3']);
            expect(bus.countCommittedInMessages([msg])).toBe(2);
            expect(bus.renderTurnActions(msg)).toContain('data-proposal-action="rollback-turn"');
            const out = await bus.rollbackAllInTurn(msg);
            expect(out.results).toHaveLength(2);
            expect(profile.get()).toEqual({ v: 0 });
            expect(skill.write).toHaveBeenCalledTimes(1);
        });
    });
});

describe('bus-turn-actions', () => {
    let targetRegistry;
    const registerTarget = (...args) => targetRegistry.registerTarget(...args);
    const createBus = (opts = {}) => rawCreateBus({ targetRegistry, ...opts });
    beforeEach(() => { targetRegistry = createTargetRegistry(); });

    function liveHandler(initial) {
        let s = JSON.parse(JSON.stringify(initial));
        return {
            read: jest.fn(async () => JSON.parse(JSON.stringify(s))),
            write: jest.fn(async (_meta, next) => { s = JSON.parse(JSON.stringify(next)); }),
            describe: () => 't',
            _get: () => s,
        };
    }

    function buildMessage(msgId, n) {
        return {
            id: msgId,
            toolCalls: Array.from({ length: n }, (_, i) => ({ id: `call_${msgId}_${i}` })),
        };
    }

    async function seedChainedTurn(bus, msgId, n) {
        // Propose n entries whose `before` chains to the prior `after`, the
        // same shape iter-studio popups produce: live stays at the original
        // state, the bus tracks the projected chain via _pendingAfter.
        const ids = [];
        for (let i = 0; i < n; i++) {
            const before = i === 0 ? { v: 0 } : { v: i };
            const after = { v: i + 1 };
            const { id } = await bus.propose({
                kind: 'k',
                target: { type: 'preset' },
                sourceCallId: `call_${msgId}_${i}`,
                before,
                after,
            });
            ids.push(id);
        }
        return ids;
    }

    describe('ProposalBus — turn-scoped actions (patch-based)', () => {
        test('approveAllPendingInTurn commits every pending entry belonging to the message', async () => {
            const handler = liveHandler({ v: 0 });
            registerTarget('preset', handler);
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            await seedChainedTurn(bus, 'm1', 3);
            const out = await bus.approveAllPendingInTurn(buildMessage('m1', 3));
            expect(out.results).toHaveLength(3);
            expect(out.results.every((r) => r.ok && r.status === 'committed')).toBe(true);
            expect(handler.write).toHaveBeenCalledTimes(3);
            expect(handler._get()).toEqual({ v: 3 });
        });

        test('approveAllPendingInTurn skips entries from other messages', async () => {
            const handler = liveHandler({ v: 0 });
            registerTarget('preset', handler);
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            // m1 chain
            await bus.propose({ kind: 'k', target: { type: 'preset' }, sourceCallId: 'call_m1_0', before: { v: 0 }, after: { v: 1 } });
            await bus.propose({ kind: 'k', target: { type: 'preset' }, sourceCallId: 'call_m1_1', before: { v: 1 }, after: { v: 2 } });
            // m2 (different sourceCallId)
            await bus.propose({ kind: 'k', target: { type: 'preset' }, sourceCallId: 'call_m2_0', before: { v: 2 }, after: { v: 9 } });
            handler.write.mockClear();
            const out = await bus.approveAllPendingInTurn(buildMessage('m1', 2));
            expect(out.results).toHaveLength(2);
            expect(handler.write).toHaveBeenCalledTimes(2);
            expect(handler._get()).toEqual({ v: 2 });
        });

        test('rejectAllPendingInTurn flips matching pending entries to rejected', async () => {
            const handler = liveHandler({ v: 0 });
            registerTarget('preset', handler);
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            await seedChainedTurn(bus, 'm1', 3);
            const out = bus.rejectAllPendingInTurn(buildMessage('m1', 3));
            expect(out.count).toBe(3);
            const stillPending = bus.listEntries().filter((e) => e.status === 'pending');
            expect(stillPending).toHaveLength(0);
        });

        test('rollbackAllInTurn walks committed entries in reverse commit order', async () => {
            const handler = liveHandler({ v: 0 });
            registerTarget('preset', handler);
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            // Propose then immediately approve three entries.
            for (let i = 0; i < 3; i++) {
                const { id } = await bus.propose({
                    kind: 'k', target: { type: 'preset' },
                    sourceCallId: `call_m1_${i}`,
                    before: { v: i }, after: { v: i + 1 },
                });
                await bus.approve(id);
            }
            expect(handler._get()).toEqual({ v: 3 });
            const out = await bus.rollbackAllInTurn(buildMessage('m1', 3));
            expect(out.results).toHaveLength(3);
            // Rollbacks reverse the chain back to the first entry's `before`
            expect(handler._get()).toEqual({ v: 0 });
        });
    });
});

describe('bus-turn-scope-primitives', () => {
    // SPDX-License-Identifier: AGPL-3.0-or-later
    // Copyright (C) 2026 FunnyCups
    //
    // Unit tests for the bus-side primitives the studios' drain-gate
    // consumes: `listPending()` + outcomes carrying `sourceCallId`.
    //
    // The gate itself lives in each studio's drainBusOutcomes and joins
    // bus data with the studio's session.messages to compute the owning
    // assistant message — the true "batch boundary" is per-assistant-
    // message, not per-tool-call. See
    // tests/e2e/regression/118-iter-studio-batch-approval-gate.e2e.js
    // for the black-box behavior under real DOM + rAF + LLM.
    //


    let targetRegistry;
    const registerTarget = (...args) => targetRegistry.registerTarget(...args);
    const createBus = (opts = {}) => rawCreateBus({ targetRegistry, ...opts });

    function makeHandler(initial = {}) {
        let state = JSON.parse(JSON.stringify(initial));
        return {
            read: jest.fn(async () => JSON.parse(JSON.stringify(state))),
            write: jest.fn(async (_meta, next) => { state = JSON.parse(JSON.stringify(next)); }),
            describe: () => 'thing',
        };
    }

    async function proposePending(bus, sourceCallId, patch) {
        return bus.propose({
            kind: 'k',
            target: { type: 'preset' },
            before: {},
            after: patch,
            sourceCallId,
        });
    }

    beforeEach(() => { targetRegistry = createTargetRegistry(); });

    describe('bus.listPending — exposes {id, sourceCallId} for pending entries only', () => {
        test('empty bus returns []', () => {
            const bus = createBus();
            expect(bus.listPending()).toEqual([]);
        });

        test('returns each pending entry with its id and sourceCallId', async () => {
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            registerTarget('preset', makeHandler());
            const a = await proposePending(bus, 'call-a', { x: 1 });
            const b = await proposePending(bus, 'call-b', { y: 1 });
            const listed = bus.listPending();
            expect(listed).toHaveLength(2);
            // Order is entry insertion order.
            expect(listed[0]).toEqual({ id: a.id, sourceCallId: 'call-a' });
            expect(listed[1]).toEqual({ id: b.id, sourceCallId: 'call-b' });
        });

        test('excludes committed / rejected / conflict / rolledBack entries', async () => {
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            registerTarget('preset', makeHandler());
            const a = await proposePending(bus, 'call-a', { x: 1 });
            const b = await proposePending(bus, 'call-b', { y: 1 });
            const c = await proposePending(bus, 'call-c', { z: 1 });
            await bus.approve(a.id);
            bus.reject(b.id);
            expect(bus.listPending()).toEqual([{ id: c.id, sourceCallId: 'call-c' }]);
        });

        test('missing sourceCallId is normalized to empty string', async () => {
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            registerTarget('preset', makeHandler());
            await bus.propose({ kind: 'k', target: { type: 'preset' }, before: {}, after: { a: 1 } });
            const listed = bus.listPending();
            expect(listed).toHaveLength(1);
            expect(listed[0].sourceCallId).toBe('');
        });
    });

    describe('drainOutcomes — outcomes carry sourceCallId so studios can resolve owning messages', () => {
        test('committed outcome carries the entry sourceCallId', async () => {
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            registerTarget('preset', makeHandler());
            const a = await proposePending(bus, 'tool-call-A', { x: 1 });
            await bus.approve(a.id);
            const drained = bus.drainOutcomes();
            expect(drained).toHaveLength(1);
            expect(drained[0]).toMatchObject({
                id: a.id,
                status: 'committed',
                sourceCallId: 'tool-call-A',
            });
        });

        test('rejected outcome carries the entry sourceCallId', async () => {
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            registerTarget('preset', makeHandler());
            const a = await proposePending(bus, 'tool-call-B', { y: 1 });
            bus.reject(a.id);
            const drained = bus.drainOutcomes();
            expect(drained).toHaveLength(1);
            expect(drained[0]).toMatchObject({
                id: a.id,
                status: 'rejected',
                sourceCallId: 'tool-call-B',
            });
        });

        test('outcome sourceCallId is empty string when entry had no sourceCallId', async () => {
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            registerTarget('preset', makeHandler());
            const a = await bus.propose({ kind: 'k', target: { type: 'preset' }, before: {}, after: { a: 1 } });
            await bus.approve(a.id);
            const drained = bus.drainOutcomes();
            expect(drained[0].sourceCallId).toBe('');
        });
    });
});

describe('bus-unknown-target', () => {
    let targetRegistry;
    const createBus = (opts = {}) => rawCreateBus({ targetRegistry, ...opts });

    const ENTRY_ID = 'lorebook-write_1_abcdef';

    function hydratedEntry(status) {
        return {
            id: ENTRY_ID,
            kind: 'lorebook-write',
            target: { type: 'lorebook', name: 'World Lore' },
            inverse: [{ op: 'replace', path: '/entries/1/content', value: 'The lantern is trimmed at dusk.' }],
            sourceCallId: 'c1',
            status,
            meta: null,
            createdAt: 1,
            decidedAt: status === 'pending' ? null : 2,
            committedAt: status === 'committed' ? 3 : null,
            rolledBackAt: null,
            conflictError: null,
        };
    }

    function hydratedBus(status) {
        const bus = createBus();
        bus.registerKind('lorebook-write', {});
        bus.hydrate({ version: 3, entries: [hydratedEntry(status)], outcomeQueue: [] });
        return bus;
    }

    beforeEach(() => { targetRegistry = createTargetRegistry(); });

    describe('bus with a hydrated entry whose target type has no handler', () => {
        test('approve parks the entry as a conflict instead of throwing', async () => {
            const bus = hydratedBus('pending');
            const out = await bus.approve(ENTRY_ID);
            expect(out).toMatchObject({ ok: false, status: 'conflict', reason: STATE_ERROR_REASONS.VALIDATION_ARGS });
            expect(bus.listEntries()[0].status).toBe('conflict');
            expect(bus.drainOutcomes()).toEqual([expect.objectContaining({ id: ENTRY_ID, status: 'conflict' })]);
        });

        test('rollback parks the entry as a conflict instead of throwing', async () => {
            const bus = hydratedBus('committed');
            const failed = jest.fn();
            bus.events.addEventListener('bus:rollback-failed', failed);
            const out = await bus.rollback(ENTRY_ID);
            expect(out).toMatchObject({ ok: false, status: 'conflict', reason: STATE_ERROR_REASONS.VALIDATION_ARGS });
            expect(failed).toHaveBeenCalledTimes(1);
            expect(bus.listEntries()[0].status).toBe('conflict');
        });
    });
});

describe('event-router', () => {
    let targetRegistry;
    const registerTarget = (...args) => targetRegistry.registerTarget(...args);
    const createBus = (opts = {}) => rawCreateBus({ targetRegistry, ...opts });
    beforeEach(() => { targetRegistry = createTargetRegistry(); });

    function liveHandler(initial) {
        let s = JSON.parse(JSON.stringify(initial));
        return {
            read: async () => JSON.parse(JSON.stringify(s)),
            write: async (_meta, next) => { s = JSON.parse(JSON.stringify(next)); },
            describe: () => 't',
        };
    }

    function fakeClick({ action, proposalId, messageId } = {}) {
        const target = {
            getAttribute: jest.fn((k) => {
                if (k === 'data-proposal-action') return action ?? null;
                if (k === 'data-proposal-id') return proposalId ?? null;
                if (k === 'data-proposal-message-id') return messageId ?? null;
                return null;
            }),
            closest: jest.fn(function (sel) {
                if (sel === '[data-proposal-action]' && action) return this;
                return null;
            }),
        };
        return {
            target,
            preventDefault: jest.fn(),
            stopPropagation: jest.fn(),
        };
    }

    describe('ProposalBus — event router', () => {
        test('click without data-proposal-action returns false and does not consume', async () => {
            const bus = createBus();
            const evt = fakeClick();
            const consumed = await bus.handleClick(evt);
            expect(consumed).toBe(false);
            expect(evt.preventDefault).not.toHaveBeenCalled();
        });

        test('approve action routes to bus.approve and consumes event', async () => {
            registerTarget('preset', liveHandler({ a: 1 }));
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            const { id } = await bus.propose({
                kind: 'k', target: { type: 'preset' }, before: { a: 1 }, after: { a: 2 },
            });
            const evt = fakeClick({ action: 'approve', proposalId: id });
            const consumed = await bus.handleClick(evt);
            expect(consumed).toBe(true);
            expect(evt.preventDefault).toHaveBeenCalled();
            const entry = bus.listEntries().find((e) => e.id === id);
            expect(entry.status).toBe('committed');
        });

        test('reject action routes to bus.reject', async () => {
            registerTarget('preset', liveHandler({ a: 1 }));
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            const { id } = await bus.propose({
                kind: 'k', target: { type: 'preset' }, before: { a: 1 }, after: { a: 2 },
            });
            const evt = fakeClick({ action: 'reject', proposalId: id });
            const consumed = await bus.handleClick(evt);
            expect(consumed).toBe(true);
            const entry = bus.listEntries().find((e) => e.id === id);
            expect(entry.status).toBe('rejected');
        });

        test('unknown action returns false', async () => {
            const bus = createBus();
            const evt = fakeClick({ action: 'nope' });
            const consumed = await bus.handleClick(evt);
            expect(consumed).toBe(false);
        });
    });
});
