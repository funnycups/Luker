/**
 * Orchestrator ↔ FloorState binding tests.
 *
 * Mirrors the test layout of `tests/memory-graph/adapter.test.js`:
 * a hand-rolled chat-state store + event source that wires through
 * `createFloorStateWithDeps`, plus a `context` shim that the binding
 * uses to obtain the floor-state instance and read / delete legacy
 * sidecars.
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
import {
    commitAnchorSnapshot,
    constants as bindingConstants,
    loadAnchorMap,
    migrateLegacyAnchorsIfNeeded,
    pickLatestValidSnapshot,
} from '../../public/scripts/extensions/orchestrator/persistence.js';
import { attachNotesFloorState } from '../../public/scripts/extensions/orchestrator/loop-runtime.js';
import {
    clearCacheForChatChange,
    getActiveSnapshot,
    getLoadedAnchorMap,
    loadOrchestratorChatState,
    persistEditedSnapshotToFloorState,
    refreshOrchestratorStateAfterStructuralEvent,
    storeCompletedOrchestrationSnapshot,
} from '../../public/scripts/extensions/orchestrator/snapshot-cache.js';
import {
    buildLastUserAnchor,
    buildLastUserAnchorFromMessages,
    compactStageOutputs,
    normalizeNodeOutputForSnapshot,
} from '../../public/scripts/extensions/orchestrator/anchors.js';

const CURRENT_CHAT = { avatar_url: 'alice.png', file_name: 'chat' };
const OTHER_CHAT = { avatar_url: 'alice.png', file_name: 'other chat' };

// --- mocks (shape mirrors tests/memory-graph/adapter.test.js) ---

function makeStore() {
    const partitions = new Map();
    let openTarget = CURRENT_CHAT; // used by requests without a target, like in the real client
    function targetKey(target) {
        if (!target || typeof target !== 'object') return '';
        if (target.is_group) return `g:${String(target.id ?? '')}`;
        return `c:${String(target.avatar_url ?? '')}/${String(target.file_name ?? '')}`;
    }
    function partitionFor(target = openTarget) {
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
        get _raw() { return partitionFor(CURRENT_CHAT); },
        _rawFor(target) { return partitionFor(target); },
        _open(target) { openTarget = target; },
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
    const { compare } = await import('../../public/scripts/util/fast-json-patch.js');
    return compare(prev ?? {}, next ?? {});
}

function makeContext(chatRef) {
    const store = makeStore();
    const eventSource = makeEventSource();
    const fsDeps = {
        getChatState: store.getChatState.bind(store),
        patchChatState: store.patchChatState.bind(store),
        updateChatState: store.updateChatState.bind(store),
        buildObjectPatchOperationsAsync,
        eventSource,
        event_types,
        getChat: () => chatRef.value,
        getTarget: () => openTarget,
    };
    let createdInstance = null;
    let openTarget = CURRENT_CHAT;
    const context = {
        resolveChatStateTarget: () => openTarget,
        characterId: 0,
        characters: [{ avatar: CURRENT_CHAT.avatar_url }],
        chat: chatRef.value,
        // Context-level wrappers expose the state-API envelope shape
        // (`{ok, state, ...}` / `{ok, reason, hint}`). The dep-level
        // callbacks above (`fsDeps.*`) already return the same envelope
        // (floor-state.js reads `result?.ok`), so the context wrapper is
        // now a straight pass-through.
        getChatState: fsDeps.getChatState,
        patchChatState: fsDeps.patchChatState,
        updateChatState: fsDeps.updateChatState,
        deleteChatState: async (ns, options) => {
            const k = String(ns ?? '').trim().toLowerCase();
            store._rawFor(options?.target).delete(k);
            return { ok: true };
        },
        buildObjectPatchOperationsAsync,
        async createFloorState({ namespace }) {
            createdInstance = createFloorStateWithDeps({ namespace }, fsDeps);
            return createdInstance;
        },
    };
    Object.defineProperty(context, 'chat', {
        get() { return chatRef.value; },
    });
    Object.defineProperty(context, 'chatId', {
        get() { return openTarget?.file_name; },
    });
    const openChat = (target, messages) => {
        openTarget = target;
        store._open(target);
        chatRef.value = messages;
    };
    return { store, eventSource, context, fsDeps, openChat, getInstance: () => createdInstance };
}

/** Delays the calls of `object[method]` for `namespace` of the first chat until the returned function is called. */
function hold(object, method, namespace) {
    const original = object[method];
    let release;
    const arrival = new Promise((resolve) => { release = resolve; });
    object[method] = async (ns, ...args) => {
        if (ns === namespace && args.at(-1)?.target === CURRENT_CHAT) await arrival;
        return original(ns, ...args);
    };
    return () => {
        object[method] = original;
        release();
    };
}

function userMsg(text, { swipe_id = 0 } = {}) {
    return { is_user: true, is_system: false, mes: String(text), swipe_id };
}
function asstMsg(text, { swipe_id = 0, swipes = null } = {}) {
    const message = { is_user: false, is_system: false, mes: String(text), swipe_id };
    if (swipes) message.swipes = swipes.slice();
    return message;
}

function buildAnchorAt(messages, chatIndex) {
    const slice = messages.slice(0, chatIndex + 1);
    const anchor = buildLastUserAnchorFromMessages(slice);
    return anchor;
}

async function flush() {
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
}

// --- commit semantics ---

describe('commitAnchorSnapshot', () => {
    test('writes a single floor-state commit at the anchor user message and lands the snapshot under its 0-based chatIndex key', async () => {
        const chatRef = { value: [userMsg('hi')] };
        const { context } = makeContext(chatRef);
        const anchor = buildAnchorAt(chatRef.value, 0);
        expect(anchor).toMatchObject({ chatIndex: 0, swipeId: 0 });

        const result = await commitAnchorSnapshot(context, anchor, {
            anchorHash: anchor.hash,
            capsuleText: 'capsule v1',
            stageOutputs: [{ id: 's1', mode: 'serial', nodes: [] }],
        });
        expect(result.ok).toBe(true);

        const map = await loadAnchorMap(context);
        expect(map[0]).toMatchObject({
            anchorHash: anchor.hash,
            capsuleText: 'capsule v1',
        });
    });

    test('does nothing when the snapshot has no capsule text', async () => {
        const chatRef = { value: [userMsg('hi')] };
        const { context } = makeContext(chatRef);
        const anchor = buildAnchorAt(chatRef.value, 0);
        const result = await commitAnchorSnapshot(context, anchor, { anchorHash: anchor.hash, capsuleText: '', stageOutputs: [] });
        expect(result.ok).toBe(false);
        const map = await loadAnchorMap(context);
        expect(map).toEqual({});
    });

    test('rejects anchors with missing / negative chatIndex', async () => {
        const chatRef = { value: [userMsg('hi')] };
        const { context } = makeContext(chatRef);
        expect((await commitAnchorSnapshot(context, { chatIndex: null }, { capsuleText: 'x' })).ok).toBe(false);
        expect((await commitAnchorSnapshot(context, { chatIndex: -1 }, { capsuleText: 'x' })).ok).toBe(false);
    });

    test('a second commit at the same anchor replaces the snapshot', async () => {
        const chatRef = { value: [userMsg('hi')] };
        const { context } = makeContext(chatRef);
        const anchor = buildAnchorAt(chatRef.value, 0);

        await commitAnchorSnapshot(context, anchor, { anchorHash: anchor.hash, capsuleText: 'first', stageOutputs: [] });
        await commitAnchorSnapshot(context, anchor, { anchorHash: anchor.hash, capsuleText: 'second', stageOutputs: [] });

        const map = await loadAnchorMap(context);
        expect(map[0]).toMatchObject({ capsuleText: 'second' });
    });

    test('returns false when chatIndex is past the end of the chat', async () => {
        // Floor-state's resolveCommitTarget rejects out-of-range floors,
        // so the commit is a no-op and the data namespace stays empty.
        // This is the binding's only structural defence against bad anchors.
        const chatRef = { value: [userMsg('only message')] };
        const { context } = makeContext(chatRef);
        const result = await commitAnchorSnapshot(
            context,
            { chatIndex: 99, swipeId: 0, hash: 'x' },
            { anchorHash: 'x', capsuleText: 'cap', stageOutputs: [] },
        );
        expect(result.ok).toBe(false);
        const map = await loadAnchorMap(context);
        expect(map).toEqual({});
    });
});

// --- pure helpers (anchors.js) ---

describe('compactStageOutputs', () => {
    test('strips runtime-only fields and keeps id/mode/nodes[].{node,output}', () => {
        const stages = [
            {
                id: 's1',
                mode: 'serial',
                nodes: [
                    { node: 'distill', output: 'text', previewText: 'noise', error: null },
                    { node: 'plan', output: { plan: ['step'] }, replayResult: { extra: 1 } },
                ],
                __runtimeOnlyMeta: { foo: 'bar' },
            },
        ];
        const result = compactStageOutputs(stages);
        expect(result).toEqual([
            {
                id: 's1',
                mode: 'serial',
                nodes: [
                    { node: 'distill', output: 'text' },
                    { node: 'plan', output: { plan: ['step'] } },
                ],
            },
        ]);
        // The runtime-only stage field must not bleed through.
        expect(result[0]).not.toHaveProperty('__runtimeOnlyMeta');
    });

    test('returns [] for non-array input', () => {
        expect(compactStageOutputs(null)).toEqual([]);
        expect(compactStageOutputs(undefined)).toEqual([]);
        expect(compactStageOutputs('not-an-array')).toEqual([]);
    });

    test('tolerates stages whose nodes field is missing or non-array', () => {
        const result = compactStageOutputs([{ id: 's1', mode: 'parallel' }, { id: 's2', mode: 'serial', nodes: null }]);
        expect(result).toEqual([
            { id: 's1', mode: 'parallel', nodes: [] },
            { id: 's2', mode: 'serial', nodes: [] },
        ]);
    });
});

describe('normalizeNodeOutputForSnapshot', () => {
    test('passes strings through unchanged (immutable, no clone)', () => {
        const text = 'capsule body';
        expect(normalizeNodeOutputForSnapshot(text)).toBe(text);
    });

    test('deep-clones objects so future mutations do not bleed into snapshots', () => {
        const original = { steps: [{ name: 'a' }] };
        const cloned = normalizeNodeOutputForSnapshot(original);
        expect(cloned).toEqual(original);
        expect(cloned).not.toBe(original);
        cloned.steps[0].name = 'mutated';
        expect(original.steps[0].name).toBe('a');
    });

    test('passes primitives and null/undefined through', () => {
        expect(normalizeNodeOutputForSnapshot(42)).toBe(42);
        expect(normalizeNodeOutputForSnapshot(true)).toBe(true);
        expect(normalizeNodeOutputForSnapshot(null)).toBeNull();
        expect(normalizeNodeOutputForSnapshot(undefined)).toBeUndefined();
    });
});

describe('buildLastUserAnchor', () => {
    test('prefers context.chat over the payload messages when both have a user turn', () => {
        const context = { chat: [userMsg('from-context')] };
        const payloadMessages = [userMsg('from-payload')];
        const anchor = buildLastUserAnchor(context, payloadMessages);
        expect(anchor).not.toBeNull();
        // Hash is content-bound — easiest way to assert "context message won" is to
        // compare against the same call against just that source.
        expect(anchor.hash).toBe(buildLastUserAnchorFromMessages([userMsg('from-context')]).hash);
    });

    test('falls back to the payload when context.chat has no user message', () => {
        const context = { chat: [{ is_user: false, is_system: true, mes: 'sys' }] };
        const payloadMessages = [userMsg('from-payload')];
        const anchor = buildLastUserAnchor(context, payloadMessages);
        expect(anchor).not.toBeNull();
        expect(anchor.hash).toBe(buildLastUserAnchorFromMessages([userMsg('from-payload')]).hash);
    });

    test('returns null when neither source has a user message', () => {
        const context = { chat: [] };
        expect(buildLastUserAnchor(context, [])).toBeNull();
        expect(buildLastUserAnchor(null, null)).toBeNull();
    });
});


// --- structural events through floor-state ---

describe('floor-state events on orchestrator commits', () => {
    test('MESSAGE_DELETED truncating past the anchored user message drops its snapshot', async () => {
        const chatRef = {
            value: [
                userMsg('u1'), asstMsg('a1'),
                userMsg('u2'), asstMsg('a2'),
            ],
        };
        const { eventSource, context } = makeContext(chatRef);

        // Anchor at user 1 (chatIndex 0).
        const anchorOne = buildAnchorAt(chatRef.value, 0);
        await commitAnchorSnapshot(context, anchorOne, { anchorHash: anchorOne.hash, capsuleText: 'cap-1', stageOutputs: [] });
        // Anchor at user 2 (chatIndex 2).
        const anchorTwo = buildAnchorAt(chatRef.value, 2);
        await commitAnchorSnapshot(context, anchorTwo, { anchorHash: anchorTwo.hash, capsuleText: 'cap-2', stageOutputs: [] });

        let map = await loadAnchorMap(context);
        expect(Object.keys(map).map(Number).sort()).toEqual([0, 2]);

        // Delete the second user + its assistant; new chat length = 2.
        chatRef.value = chatRef.value.slice(0, 2);
        await eventSource.emit(event_types.MESSAGE_DELETED, chatRef.value.length, {});
        await flush();

        map = await loadAnchorMap(context);
        expect(Object.keys(map).map(Number).sort()).toEqual([0]);
        expect(map[0]).toMatchObject({ capsuleText: 'cap-1' });
    });

    test('MESSAGE_SWIPED on the anchored user message filters the commit out', async () => {
        const chatRef = {
            value: [
                userMsg('u1', { swipe_id: 0 }),
                asstMsg('a1'),
            ],
        };
        const { eventSource, context } = makeContext(chatRef);

        const anchor = buildAnchorAt(chatRef.value, 0);
        await commitAnchorSnapshot(context, anchor, { anchorHash: anchor.hash, capsuleText: 'cap-v0', stageOutputs: [] });
        expect((await loadAnchorMap(context))[0]).toMatchObject({ capsuleText: 'cap-v0' });

        // User swipes their own message → swipe_id changes; no commit at the new swipe yet.
        chatRef.value[0] = userMsg('u1-alt', { swipe_id: 1 });
        await eventSource.emit(event_types.MESSAGE_SWIPED, 0);
        await flush();

        const map = await loadAnchorMap(context);
        expect(map).toEqual({});
    });

    test('MESSAGE_SWIPED on a non-anchored message keeps the commit intact', async () => {
        const chatRef = {
            value: [
                userMsg('u1', { swipe_id: 0 }),
                asstMsg('a1', { swipe_id: 0 }),
            ],
        };
        const { eventSource, context } = makeContext(chatRef);

        const anchor = buildAnchorAt(chatRef.value, 0);
        await commitAnchorSnapshot(context, anchor, { anchorHash: anchor.hash, capsuleText: 'cap', stageOutputs: [] });

        // Assistant swipes — different floor, anchor message is unchanged.
        chatRef.value[1] = asstMsg('a1-alt', { swipe_id: 1 });
        await eventSource.emit(event_types.MESSAGE_SWIPED, 1);
        await flush();

        const map = await loadAnchorMap(context);
        expect(map[0]).toMatchObject({ capsuleText: 'cap' });
    });
});

// --- pickLatestValidSnapshot ---

describe('pickLatestValidSnapshot', () => {
    test('returns the highest-floor entry whose anchor message text still matches', async () => {
        const chatRef = {
            value: [
                userMsg('u1'), asstMsg('a1'),
                userMsg('u2'), asstMsg('a2'),
            ],
        };
        const { context } = makeContext(chatRef);
        const a1 = buildAnchorAt(chatRef.value, 0);
        const a2 = buildAnchorAt(chatRef.value, 2);
        await commitAnchorSnapshot(context, a1, { anchorHash: a1.hash, capsuleText: 'cap1', stageOutputs: [] });
        await commitAnchorSnapshot(context, a2, { anchorHash: a2.hash, capsuleText: 'cap2', stageOutputs: [] });

        const map = await loadAnchorMap(context);
        const pick = pickLatestValidSnapshot(context, map);
        expect(pick?.chatIndex).toBe(2);
        expect(pick?.snapshot.capsuleText).toBe('cap2');
    });

    test('skips entries whose anchorHash no longer matches the live message text', async () => {
        const chatRef = { value: [userMsg('original'), asstMsg('a1'), userMsg('u2')] };
        const { context } = makeContext(chatRef);
        const anchorOne = buildAnchorAt(chatRef.value, 0);
        const anchorTwo = buildAnchorAt(chatRef.value, 2);
        await commitAnchorSnapshot(context, anchorOne, { anchorHash: anchorOne.hash, capsuleText: 'cap1', stageOutputs: [] });
        await commitAnchorSnapshot(context, anchorTwo, { anchorHash: anchorTwo.hash, capsuleText: 'cap2', stageOutputs: [] });

        // Edit the second user message — its hash no longer matches the stored snapshot.
        chatRef.value[2] = userMsg('edited');
        const map = await loadAnchorMap(context);
        const pick = pickLatestValidSnapshot(context, map);
        // Falls back to the first user, whose text is unchanged.
        expect(pick?.chatIndex).toBe(0);
        expect(pick?.snapshot.capsuleText).toBe('cap1');
    });

    test('returns null when no entries match', async () => {
        const chatRef = { value: [userMsg('hi')] };
        const { context } = makeContext(chatRef);
        const pick = pickLatestValidSnapshot(context, {});
        expect(pick).toBeNull();
    });
});

// --- legacy migration ---

describe('saving a snapshot while another chat is opened', () => {
    const messages = [userMsg('u1')];
    const anchor = buildAnchorAt(messages, 0);
    const save = {
        'a completed run': context => storeCompletedOrchestrationSnapshot(context, anchor, 'saved', []),
        'an edited result': context => persistEditedSnapshotToFloorState(context, { anchorChatIndex: 0, anchorHash: anchor.hash, capsuleText: 'saved' }),
    };

    const LOG = bindingConstants.FLOOR_LOG_NAMESPACE;
    test.each(Object.entries(save))('%s is stored in its own chat and stays out of the cache', async (_name, run) => {
        const { store, context, fsDeps, openChat } = makeContext({ value: messages });
        const release = hold(fsDeps, 'updateChatState', LOG);
        const saving = run(context);
        await flush();
        clearCacheForChatChange();
        openChat(OTHER_CHAT, messages);
        release();
        await saving;
        expect(store._raw.get(LOG).commits).toHaveLength(1);
        expect(store._rawFor(OTHER_CHAT).size).toBe(0);
        expect(getActiveSnapshot()).toBeNull();
        openChat(CURRENT_CHAT, messages);
        expect(getLoadedAnchorMap(context)).toEqual({}); // read again when the chat is opened
    });

    test.each([
        ['load', loadOrchestratorChatState],
        ['refresh', refreshOrchestratorStateAfterStructuralEvent],
    ])('the %s of a chat stays out of the cache of the other one', async (_name, run) => {
        const { store, context, fsDeps, openChat } = makeContext({ value: messages });
        const other = { anchorHash: anchor.hash, capsuleText: 'other', stageOutputs: [] };
        for (const target of [CURRENT_CHAT, OTHER_CHAT]) store._rawFor(target).set(bindingConstants.SCHEMA_NAMESPACE, { version: bindingConstants.SCHEMA_VERSION });
        store._rawFor(OTHER_CHAT).set(LOG, { version: 1, commits: [{ floor: 0, swipeId: 0, patches: [{ op: 'add', path: '/0', value: other }] }] });
        const release = hold(fsDeps, 'getChatState', LOG);
        const loading = run(context);
        await flush();
        openChat(OTHER_CHAT, messages);
        await loadOrchestratorChatState(context);
        release();
        await loading;
        expect(getLoadedAnchorMap(context)).toMatchObject({ 0: { capsuleText: 'other' } });
    });

    test('a note that waits for an earlier one is stored in its own chat', async () => {
        const { store, context, fsDeps, openChat } = makeContext({ value: messages });
        await attachNotesFloorState(context);
        const release = hold(fsDeps, 'updateChatState', 'luker_orch_loop_notes__floor_log');
        const notes = ['first', 'second'].map(text => context.__floorStateForNotes.appendForFloor(0, text));
        await flush();
        openChat(OTHER_CHAT, messages);
        release();
        expect(await Promise.all(notes)).toEqual([expect.objectContaining({ ok: true }), expect.objectContaining({ ok: true })]);
        expect(store._raw.get('luker_orch_loop_notes__floor_log').commits).toHaveLength(2);
        expect(store._rawFor(OTHER_CHAT).size).toBe(0);
    });

    test('runs and loads end quietly while their chat is being reloaded', async () => {
        const { context, fsDeps } = makeContext({ value: messages });
        fsDeps.isChatTransitionInProgress = () => true;
        const error = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            expect(await save['a completed run'](context)).toBeNull();
            await loadOrchestratorChatState(context);
            await refreshOrchestratorStateAfterStructuralEvent(context);
            expect(error).not.toHaveBeenCalled();
        } finally {
            error.mockRestore();
        }
    });
});

describe('migrateLegacyAnchorsIfNeeded', () => {
    test('migrates an index + per-anchor sidecars into floor-state commits keyed by chatIndex and deletes legacy data', async () => {
        const chatRef = {
            value: [
                userMsg('u1'), asstMsg('a1'),
                userMsg('u2'), asstMsg('a2'),
            ],
        };
        const { store, context } = makeContext(chatRef);

        // Hand-write the legacy v0 state shape (keyed by 1-based playableFloor) into the raw store.
        const a1 = buildAnchorAt(chatRef.value, 0);
        const a2 = buildAnchorAt(chatRef.value, 2);
        store._raw.set(bindingConstants.LEGACY_INDEX_NAMESPACE, {
            version: 2,
            anchors: [1, 3],
        });
        store._raw.set(`${bindingConstants.LEGACY_ANCHOR_NAMESPACE_PREFIX}1`, {
            anchorHash: a1.hash,
            capsuleText: 'legacy cap 1',
            stageOutputs: [],
        });
        store._raw.set(`${bindingConstants.LEGACY_ANCHOR_NAMESPACE_PREFIX}3`, {
            anchorHash: a2.hash,
            capsuleText: 'legacy cap 2',
            stageOutputs: [],
        });

        const result = await migrateLegacyAnchorsIfNeeded(context);
        expect(result).toMatchObject({ migrated: true, committed: 2 });

        // Legacy namespaces gone.
        expect(store._raw.has(bindingConstants.LEGACY_INDEX_NAMESPACE)).toBe(false);
        expect(store._raw.has(`${bindingConstants.LEGACY_ANCHOR_NAMESPACE_PREFIX}1`)).toBe(false);
        expect(store._raw.has(`${bindingConstants.LEGACY_ANCHOR_NAMESPACE_PREFIX}3`)).toBe(false);

        // Schema marker stamped.
        expect(store._raw.get(bindingConstants.SCHEMA_NAMESPACE)).toEqual({ version: bindingConstants.SCHEMA_VERSION });

        // Both snapshots reachable through the floor-state instance under 0-based chatIndex keys.
        const map = await loadAnchorMap(context);
        expect(map[0]).toMatchObject({ capsuleText: 'legacy cap 1' });
        expect(map[2]).toMatchObject({ capsuleText: 'legacy cap 2' });
    });

    test('a second call after migration is a no-op', async () => {
        const chatRef = { value: [userMsg('u1')] };
        const { store, context } = makeContext(chatRef);
        const a1 = buildAnchorAt(chatRef.value, 0);
        store._raw.set(bindingConstants.LEGACY_INDEX_NAMESPACE, { version: 2, anchors: [1] });
        store._raw.set(`${bindingConstants.LEGACY_ANCHOR_NAMESPACE_PREFIX}1`, {
            anchorHash: a1.hash,
            capsuleText: 'cap',
            stageOutputs: [],
        });
        const first = await migrateLegacyAnchorsIfNeeded(context);
        expect(first.migrated).toBe(true);
        const second = await migrateLegacyAnchorsIfNeeded(context);
        expect(second.migrated).toBe(false);
        expect(second.reason).toBe('already-migrated');
    });

    test('stamps the schema version on a fresh chat with no legacy data', async () => {
        const chatRef = { value: [userMsg('hi')] };
        const { store, context } = makeContext(chatRef);
        const result = await migrateLegacyAnchorsIfNeeded(context);
        expect(result.migrated).toBe(false);
        expect(result.reason).toBe('no-legacy-data');
        expect(store._raw.get(bindingConstants.SCHEMA_NAMESPACE)).toEqual({ version: bindingConstants.SCHEMA_VERSION });
    });

    test('drops legacy anchors whose user message no longer exists in the chat', async () => {
        const chatRef = { value: [userMsg('u1')] };
        const { store, context } = makeContext(chatRef);

        store._raw.set(bindingConstants.LEGACY_INDEX_NAMESPACE, {
            version: 2,
            // playableFloor 99 has no corresponding message in the current chat.
            anchors: [99],
        });
        store._raw.set(`${bindingConstants.LEGACY_ANCHOR_NAMESPACE_PREFIX}99`, {
            anchorHash: 'stale',
            capsuleText: 'stale cap',
            stageOutputs: [],
        });

        const result = await migrateLegacyAnchorsIfNeeded(context);
        expect(result.migrated).toBe(true);
        expect(result.committed).toBe(0);
        const map = await loadAnchorMap(context);
        expect(map).toEqual({});
    });

    test('promotes a legacy `snapshot` field into a floor-state commit keyed by chatIndex', async () => {
        const chatRef = { value: [userMsg('u1')] };
        const { store, context } = makeContext(chatRef);

        const a1 = buildAnchorAt(chatRef.value, 0);
        store._raw.set(bindingConstants.LEGACY_INDEX_NAMESPACE, {
            version: 1,
            anchors: [],
            snapshot: {
                anchorPlayableFloor: 1,
                anchorHash: a1.hash,
                capsuleText: 'pre-anchor-list',
                stageOutputs: [],
            },
        });

        const result = await migrateLegacyAnchorsIfNeeded(context);
        expect(result.migrated).toBe(true);
        const map = await loadAnchorMap(context);
        expect(map[0]).toMatchObject({ capsuleText: 'pre-anchor-list' });
    });

    test('throws on floor-log write failure during v0 migration without deleting legacy anchors or stamping schema version', async () => {
        const chatRef = { value: [userMsg('u1'), asstMsg('a1')] };
        const { store, context } = makeContext(chatRef);
        const a1 = buildAnchorAt(chatRef.value, 0);
        store._raw.set(bindingConstants.LEGACY_INDEX_NAMESPACE, {
            version: 2,
            anchors: [1],
        });
        store._raw.set(`${bindingConstants.LEGACY_ANCHOR_NAMESPACE_PREFIX}1`, {
            anchorHash: a1.hash,
            capsuleText: 'precious legacy cap',
            stageOutputs: [],
        });

        // Simulate floor-log write failure during fs.patch
        const origCreateFloorState = context.createFloorState.bind(context);
        context.createFloorState = async (opts) => {
            const inst = await origCreateFloorState(opts);
            return {
                ...inst,
                ready: () => inst.ready(),
                patch: async () => ({ ok: false, reason: 'LOG_WRITE_FAILED', hint: 'disk full' }),
                get: () => inst.get(),
                destroy: () => inst.destroy(),
            };
        };

        await expect(migrateLegacyAnchorsIfNeeded(context)).rejects.toThrow(/LOG_WRITE_FAILED|disk full/);
        expect(store._raw.has(bindingConstants.LEGACY_INDEX_NAMESPACE)).toBe(true);
        expect(store._raw.has(`${bindingConstants.LEGACY_ANCHOR_NAMESPACE_PREFIX}1`)).toBe(true);
        expect(store._raw.has(bindingConstants.SCHEMA_NAMESPACE)).toBe(false);
    });

    test.each(['v0', 'v1'])('a %s upgrade stops when another chat is opened or this one is reloaded, and is done once it is open again', async (version) => {
        const messages = [userMsg('u1'), asstMsg('a1'), userMsg('u2')];
        const { store, context, openChat } = makeContext({ value: messages });
        const snapshot = (floor, capsuleText) => ({ anchorHash: buildAnchorAt(messages, floor).hash, capsuleText, stageOutputs: [] });
        const commit = (floor, key, capsuleText) => ({ floor, swipeId: 0, patches: [{ op: 'add', path: `/${key}`, value: snapshot(floor, capsuleText) }] });
        const { LEGACY_INDEX_NAMESPACE, LEGACY_ANCHOR_NAMESPACE_PREFIX, FLOOR_LOG_NAMESPACE, SCHEMA_NAMESPACE, SCHEMA_VERSION } = bindingConstants;
        if (version === 'v0') {
            store._raw.set(LEGACY_INDEX_NAMESPACE, { version: 2, anchors: [1, 3] });
            store._raw.set(`${LEGACY_ANCHOR_NAMESPACE_PREFIX}1`, snapshot(0, 'first'));
            store._raw.set(`${LEGACY_ANCHOR_NAMESPACE_PREFIX}3`, snapshot(2, 'second'));
        } else {
            store._raw.set(FLOOR_LOG_NAMESPACE, { version: 1, commits: [commit(0, 1, 'first'), commit(2, 3, 'second')] });
        }
        store._rawFor(OTHER_CHAT).set(SCHEMA_NAMESPACE, { version: SCHEMA_VERSION });
        store._rawFor(OTHER_CHAT).set(FLOOR_LOG_NAMESPACE, { version: 1, commits: [commit(0, 0, 'other')] });
        const stored = () => structuredClone([CURRENT_CHAT, OTHER_CHAT].map(target => [...store._rawFor(target)]));
        const before = stored();

        for (const [target, liveMessages] of [[OTHER_CHAT, messages], [CURRENT_CHAT, []]]) {
            const release = hold(context, 'getChatState', version === 'v0' ? LEGACY_INDEX_NAMESPACE : FLOOR_LOG_NAMESPACE);
            const upgrade = migrateLegacyAnchorsIfNeeded(context).catch(error => error);
            await flush();
            openChat(target, liveMessages);
            release();
            expect((await upgrade).migrated).not.toBe(true);
            expect(stored()).toEqual(before);
            openChat(CURRENT_CHAT, messages);
        }

        expect(await migrateLegacyAnchorsIfNeeded(context)).toMatchObject({ migrated: true });
        expect(await loadAnchorMap(context)).toMatchObject({ 0: { capsuleText: 'first' }, 2: { capsuleText: 'second' } });
    });

    test('a v0 upgrade keeps the old data when the chat is reloaded between two of its writes', async () => {
        const messages = [userMsg('u1'), asstMsg('a1'), userMsg('u2')];
        const { store, context, fsDeps } = makeContext({ value: messages });
        const { LEGACY_INDEX_NAMESPACE, LEGACY_ANCHOR_NAMESPACE_PREFIX, FLOOR_LOG_NAMESPACE } = bindingConstants;
        store._raw.set(LEGACY_INDEX_NAMESPACE, { version: 2, anchors: [1, 3] });
        for (const floor of [0, 2]) store._raw.set(`${LEGACY_ANCHOR_NAMESPACE_PREFIX}${floor + 1}`, { anchorHash: buildAnchorAt(messages, floor).hash, capsuleText: 'old', stageOutputs: [] });
        const update = fsDeps.updateChatState;
        fsDeps.updateChatState = async (...args) => {
            fsDeps.isChatTransitionInProgress = () => true;
            return update(...args);
        };
        await expect(migrateLegacyAnchorsIfNeeded(context)).rejects.toMatchObject({ reason: 'VALIDATION_TARGET' });
        expect(store._raw.get(FLOOR_LOG_NAMESPACE).commits).toHaveLength(1);
        expect(store._raw.has(LEGACY_INDEX_NAMESPACE)).toBe(true);
    });

    test('a v0 upgrade finishes in its own chat when another one is opened during its last write', async () => {
        const messages = [userMsg('u1')];
        const { store, context, fsDeps, openChat } = makeContext({ value: messages });
        const { LEGACY_INDEX_NAMESPACE, LEGACY_ANCHOR_NAMESPACE_PREFIX, FLOOR_LOG_NAMESPACE, SCHEMA_NAMESPACE } = bindingConstants;
        for (const target of [CURRENT_CHAT, OTHER_CHAT]) {
            store._rawFor(target).set(LEGACY_INDEX_NAMESPACE, { version: 2, anchors: [1] });
            store._rawFor(target).set(`${LEGACY_ANCHOR_NAMESPACE_PREFIX}1`, { anchorHash: buildAnchorAt(messages, 0).hash, capsuleText: 'old', stageOutputs: [] });
        }
        const before = [...store._rawFor(OTHER_CHAT)];
        const release = hold(fsDeps, 'updateChatState', FLOOR_LOG_NAMESPACE);
        const upgrade = migrateLegacyAnchorsIfNeeded(context);
        await flush();
        openChat(OTHER_CHAT, messages);
        release();
        expect(await upgrade).toMatchObject({ migrated: true, committed: 1 });
        expect([...store._raw.keys()].sort()).toEqual([FLOOR_LOG_NAMESPACE, SCHEMA_NAMESPACE].sort());
        expect([...store._rawFor(OTHER_CHAT)]).toEqual(before);
    });

    test('does nothing without an active chat', async () => {
        const { store, context, openChat } = makeContext({ value: [] });
        openChat(null, []);
        expect(await migrateLegacyAnchorsIfNeeded(context)).toEqual({ migrated: false, reason: 'no-active-chat' });
        expect(store._rawFor(null).size).toBe(0);
    });

    test('throws when schema version read fails instead of falling back to version 0', async () => {
        const chatRef = { value: [userMsg('u1')] };
        const { context } = makeContext(chatRef);
        context.getChatState = async (ns) => {
            if (ns === bindingConstants.SCHEMA_NAMESPACE) {
                return { ok: false, reason: 'HTTP_ERROR', hint: '503 Service Unavailable' };
            }
            return { ok: true, state: null };
        };

        await expect(migrateLegacyAnchorsIfNeeded(context)).rejects.toThrow(/503 Service Unavailable|HTTP_ERROR/);
    });

    test('loadAnchorMap throws when floor-state get returns non-ok instead of returning an empty object', async () => {
        const failingContext = {
            chat: [userMsg('u1')],
            async createFloorState() {
                return {
                    async ready() {},
                    async get() {
                        return { ok: false, reason: 'REPLAY_BROKEN', hint: 'log corrupted at commit[0]' };
                    },
                    async destroy() {},
                };
            },
        };

        await expect(loadAnchorMap(failingContext)).rejects.toThrow(/REPLAY_BROKEN|log corrupted at commit\[0\]/);
    });
});
