/**
 * Integration tests for the FloorState instance layer with mocked deps.
 *
 * The instance layer uses createFloorStateWithDeps so tests can substitute
 * an in-memory chat-state store, a synthetic eventSource, and a mutable
 * chat array, then assert how the instance reacts to chat events.
 */

import { afterEach, describe, test, expect, jest } from '@jest/globals';

import {
    createFloorStateWithDeps as rawCreateFloorStateWithDeps,
    settleBranchCreated,
    settleChatChanged,
    settleMessageDeleted,
    settleMessageSwipeDeleted,
    settleMessageSwiped,
} from '../../public/scripts/floor-state.js';
import { createChatTransitionCoordinator } from '../../public/scripts/lib/chat-transition-coordinator.js';

const liveFloorStates = new Set();

function createFloorStateWithDeps(opts, deps) {
    const inst = rawCreateFloorStateWithDeps(opts, deps);
    liveFloorStates.add(inst);
    return inst;
}

afterEach(async () => {
    for (const inst of liveFloorStates) {
        await inst.destroy();
    }
    liveFloorStates.clear();
});

// --- minimal in-memory mocks ---

const CURRENT_CHAT = { avatar_url: 'alice.png', file_name: 'chat' };

function makeStore() {
    // Targets are partitioned: each target gets its own namespace map, so
    // tests can exercise cross-target ops (e.g. branch inheritance) without
    // leaking state across chats.
    const partitions = new Map();
    function targetKey(target) {
        if (!target || typeof target !== 'object') return '';
        if (target.is_group) return `g:${String(target.id ?? '')}`;
        return `c:${String(target.avatar_url ?? '')}/${String(target.file_name ?? '')}`;
    }
    function partitionFor(target) {
        const key = targetKey(target);
        if (!partitions.has(key)) partitions.set(key, new Map());
        return partitions.get(key);
    }
    return {
        async getChatState(ns, options) {
            const k = String(ns ?? '').trim().toLowerCase();
            const part = partitionFor(options?.target);
            const v = part.get(k);
            return { ok: true, state: v == null ? null : structuredClone(v) };
        },
        async patchChatState(ns, ops, options) {
            const k = String(ns ?? '').trim().toLowerCase();
            const part = partitionFor(options?.target);
            const current = part.get(k) ?? {};
            const { applyPatch } = await import('../../public/scripts/util/fast-json-patch.js');
            const next = structuredClone(current);
            applyPatch(next, ops, false, true);
            part.set(k, next);
            return true;
        },
        async updateChatState(ns, updater, options) {
            const k = String(ns ?? '').trim().toLowerCase();
            const part = partitionFor(options?.target);
            const current = part.get(k) ?? null;
            const next = await updater(current == null ? null : structuredClone(current));
            if (next === null || next === undefined) {
                part.delete(k);
            } else {
                part.set(k, structuredClone(next));
            }
            return { ok: true, state: part.get(k) ?? null, updated: true };
        },
        async deleteChatState(ns, options) {
            const k = String(ns ?? '').trim().toLowerCase();
            const part = partitionFor(options?.target);
            part.delete(k);
            return { ok: true };
        },
        // For tests that pre-seed / inspect the partition of the open chat directly.
        get _raw() { return partitionFor(CURRENT_CHAT); },
        _rawFor(target) { return partitionFor(target); },
    };
}

function makeEventSource() {
    const listeners = new Map();
    return {
        on(name, fn) {
            if (!listeners.has(name)) listeners.set(name, new Set());
            listeners.get(name).add(fn);
        },
        removeListener(name, fn) {
            listeners.get(name)?.delete(fn);
        },
        async emit(name, ...args) {
            switch (name) {
                case event_types.MESSAGE_DELETED:
                    await settleMessageDeleted(args[0]);
                    break;
                case event_types.MESSAGE_SWIPED:
                    await settleMessageSwiped();
                    break;
                case event_types.MESSAGE_SWIPE_DELETED:
                    await settleMessageSwipeDeleted(args[0]);
                    break;
                case event_types.CHAT_CHANGED:
                    await settleChatChanged();
                    break;
                case event_types.CHAT_BRANCH_CREATED:
                    await settleBranchCreated(args[0]);
                    break;
            }
            const set = listeners.get(name);
            if (!set) return;
            for (const fn of Array.from(set)) {
                await fn(...args);
            }
        },
    };
}

const event_types = {
    CHAT_CHANGED: 'chat_id_changed',
    MESSAGE_SWIPED: 'message_swiped',
    MESSAGE_DELETED: 'message_deleted',
    MESSAGE_SWIPE_DELETED: 'message_swipe_deleted',
    CHAT_BRANCH_CREATED: 'chat_branch_created',
};

async function buildObjectPatchOperationsAsync(prev, next) {
    const { compare, applyPatch } = await import('../../public/scripts/util/fast-json-patch.js');
    const operations = compare(prev ?? {}, next ?? {});
    // Match production buildObjectPatchOperations (script.js:11514) which
    // attaches a `test` op before each `replace`/`remove` so incremental
    // patches assert the pre-op state and fail loudly on concurrent
    // divergence. Without this the log's replay silently applies
    // out-of-order patches on top of stale state — race scenarios that
    // ought to crash replay just quietly produce garbage state instead.
    const workingState = structuredClone(prev ?? {});
    const guarded = [];
    let lastTestedPath = null;
    for (const op of operations) {
        const isReplaceOrRemove = (op.op === 'replace' || op.op === 'remove')
            && typeof op.path === 'string'
            && op.path !== lastTestedPath;
        if (isReplaceOrRemove) {
            const parts = op.path.split('/').slice(1)
                .map((seg) => seg.replace(/~1/g, '/').replace(/~0/g, '~'));
            let cur = workingState;
            let found = true;
            for (const seg of parts) {
                if (cur == null || typeof cur !== 'object' || !(seg in cur)) {
                    found = false;
                    break;
                }
                cur = cur[seg];
            }
            if (found) {
                guarded.push({ op: 'test', path: op.path, value: structuredClone(cur) });
                lastTestedPath = op.path;
            }
        }
        guarded.push(op);
        try { applyPatch(workingState, [op], false, true); } catch { /* keep list intact */ }
        if (op.op === 'add' || op.op === 'remove') lastTestedPath = null;
    }
    return guarded;
}

function makeDeps(chatRef) {
    const store = makeStore();
    const eventSource = makeEventSource();
    return {
        store,
        eventSource,
        deps: {
            getChatState: store.getChatState.bind(store),
            patchChatState: store.patchChatState.bind(store),
            updateChatState: store.updateChatState.bind(store),
            deleteChatState: store.deleteChatState.bind(store),
            buildObjectPatchOperationsAsync,
            eventSource,
            event_types,
            getChat: () => chatRef.value,
            getTarget: () => CURRENT_CHAT,
        },
    };
}

// helper: msg with swipe_id (and optional swipes for completeness)
function msg(swipe_id = 0) {
    return { swipe_id, mes: 'x' };
}

// allow microtasks queued by emit handlers to flush
async function flush() {
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
}

// --- tests ---

describe('createFloorStateWithDeps — basic operations', () => {
    test('throws when namespace is empty', () => {
        const chatRef = { value: [] };
        const { deps } = makeDeps(chatRef);
        expect(() => createFloorStateWithDeps({ namespace: '' }, deps)).toThrow(/namespace/);
        expect(() => createFloorStateWithDeps({}, deps)).toThrow(/namespace/);
    });

    test('throws when namespace ends with reserved log suffix', () => {
        const chatRef = { value: [] };
        const { deps } = makeDeps(chatRef);
        expect(() => createFloorStateWithDeps({ namespace: 'foo__floor_log' }, deps))
            .toThrow(/__floor_log/);
    });

    test('lowercases and trims namespace', () => {
        const chatRef = { value: [] };
        const { deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: '  Memory-Graph  ' }, deps);
        expect(fs.namespace).toBe('memory-graph');
    });

    test('patch appends a commit to the log (single-write semantics)', async () => {
        const chatRef = { value: [msg(0)] }; // one floor
        const { store, deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);

        const result = await fs.patch([{ op: 'add', path: '/x', value: 1 }]);
        expect(result.ok).toBe(true);

        // Single-write: only the log is touched; data namespace is derived.
        expect(store._raw.get('foo')).toBeUndefined();
        expect((await fs.get()).state).toEqual({ x: 1 });

        const log = store._raw.get('foo__floor_log');
        expect(log.commits).toHaveLength(1);
        expect(log.commits[0]).toMatchObject({ floor: 0, swipeId: 0 });
    });

    test('patch returns ok on empty operations without writing', async () => {
        const chatRef = { value: [msg(0)] };
        const { store, deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);

        expect((await fs.patch([])).ok).toBe(true);
        expect(store._raw.get('foo')).toBeUndefined();
        expect(store._raw.get('foo__floor_log')).toBeUndefined();
    });

    test('update applies reducer and persists diff as commit', async () => {
        const chatRef = { value: [msg(0)] };
        const { store, deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);

        await fs.update(() => ({ a: 1, b: { c: 2 } }));
        expect((await fs.get()).state).toEqual({ a: 1, b: { c: 2 } });

        await fs.update((current) => ({ ...current, b: { c: 99 } }));
        expect((await fs.get()).state).toEqual({ a: 1, b: { c: 99 } });

        expect(store._raw.get('foo__floor_log').commits).toHaveLength(2);
        // Data namespace never written.
        expect(store._raw.get('foo')).toBeUndefined();
    });

    test('update ignores reducer returning non-object', async () => {
        const chatRef = { value: [msg(0)] };
        const { deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);

        expect((await fs.update(() => null)).ok).toBe(true);
        expect((await fs.update(() => 'string')).ok).toBe(true);
        expect((await fs.update(() => [1, 2, 3])).ok).toBe(true);
        expect((await fs.get()).state).toBeNull();
    });

    test('get returns current state or null', async () => {
        const chatRef = { value: [msg(0)] };
        const { deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);

        expect((await fs.get()).state).toBeNull();
        await fs.patch([{ op: 'add', path: '/x', value: 1 }]);
        expect((await fs.get()).state).toEqual({ x: 1 });
    });

    test('getLogSize reflects the number of persisted commits', async () => {
        const chatRef = { value: [msg(0), msg(0), msg(0)] };
        const { deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);

        // Fresh namespace: no log sidecar yet.
        expect(await fs.getLogSize()).toBe(0);

        await fs.patch([{ op: 'add', path: '/a', value: 1 }]);
        expect(await fs.getLogSize()).toBe(1);

        chatRef.value.push(msg(0));
        await fs.patch([{ op: 'add', path: '/b', value: 2 }]);
        expect(await fs.getLogSize()).toBe(2);
    });

    test('getLogSize returns 0 after destroy', async () => {
        const chatRef = { value: [msg(0)] };
        const { deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);

        await fs.patch([{ op: 'add', path: '/a', value: 1 }]);
        expect(await fs.getLogSize()).toBe(1);
        await fs.destroy();
        expect(await fs.getLogSize()).toBe(0);
    });

    test('getLogSize survives replay-empty state (log has commits but chat empty)', async () => {
        // Regression: the whole point of the accessor is to distinguish
        // "log genuinely empty" from "replay projected empty against a
        // transient chat state". Log size must reflect on-disk truth
        // regardless of chat contents.
        const chatRef = { value: [msg(0)] };
        const { deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);

        await fs.patch([{ op: 'add', path: '/x', value: 1 }]);
        expect(await fs.getLogSize()).toBe(1);

        // Chat array cleared (e.g. mid-load) — replay would return {},
        // but the log sidecar on disk is untouched.
        chatRef.value = [];
        expect(await fs.getLogSize()).toBe(1);
    });
});

describe('event reactions', () => {
    test('CHAT_CHANGED re-replays log against current chat (cache invalidates)', async () => {
        // Build log under chat A, then switch chat to a fresh array and emit.
        const chatRef = { value: [msg(0), msg(0)] };
        const { store, eventSource, deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);

        await fs.patch([{ op: 'add', path: '/x', value: 1 }]);
        expect((await fs.get()).state).toEqual({ x: 1 });

        // Simulate switching to a different chat: drop the log (empty)
        // and replace the chat array.
        store._raw.set('foo__floor_log', { version: 1, commits: [] });
        chatRef.value = [msg(0)]; // chat B has just one floor

        await eventSource.emit(event_types.CHAT_CHANGED);
        await fs.ready();

        // Empty log → get() returns null state.
        expect((await fs.get()).state).toBeNull();
    });

    test('one-time migration backs up legacy data namespace and deletes it', async () => {
        // Legacy chats had data written to the namespace directly. The first
        // fs.get() after this refactor must capture that legacy payload as
        // a `__orphans` backup (the diff vs log replay) and remove the dead
        // data sidecar so subsequent reads route purely through log replay.
        const chatRef = { value: [msg(0), msg(0)] };
        const { store, deps } = makeDeps(chatRef);
        // Pre-seed legacy data payload + an empty log (= clean migration
        // scenario where ALL of the data payload is drift).
        store._raw.set('foo', { version: 8, opLog: [{ seq: 1, ops: [] }], legacy: true });
        store._raw.set('foo__floor_log', { version: 1, commits: [] });
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);

        const result = await fs.get();

        // Legacy data was treated as drift since log was empty.
        expect(result.state).toBeNull();
        // Legacy data namespace removed.
        expect(store._raw.has('foo')).toBe(false);
        // Orphans backup captured.
        const orphans = store._raw.get('foo__orphans');
        expect(orphans).toBeTruthy();
        expect(orphans.dataPayload).toEqual({ version: 8, opLog: [{ seq: 1, ops: [] }], legacy: true });
        expect(Array.isArray(orphans.diff)).toBe(true);
        expect(orphans.diff.length).toBeGreaterThan(0);
    });

    test('MESSAGE_DELETED truncates commits at or beyond new length', async () => {
        const chatRef = { value: [msg(0), msg(0), msg(0)] };
        const { store, eventSource, deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);

        await fs.patch([{ op: 'add', path: '/a', value: 1 }]);
        chatRef.value.push(msg(0));
        await fs.patch([{ op: 'add', path: '/b', value: 2 }]);
        chatRef.value.push(msg(0));
        await fs.patch([{ op: 'add', path: '/c', value: 3 }]);

        // Now log has 3 commits at floors 2, 3, 4.
        expect(store._raw.get('foo__floor_log').commits).toHaveLength(3);

        // Simulate deleting from floor 3 onward; new chat length = 3.
        chatRef.value = chatRef.value.slice(0, 3);
        await eventSource.emit(event_types.MESSAGE_DELETED, 3);
        await fs.ready();

        const log = store._raw.get('foo__floor_log');
        expect(log.commits).toHaveLength(1);
        expect(log.commits[0].floor).toBe(2);
        expect((await fs.get()).state).toEqual({ a: 1 });
    });

    test('mid-chat truncate keeps earlier floors and avoids stale-tail VALIDATION_COMMIT', async () => {
        // 5 messages: floors 0, 2, 4 hold commits, and floor 4 is on swipe 2.
        // Deleting single message at floor 2 shifts old floors 3..4 down to 2..3
        // while chat.length only drops from 5 to 4. Settling with fromFloor=2
        // drops floors >= 2, keeps floor 0 intact, and lets new writes land at floor 2.
        const chatRef = { value: [msg(0), msg(0), msg(0), msg(0), msg(2)] };
        const { store, deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);

        await fs.update(() => ({ items: ['f0'] }), { floor: 0 });
        await fs.update((s) => ({ items: [...s.items, 'f2'] }), { floor: 2 });
        await fs.update((s) => ({ items: [...s.items, 'f4'] }), { floor: 4 });
        expect((await fs.get()).state).toEqual({ items: ['f0', 'f2', 'f4'] });

        // Splice out floor 2 only (chat length becomes 4, NOT 2).
        chatRef.value.splice(2, 1);
        await fs.__handleMessageDeleted(2);
        await fs.ready();

        const log = store._raw.get('foo__floor_log');
        expect(log.commits.map((c) => c.floor)).toEqual([0]);
        expect((await fs.get()).state).toEqual({ items: ['f0'] });
        expect(store._raw.get('foo__orphans')).toBeUndefined();

        // Subsequent commit anchored at floor 2 succeeds (log tail is 0, not stale 4).
        const nextWrite = await fs.update((s) => ({ items: [...s.items, 'new-f2'] }), { floor: 2 });
        expect(nextWrite.ok).toBe(true);
        expect((await fs.get()).state).toEqual({ items: ['f0', 'new-f2'] });
    });

    test('MESSAGE_SWIPE_DELETED with wasActive=true truncates later floors', async () => {
        const chatRef = { value: [msg(0), msg(1), msg(0)] };
        const { store, eventSource, deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);

        await fs.update(() => ({ list: ['a'] }), { floor: 0 });
        await fs.update((s) => ({ list: [...s.list, 'b'] }), { floor: 1 });
        await fs.update((s) => ({ list: [...s.list, 'c'] }), { floor: 2 });

        // Delete active swipe 1 on non-tail floor 1 → floor 1 becomes swipe 0.
        chatRef.value[1] = msg(0);
        await eventSource.emit(event_types.MESSAGE_SWIPE_DELETED, {
            messageId: 1,
            swipeId: 1,
            newSwipeId: 0,
            wasActive: true,
        });
        await fs.ready();

        expect(store._raw.get('foo__floor_log').commits.map((c) => c.floor)).toEqual([0]);
        expect((await fs.get()).state).toEqual({ list: ['a'] });
        expect(store._raw.get('foo__orphans')).toBeUndefined();
    });

    test('MESSAGE_DELETED to length 0 leaves an empty log and null state', async () => {
        const chatRef = { value: [msg(0)] };
        const { store, eventSource, deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);

        await fs.patch([{ op: 'add', path: '/x', value: 1 }]);
        expect((await fs.get()).state).toEqual({ x: 1 });

        chatRef.value = [];
        await eventSource.emit(event_types.MESSAGE_DELETED, 0);
        await fs.ready();

        expect(store._raw.get('foo__floor_log').commits).toHaveLength(0);
        expect((await fs.get()).state).toBeNull();
    });

    test('MESSAGE_SWIPED replays log under the active swipe', async () => {
        // Floor 0 with swipe 0; record a commit on swipe 0.
        const chatRef = { value: [msg(0)] };
        const { eventSource, deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);

        await fs.patch([{ op: 'add', path: '/from0', value: true }]);

        // User swipes to swipe 1 and the AI generates new content there.
        chatRef.value[0].swipe_id = 1;
        await eventSource.emit(event_types.MESSAGE_SWIPED, 0);
        await fs.ready();

        // Swipe-1 has no commits yet; replay against swipe 1 produces an
        // empty target state (log has commits, but none survive the swipeMap).
        expect((await fs.get()).state).toEqual({});

        // Plugin writes a different commit on swipe 1.
        await fs.patch([{ op: 'add', path: '/from1', value: true }]);
        expect((await fs.get()).state).toEqual({ from1: true });

        // User swipes back to 0.
        chatRef.value[0].swipe_id = 0;
        await eventSource.emit(event_types.MESSAGE_SWIPED, 0);
        await fs.ready();
        expect((await fs.get()).state).toEqual({ from0: true });

        // And again to 1.
        chatRef.value[0].swipe_id = 1;
        await eventSource.emit(event_types.MESSAGE_SWIPED, 0);
        await fs.ready();
        expect((await fs.get()).state).toEqual({ from1: true });
    });

    test('MESSAGE_SWIPE_DELETED drops target swipe and shifts higher ones down', async () => {
        const chatRef = { value: [msg(0)] };
        const { store, eventSource, deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);

        // Write on swipe 0
        await fs.patch([{ op: 'add', path: '/s0', value: 0 }]);
        // Swipe to 1, write
        chatRef.value[0].swipe_id = 1;
        await eventSource.emit(event_types.MESSAGE_SWIPED, 0);
        await fs.ready();
        await fs.patch([{ op: 'add', path: '/s1', value: 1 }]);
        // Swipe to 2, write
        chatRef.value[0].swipe_id = 2;
        await eventSource.emit(event_types.MESSAGE_SWIPED, 0);
        await fs.ready();
        await fs.patch([{ op: 'add', path: '/s2', value: 2 }]);

        expect(store._raw.get('foo__floor_log').commits).toHaveLength(3);

        // Delete swipe 1; the active swipe becomes 1 (was 2 before the shift).
        chatRef.value[0].swipe_id = 1;
        await eventSource.emit(event_types.MESSAGE_SWIPE_DELETED, { messageId: 0, swipeId: 1 });
        await fs.ready();

        // Surviving commits: swipe 0 unchanged, the old swipe 2 commit is now swipe 1.
        const log = store._raw.get('foo__floor_log');
        expect(log.commits).toHaveLength(2);
        const swipeIds = log.commits.map((c) => c.swipeId).sort();
        expect(swipeIds).toEqual([0, 1]);

        // Active swipe is now 1 (formerly swipe 2's content).
        expect((await fs.get()).state).toEqual({ s2: 2 });
    });
});

describe('ready gate', () => {
    test('ready resolves immediately when nothing is in flight', async () => {
        const chatRef = { value: [] };
        const { deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        await expect(fs.ready()).resolves.toBeUndefined();
    });

    test('ready blocks while a structural settle is running, then resolves', async () => {
        const chatRef = { value: [msg(0)] };
        const baseDeps = makeDeps(chatRef);
        // Seed the log so handleMessageDeleted has something to truncate.
        baseDeps.store._raw.set('foo__floor_log', {
            version: 1,
            commits: [{ floor: 0, swipeId: 0, patches: [{ op: 'add', path: '/x', value: 1 }] }],
        });
        // Slow down updateChatState on log writes so we can observe pending.
        let resolveBlock;
        const blocker = new Promise((r) => { resolveBlock = r; });
        const slowUpdate = async (ns, updater, options) => {
            if (ns === 'foo__floor_log') await blocker;
            return baseDeps.deps.updateChatState(ns, updater, options);
        };
        const deps = { ...baseDeps.deps, updateChatState: slowUpdate };
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);

        // Truncate to 0 → handleMessageDeleted writes the log (blocked).
        chatRef.value = [];
        const emitPromise = baseDeps.eventSource.emit(event_types.MESSAGE_DELETED, 0);
        await flush();
        // Now the log-write is mid-flight. ready() should pend.
        let resolved = false;
        fs.ready().then(() => { resolved = true; });
        await flush();
        expect(resolved).toBe(false);

        resolveBlock();
        await emitPromise;
        await fs.ready();
        expect(resolved).toBe(true);
    });
});

describe('destroy', () => {
    test('destroy removes the instance from the registry-driven settle path', async () => {
        const chatRef = { value: [msg(0)] };
        const { store, eventSource, deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);

        await fs.patch([{ op: 'add', path: '/x', value: 1 }]);

        await fs.destroy();
        // After destroy, emitting events must not mutate the log.
        const beforeLog = store._raw.get('foo__floor_log');

        chatRef.value = [];
        await eventSource.emit(event_types.MESSAGE_DELETED, 0);
        await flush();

        // Log namespace unchanged.
        expect(store._raw.get('foo__floor_log')).toEqual(beforeLog);
    });

    test('patch / update become no-ops after destroy', async () => {
        const chatRef = { value: [msg(0)] };
        const { store, deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        fs.destroy();

        const patchRes = await fs.patch([{ op: 'add', path: '/x', value: 1 }]);
        expect(patchRes.ok).toBe(false);
        expect(patchRes.reason).toBe('INSTANCE_DESTROYED');
        const updateRes = await fs.update(() => ({ x: 1 }));
        expect(updateRes.ok).toBe(false);
        expect(updateRes.reason).toBe('INSTANCE_DESTROYED');
        const getRes = await fs.get();
        expect(getRes.ok).toBe(false);
        expect(getRes.state).toBeNull();
        expect(getRes.reason).toBe('INSTANCE_DESTROYED');
        expect(store._raw.size).toBe(0);
    });

    test('destroy({purge: true}) removes the log sidecar from disk', async () => {
        const chatRef = { value: [msg(0)] };
        const { store, deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);

        await fs.patch([{ op: 'add', path: '/x', value: 1 }]);
        expect(store._raw.has('foo__floor_log')).toBe(true);

        const result = await fs.destroy({ purge: true });
        expect(result.ok).toBe(true);
        expect(store._raw.has('foo__floor_log')).toBe(false);
    });

    test('destroy() without purge leaves the log sidecar intact', async () => {
        const chatRef = { value: [msg(0)] };
        const { store, deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);

        await fs.patch([{ op: 'add', path: '/x', value: 1 }]);
        await fs.destroy();
        expect(store._raw.has('foo__floor_log')).toBe(true);
    });
});

describe('reset (log replacement)', () => {
    test('reset() with non-empty commits replaces the log atomically', async () => {
        const chatRef = { value: [msg(0), msg(0), msg(0)] };
        const { store, deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);

        // Seed with some earlier history so we can verify it gets fully replaced.
        await fs.patch([{ op: 'add', path: '/x', value: 1 }]);
        expect(store._raw.get('foo__floor_log').commits).toHaveLength(1);

        const newCommits = [
            { floor: 0, swipeId: 0, patches: [{ op: 'add', path: '/y', value: 2 }] },
            { floor: 1, swipeId: 0, patches: [{ op: 'add', path: '/z', value: 3 }] },
        ];
        const result = await fs.reset(newCommits);
        expect(result.ok).toBe(true);

        const log = store._raw.get('foo__floor_log');
        expect(log.commits).toEqual(newCommits);
        // Cache was invalidated; next get() replays the new log.
        expect((await fs.get()).state).toEqual({ y: 2, z: 3 });
    });

    test('reset([]) clears the log to an empty replay', async () => {
        const chatRef = { value: [msg(0)] };
        const { store, deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);

        await fs.patch([{ op: 'add', path: '/x', value: 1 }]);
        expect((await fs.get()).state).toEqual({ x: 1 });

        const result = await fs.reset([]);
        expect(result.ok).toBe(true);
        expect(store._raw.get('foo__floor_log').commits).toEqual([]);
        expect((await fs.get()).state).toBeNull();
    });

    test('reset() rejects a batch with an out-of-range floor and leaves the log untouched', async () => {
        const chatRef = { value: [msg(0), msg(0)] }; // chat.length = 2
        const { store, deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);

        await fs.patch([{ op: 'add', path: '/x', value: 1 }]);
        const before = JSON.stringify(store._raw.get('foo__floor_log'));

        const result = await fs.reset([
            { floor: 0, swipeId: 0, patches: [{ op: 'add', path: '/a', value: 1 }] },
            { floor: 5, swipeId: 0, patches: [{ op: 'add', path: '/b', value: 2 }] }, // out of range
        ]);
        expect(result.ok).toBe(false);
        expect(result.reason).toBe('VALIDATION_COMMIT');
        expect(result.hint).toMatch(/out of range/);
        // Log unchanged.
        expect(JSON.stringify(store._raw.get('foo__floor_log'))).toBe(before);
    });

    test('reset() rejects malformed commits and leaves the log untouched', async () => {
        const chatRef = { value: [msg(0)] };
        const { store, deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);

        const r1 = await fs.reset([{ floor: -1, swipeId: 0, patches: [{ op: 'add', path: '/x', value: 1 }] }]);
        expect(r1.ok).toBe(false);
        expect(r1.reason).toBe('VALIDATION_COMMIT');
        const r2 = await fs.reset([{ floor: 0, swipeId: 0, patches: [] }]); // empty patches
        expect(r2.ok).toBe(false);
        expect(r2.reason).toBe('VALIDATION_COMMIT');
        const r3 = await fs.reset([{ floor: 0, swipeId: 0 }]); // missing patches
        expect(r3.ok).toBe(false);
        expect(r3.reason).toBe('VALIDATION_COMMIT');
        expect(store._raw.get('foo__floor_log')).toBeUndefined();
    });

    test('reset() rejects non-array input', async () => {
        const chatRef = { value: [msg(0)] };
        const { deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);

        const r1 = await fs.reset(null);
        expect(r1.ok).toBe(false);
        expect(r1.reason).toBe('VALIDATION_ARGS');
        const r2 = await fs.reset(undefined);
        expect(r2.ok).toBe(false);
        expect(r2.reason).toBe('VALIDATION_ARGS');
        const r3 = await fs.reset({ commits: [] });
        expect(r3.ok).toBe(false);
        expect(r3.reason).toBe('VALIDATION_ARGS');
    });

    test('reset() returns INSTANCE_DESTROYED after destroy', async () => {
        const chatRef = { value: [msg(0)] };
        const { deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        await fs.destroy();
        const result = await fs.reset([]);
        expect(result.ok).toBe(false);
        expect(result.reason).toBe('INSTANCE_DESTROYED');
    });

    test('patch after reset chains onto the new history', async () => {
        const chatRef = { value: [msg(0), msg(0)] };
        const { store, deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);

        await fs.reset([
            { floor: 0, swipeId: 0, patches: [{ op: 'add', path: '/y', value: 2 }] },
        ]);
        await fs.patch([{ op: 'add', path: '/z', value: 3 }]);

        const log = store._raw.get('foo__floor_log');
        expect(log.commits).toHaveLength(2);
        expect((await fs.get()).state).toEqual({ y: 2, z: 3 });
    });
});

describe('lazy log replay', () => {
    test('get() derives state from existing log on first call', async () => {
        // Pre-seed the log as if from a prior session; data namespace empty.
        // First fs.get() must replay the log lazily.
        const chatRef = { value: [msg(0), msg(0)] };
        const { store, deps } = makeDeps(chatRef);
        store._raw.set('foo__floor_log', {
            version: 1,
            commits: [
                { floor: 0, swipeId: 0, patches: [{ op: 'add', path: '/a', value: 1 }] },
                { floor: 1, swipeId: 0, patches: [{ op: 'add', path: '/b', value: 2 }] },
            ],
        });

        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        await fs.ready();

        expect((await fs.get()).state).toEqual({ a: 1, b: 2 });
    });

    test('respects current swipe map when replaying on first get()', async () => {
        // Log has commits across two swipes of floor 0; only the active swipe
        // should appear after replay.
        const chatRef = { value: [{ swipe_id: 1, mes: 'x' }] };
        const { store, deps } = makeDeps(chatRef);
        store._raw.set('foo__floor_log', {
            version: 1,
            commits: [
                { floor: 0, swipeId: 0, patches: [{ op: 'add', path: '/from0', value: true }] },
                { floor: 0, swipeId: 1, patches: [{ op: 'add', path: '/from1', value: true }] },
            ],
        });

        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        await fs.ready();

        expect((await fs.get()).state).toEqual({ from1: true });
    });

    test('get() returns null when log namespace is absent', async () => {
        const chatRef = { value: [msg(0)] };
        const { store, deps } = makeDeps(chatRef);

        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        await fs.ready();

        expect((await fs.get()).state).toBeNull();
        // No writes were performed by construction.
        expect(store._raw.get('foo')).toBeUndefined();
        expect(store._raw.get('foo__floor_log')).toBeUndefined();
    });

    test('get() returns null when log exists but has no commits', async () => {
        const chatRef = { value: [msg(0)] };
        const { store, deps } = makeDeps(chatRef);
        store._raw.set('foo__floor_log', { version: 1, commits: [] });

        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        await fs.ready();

        expect((await fs.get()).state).toBeNull();
        expect(store._raw.get('foo')).toBeUndefined();
    });
});

describe('broken-log recovery via floor truncate', () => {
    test('get() truncates commits at the broken floor, backs up to __orphans, and returns the recovered state', async () => {
        // Two healthy commits on floor 0 + a stale-prev-base commit on floor 1
        // that fails RFC 6902 `test`. fs.get() must back the full log up to
        // foo__orphans (with brokenCommitIndex / brokenFloor / brokenLog),
        // rewrite the log keeping only commits whose floor < 1, and return
        // the replay of the survivors.
        const chatRef = { value: [msg(0), msg(0)] };
        const { store, deps } = makeDeps(chatRef);
        store._raw.set('foo__floor_log', {
            version: 1,
            commits: [
                { floor: 0, swipeId: 0, patches: [{ op: 'add', path: '/x', value: 1 }] },
                { floor: 0, swipeId: 0, patches: [{ op: 'replace', path: '/x', value: 2 }] },
                {
                    floor: 1, swipeId: 0, patches: [
                        // Stale prev base: asserts /x === 1 but state has /x === 2 by now.
                        { op: 'test', path: '/x', value: 1 },
                        { op: 'replace', path: '/x', value: 99 },
                    ],
                },
            ],
        });

        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        await fs.ready();

        expect((await fs.get()).state).toEqual({ x: 2 });

        const orphans = store._raw.get('foo__orphans');
        expect(orphans).toBeTruthy();
        expect(orphans.recoveredFromBrokenLog).toBe(true);
        expect(orphans.brokenCommitIndex).toBe(2);
        expect(orphans.brokenFloor).toBe(1);
        expect(typeof orphans.replayError).toBe('string');
        expect(orphans.brokenLog.commits).toHaveLength(3);

        // Log on disk now holds only the surviving commits (both on floor 0).
        const rewritten = store._raw.get('foo__floor_log');
        expect(rewritten.commits).toHaveLength(2);
        rewritten.commits.forEach((c) => expect(c.floor).toBe(0));
    });

    test('truncate by floor also drops siblings of the broken commit on the same floor', async () => {
        // Two writes targeting floor 2 (a race scenario). The first is the
        // racing-early sibling (its patches happen to compose with the prior
        // log), the second breaks on a stale `test`. Both should be discarded
        // — preserving the "early" sibling would leave half-applied garbage
        // attached to the in-flight floor.
        const chatRef = { value: [msg(0), msg(0), msg(0)] };
        const { store, deps } = makeDeps(chatRef);
        store._raw.set('foo__floor_log', {
            version: 1,
            commits: [
                { floor: 1, swipeId: 0, patches: [{ op: 'add', path: '/x', value: 1 }] },
                // Sibling that happens to compose (race winner that wrote n_259).
                { floor: 2, swipeId: 0, patches: [{ op: 'add', path: '/y', value: 'sibling' }] },
                // Race loser: bases on /x === 0 but x is already 1.
                {
                    floor: 2, swipeId: 0, patches: [
                        { op: 'test', path: '/x', value: 0 },
                        { op: 'replace', path: '/x', value: 2 },
                    ],
                },
            ],
        });

        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        await fs.ready();

        // Only the floor-1 commit survives: the sibling on floor 2 goes too.
        expect((await fs.get()).state).toEqual({ x: 1 });

        const rewritten = store._raw.get('foo__floor_log');
        expect(rewritten.commits).toHaveLength(1);
        expect(rewritten.commits[0].floor).toBe(1);
    });

    test('returns null when the broken floor is 0 and nothing else survives', async () => {
        const chatRef = { value: [msg(0)] };
        const { store, deps } = makeDeps(chatRef);
        store._raw.set('foo__floor_log', {
            version: 1,
            commits: [
                { floor: 0, swipeId: 0, patches: [{ op: 'add', path: '/x', value: 1 }] },
                {
                    floor: 0, swipeId: 0, patches: [
                        { op: 'test', path: '/x', value: 999 },
                        { op: 'replace', path: '/x', value: 2 },
                    ],
                },
            ],
        });

        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        await fs.ready();

        expect((await fs.get()).state).toBeNull();

        const rewritten = store._raw.get('foo__floor_log');
        expect(rewritten.commits).toHaveLength(0);
    });

    test('subsequent get() calls hit the rewritten log without re-recovering', async () => {
        const chatRef = { value: [msg(0), msg(0)] };
        const { store, deps } = makeDeps(chatRef);
        store._raw.set('foo__floor_log', {
            version: 1,
            commits: [
                { floor: 0, swipeId: 0, patches: [{ op: 'add', path: '/x', value: 1 }] },
                {
                    floor: 1, swipeId: 0, patches: [
                        { op: 'test', path: '/x', value: 999 },
                        { op: 'replace', path: '/x', value: 2 },
                    ],
                },
            ],
        });

        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        await fs.ready();

        expect((await fs.get()).state).toEqual({ x: 1 });
        const firstOrphan = store._raw.get('foo__orphans');
        expect(firstOrphan).toBeTruthy();

        // Mutate the orphans entry; if a second get() re-ran recovery it
        // would overwrite this back to the original shape.
        store._raw.set('foo__orphans', { ...firstOrphan, tampered: true });
        expect((await fs.get()).state).toEqual({ x: 1 });
        expect(store._raw.get('foo__orphans').tampered).toBe(true);
    });

    test('recovery tracks root-level replace commits when locating brokenFloor', async () => {
        // Commit #0 uses a root-level replace (path: ''), which returns a new
        // document instead of mutating probe in place. Commit #1 cleanly builds
        // on it, and only commit #2 is broken. Recovery must truncate at floor 2
        // and preserve floors 0 and 1 (not falsely blame floor 1).
        const chatRef = { value: [msg(0), msg(0), msg(0)] };
        const { store, deps } = makeDeps(chatRef);
        store._raw.set('foo__floor_log', {
            version: 1,
            commits: [
                { floor: 0, swipeId: 0, patches: [{ op: 'replace', path: '', value: { x: 1 } }] },
                { floor: 1, swipeId: 0, patches: [{ op: 'replace', path: '/x', value: 2 }] },
                {
                    floor: 2, swipeId: 0, patches: [
                        { op: 'test', path: '/x', value: 999 },
                        { op: 'replace', path: '/x', value: 3 },
                    ],
                },
            ],
        });

        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        await fs.ready();

        const result = await fs.get();
        expect(result.ok).toBe(true);
        expect(result.recovered).toBe(true);
        expect(result.state).toEqual({ x: 2 });
        expect(store._raw.get('foo__orphans').brokenFloor).toBe(2);
        expect(store._raw.get('foo__floor_log').commits.map((c) => c.floor)).toEqual([0, 1]);
    });
});

describe('concurrency: patch vs structural event', () => {
    test('patch + concurrent CHAT_CHANGED leaves state derived from log', async () => {
        // Stall the appendCommit write so a concurrent CHAT_CHANGED races with
        // it. Whichever ordering wins, fs.get() must match computeTargetState
        // applied to the final log — i.e. the committed mutation must show up.
        const chatRef = { value: [msg(0)] };
        const base = makeDeps(chatRef);

        let releaseAppend;
        let appendIntercepted = false;
        const block = new Promise((r) => { releaseAppend = r; });
        const slowUpdate = async (ns, updater, options) => {
            if (ns === 'foo__floor_log' && !appendIntercepted) {
                appendIntercepted = true;
                await block;
            }
            return base.deps.updateChatState(ns, updater, options);
        };
        const deps = { ...base.deps, updateChatState: slowUpdate };
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        await fs.ready();

        const patchPromise = fs.patch([{ op: 'add', path: '/x', value: 1 }]);
        await flush();
        const emitPromise = base.eventSource.emit(event_types.CHAT_CHANGED);
        await flush();

        releaseAppend();
        await Promise.all([patchPromise, emitPromise]);
        await fs.ready();

        const log = base.store._raw.get('foo__floor_log');
        expect(log.commits).toHaveLength(1);
        expect((await fs.get()).state).toEqual({ x: 1 });
    });

    test('ready() waits for both an in-flight patch and a concurrent event', async () => {
        const chatRef = { value: [msg(0)] };
        const base = makeDeps(chatRef);

        let releaseAppend;
        let appendIntercepted = false;
        const block = new Promise((r) => { releaseAppend = r; });
        const slowUpdate = async (ns, updater, options) => {
            if (ns === 'foo__floor_log' && !appendIntercepted) {
                appendIntercepted = true;
                await block;
            }
            return base.deps.updateChatState(ns, updater, options);
        };
        const deps = { ...base.deps, updateChatState: slowUpdate };
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        await fs.ready();

        const patchPromise = fs.patch([{ op: 'add', path: '/x', value: 1 }]);
        await flush();
        const emitPromise = base.eventSource.emit(event_types.CHAT_CHANGED);
        await flush();

        let readyResolved = false;
        const readyPromise = fs.ready().then(() => { readyResolved = true; });
        await flush();
        expect(readyResolved).toBe(false);

        releaseAppend();
        await Promise.all([patchPromise, emitPromise, readyPromise]);
        expect(readyResolved).toBe(true);
    });

    test('patch returns error envelope when appendCommit fails; state stays at pre-patch', async () => {
        // Single-write semantics: if the only write (log append) fails, there
        // is no half-state to recover from. fs.get() must still return the
        // pre-patch value derived from the unchanged log.
        const chatRef = { value: [msg(0)] };
        const base = makeDeps(chatRef);
        // Seed with a known committed state.
        await (async () => {
            const fs = createFloorStateWithDeps({ namespace: 'foo' }, base.deps);
            await fs.patch([{ op: 'add', path: '/x', value: 1 }]);
            expect((await fs.get()).state).toEqual({ x: 1 });
        })();

        const failingUpdate = async (ns, updater, options) => {
            if (ns === 'foo__floor_log') {
                return { ok: false, state: null, updated: false };
            }
            return base.deps.updateChatState(ns, updater, options);
        };
        const deps = { ...base.deps, updateChatState: failingUpdate };
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);

        const result = await fs.patch([{ op: 'add', path: '/y', value: 2 }]);
        expect(result.ok).toBe(false);
        expect(result.reason).toBe('LOG_WRITE_FAILED');
        expect((await fs.get()).state).toEqual({ x: 1 });
    });
});

describe('branch inheritance via CHAT_BRANCH_CREATED', () => {
    const SOURCE = { is_group: false, avatar_url: 'char.png', file_name: 'chat-A' };
    const TARGET = { is_group: false, avatar_url: 'char.png', file_name: 'chat-A - Branch #1' };

    function seedSourceLog(store, commits) {
        store._rawFor(SOURCE).set('foo__floor_log', { version: 1, commits });
    }

    test('truncates source commits at the branch point and writes to target sidecar', async () => {
        const chatRef = { value: [msg(0), msg(0), msg(0), msg(0), msg(0)] };
        const { store, eventSource, deps } = makeDeps(chatRef);
        seedSourceLog(store, [
            { floor: 0, swipeId: 0, patches: [{ op: 'add', path: '/a', value: 1 }] },
            { floor: 1, swipeId: 0, patches: [{ op: 'add', path: '/b', value: 2 }] },
            { floor: 3, swipeId: 0, patches: [{ op: 'add', path: '/c', value: 3 }] },
            { floor: 4, swipeId: 0, patches: [{ op: 'add', path: '/d', value: 4 }] },
        ]);

        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        await fs.ready();

        // Branch from floor 2 → new chat length = 3, surviving commits floors 0..2.
        await eventSource.emit(event_types.CHAT_BRANCH_CREATED, {
            mesId: 2,
            branchName: 'chat-A - Branch #1',
            assistantMessageCount: 1,
            sourceTarget: SOURCE,
            targetTarget: TARGET,
        });

        const branchLog = store._rawFor(TARGET).get('foo__floor_log');
        expect(branchLog.commits).toHaveLength(2);
        expect(branchLog.commits.map((c) => c.floor)).toEqual([0, 1]);
        // Source log untouched.
        expect(store._rawFor(SOURCE).get('foo__floor_log').commits).toHaveLength(4);
    });

    test('branch inheritance + opening the branch produces correct replay state', async () => {
        // Full end-to-end: seed source, branch, "open" the new chat (swap chatRef
        // to the truncated content + spawn a target-scoped instance), and assert
        // fs.get() on the target reflects only the surviving commits.
        const chatRef = { value: [msg(0), msg(0), msg(0), msg(0)] };
        const { store, eventSource, deps } = makeDeps(chatRef);
        seedSourceLog(store, [
            { floor: 0, swipeId: 0, patches: [{ op: 'add', path: '/a', value: 1 }] },
            { floor: 2, swipeId: 0, patches: [{ op: 'add', path: '/b', value: 2 }] },
            { floor: 3, swipeId: 0, patches: [{ op: 'add', path: '/c', value: 3 }] },
        ]);

        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        await fs.ready();

        await eventSource.emit(event_types.CHAT_BRANCH_CREATED, {
            mesId: 2,
            sourceTarget: SOURCE,
            targetTarget: TARGET,
        });

        // Caller flow: openChat(branch) swaps chat to the truncated content.
        chatRef.value = [msg(0), msg(0), msg(0)];
        const branchFs = createFloorStateWithDeps({ namespace: 'foo' }, { ...deps, getTarget: () => TARGET });
        await branchFs.ready();

        expect((await branchFs.get()).state).toEqual({ a: 1, b: 2 });
    });

    test('does nothing when source log is empty / absent', async () => {
        const chatRef = { value: [msg(0), msg(0)] };
        const { store, eventSource, deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        await fs.ready();

        await eventSource.emit(event_types.CHAT_BRANCH_CREATED, {
            mesId: 1,
            sourceTarget: SOURCE,
            targetTarget: TARGET,
        });

        // No log was created on the target — nothing to inherit means we
        // don't write an empty stub either.
        expect(store._rawFor(TARGET).get('foo__floor_log')).toBeUndefined();
    });

    test('drops everything when branching at floor before any commit', async () => {
        const chatRef = { value: [msg(0), msg(0), msg(0)] };
        const { store, eventSource, deps } = makeDeps(chatRef);
        seedSourceLog(store, [
            { floor: 1, swipeId: 0, patches: [{ op: 'add', path: '/a', value: 1 }] },
            { floor: 2, swipeId: 0, patches: [{ op: 'add', path: '/b', value: 2 }] },
        ]);

        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        await fs.ready();

        // Branch at floor 0 — new chat has only floor 0, all commits at floor>=1 die.
        await eventSource.emit(event_types.CHAT_BRANCH_CREATED, {
            mesId: 0,
            sourceTarget: SOURCE,
            targetTarget: TARGET,
        });

        // No survivors → no log written to target (avoid storing an empty stub).
        expect(store._rawFor(TARGET).get('foo__floor_log')).toBeUndefined();
    });

    test('ignores malformed payloads', async () => {
        const chatRef = { value: [msg(0)] };
        const { store, eventSource, deps } = makeDeps(chatRef);
        seedSourceLog(store, [
            { floor: 0, swipeId: 0, patches: [{ op: 'add', path: '/a', value: 1 }] },
        ]);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        await fs.ready();

        // Missing fields — handler must bail without touching the target sidecar.
        await eventSource.emit(event_types.CHAT_BRANCH_CREATED, undefined);
        await eventSource.emit(event_types.CHAT_BRANCH_CREATED, { mesId: 0 });
        await eventSource.emit(event_types.CHAT_BRANCH_CREATED, { sourceTarget: SOURCE, targetTarget: TARGET });
        await eventSource.emit(event_types.CHAT_BRANCH_CREATED, {
            mesId: -1, sourceTarget: SOURCE, targetTarget: TARGET,
        });
        await eventSource.emit(event_types.CHAT_BRANCH_CREATED, {
            mesId: 1.5, sourceTarget: SOURCE, targetTarget: TARGET,
        });
        await eventSource.emit(event_types.CHAT_BRANCH_CREATED, {
            mesId: 0, sourceTarget: 'oops', targetTarget: TARGET,
        });

        expect(store._rawFor(TARGET).get('foo__floor_log')).toBeUndefined();
    });

    test('does not affect current-chat state during branching', async () => {
        // Sanity: emitting CHAT_BRANCH_CREATED must not touch the default-target
        // partition (i.e. the chat the user is currently on).
        const chatRef = { value: [msg(0), msg(0), msg(0)] };
        const { store, eventSource, deps } = makeDeps(chatRef);
        seedSourceLog(store, [
            { floor: 0, swipeId: 0, patches: [{ op: 'add', path: '/x', value: 1 }] },
        ]);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        await fs.ready();
        const beforeDefault = JSON.stringify([...store._raw.entries()]);

        await eventSource.emit(event_types.CHAT_BRANCH_CREATED, {
            mesId: 1,
            sourceTarget: SOURCE,
            targetTarget: TARGET,
        });

        // Default partition unchanged.
        expect(JSON.stringify([...store._raw.entries()])).toBe(beforeDefault);
        // Target partition has the inherited log.
        expect(store._rawFor(TARGET).get('foo__floor_log').commits).toHaveLength(1);
    });

    test('destroy detaches the CHAT_BRANCH_CREATED listener', async () => {
        const chatRef = { value: [msg(0)] };
        const { store, eventSource, deps } = makeDeps(chatRef);
        seedSourceLog(store, [
            { floor: 0, swipeId: 0, patches: [{ op: 'add', path: '/x', value: 1 }] },
        ]);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        await fs.ready();

        fs.destroy();
        await eventSource.emit(event_types.CHAT_BRANCH_CREATED, {
            mesId: 0,
            sourceTarget: SOURCE,
            targetTarget: TARGET,
        });

        expect(store._rawFor(TARGET).get('foo__floor_log')).toBeUndefined();
    });
});

describe('explicit floor tagging', () => {
    test('patch with { floor } pins the commit to a non-tail floor', async () => {
        // Three messages; tail is floor 2 with swipe 0. Plugin attaches
        // state to floor 1 (e.g. memory extension's lag pattern).
        const chatRef = { value: [msg(0), msg(2), msg(0)] };
        const { store, deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        await fs.ready();

        const result = await fs.patch(
            [{ op: 'add', path: '/x', value: 1 }],
            { floor: 1 },
        );
        expect(result.ok).toBe(true);

        const log = store._raw.get('foo__floor_log');
        expect(log.commits).toHaveLength(1);
        // swipeId picked up from chat[1].swipe_id (= 2), not the tail's swipe.
        expect(log.commits[0]).toMatchObject({ floor: 1, swipeId: 2 });
        expect((await fs.get()).state).toEqual({ x: 1 });
    });

    test('patch with { floor, swipeId } honors both', async () => {
        const chatRef = { value: [msg(0), msg(0), msg(0)] };
        const { store, deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        await fs.ready();

        await fs.patch(
            [{ op: 'add', path: '/x', value: 1 }],
            { floor: 0, swipeId: 5 },
        );

        const log = store._raw.get('foo__floor_log');
        expect(log.commits[0]).toMatchObject({ floor: 0, swipeId: 5 });
    });

    test('patch with no options keeps inferring from chat tail', async () => {
        const chatRef = { value: [msg(0), msg(2)] };
        const { store, deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        await fs.ready();

        await fs.patch([{ op: 'add', path: '/x', value: 1 }]);

        const log = store._raw.get('foo__floor_log');
        // Tail = floor 1, swipe 2.
        expect(log.commits[0]).toMatchObject({ floor: 1, swipeId: 2 });
    });

    test('patch rejects out-of-range floor and writes nothing', async () => {
        const chatRef = { value: [msg(0)] };
        const { store, deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        await fs.ready();

        const result = await fs.patch(
            [{ op: 'add', path: '/x', value: 1 }],
            { floor: 5 },
        );
        expect(result.ok).toBe(false);
        expect(result.reason).toBe('VALIDATION_COMMIT');
        expect(result.hint).toMatch(/out of range/);
        expect((await fs.get()).state).toBeNull();
        expect(store._raw.get('foo__floor_log')).toBeUndefined();
    });

    test('patch rejects negative floor', async () => {
        const chatRef = { value: [msg(0)] };
        const { store, deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        await fs.ready();
        const result = await fs.patch([{ op: 'add', path: '/x', value: 1 }], { floor: -1 });
        expect(result.ok).toBe(false);
        expect(result.reason).toBe('VALIDATION_COMMIT');
        expect(store._raw.get('foo__floor_log')).toBeUndefined();
    });

    test('patch rejects negative swipeId on a valid floor', async () => {
        const chatRef = { value: [msg(0)] };
        const { store, deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        await fs.ready();
        const result = await fs.patch(
            [{ op: 'add', path: '/x', value: 1 }],
            { floor: 0, swipeId: -1 },
        );
        expect(result.ok).toBe(false);
        expect(result.reason).toBe('VALIDATION_COMMIT');
        expect(store._raw.get('foo__floor_log')).toBeUndefined();
    });

    test('update forwards the override to the underlying patch', async () => {
        const chatRef = { value: [msg(0), msg(0), msg(0)] };
        const { store, deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        await fs.ready();

        await fs.update(
            (current) => ({ ...current, level: (current?.level ?? 0) + 1 }),
            { floor: 1 },
        );

        const log = store._raw.get('foo__floor_log');
        expect(log.commits).toHaveLength(1);
        expect(log.commits[0]).toMatchObject({ floor: 1, swipeId: 0 });
        expect((await fs.get()).state).toEqual({ level: 1 });
    });

    test('explicit floor commit survives MESSAGE_DELETED that spares it', async () => {
        // Tag a commit on floor 0 while there are 3 floors; deleting tail
        // (length=1) keeps floor 0 → commit stays.
        const chatRef = { value: [msg(0), msg(0), msg(0)] };
        const { store, eventSource, deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        await fs.ready();

        await fs.patch([{ op: 'add', path: '/x', value: 1 }], { floor: 0 });
        chatRef.value = chatRef.value.slice(0, 1);
        await eventSource.emit(event_types.MESSAGE_DELETED, 1);
        await fs.ready();

        expect(store._raw.get('foo__floor_log').commits).toHaveLength(1);
        expect((await fs.get()).state).toEqual({ x: 1 });
    });

    test('explicit floor commit dropped by MESSAGE_DELETED that removes its floor', async () => {
        const chatRef = { value: [msg(0), msg(0), msg(0)] };
        const { store, eventSource, deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        await fs.ready();

        await fs.patch([{ op: 'add', path: '/x', value: 1 }], { floor: 2 });
        chatRef.value = chatRef.value.slice(0, 2);
        await eventSource.emit(event_types.MESSAGE_DELETED, 2);
        await fs.ready();

        expect(store._raw.get('foo__floor_log').commits).toHaveLength(0);
        expect((await fs.get()).state).toBeNull();
    });
});

describe('multi-instance isolation', () => {
    test('two instances on different namespaces do not interfere', async () => {
        const chatRef = { value: [msg(0)] };
        const { store, eventSource, deps } = makeDeps(chatRef);

        const a = createFloorStateWithDeps({ namespace: 'plugin-a' }, deps);
        const b = createFloorStateWithDeps({ namespace: 'plugin-b' }, deps);

        await a.patch([{ op: 'add', path: '/foo', value: 'A' }]);
        await b.patch([{ op: 'add', path: '/foo', value: 'B' }]);

        expect((await a.get()).state).toEqual({ foo: 'A' });
        expect((await b.get()).state).toEqual({ foo: 'B' });
        expect(store._raw.get('plugin-a__floor_log').commits).toHaveLength(1);
        expect(store._raw.get('plugin-b__floor_log').commits).toHaveLength(1);

        // Swipe — both instances react independently.
        chatRef.value[0].swipe_id = 1;
        await eventSource.emit(event_types.MESSAGE_SWIPED, 0);
        await a.ready();
        await b.ready();

        expect((await a.get()).state).toEqual({});
        expect((await b.get()).state).toEqual({});
    });
});

describe('error tolerance', () => {
    test('patch returns error envelope when commit log append fails (no state change)', async () => {
        // Single-write semantics: a failed log append leaves the entire system
        // untouched. No half-state to recover from. get() reflects the
        // pre-patch log.
        const chatRef = { value: [msg(0)] };
        const base = makeDeps(chatRef);
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const deps = {
                ...base.deps,
                updateChatState: async (ns, updater, options) => {
                    if (ns === 'foo__floor_log') return { ok: false, state: null, updated: false };
                    return base.deps.updateChatState(ns, updater, options);
                },
            };
            const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);

            const result = await fs.patch([{ op: 'add', path: '/x', value: 1 }]);
            expect(result.ok).toBe(false);
            expect(result.reason).toBe('LOG_WRITE_FAILED');
            expect((await fs.get()).state).toBeNull();
            expect(warn).toHaveBeenCalledWith(
                expect.stringContaining('appendCommit failed'),
                expect.anything(),
            );
        } finally {
            warn.mockRestore();
        }
    });

    test('handleMessageDeleted catches errors from readLog and still releases ready gate', async () => {
        const chatRef = { value: [msg(0)] };
        const base = makeDeps(chatRef);
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            // Make the very first read fail; this short-circuits the handler.
            const deps = {
                ...base.deps,
                getChatState: async (ns) => {
                    if (ns === 'foo__floor_log') throw new Error('read boom');
                    return base.deps.getChatState(ns);
                },
            };
            const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);

            await base.eventSource.emit(event_types.MESSAGE_DELETED, 0);
            // ready() must resolve even after the error path.
            await fs.ready();

            expect(warn).toHaveBeenCalledWith(
                expect.stringContaining('truncate failed'),
                expect.anything(),
            );
        } finally {
            warn.mockRestore();
        }
    });

    test('handleSwipeDeleted ignores malformed payloads without entering the gate', async () => {
        const chatRef = { value: [msg(0)] };
        const base = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, base.deps);

        // ready stays resolved before and after — the early bail returns immediately.
        await fs.ready();
        await base.eventSource.emit(event_types.MESSAGE_SWIPE_DELETED, undefined);
        await base.eventSource.emit(event_types.MESSAGE_SWIPE_DELETED, { messageId: 'oops' });
        await base.eventSource.emit(event_types.MESSAGE_SWIPE_DELETED, { messageId: 0, swipeId: 'oops' });
        // No log entry was created.
        expect(base.store._raw.get('foo__floor_log')).toBeUndefined();
    });

    test('handleSwipeDeleted catches errors and releases ready gate', async () => {
        const chatRef = { value: [msg(0)] };
        const base = makeDeps(chatRef);
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const deps = {
                ...base.deps,
                getChatState: async (ns) => {
                    if (ns === 'foo__floor_log') throw new Error('read boom');
                    return base.deps.getChatState(ns);
                },
            };
            const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);

            await base.eventSource.emit(event_types.MESSAGE_SWIPE_DELETED, { messageId: 0, swipeId: 0 });
            await fs.ready();

            expect(warn).toHaveBeenCalledWith(
                expect.stringContaining('swipe-delete failed'),
                expect.anything(),
            );
        } finally {
            warn.mockRestore();
        }
    });

    test('writeLog returns false on store failure (covered indirectly via truncate)', async () => {
        const chatRef = { value: [msg(0), msg(0)] };
        const base = makeDeps(chatRef);
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const fs = createFloorStateWithDeps({ namespace: 'foo' }, base.deps);
            // Seed a commit so truncate has something to remove.
            await fs.patch([{ op: 'add', path: '/x', value: 1 }]);
            chatRef.value.push(msg(0));
            await fs.patch([{ op: 'add', path: '/y', value: 2 }]);

            // Replace updateChatState to fail when writing the log during truncate.
            base.deps.updateChatState = async (ns, updater) => {
                if (ns === 'foo__floor_log') return { ok: false, state: null, updated: false };
                // fall through with a fresh closure capturing the original store
                const k = ns.toLowerCase();
                const current = base.store._raw.get(k) ?? null;
                const next = await updater(current == null ? null : structuredClone(current));
                if (next === null || next === undefined) base.store._raw.delete(k);
                else base.store._raw.set(k, structuredClone(next));
                return { ok: true, state: base.store._raw.get(k) ?? null, updated: true };
            };

            chatRef.value = chatRef.value.slice(0, 1);
            await base.eventSource.emit(event_types.MESSAGE_DELETED, 1);
            await fs.ready();

            expect(warn).toHaveBeenCalledWith(
                expect.stringContaining('writeLog failed'),
                expect.anything(),
            );
        } finally {
            warn.mockRestore();
        }
    });

    test('update bails when reducer is not a function', async () => {
        const chatRef = { value: [msg(0)] };
        const { store, deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);

        const r1 = await fs.update(null);
        expect(r1.ok).toBe(false);
        expect(r1.reason).toBe('VALIDATION_ARGS');
        const r2 = await fs.update('not a function');
        expect(r2.ok).toBe(false);
        expect(r2.reason).toBe('VALIDATION_ARGS');
        const r3 = await fs.update(42);
        expect(r3.ok).toBe(false);
        expect(r3.reason).toBe('VALIDATION_ARGS');
        expect(store._raw.size).toBe(0);
    });

    test('update returns VALIDATION_ARGS envelope when reducer throws', async () => {
        const chatRef = { value: [msg(0)] };
        const { deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);

        const result = await fs.update(() => { throw new Error('reducer boom'); });
        expect(result.ok).toBe(false);
        expect(result.reason).toBe('VALIDATION_ARGS');
        expect(result.hint).toContain('reducer threw');
        expect(result.hint).toContain('reducer boom');
    });
});

describe('envelope shape', () => {
    test('fs.patch with no chat returns {ok:true, updated:false}', async () => {
        const chatRef = { value: [] };
        const { deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        const result = await fs.patch([{ op: 'add', path: '/x', value: 1 }]);
        expect(result).toEqual({ ok: true, updated: false });
    });

    test('fs.patch with override floor below log tail returns VALIDATION_COMMIT', async () => {
        const chatRef = { value: [msg(0), msg(0), msg(0)] };
        const { deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        // First commit at floor=2 (tail)
        const r1 = await fs.patch([{ op: 'add', path: '/a', value: 1 }]);
        expect(r1.ok).toBe(true);
        // Try to override with floor=0 — below tail
        const r2 = await fs.patch(
            [{ op: 'add', path: '/b', value: 2 }],
            { floor: 0 },
        );
        expect(r2.ok).toBe(false);
        expect(r2.reason).toBe('VALIDATION_COMMIT');
        expect(r2.hint).toMatch(/floor=0 below log tail/);
    });

    test('fs.update with throwing reducer returns VALIDATION_ARGS', async () => {
        const chatRef = { value: [msg(0)] };
        const { deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        const result = await fs.update(() => { throw new Error('boom'); });
        expect(result.ok).toBe(false);
        expect(result.reason).toBe('VALIDATION_ARGS');
        expect(result.hint).toContain('reducer threw');
        expect(result.hint).toContain('boom');
    });

    test('fs.destroy on already-destroyed returns {ok:true}', async () => {
        const chatRef = { value: [msg(0)] };
        const { deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        const r1 = await fs.destroy();
        const r2 = await fs.destroy();
        expect(r1).toEqual({ ok: true });
        expect(r2).toEqual({ ok: true });
    });

    test('fs.update after destroy returns INSTANCE_DESTROYED', async () => {
        const chatRef = { value: [msg(0)] };
        const { deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        await fs.destroy();
        const result = await fs.update(() => ({ x: 1 }));
        expect(result.ok).toBe(false);
        expect(result.reason).toBe('INSTANCE_DESTROYED');
    });

    test('fs.get on empty namespace returns {ok:true, state:null}', async () => {
        const chatRef = { value: [msg(0)] };
        const { deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        const result = await fs.get();
        expect(result).toEqual({ ok: true, state: null });
    });
});

describe('opening or reloading a chat while an operation is running', () => {
    const LOG = 'foo__floor_log';
    const OTHER_LOG = 'bar__floor_log';
    const ALICE = CURRENT_CHAT;
    const BOB = { avatar_url: 'bob.png', file_name: 'chat' };
    const MESSAGES = new Map([[ALICE, [msg(0), msg(0)]], [BOB, [msg(0), msg(1)]], [null, []]]);
    const commit = (floor, name, value) => ({ floor, swipeId: 0, patches: [{ op: 'add', path: `/${name}`, value }] });
    const states = {
        [ALICE.avatar_url]: { owner: 'alice', last: 'alice' },
        [BOB.avatar_url]: { owner: 'bob' }, // the last message shows another swipe
    };

    /** Two stored chats, Alice's open. The transition bookkeeping is the one the app uses. */
    function setup() {
        const chatRef = { value: [...MESSAGES.get(ALICE)] };
        const { deps, store } = makeDeps(chatRef);
        const transitions = createChatTransitionCoordinator({});
        let open = ALICE;
        let opens = 0;
        let held = null;
        for (const [target, owner] of [[ALICE, 'alice'], [BOB, 'bob']]) {
            for (const log of [LOG, OTHER_LOG]) {
                store._rawFor(target).set(log, { version: 1, commits: [commit(0, 'owner', owner), commit(1, 'last', owner)] });
            }
        }
        /** Delays the `method` requests for the log in Alice's chat until the returned function is called. */
        const hold = (method) => {
            let release;
            held = { method, wait: new Promise((resolve) => { release = resolve; }) };
            return release;
        };
        const request = method => jest.fn(async (namespace, ...args) => {
            const target = args.at(-1)?.target ?? open; // what the real client does without a target
            if (target === ALICE && namespace === LOG && held?.method === method) await held.wait;
            return deps[method](namespace, ...(method === 'updateChatState' ? [args[0]] : []), { target });
        });
        const requests = Object.fromEntries(['getChatState', 'updateChatState', 'deleteChatState'].map(method => [method, request(method)]));
        const chatDeps = {
            ...deps,
            ...requests,
            getTarget: () => open,
            getChatTransitionEpoch: transitions.getChatTransitionEpoch,
            isChatTransitionInProgress: transitions.isChatTransitionInProgress,
            watchChatOpens: () => (count => () => count !== opens)(opens),
        };
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, chatDeps);
        /** Empties chat[] like the app does; the returned function loads the messages of `target`. */
        const startOpening = (target) => {
            opens++;
            transitions.beginChatTransition();
            chatRef.value.length = 0;
            open = target;
            return async ({ settle = true } = {}) => {
                chatRef.value.push(...MESSAGES.get(target));
                transitions.endChatTransition();
                if (settle) await settleChatChanged();
            };
        };
        return {
            fs,
            chatDeps,
            hold,
            requests,
            chatRef,
            startOpening,
            requestOpening: () => { opens++; },
            openChat: target => startOpening(target)(),
            stateOf: target => store._rawFor(target),
            logOf: (target, log = LOG) => store._rawFor(target).get(log).commits,
        };
    }

    const startAll = fs => [
        fs.get(),
        fs.update(state => ({ ...state, note: 'for alice' }), { floor: 1 }),
        fs.patch([{ op: 'add', path: '/note', value: 'for alice' }]),
        fs.patch([{ op: 'add', path: '/note', value: 'for alice' }], { floor: 1 }),
        fs.reset([]),
    ];
    const expectStopped = async (pending) => {
        for (const result of await Promise.all(pending)) expect(result).toMatchObject({ ok: false, reason: 'VALIDATION_TARGET' });
    };

    test.each([
        ['another chat is opened', [BOB]],
        ['another chat and then this one again is opened', [BOB, ALICE]],
        ['the chat is reloaded', [ALICE]],
    ])('operations stop when %s', async (_name, targets) => {
        const { fs, hold, logOf, openChat, startOpening } = setup();
        const logs = structuredClone([logOf(ALICE), logOf(BOB)]);
        const release = hold('getChatState');
        const pending = startAll(fs);
        await flush();
        for (const target of targets.slice(0, -1)) await openChat(target);
        const load = startOpening(targets.at(-1));
        const whileLoading = startAll(fs);
        release();
        await expectStopped([...pending, ...whileLoading]); // the requests end while chat[] is still empty
        await load();
        expect([logOf(ALICE), logOf(BOB)]).toEqual(logs);
        expect(await fs.get()).toEqual({ ok: true, state: states[targets.at(-1).avatar_url] });
    });

    test('operations stop as soon as the opening of a chat is requested', async () => {
        const { fs, hold, logOf, requestOpening } = setup();
        const release = hold('getChatState');
        const pending = startAll(fs);
        await flush();
        requestOpening();
        release();
        await expectStopped(pending);
        expect(logOf(ALICE)).toHaveLength(2);
    });

    test('a loaded chat is read before its change has settled', async () => {
        const { fs, startOpening } = setup();
        expect(await fs.get()).toEqual({ ok: true, state: states[ALICE.avatar_url] });
        await startOpening(BOB)({ settle: false });
        expect(await fs.get()).toEqual({ ok: true, state: states[BOB.avatar_url] });
    });

    test('a write that was already sent completes in its own chat', async () => {
        const { fs, hold, logOf, openChat } = setup();
        const release = hold('updateChatState');
        const pending = fs.patch([{ op: 'add', path: '/note', value: 'for alice' }]);
        await flush();
        await openChat(BOB);
        release();
        expect(await pending).toMatchObject({ ok: true });
        expect(logOf(ALICE)[2]).toEqual(commit(1, 'note', 'for alice'));
        expect(await fs.get()).toEqual({ ok: true, state: states[BOB.avatar_url] });
    });

    test('nothing is requested without an active chat', async () => {
        const { fs, openChat, requests } = setup();
        await openChat(null);
        await expectStopped(startAll(fs));
        expect(await fs.getLogSize()).toBe(0);
        await settleMessageDeleted(0);
        await settleMessageSwipeDeleted({ messageId: 0, swipeId: 0 });
        await expectStopped([fs.destroy({ purge: true })]);
        for (const request of Object.values(requests)) expect(request).not.toHaveBeenCalled();
    });

    test.each([
        ['message', () => settleMessageDeleted(1)],
        ['swipe', () => settleMessageSwipeDeleted({ messageId: 1, swipeId: 0, wasActive: true })],
    ])('a deleted %s is still removed from every log of its own chat', async (_name, settle) => {
        const { chatDeps, hold, logOf, openChat } = setup();
        createFloorStateWithDeps({ namespace: 'bar' }, chatDeps);
        const release = hold('getChatState');
        const pending = settle();
        await flush();
        await openChat(BOB);
        release();
        await pending;
        for (const log of [LOG, OTHER_LOG]) {
            expect(logOf(ALICE, log)).toEqual([commit(0, 'owner', 'alice')]);
            expect(logOf(BOB, log)).toHaveLength(2);
        }
    });

    test('old data is moved within its own chat', async () => {
        const { fs, hold, stateOf, openChat } = setup();
        stateOf(ALICE).set('foo', { old: 'alice' });
        stateOf(BOB).set('foo', { old: 'bob' });
        const release = hold('getChatState');
        const pending = fs.get();
        await flush();
        await openChat(BOB);
        release();
        await expectStopped([pending]);
        expect(stateOf(ALICE).has('foo')).toBe(false);
        expect(stateOf(ALICE).get('foo__orphans')).toMatchObject({ dataPayload: { old: 'alice' }, replayPayload: states[ALICE.avatar_url] });
        expect(stateOf(BOB).get('foo')).toEqual({ old: 'bob' });
        expect(stateOf(BOB).has('foo__orphans')).toBe(false);
    });

    test('a broken log is repaired within its own chat', async () => {
        const { fs, hold, logOf, openChat } = setup();
        logOf(ALICE)[1].patches = [{ op: 'test', path: '/owner', value: 'nobody' }];
        const release = hold('updateChatState');
        const pending = fs.get();
        await flush();
        await openChat(BOB);
        release();
        await expectStopped([pending]);
        expect(logOf(ALICE)).toEqual([commit(0, 'owner', 'alice')]);
        expect(await fs.get()).toEqual({ ok: true, state: states[BOB.avatar_url] });
    });

    test('a swipe during a read is not hidden by the result of that read', async () => {
        const { fs, hold, chatRef } = setup();
        const release = hold('getChatState');
        const pending = fs.get();
        await flush();
        chatRef.value[1] = msg(1);
        await settleMessageSwiped();
        release();
        await pending;
        expect(await fs.get()).toEqual({ ok: true, state: { owner: 'alice' } });
    });

    test('an update that was waiting during a swipe still works on the swipe it was requested for', async () => {
        const { fs, logOf, chatRef } = setup();
        let release;
        const earlier = fs.update(() => new Promise((resolve) => { release = resolve; })); // changes nothing
        const reducer = jest.fn(state => ({ ...state, note: 'for alice' }));
        const pending = fs.update(reducer);
        await flush();
        chatRef.value[1] = msg(1);
        await settleMessageSwiped();
        const shown = await fs.get();
        release();
        await Promise.all([earlier, pending]);
        expect(reducer).toHaveBeenCalledWith(states[ALICE.avatar_url]);
        expect(logOf(ALICE)[2]).toEqual(commit(1, 'note', 'for alice'));
        expect(await fs.get()).toEqual(shown);
    });
});

describe('concurrency: all write ops must serialize', () => {
    // The `update()` internal `updateQueue` only serializes fellow `update()`
    // calls. Historically, `patch()`, `reset()`, `handleMessageDeleted`,
    // `handleSwipeDeleted`, `handleBranchCreated` all wrote the log without
    // going through that queue, so any concurrent `update()` in flight would
    // race with them — the update's `test` ops (built against a
    // pre-race base state) end up appended after the log was reshaped by
    // the racing write, and replay throws on the stale test. The recovery
    // path then truncates the whole broken floor to `__orphans`, wiping
    // real user data.
    //
    // Contract these tests enforce: any second write must observe the first
    // write's fully-persisted log, not a mid-write intermediate. Manifested
    // as: no `__orphans` sidecar (no recovery ever triggered) and the final
    // log's replay produces a coherent state.

    function stallFirstLogWrite(base) {
        let releaseAppend;
        let stallCount = 0;
        const block = new Promise((r) => { releaseAppend = r; });
        const stallingUpdate = async (ns, updater, options) => {
            if (ns === 'foo__floor_log' && stallCount === 0) {
                stallCount++;
                await block;
            }
            return base.deps.updateChatState(ns, updater, options);
        };
        return { stallingUpdate, releaseAppend: () => releaseAppend() };
    }

    test('fs.update × fs.reset — reset must wait for stalled update', async () => {
        const chatRef = { value: [msg(0), msg(0), msg(0)] };
        const base = makeDeps(chatRef);
        // Seed one commit so fs.update generates test ops against known state.
        base.store._raw.set('foo__floor_log', {
            version: 1,
            commits: [{ floor: 0, swipeId: 0, patches: [{ op: 'add', path: '/counter', value: 5 }] }],
        });

        const { stallingUpdate, releaseAppend } = stallFirstLogWrite(base);
        const deps = { ...base.deps, updateChatState: stallingUpdate };
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        await fs.ready();

        const updatePromise = fs.update(
            (curr) => ({ ...curr, counter: (curr?.counter ?? 0) + 1 }),
            { floor: 2 },
        );
        await flush();
        const resetPromise = fs.reset([
            { floor: 2, swipeId: 0, patches: [{ op: 'add', path: '/reset_baseline', value: true }] },
        ]);
        await flush();

        releaseAppend();
        await Promise.all([updatePromise, resetPromise]);
        await fs.ready();

        // Trigger replay so any broken-commit would surface + write __orphans.
        const getResult = await fs.get();
        expect(getResult.ok).toBe(true);
        expect(base.store._raw.get('foo__orphans')).toBeUndefined();
    });

    test('fs.update × handleMessageDeleted — truncate must wait for stalled update', async () => {
        const chatRef = { value: [msg(0), msg(0), msg(0)] };
        const base = makeDeps(chatRef);
        base.store._raw.set('foo__floor_log', {
            version: 1,
            commits: [{ floor: 0, swipeId: 0, patches: [{ op: 'add', path: '/counter', value: 5 }] }],
        });

        const { stallingUpdate, releaseAppend } = stallFirstLogWrite(base);
        const deps = { ...base.deps, updateChatState: stallingUpdate };
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        await fs.ready();

        // Update targets floor 2 (test /counter === 5 → replace 6).
        const updatePromise = fs.update(
            (curr) => ({ ...curr, counter: (curr?.counter ?? 0) + 1 }),
            { floor: 2 },
        );
        await flush();

        // Simulate "all messages deleted" mid-flight. Keep chatRef.value at
        // length 3 so the update's { floor: 2 } stays in range; the event's
        // newChatLength=0 is what handleMessageDeleted uses for truncation.
        const deletePromise = base.eventSource.emit(event_types.MESSAGE_DELETED, 0);
        await flush();

        releaseAppend();
        await Promise.all([updatePromise, deletePromise]);
        await fs.ready();

        const getResult = await fs.get();
        expect(getResult.ok).toBe(true);
        expect(base.store._raw.get('foo__orphans')).toBeUndefined();
    });

    test('fs.update × fs.patch (direct) — patch must wait for stalled update', async () => {
        const chatRef = { value: [msg(0), msg(0), msg(0)] };
        const base = makeDeps(chatRef);
        base.store._raw.set('foo__floor_log', {
            version: 1,
            commits: [{ floor: 0, swipeId: 0, patches: [{ op: 'add', path: '/counter', value: 5 }] }],
        });

        const { stallingUpdate, releaseAppend } = stallFirstLogWrite(base);
        const deps = { ...base.deps, updateChatState: stallingUpdate };
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        await fs.ready();

        // Update: read {counter:5} → reducer {counter:6} → attach-tests wraps
        // to [test /counter 5, replace 6]
        const updatePromise = fs.update(
            (curr) => ({ ...curr, counter: (curr?.counter ?? 0) + 1 }),
            { floor: 2 },
        );
        await flush();

        // Concurrent direct patch. Uses a bare `add` (no test) so the caller
        // isn't asserting a stale prev value — the point of this test is that
        // the patch must observe the update's committed state, not race with
        // its in-flight write.
        const patchPromise = fs.patch(
            [{ op: 'add', path: '/other', value: 'from_patch' }],
            { floor: 2 },
        );
        await flush();

        releaseAppend();
        await Promise.all([updatePromise, patchPromise]);
        await fs.ready();

        const getResult = await fs.get();
        expect(getResult.ok).toBe(true);
        expect(base.store._raw.get('foo__orphans')).toBeUndefined();
        // Both writes must have landed cleanly.
        expect(getResult.state).toEqual({ counter: 6, other: 'from_patch' });
    });

    test('fs.reset × handleSwipeDeleted — swipe cleanup must wait for stalled reset', async () => {
        const chatRef = { value: [msg(0), msg(0), msg(0)] };
        const base = makeDeps(chatRef);
        base.store._raw.set('foo__floor_log', {
            version: 1,
            commits: [
                { floor: 1, swipeId: 0, patches: [{ op: 'add', path: '/a', value: 1 }] },
                { floor: 2, swipeId: 1, patches: [{ op: 'add', path: '/b', value: 2 }] },
            ],
        });

        const { stallingUpdate, releaseAppend } = stallFirstLogWrite(base);
        const deps = { ...base.deps, updateChatState: stallingUpdate };
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
        await fs.ready();

        // Reset: overwrite log with a fresh baseline — will stall.
        const resetPromise = fs.reset([
            { floor: 2, swipeId: 0, patches: [{ op: 'add', path: '/baseline', value: 'reset' }] },
        ]);
        await flush();

        // Concurrent swipe delete for the pre-reset log's floor-2 swipe-1 commit.
        const swipePromise = base.eventSource.emit(event_types.MESSAGE_SWIPE_DELETED, { messageId: 2, swipeId: 1 });
        await flush();

        releaseAppend();
        await Promise.all([resetPromise, swipePromise]);
        await fs.ready();

        // Serialization contract: after both writes complete, the log must
        // contain exactly the reset baseline. If they raced, the swipe cleanup
        // would have read the pre-reset log, filtered out the floor-2 swipe-1
        // commit, and written a filtered-but-stale log which either clobbers
        // or is clobbered by the reset — either way the final log won't be
        // just the reset baseline.
        const finalLog = base.store._raw.get('foo__floor_log');
        expect(finalLog.commits).toHaveLength(1);
        expect(finalLog.commits[0].patches[0].path).toBe('/baseline');
    });
});

describe('inactive tail pruning and active-timeline monotonicity', () => {
    test('allows lower-floor commit when higher-floor tail belongs to an inactive swipe and prunes the unreachable tail', async () => {
        // Reproduces the production deadlock: log has commits at floors 0, 2, 4 (swipe 0),
        // user swipes floor 4 to swipe 1 so replay rolls back to floor 2, then a new batch
        // commits at floor 3 (between active tail 2 and inactive tail 4).
        const chatRef = { value: [msg(0), msg(0), msg(0), msg(0), msg(0)] };
        const { store, eventSource, deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);

        await fs.update(() => ({ seq: 1, items: ['f0'] }), { floor: 0 });
        await fs.update((s) => ({ seq: 2, items: [...s.items, 'f2'] }), { floor: 2 });
        await fs.update((s) => ({ seq: 3, items: [...s.items, 'f4-s0'] }), { floor: 4 });

        // Swipe floor 4 to swipe 1: replay rolls back to floor 2 while floor 4 (s0) stays on disk.
        chatRef.value[4] = msg(1);
        await eventSource.emit(event_types.MESSAGE_SWIPED, 4);
        await fs.ready();
        expect((await fs.get()).state).toEqual({ seq: 2, items: ['f0', 'f2'] });

        // New write lands at floor 3 (>= active tail 2, < inactive tail 4).
        const write = await fs.update(
            (s) => ({ seq: 3, items: [...s.items, 'f3-new'] }),
            { floor: 3 },
        );
        expect(write.ok).toBe(true);
        expect((await fs.get()).state).toEqual({ seq: 3, items: ['f0', 'f2', 'f3-new'] });

        // The inactive floor-4 commit must have been pruned so log floors stay monotonic.
        const log = store._raw.get('foo__floor_log');
        expect(log.commits.map((c) => ({ floor: c.floor, swipeId: c.swipeId }))).toEqual([
            { floor: 0, swipeId: 0 },
            { floor: 2, swipeId: 0 },
            { floor: 3, swipeId: 0 },
        ]);

        // Swiping floor 4 back to swipe 0 later must NOT resurrect the stale floor-4 commit or crash replay.
        chatRef.value[4] = msg(0);
        await eventSource.emit(event_types.MESSAGE_SWIPED, 4);
        await fs.ready();
        expect((await fs.get()).state).toEqual({ seq: 3, items: ['f0', 'f2', 'f3-new'] });
        expect(store._raw.get('foo__orphans')).toBeUndefined();
    });

    test('preserves sibling swipes on the same floor when committing on a swiped tail floor', async () => {
        const chatRef = { value: [msg(0), msg(0), msg(0)] };
        const { store, eventSource, deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);

        await fs.update(() => ({ v: 'f0' }), { floor: 0 });
        await fs.update(() => ({ v: 'f2-s0' }), { floor: 2 });

        chatRef.value[2] = msg(1);
        await eventSource.emit(event_types.MESSAGE_SWIPED, 2);
        await fs.ready();

        const write = await fs.update(() => ({ v: 'f2-s1' }), { floor: 2 });
        expect(write.ok).toBe(true);
        expect((await fs.get()).state).toEqual({ v: 'f2-s1' });
        expect(store._raw.get('foo__floor_log').commits.map((c) => ({ floor: c.floor, swipeId: c.swipeId }))).toEqual([
            { floor: 0, swipeId: 0 },
            { floor: 2, swipeId: 0 },
            { floor: 2, swipeId: 1 },
        ]);

        // Swiping back to swipe 0 restores f2-s0.
        chatRef.value[2] = msg(0);
        await eventSource.emit(event_types.MESSAGE_SWIPED, 2);
        await fs.ready();
        expect((await fs.get()).state).toEqual({ v: 'f2-s0' });
    });

    test('prunes out-of-range tail commits on both explicit-floor and implicit-tail writes', async () => {
        // Explicit override when chat shrank without settleMessageDeleted.
        const chatRef = { value: [msg(0), msg(0), msg(0), msg(0), msg(0)] };
        const { store, deps } = makeDeps(chatRef);
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);

        await fs.update(() => ({ step: 1 }), { floor: 0 });
        await fs.update(() => ({ step: 2 }), { floor: 2 });
        await fs.update(() => ({ step: 3 }), { floor: 4 });

        // Shrink chat to length 3 without firing settleMessageDeleted.
        chatRef.value = chatRef.value.slice(0, 3);
        const r1 = await fs.update(() => ({ step: 20 }), { floor: 2 });
        expect(r1.ok).toBe(true);
        expect((await fs.get()).state).toEqual({ step: 20 });
        expect(store._raw.get('foo__floor_log').commits.map((c) => c.floor)).toEqual([0, 2, 2]);

        // Implicit tail write when chat shrank without settleMessageDeleted:
        // must prune dead floor-5 commit and land on floor 2 (not clamp to out-of-range floor 5).
        store._raw.set('foo__floor_log', {
            version: 1,
            commits: [
                { floor: 0, swipeId: 0, patches: [{ op: 'add', path: '/step', value: 1 }] },
                { floor: 5, swipeId: 0, patches: [{ op: 'replace', path: '/step', value: 99 }] },
            ],
        });
        await fs.__handleChatChanged();
        const r2 = await fs.update(() => ({ step: 30 }));
        expect(r2.ok).toBe(true);
        expect((await fs.get()).state).toEqual({ step: 30 });
        expect(store._raw.get('foo__floor_log').commits.map((c) => c.floor)).toEqual([0, 2]);
    });

    test('refuses commit when a concurrent active higher-floor commit lands before appendCommit writes', async () => {
        const chatRef = { value: [msg(0), msg(0), msg(0), msg(0), msg(0)] };
        const base = makeDeps(chatRef);
        let injected = false;
        const racingUpdate = async (ns, updater, options) => {
            if (!injected && ns === 'foo__floor_log') {
                injected = true;
                // Simulate another tab landing an active floor-4 commit between readLog and updateChatState.
                const cur = base.store._raw.get('foo__floor_log') || { version: 1, commits: [] };
                cur.commits.push({ floor: 4, swipeId: 0, patches: [{ op: 'add', path: '/remote', value: true }] });
                base.store._raw.set('foo__floor_log', cur);
            }
            return base.store.updateChatState(ns, updater, options);
        };
        const fs = createFloorStateWithDeps({ namespace: 'foo' }, { ...base.deps, updateChatState: racingUpdate });

        await base.store.updateChatState('foo__floor_log', () => ({
            version: 1,
            commits: [{ floor: 0, swipeId: 0, patches: [{ op: 'add', path: '/a', value: 1 }] }],
        }), { target: CURRENT_CHAT });

        const res = await fs.patch([{ op: 'add', path: '/b', value: 2 }], { floor: 2 });
        expect(res.ok).toBe(false);
        expect(res.reason).toBe('VALIDATION_COMMIT');
        expect(res.hint).toMatch(/below log tail=4/);
        // Remote active floor-4 commit stays intact and floor-2 commit did not land.
        expect(base.store._raw.get('foo__floor_log').commits.map((c) => c.floor)).toEqual([0, 4]);
    });

    test('surfaces getChatState error envelopes from get() and update() without poisoning cachedReplay or appending empty-base patches', async () => {
        const chatRef = { value: [msg(0), msg(0)] };
        const base = makeDeps(chatRef);
        await base.store.updateChatState('foo__floor_log', () => ({
            version: 1,
            commits: [{ floor: 0, swipeId: 0, patches: [{ op: 'add', path: '/hp', value: 100 }] }],
        }), { target: CURRENT_CHAT });

        let failLogReads = true;
        const longHint = 'HTTP 503 Service Unavailable: ' + 'upstream storage gateway temporarily unreachable '.repeat(4);
        const deps = {
            ...base.deps,
            getChatState: async (ns, opts) => {
                if (failLogReads && ns === 'foo__floor_log') {
                    return {
                        ok: false,
                        state: null,
                        reason: 'HTTP_ERROR',
                        hint: longHint,
                    };
                }
                return base.deps.getChatState(ns, opts);
            },
        };

        const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);

        const failedGet = await fs.get();
        expect(failedGet).toEqual({
            ok: false,
            state: null,
            reason: 'HTTP_ERROR',
            hint: longHint,
        });

        const failedUpdate = await fs.update((cur) => ({ ...cur, mp: 50 }));
        expect(failedUpdate.ok).toBe(false);
        expect(failedUpdate.reason).toBe('HTTP_ERROR');
        expect(base.store._raw.get('foo__floor_log').commits).toHaveLength(1);

        // Once storage recovers, get() must replay the intact persisted log instead of serving a poisoned null cache.
        failLogReads = false;
        const recoveredGet = await fs.get();
        expect(recoveredGet).toEqual({ ok: true, state: { hp: 100 } });
    });

    test('retries legacy migration after a transient orphans backup write failure instead of latching migrationDone', async () => {
        const chatRef = { value: [msg(0)] };
        const base = makeDeps(chatRef);
        base.store._raw.set('foo', { legacy: true, count: 7 });

        let failOrphansWrite = true;
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const deps = {
                ...base.deps,
                updateChatState: async (ns, fn, opts) => {
                    if (ns === 'foo__orphans' && failOrphansWrite) {
                        return { ok: false, reason: 'HTTP_ERROR', hint: 'temporary storage failure' };
                    }
                    return base.deps.updateChatState(ns, fn, opts);
                },
            };

            const fs = createFloorStateWithDeps({ namespace: 'foo' }, deps);
            await fs.get();

            // First attempt failed backing up orphans: legacy data must remain untouched and retryable.
            expect(base.store._raw.has('foo')).toBe(true);
            expect(base.store._raw.has('foo__orphans')).toBe(false);

            // Second attempt succeeds after storage recovers.
            failOrphansWrite = false;
            await fs.get();
            expect(base.store._raw.has('foo')).toBe(false);
            expect(base.store._raw.get('foo__orphans')?.dataPayload).toEqual({ legacy: true, count: 7 });
        } finally {
            warn.mockRestore();
        }
    });
});
