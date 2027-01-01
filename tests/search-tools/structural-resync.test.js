// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Regression coverage: the shared `__SEARCH_TOOLS__` lorebook is only a
 * projection of the stored managed-entry set, so a structural chat change
 * that drops the owning turn's commit (delete / swipe of that turn) has to
 * re-project it. floor-state settles its commit log before core emits the
 * structural event, so the projection listener always reads the state the
 * chat has rolled back to.
 *
 * Editing a message is deliberately NOT a data change: the stored set is
 * never invalidated by text edits, and reuse of a previous run is decided in
 * memory by comparing the owning turn's text hash.
 *
 * The chat-state + event-source harness mirrors
 * `tests/search-tools/entries-store.test.js`.
 */

import { afterEach, describe, test, expect, beforeAll, afterAll, beforeEach, jest } from '@jest/globals';
import {
    installBrowserModuleContext,
    installDomReadyJQuery,
    loadStateErrorsApi,
} from '../util/browser-module-context.js';

import {
    createFloorStateWithDeps as rawCreateFloorStateWithDeps,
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
    commitManagedEntries,
} from '../../public/scripts/extensions/search-tools/persistence.js';

const event_types = {
    CHAT_CHANGED: 'chat_id_changed',
    MESSAGE_SWIPED: 'message_swiped',
    MESSAGE_DELETED: 'message_deleted',
    MESSAGE_SWIPE_DELETED: 'message_swipe_deleted',
    MESSAGE_EDITED: 'message_edited',
};

function makeStore() {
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
        _clear() { partitions.clear(); },
        get _raw() { return partitionFor(undefined); },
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
            }
            const set = listeners.get(name);
            if (!set) return;
            for (const fn of Array.from(set)) {
                await fn(...args);
            }
        },
    };
}

async function buildObjectPatchOperationsAsync(prev, next) {
    const { compare } = await import('../../public/scripts/util/fast-json-patch.js');
    return compare(prev ?? {}, next ?? {});
}

function makeMainContext(chatRef) {
    const store = makeStore();
    const eventSource = makeEventSource();
    const books = {};
    const fsDeps = {
        getChatState: store.getChatState.bind(store),
        patchChatState: store.patchChatState.bind(store),
        updateChatState: store.updateChatState.bind(store),
        buildObjectPatchOperationsAsync,
        eventSource,
        event_types,
        getChat: () => chatRef.value,
    };
    const context = {
        eventSource,
        eventTypes: event_types,
        constants: { promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 }, wiPosition: {} },
        getRequestHeaders: () => ({}),
        saveSettings: () => {},
        saveSettingsDebounced: () => {},
        extensionSettings: { search_tools: { enabled: true, preRequestEnabled: false } },
        stateErrors: defaultStateErrors,
        secrets: { KEYS: {}, state: {} },
        escapeHtml: (s) => String(s ?? ''),
        getStringHash: (s) => String(s).length,
        worldInfoEntry: { template: {}, setGlobalSelection: async () => false },
        POPUP_TYPE: {},
        Popup: class {},
        translate: (s) => String(s ?? ''),
        addLocaleData: () => {},
        loadWorldInfo: async (name) => (books[name] ? structuredClone(books[name]) : null),
        saveWorldInfo: async (name, data) => { books[name] = structuredClone(data); },
        getChatState: fsDeps.getChatState,
        patchChatState: fsDeps.patchChatState,
        updateChatState: fsDeps.updateChatState,
        deleteChatState: async (ns) => {
            store._raw.delete(String(ns ?? '').trim().toLowerCase());
            return { ok: true };
        },
        buildObjectPatchOperationsAsync,
        async createFloorState({ namespace }) {
            return createFloorStateWithDeps({ namespace }, fsDeps);
        },
        chatId: 'chat1',
        characterId: 0,
        characters: [{ avatar: 'a.png' }],
        chatMetadata: {},
    };
    Object.defineProperty(context, 'chat', { get() { return chatRef.value; } });
    return {
        context,
        eventSource,
        books,
        store,
        reset() {
            store._clear();
            for (const key of Object.keys(books)) delete books[key];
            context.chatMetadata = {};
            context.extensionSettings.search_tools = { enabled: true, preRequestEnabled: false };
            context.createFloorState = async ({ namespace }) => createFloorStateWithDeps({ namespace }, fsDeps);
        },
    };
}

function userMsg(text, { swipe_id = 0 } = {}) {
    return { is_user: true, is_system: false, mes: String(text), swipe_id };
}
function asstMsg(text, { swipe_id = 0 } = {}) {
    return { is_user: false, is_system: false, mes: String(text), swipe_id };
}

function entrySpec(entryId, content) {
    return { entryId, title: entryId, keywords: [], content, alwaysInject: false };
}

function managedEntryIds(books) {
    const book = books['__SEARCH_TOOLS__'];
    const entries = book && book.entries && typeof book.entries === 'object' ? Object.values(book.entries) : [];
    return entries
        .map((entry) => String(entry?.comment || ''))
        .filter((comment) => comment.startsWith('SEARCH_TOOLS::'))
        .map((comment) => comment.split('::')[1])
        .sort();
}

async function flush() {
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
}

const defaultStateErrors = await loadStateErrorsApi();
const chatRef = { value: [] };
const harness = makeMainContext(chatRef);
const jqueryEnv = installDomReadyJQuery();
const browserEnv = installBrowserModuleContext(() => harness.context);

let mod;
beforeAll(async () => {
    mod = await import('../../public/scripts/extensions/search-tools/main.js');
});

afterAll(() => {
    browserEnv.restore();
    jqueryEnv.restore();
});

beforeEach(() => {
    harness.reset();
});

/** Prime the lorebook from the stored set through the real chat-change path. */
async function primeLorebook() {
    mod.registerSearchToolsChatChangedSync(harness.context);
    mod.registerSearchToolsStructuralSync(harness.context);
    await harness.eventSource.emit(event_types.CHAT_CHANGED);
    await flush();
}

describe('shared lorebook follows the stored entry set', () => {
    test('deleting the owning user turn rolls the lorebook back to the earlier set', async () => {
        chatRef.value = [userMsg('u1'), asstMsg('a1'), userMsg('u2'), asstMsg('a2')];
        await commitManagedEntries(harness.context, { chatIndex: 0 }, [entrySpec('first', 'first body')]);
        await commitManagedEntries(harness.context, { chatIndex: 2 }, [entrySpec('second', 'second body')]);

        await primeLorebook();
        expect(managedEntryIds(harness.books)).toEqual(['second']);

        // Roll the chat back past the second user turn.
        chatRef.value = chatRef.value.slice(0, 2);
        await harness.eventSource.emit(event_types.MESSAGE_DELETED, chatRef.value.length, {});
        await flush();

        expect(managedEntryIds(harness.books)).toEqual(['first']);
    });

    test('clears the managed entries when the only owning turn is deleted', async () => {
        chatRef.value = [userMsg('u1'), asstMsg('a1')];
        await commitManagedEntries(harness.context, { chatIndex: 0 }, [entrySpec('only', 'only body')]);

        await primeLorebook();
        expect(managedEntryIds(harness.books)).toEqual(['only']);

        chatRef.value = [];
        await harness.eventSource.emit(event_types.MESSAGE_DELETED, 0, {});
        await flush();

        expect(managedEntryIds(harness.books)).toEqual([]);
    });

    test('editing a message leaves the lorebook untouched', async () => {
        chatRef.value = [userMsg('u1'), asstMsg('a1'), userMsg('u2'), asstMsg('a2')];
        await commitManagedEntries(harness.context, { chatIndex: 0 }, [entrySpec('first', 'first body')]);
        await commitManagedEntries(harness.context, { chatIndex: 2 }, [entrySpec('second', 'second body')]);

        await primeLorebook();
        expect(managedEntryIds(harness.books)).toEqual(['second']);

        // Editing the owning turn and an earlier one — neither is a data change.
        chatRef.value[2] = userMsg('u2 edited');
        await harness.eventSource.emit(event_types.MESSAGE_EDITED, 2, { playableSeq: 3, isUser: true });
        await flush();
        chatRef.value[0] = userMsg('u1 edited');
        await harness.eventSource.emit(event_types.MESSAGE_EDITED, 0, { playableSeq: 1, isUser: true });
        await flush();

        expect(managedEntryIds(harness.books)).toEqual(['second']);
    });

    test('swiping an assistant reply leaves the lorebook untouched', async () => {
        chatRef.value = [userMsg('u1'), asstMsg('a1'), userMsg('u2'), asstMsg('a2')];
        await commitManagedEntries(harness.context, { chatIndex: 2 }, [entrySpec('second', 'second body')]);

        await primeLorebook();
        expect(managedEntryIds(harness.books)).toEqual(['second']);

        chatRef.value[3] = asstMsg('a2-alt', { swipe_id: 1 });
        await harness.eventSource.emit(event_types.MESSAGE_SWIPED, 3);
        await flush();

        expect(managedEntryIds(harness.books)).toEqual(['second']);
    });

    test.each([null, 'group'])('a run that ends after another chat was opened leaves the entries of that chat alone (group: %s)', async (groupId) => {
        harness.context.groupId = groupId;
        chatRef.value = [userMsg('u1'), asstMsg('a1')];
        await primeLorebook();

        const result = { mutationCount: 1, managedEntries: [entrySpec('first', 'first body')] };
        const stored = mod.storeCompletedSearchAgentSnapshot(harness.context, { chatIndex: 0, hash: 'hash' }, result);
        harness.context.chatId = 'chat2';
        try {
            expect(await stored).toBeNull();
            await mod.syncSharedLorebookForCurrentChat(harness.context);
            expect(managedEntryIds(harness.books)).toEqual([]);
        } finally {
            harness.context.chatId = 'chat1';
            delete harness.context.groupId;
        }
    });

    test('an old chat lorebook that arrives after another chat was opened is ignored', async () => {
        const { context, books } = harness;
        const { loadWorldInfo } = context;
        chatRef.value = [userMsg('u1'), asstMsg('a1')];
        await commitManagedEntries(context, { chatIndex: 0 }, [entrySpec('old', 'old body')]);
        await primeLorebook();
        books.old = books['__SEARCH_TOOLS__'];
        delete books['__SEARCH_TOOLS__'];
        harness.store._clear();

        let release;
        const arrival = new Promise((resolve) => { release = resolve; });
        context.loadWorldInfo = async (name) => {
            if (name === 'old') await arrival;
            return loadWorldInfo(name);
        };
        context.chatMetadata = { world_info: 'old' };
        try {
            await harness.eventSource.emit(event_types.CHAT_CHANGED);
            await flush();
            context.chatId = 'chat2';
            context.chatMetadata = {};
            await harness.eventSource.emit(event_types.CHAT_CHANGED);
            await flush();
            release();
            await flush();
            expect(managedEntryIds(books)).toEqual([]);
        } finally {
            context.chatId = 'chat1';
            context.loadWorldInfo = loadWorldInfo;
        }
    });

    test('opening another chat during the load is not reported as an error', async () => {
        const originalToastr = globalThis.toastr;
        globalThis.toastr = { error: jest.fn() };
        let reason = 'VALIDATION_TARGET';
        harness.context.createFloorState = async () => ({
            ready: async () => {},
            get: async () => ({ ok: false, state: null, reason, hint: 'hint' }),
        });
        try {
            await primeLorebook();
            expect(globalThis.toastr.error).not.toHaveBeenCalled();

            reason = 'HTTP_ERROR';
            await harness.eventSource.emit(event_types.CHAT_CHANGED);
            await flush();
            expect(globalThis.toastr.error).toHaveBeenCalled();
        } finally {
            globalThis.toastr = originalToastr;
        }
    });
});
