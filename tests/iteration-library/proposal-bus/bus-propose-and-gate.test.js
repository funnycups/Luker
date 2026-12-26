// SPDX-License-Identifier: AGPL-3.0-or-later
import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import { createBus, createBus as rawCreateBus } from '/scripts/iteration-library/proposal-bus/bus.js';
import { createTargetRegistry } from '/scripts/iteration-library/storage/target-registry.js';
import { createLorebookWriteHandler, lorebookWrite } from '/scripts/iteration-library/proposal-bus/kinds/lorebook-write.js';
import { createPresetCloneHandler, presetClone } from '/scripts/iteration-library/proposal-bus/kinds/preset-clone.js';
import { createProfileEditHandler, profileEdit } from '/scripts/iteration-library/proposal-bus/kinds/profile-edit.js';
import { createSkillAuthorHandler, skillAuthor } from '/scripts/iteration-library/proposal-bus/kinds/skill-author.js';

describe('bus-propose-and-gate', () => {
    let targetRegistry;
    const registerTarget = (...args) => targetRegistry.registerTarget(...args);
    const createBus = (opts = {}) => rawCreateBus({ targetRegistry, ...opts });

    function makeHandler(initialState) {
        let state = JSON.parse(JSON.stringify(initialState));
        return {
            read: jest.fn(async () => JSON.parse(JSON.stringify(state))),
            write: jest.fn(async (_meta, next) => { state = JSON.parse(JSON.stringify(next)); }),
            describe: () => 'thing',
            _get: () => state,
        };
    }

    beforeEach(() => { targetRegistry = createTargetRegistry(); });

    describe('bus.propose (patch-based)', () => {
        test('registerKind rejects duplicate kind', () => {
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            expect(() => bus.registerKind('k', { targetType: 'preset' })).toThrow(/already registered/);
        });

        test('propose with identical before/after produces empty inverse but still records entry', async () => {
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            registerTarget('preset', makeHandler({ x: 1 }));
            const out = await bus.propose({
                kind: 'k',
                target: { type: 'preset' },
                before: { x: 1 },
                after: { x: 1 },
            });
            expect(typeof out.id).toBe('string');
            const entries = bus.listEntries();
            expect(entries).toHaveLength(1);
            expect(entries[0].inverse).toEqual([]);
            expect(entries[0].target).toEqual({ type: 'preset' });
            expect(entries[0]).not.toHaveProperty('snapshot');
            expect(entries[0]).not.toHaveProperty('op');
            expect(entries[0]).not.toHaveProperty('fingerprint');
        });

        test('propose with real change stores inverse patch', async () => {
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            registerTarget('preset', makeHandler({ a: 1 }));
            await bus.propose({
                kind: 'k',
                target: { type: 'preset' },
                before: { a: 1 },
                after: { a: 2 },
            });
            const entries = bus.listEntries();
            expect(entries[0].inverse).toEqual([{ op: 'replace', path: '/a', value: 1 }]);
        });

        test('propose fires onChange exactly once', async () => {
            const onChange = jest.fn();
            const bus = createBus({ onChange });
            bus.registerKind('k', { targetType: 'preset' });
            registerTarget('preset', makeHandler({ a: 1 }));
            await bus.propose({ kind: 'k', target: { type: 'preset' }, before: { a: 1 }, after: { a: 2 } });
            expect(onChange).toHaveBeenCalledTimes(1);
        });

        test('hasOutstanding gates on pending entries', async () => {
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            registerTarget('preset', makeHandler({}));
            expect(bus.hasOutstanding()).toBe(false);
            await bus.propose({ kind: 'k', target: { type: 'preset' }, before: {}, after: { a: 1 } });
            expect(bus.hasOutstanding()).toBe(true);
        });

        test('propose throws when target type is unknown to the registry', async () => {
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            await expect(bus.propose({
                kind: 'k', target: { type: 'unknown' }, before: {}, after: {},
            })).rejects.toThrow(/unknown target/i);
        });
    });
});

describe('bus-approve-flow', () => {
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

    describe('bus.approve (patch-based commit)', () => {
        test('approve writes the after-state to the target handler', async () => {
            const h = liveHandler({ a: 1 });
            registerTarget('preset', h);
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            const { id } = await bus.propose({
                kind: 'k', target: { type: 'preset' }, before: { a: 1 }, after: { a: 2 },
            });
            const out = await bus.approve(id);
            expect(out.ok).toBe(true);
            expect(out.status).toBe('committed');
            expect(h.write).toHaveBeenCalledWith({ type: 'preset' }, { a: 2 });
            expect(h._get()).toEqual({ a: 2 });
        });

        test('approve when ST live has drifted on a patched path → conflict, no write', async () => {
            const h = liveHandler({ a: 1 });
            registerTarget('preset', h);
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            const { id } = await bus.propose({
                kind: 'k', target: { type: 'preset' }, before: { a: 1 }, after: { a: 2 },
            });
            // External mutation on the touched path before approve.
            await h.write({ type: 'preset' }, { a: 99 });
            h.write.mockClear();
            const out = await bus.approve(id);
            expect(out.ok).toBe(false);
            expect(out.status).toBe('conflict');
            expect(h.write).not.toHaveBeenCalled();
        });

        test('approve when ST live has drifted on an UNRELATED path → still succeeds', async () => {
            const h = liveHandler({ a: 1, b: 'untouched' });
            registerTarget('preset', h);
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            const { id } = await bus.propose({
                kind: 'k', target: { type: 'preset' },
                before: { a: 1, b: 'untouched' },
                after:  { a: 2, b: 'untouched' },
            });
            await h.write({ type: 'preset' }, { a: 1, b: 'changed externally' });
            h.write.mockClear();
            const out = await bus.approve(id);
            expect(out.ok).toBe(true);
            // The unrelated external change is preserved.
            expect(h._get()).toEqual({ a: 2, b: 'changed externally' });
        });

        test('already-committed entry returns previous status', async () => {
            const h = liveHandler({ a: 1 });
            registerTarget('preset', h);
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            const { id } = await bus.propose({
                kind: 'k', target: { type: 'preset' }, before: { a: 1 }, after: { a: 2 },
            });
            await bus.approve(id);
            const out = await bus.approve(id);
            expect(out.ok).toBe(false);
            expect(out.status).toBe('committed');
        });
    });
});

describe('bus-auto-approve', () => {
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

    describe('ProposalBus — auto-approve', () => {
        test('default is off', () => {
            const bus = createBus();
            expect(bus.isAutoApprove()).toBe(false);
        });

        test('setAutoApprove(true) flips state and isAutoApprove reports it', () => {
            const bus = createBus();
            bus.setAutoApprove(true);
            expect(bus.isAutoApprove()).toBe(true);
        });

        test('with auto-approve on, propose schedules commit and entry ends committed', async () => {
            const handler = liveHandler({ a: 1 });
            registerTarget('preset', handler);
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            bus.setAutoApprove(true);
            const { id } = await bus.propose({
                kind: 'k', target: { type: 'preset' }, before: { a: 1 }, after: { a: 2 },
            });
            await new Promise((r) => setImmediate(r));
            const entry = bus.listEntries().find((e) => e.id === id);
            expect(entry.status).toBe('committed');
            expect(handler.write).toHaveBeenCalledTimes(1);
        });

        test('auto-approve commit failure leaves entry in conflict (visible, but not blocking the loop)', async () => {
            // Force commit-time failure by throwing from write.
            const handler = {
                read: async () => ({ a: 1 }),
                write: jest.fn(async () => { throw new Error('boom'); }),
                describe: () => 't',
            };
            registerTarget('preset', handler);
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            bus.setAutoApprove(true);
            const { id } = await bus.propose({
                kind: 'k', target: { type: 'preset' }, before: { a: 1 }, after: { a: 2 },
            });
            await new Promise((r) => setImmediate(r));
            const entry = bus.listEntries().find((e) => e.id === id);
            expect(entry.status).toBe('conflict');
            // hasOutstanding excludes conflicts so the AI loop continues —
            // the conflict outcome is in the queue for drainOutcomes to
            // report so the AI can decide whether to retry.
            expect(bus.hasOutstanding()).toBe(false);
        });
    });
});

describe('bus-drain-no-onchange', () => {
    // SPDX-License-Identifier: AGPL-3.0-or-later
    // Copyright (C) 2026 FunnyCups
    //
    // Regression: ProposalBus.drainOutcomes() used to fire onChange() after
    // splicing the outcome queue. The queue drain is a *read* operation —
    // nothing about the visible entry state changes — and the popup's
    // onChange handler is the iter-studio `scheduleBusRender` pump. Every
    // surplus emit triggered a full re-render of the popup, including the
    // inline text-diff loop (which reads layout via window.innerWidth and
    // then writes innerHTML, producing forced reflow). Under the orchestrator
    // auto-continue loop a single user turn could fan out hundreds of bus
    // mutations → hundreds of redundant renders → main-thread starvation
    // while the LLM was still streaming.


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
        };
    }

    describe('ProposalBus — drainOutcomes is render-neutral', () => {
        test('drainOutcomes does NOT fire onChange when there are queued outcomes', async () => {
            const onChange = jest.fn();
            registerTarget('preset', liveHandler({ a: 1 }));
            const bus = createBus({ onChange });
            bus.registerKind('k', { targetType: 'preset' });
            const { id } = await bus.propose({
                kind: 'k', target: { type: 'preset' }, before: { a: 1 }, after: { a: 2 },
            });
            await bus.approve(id);
            // The approve emit is fine; what we lock down is that a subsequent
            // drain — which doesn't change any visible state — must not emit.
            onChange.mockClear();
            const out = bus.drainOutcomes();
            expect(out.length).toBe(1);
            expect(onChange).not.toHaveBeenCalled();
        });

        test('drainOutcomes does NOT fire onChange when the queue is empty', () => {
            const onChange = jest.fn();
            const bus = createBus({ onChange });
            const out = bus.drainOutcomes();
            expect(out).toEqual([]);
            expect(onChange).not.toHaveBeenCalled();
        });
    });
});

describe('bus-list-entries', () => {
    const store = { tide: { bell: 'second' } };
    let targetRegistry;
    const registerTarget = (...args) => targetRegistry.registerTarget(...args);
    const createBus = (opts = {}) => rawCreateBus({ targetRegistry, ...opts });

    beforeEach(() => {
        targetRegistry = createTargetRegistry();
        store.tide = { bell: 'second' };
        registerTarget('tide-log', {
            read: async () => structuredClone(store.tide),
            write: async (_t, next) => { store.tide = structuredClone(next); },
            describe: () => 'tide-log',
        });
    });

    function makeBus() {
        const bus = createBus();
        bus.registerKind('profile-edit', { kind: 'profile-edit', targetType: 'tide-log' });
        return bus;
    }

    describe('bus.listEntries', () => {
        test('lists every entry with its status in proposal order', async () => {
            const bus = makeBus();
            const a = await bus.propose({ kind: 'profile-edit', target: { type: 'tide-log' }, before: { bell: 'second' }, after: { bell: 'third' }, sourceCallId: 'c1' });
            const b = await bus.propose({ kind: 'profile-edit', target: { type: 'tide-log' }, before: { bell: 'second' }, after: { bell: 'ebb' }, sourceCallId: 'c2' });
            await bus.approve(a.id);
            expect(bus.listEntries().map((e) => [e.id, e.sourceCallId, e.status])).toEqual([
                [a.id, 'c1', 'committed'],
                [b.id, 'c2', 'pending'],
            ]);
        });

        test('returned entries are copies', async () => {
            const bus = makeBus();
            const { id } = await bus.propose({ kind: 'profile-edit', target: { type: 'tide-log' }, before: { bell: 'second' }, after: { bell: 'third' }, sourceCallId: 'c1' });
            bus.listEntries()[0].status = 'rejected';
            expect(bus.listEntries().find((e) => e.id === id).status).toBe('pending');
        });
    });
});

describe('bus-on-committed', () => {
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

    describe('ProposalBus — onCommitted hook', () => {
        test('fires once with the committed entry after a successful approve', async () => {
            const handler = liveHandler({ a: 1 });
            registerTarget('preset', handler);
            const onCommitted = jest.fn();
            const bus = createBus({ onCommitted });
            bus.registerKind('k', { targetType: 'preset' });
            const { id } = await bus.propose({
                kind: 'k', target: { type: 'preset' }, before: { a: 1 }, after: { a: 2 },
            });
            expect(onCommitted).not.toHaveBeenCalled();

            const result = await bus.approve(id);
            expect(result).toEqual({ ok: true, status: 'committed' });
            expect(onCommitted).toHaveBeenCalledTimes(1);
            const entry = onCommitted.mock.calls[0][0];
            expect(entry.id).toBe(id);
            expect(entry.status).toBe('committed');
            expect(handler._get()).toEqual({ a: 2 });
        });

        test('does not fire when approve parks a conflict (write fails)', async () => {
            const handler = {
                read: async () => ({ a: 1 }),
                write: jest.fn(async () => { throw new Error('boom'); }),
                describe: () => 't',
            };
            registerTarget('preset', handler);
            const onCommitted = jest.fn();
            const bus = createBus({ onCommitted });
            bus.registerKind('k', { targetType: 'preset' });
            const { id } = await bus.propose({
                kind: 'k', target: { type: 'preset' }, before: { a: 1 }, after: { a: 2 },
            });

            const result = await bus.approve(id);
            expect(result.ok).toBe(false);
            expect(onCommitted).not.toHaveBeenCalled();
        });

        test('does not fire on reject or pending rollback attempts', async () => {
            const handler = liveHandler({ a: 1 });
            registerTarget('preset', handler);
            const onCommitted = jest.fn();
            const bus = createBus({ onCommitted });
            bus.registerKind('k', { targetType: 'preset' });
            const { id } = await bus.propose({
                kind: 'k', target: { type: 'preset' }, before: { a: 1 }, after: { a: 2 },
            });

            bus.reject(id);
            expect(onCommitted).not.toHaveBeenCalled();
            const rollback = await bus.rollback(id);
            expect(rollback.ok).toBe(false);
            expect(onCommitted).not.toHaveBeenCalled();
        });

        test('fires on the auto-approve commit path', async () => {
            const handler = liveHandler({ a: 1 });
            registerTarget('preset', handler);
            const onCommitted = jest.fn();
            const bus = createBus({ onCommitted });
            bus.registerKind('k', { targetType: 'preset' });
            bus.setAutoApprove(true);
            const { id } = await bus.propose({
                kind: 'k', target: { type: 'preset' }, before: { a: 1 }, after: { a: 2 },
            });
            await new Promise((r) => setImmediate(r));

            expect(bus.listEntries().find((e) => e.id === id).status).toBe('committed');
            expect(onCommitted).toHaveBeenCalledTimes(1);
        });

        test('a throwing hook logs the error and does not break the commit contract', async () => {
            const handler = liveHandler({ a: 1 });
            registerTarget('preset', handler);
            const onCommitted = jest.fn(() => { throw new Error('hook boom'); });
            const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
            try {
                const bus = createBus({ onCommitted });
                bus.registerKind('k', { targetType: 'preset' });
                const { id } = await bus.propose({
                    kind: 'k', target: { type: 'preset' }, before: { a: 1 }, after: { a: 2 },
                });

                const result = await bus.approve(id);
                expect(result).toEqual({ ok: true, status: 'committed' });
                expect(handler._get()).toEqual({ a: 2 });
                expect(bus.listEntries().find((e) => e.id === id).status).toBe('committed');
                expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('onCommitted'), expect.any(Error));
            } finally {
                errSpy.mockRestore();
            }
        });
    });
});

describe('bus-pending-chain', () => {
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

    describe('bus.getCurrentPendingState', () => {
        test('returns live verbatim when no pending entries', async () => {
            registerTarget('preset', liveHandler({ a: 1 }));
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            const out = await bus.getCurrentPendingState('k', { type: 'preset' });
            expect(out).toEqual({ a: 1 });
        });

        test('applies multiple pending entries in order', async () => {
            registerTarget('preset', liveHandler({ a: 1 }));
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            await bus.propose({ kind: 'k', target: { type: 'preset' }, before: { a: 1 }, after: { a: 2 } });
            await bus.propose({ kind: 'k', target: { type: 'preset' }, before: { a: 2 }, after: { a: 3 } });
            const out = await bus.getCurrentPendingState('k', { type: 'preset' });
            expect(out).toEqual({ a: 3 });
        });

        test('ignores entries of a different kind or target', async () => {
            registerTarget('preset', liveHandler({ a: 1 }));
            registerTarget('schema', liveHandler({ b: 1 }));
            const bus = createBus();
            bus.registerKind('k1', { targetType: 'preset' });
            bus.registerKind('k2', { targetType: 'schema' });
            await bus.propose({ kind: 'k1', target: { type: 'preset' }, before: { a: 1 }, after: { a: 2 } });
            await bus.propose({ kind: 'k2', target: { type: 'schema' }, before: { b: 1 }, after: { b: 9 } });
            expect(await bus.getCurrentPendingState('k1', { type: 'preset' })).toEqual({ a: 2 });
            expect(await bus.getCurrentPendingState('k2', { type: 'schema' })).toEqual({ b: 9 });
        });

        test('emits bus:chain-broken and returns last-good state on patch failure', async () => {
            const handler = liveHandler({ a: 1 });
            registerTarget('preset', handler);
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            await bus.propose({ kind: 'k', target: { type: 'preset' }, before: { a: 1 }, after: { a: 2 } });
            // Externally mutate the live so the pending chain becomes inconsistent.
            await handler.write({ type: 'preset' }, { a: 99 });
            const spy = jest.fn();
            bus.events.addEventListener('bus:chain-broken', spy);
            const out = await bus.getCurrentPendingState('k', { type: 'preset' });
            expect(spy).toHaveBeenCalledTimes(1);
            expect(out).toEqual({ a: 99 });   // last-good = live, 0 patches applied
        });
    });
});

describe('bus-reject-reset', () => {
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

    describe('ProposalBus — reject + reset', () => {
        test('reject flips pending to rejected and stamps decidedAt', async () => {
            registerTarget('preset', liveHandler({ a: 1 }));
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            const { id } = await bus.propose({
                kind: 'k', target: { type: 'preset' }, before: { a: 1 }, after: { a: 2 },
            });
            bus.reject(id);
            const entry = bus.listEntries().find((e) => e.id === id);
            expect(entry.status).toBe('rejected');
            expect(typeof entry.decidedAt).toBe('number');
        });

        test('reject enqueues a rejected outcome', async () => {
            registerTarget('preset', liveHandler({ a: 1 }));
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            const { id } = await bus.propose({
                kind: 'k', target: { type: 'preset' }, before: { a: 1 }, after: { a: 2 },
            });
            bus.reject(id);
            const outcomes = bus.drainOutcomes();
            expect(outcomes).toHaveLength(1);
            expect(outcomes[0].status).toBe('rejected');
        });

        test('rejected entry does NOT count as outstanding', async () => {
            registerTarget('preset', liveHandler({ a: 1 }));
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            const { id } = await bus.propose({
                kind: 'k', target: { type: 'preset' }, before: { a: 1 }, after: { a: 2 },
            });
            bus.reject(id);
            expect(bus.hasOutstanding()).toBe(false);
        });

        test('reset flips rejected back to pending and clears decidedAt', async () => {
            registerTarget('preset', liveHandler({ a: 1 }));
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            const { id } = await bus.propose({
                kind: 'k', target: { type: 'preset' }, before: { a: 1 }, after: { a: 2 },
            });
            bus.reject(id);
            bus.reset(id);
            const entry = bus.listEntries().find((e) => e.id === id);
            expect(entry.status).toBe('pending');
            expect(entry.decidedAt).toBe(null);
        });

        test('reset on committed entry is a no-op', async () => {
            registerTarget('preset', liveHandler({ a: 1 }));
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            const { id } = await bus.propose({
                kind: 'k', target: { type: 'preset' }, before: { a: 1 }, after: { a: 2 },
            });
            await bus.approve(id);
            bus.reset(id);
            const entry = bus.listEntries().find((e) => e.id === id);
            expect(entry.status).toBe('committed');
        });

        test('reject on unknown id is silent', () => {
            const bus = createBus();
            expect(() => bus.reject('nope')).not.toThrow();
        });
    });
});

describe('bus-serialize-hydrate', () => {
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

    describe('bus.serialize/hydrate (v3)', () => {
        test('serialize returns version 3 envelope', async () => {
            registerTarget('preset', liveHandler({}));
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            await bus.propose({
                kind: 'k', target: { type: 'preset' }, before: {}, after: { a: 1 }, sourceCallId: 'c1',
            });
            const data = bus.serialize();
            expect(data.version).toBe(3);
            expect(data.entries).toHaveLength(1);
            expect(data.entries[0]).toMatchObject({
                kind: 'k',
                target: { type: 'preset' },
                inverse: [{ op: 'remove', path: '/a' }],
                status: 'pending',
                sourceCallId: 'c1',
            });
            expect(data.entries[0]).not.toHaveProperty('snapshot');
            expect(data.entries[0]).not.toHaveProperty('op');
            expect(data.entries[0]).not.toHaveProperty('fingerprint');
            expect(data.entries[0]).not.toHaveProperty('_pendingAfter');
        });

        test('hydrate restores v3 entries verbatim (excluding _pendingAfter)', async () => {
            registerTarget('preset', liveHandler({}));
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            bus.hydrate({
                version: 3,
                entries: [{
                    id: 'k_5_aaaaaa',
                    kind: 'k',
                    target: { type: 'preset' },
                    inverse: [{ op: 'replace', path: '/a', value: 1 }],
                    status: 'committed',
                    sourceCallId: null,
                    meta: null,
                    createdAt: 1,
                    decidedAt: 2,
                    committedAt: 3,
                    rolledBackAt: null,
                    conflictError: null,
                }],
                outcomeQueue: [],
            });
            expect(bus.listEntries()).toHaveLength(1);
            expect(bus.listEntries()[0].inverse).toEqual([{ op: 'replace', path: '/a', value: 1 }]);
        });

        test('hydrate rejects version 2 (no silent acceptance)', () => {
            const bus = createBus();
            bus.hydrate({ version: 2, entries: [], outcomeQueue: [] });
            expect(bus.listEntries()).toHaveLength(0);
        });

        test('hydrate preserves seq from id', () => {
            registerTarget('preset', liveHandler({}));
            const bus = createBus();
            bus.registerKind('k', { targetType: 'preset' });
            bus.hydrate({
                version: 3,
                entries: [{ id: 'k_5_xxx', kind: 'k', target: { type: 'preset' }, inverse: [],
                    status: 'pending', sourceCallId: null, meta: null, createdAt: 0, decidedAt: null,
                    committedAt: null, rolledBackAt: null, conflictError: null }],
                outcomeQueue: [],
            });
            return bus.propose({ kind: 'k', target: { type: 'preset' }, before: {}, after: { x: 1 } })
                .then(({ id }) => {
                    const seqNum = Number(id.split('_')[1]);
                    expect(seqNum).toBeGreaterThan(5);
                });
        });
    });
});

describe('kinds/lorebook-write', () => {
    describe('lorebook-write kind descriptor', () => {
        test('factory returns descriptor with kind + targetType', () => {
            const h = createLorebookWriteHandler();
            expect(h.kind).toBe('lorebook-write');
            expect(h.targetType).toBe('orch-lorebook');
        });

        test('exported descriptor matches the factory output', () => {
            expect(createLorebookWriteHandler()).toBe(lorebookWrite);
        });

        test('bus.registerKind accepts the descriptor without throwing', () => {
            const bus = createBus();
            expect(() => bus.registerKind(lorebookWrite.kind, lorebookWrite)).not.toThrow();
        });
    });
});

describe('kinds/preset-clone', () => {
    describe('preset-clone kind descriptor', () => {
        test('factory returns descriptor with kind + targetType', () => {
            const h = createPresetCloneHandler();
            expect(h.kind).toBe('preset-clone');
            expect(h.targetType).toBe('preset');
        });

        test('exported descriptor matches the factory output', () => {
            expect(createPresetCloneHandler()).toBe(presetClone);
        });

        test('bus.registerKind accepts the descriptor without throwing', () => {
            const bus = createBus();
            expect(() => bus.registerKind(presetClone.kind, presetClone)).not.toThrow();
        });
    });
});

describe('kinds/profile-edit', () => {
    describe('profile-edit kind descriptor', () => {
        test('factory returns descriptor with kind + targetType', () => {
            const h = createProfileEditHandler();
            expect(h.kind).toBe('profile-edit');
            expect(h.targetType).toBe('profile');
        });

        test('exported descriptor matches the factory output', () => {
            expect(createProfileEditHandler()).toBe(profileEdit);
        });

        test('bus.registerKind accepts the descriptor without throwing', () => {
            const bus = createBus();
            expect(() => bus.registerKind(profileEdit.kind, profileEdit)).not.toThrow();
        });
    });
});

describe('kinds/skill-author', () => {
    describe('skill-author kind descriptor', () => {
        test('factory returns descriptor with kind + targetType', () => {
            const h = createSkillAuthorHandler();
            expect(h.kind).toBe('skill-author');
            expect(h.targetType).toBe('skill-registry');
        });

        test('exported descriptor matches the factory output', () => {
            expect(createSkillAuthorHandler()).toBe(skillAuthor);
        });

        test('bus.registerKind accepts the descriptor without throwing', () => {
            const bus = createBus();
            expect(() => bus.registerKind(skillAuthor.kind, skillAuthor)).not.toThrow();
        });
    });
});
