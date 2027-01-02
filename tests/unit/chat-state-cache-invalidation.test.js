// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { encodeBoundPresetStateKey } from '../../public/scripts/lib/bound-preset-state-key.js';
import { createChatStateClient } from '../../public/scripts/chats/state-client.js';
import {
    createFloorStateWithDeps,
    invalidateFloorStateCache,
    registerFloorStateChatCacheInvalidator,
} from '../../public/scripts/floor-state.js';
import { resetResourceReads } from '../../public/scripts/resource-read.js';
import { resetAllRuntimeStores, setCharacters, setThisChid } from '../../public/scripts/state/index.js';

function makeJsonResponse(body, status = 200) {
    const text = JSON.stringify(body);
    return {
        ok: status >= 200 && status < 300,
        status,
        statusText: status === 200 ? 'OK' : 'Error',
        headers: {
            get(name) {
                const lower = String(name).toLowerCase();
                if (lower === 'content-type') return 'application/json';
                if (lower === 'etag') return `"etag-${text.length}"`;
                return '';
            },
        },
        text: async () => text,
        json: async () => JSON.parse(text),
    };
}

describe('chat state request cache invalidation and FloorState lifecycle', () => {
    const originalFetch = globalThis.fetch;

    beforeEach(() => {
        resetAllRuntimeStores();
        resetResourceReads();
        registerFloorStateChatCacheInvalidator(null);
        setCharacters([
            { avatar: 'alice.png', name: 'Alice', chat: 'chat-a' },
            { avatar: 'bob.png', name: 'Bob', chat: 'chat-b' },
        ]);
        setThisChid(0);
    });

    afterEach(() => {
        registerFloorStateChatCacheInvalidator(null);
        resetResourceReads();
        resetAllRuntimeStores();
        if (originalFetch === undefined) {
            delete globalThis.fetch;
        } else {
            globalThis.fetch = originalFetch;
        }
    });

    function createClientWithServerStore(serverStore) {
        const fetchCalls = [];
        globalThis.fetch = jest.fn(async (url, init = {}) => {
            const urlStr = String(url);
            fetchCalls.push({ url: urlStr, init });
            if (urlStr.startsWith('/api/bootstrap/metadata')) {
                return makeJsonResponse({ account: 'default' });
            }
            if (urlStr.startsWith('/api/chats/state/get?')) {
                const parsed = new URL(urlStr, 'http://localhost');
                const key = `${parsed.searchParams.get('avatar_url')}|${parsed.searchParams.get('file_name')}|${parsed.searchParams.get('namespace')}`;
                const data = serverStore.has(key) ? structuredClone(serverStore.get(key)) : null;
                return makeJsonResponse({ data });
            }
            if (urlStr.startsWith('/api/presets/state/get?')) {
                const parsed = new URL(urlStr, 'http://localhost');
                const key = `preset:${parsed.searchParams.get('apiId')}|${parsed.searchParams.get('name')}|${parsed.searchParams.get('namespace')}`;
                const data = serverStore.has(key) ? structuredClone(serverStore.get(key)) : null;
                return makeJsonResponse({ data });
            }
            throw new Error(`Unexpected fetch: ${urlStr}`);
        });

        const client = createChatStateClient({
            getSelectedGroup: () => null,
            getGroups: () => [],
            getCharacterName: (char) => char?.name || '',
            getPresetManager: () => ({
                getSelectedPresetName: () => 'Default',
                getAllPresets: () => ['Default', 'Other'],
            }),
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        });

        return { client, fetchCalls };
    }

    test('invalidateChatStateCache clears cached namespaces, drops in-flight stale reads, and supports full cache clear', async () => {
        const serverStore = new Map([
            ['alice.png|chat-a|memory_graph__floor_log', { version: 1, commits: [{ id: 'v1' }] }],
            ['alice.png|chat-a|memory_graph__meta', { rev: 1 }],
            ['bob.png|chat-b|memory_graph__floor_log', { version: 1, commits: [{ id: 'bob-v1' }] }],
        ]);
        const { client, fetchCalls } = createClientWithServerStore(serverStore);

        // Prime cache for active chat (alice) and explicit target (bob)
        const firstAlice = await client.getChatState('memory_graph__floor_log');
        const firstMeta = await client.getChatState('memory_graph__meta');
        const bobTarget = { is_group: false, avatar_url: 'bob.png', file_name: 'chat-b' };
        const firstBob = await client.getChatState('memory_graph__floor_log', { target: bobTarget });

        expect(firstAlice).toEqual({ ok: true, state: { version: 1, commits: [{ id: 'v1' }] } });
        expect(firstMeta).toEqual({ ok: true, state: { rev: 1 } });
        expect(firstBob).toEqual({ ok: true, state: { version: 1, commits: [{ id: 'bob-v1' }] } });

        // Simulate external server-side mutation (e.g. VFS write)
        serverStore.set('alice.png|chat-a|memory_graph__floor_log', { version: 1, commits: [{ id: 'v2' }] });
        serverStore.set('alice.png|chat-a|memory_graph__meta', { rev: 2 });
        serverStore.set('bob.png|chat-b|memory_graph__floor_log', { version: 1, commits: [{ id: 'bob-v2' }] });

        // Without invalidation, cache still serves v1
        expect((await client.getChatState('memory_graph__floor_log')).state.commits[0].id).toBe('v1');

        // Targeted namespace invalidation on active chat refreshes only the invalidated namespace
        await client.invalidateChatStateCache({ namespaces: ['memory_graph__floor_log'] });
        expect((await client.getChatState('memory_graph__floor_log')).state.commits[0].id).toBe('v2');
        expect((await client.getChatState('memory_graph__meta')).state.rev).toBe(1);
        expect((await client.getChatState('memory_graph__floor_log', { target: bobTarget })).state.commits[0].id).toBe('bob-v1');

        // Full cache clear (no target, no namespaces) invalidates every cached target and namespace
        await client.invalidateChatStateCache();
        expect((await client.getChatState('memory_graph__meta')).state.rev).toBe(2);
        expect((await client.getChatState('memory_graph__floor_log', { target: bobTarget })).state.commits[0].id).toBe('bob-v2');

        const stateGetUrls = fetchCalls
            .filter(call => call.url.startsWith('/api/chats/state/get?'))
            .map(call => call.url);
        expect(stateGetUrls.length).toBe(6);
    });

    test('invalidateFloorStateCache cascades to state-client request cache for namespace, floor_log, and orphans', async () => {
        const logV1 = {
            version: 1,
            commits: [
                { id: 'c1', floor: 0, swipeId: 0, patches: [{ op: 'add', path: '/nodes', value: { n1: { title: 'V1' } } }] },
            ],
        };
        const logV2 = {
            version: 1,
            commits: [
                { id: 'c1', floor: 0, swipeId: 0, patches: [{ op: 'add', path: '/nodes', value: { n1: { title: 'V2-from-vfs' } } }] },
            ],
        };
        const serverStore = new Map([
            ['alice.png|chat-a|memory_graph__floor_log', logV1],
            ['alice.png|chat-a|memory_graph__orphans', { stale: true }],
        ]);
        const { client } = createClientWithServerStore(serverStore);
        registerFloorStateChatCacheInvalidator((opts) => client.invalidateChatStateCache(opts));

        const liveChat = [{ mes: 'hi', is_user: false, swipe_id: 0 }];
        const fsInst = createFloorStateWithDeps({ namespace: 'memory_graph' }, {
            getChatState: (ns, opts) => client.getChatState(ns, opts),
            updateChatState: async () => ({ ok: true }),
            deleteChatState: async () => ({ ok: true }),
            invalidateChatStateCache: (opts) => client.invalidateChatStateCache(opts),
            buildObjectPatchOperationsAsync: async () => [],
            getChat: () => liveChat,
            getTarget: () => client.resolveChatStateTarget(),
            getCurrentChatId: () => 'chat-a',
        });

        try {
            const r1 = await fsInst.get();
            expect(r1).toEqual({ ok: true, state: { nodes: { n1: { title: 'V1' } } } });
            expect((await client.getChatState('memory_graph__orphans')).state).toEqual({ stale: true });

            // External write updates server state directly
            serverStore.set('alice.png|chat-a|memory_graph__floor_log', logV2);
            serverStore.set('alice.png|chat-a|memory_graph__orphans', { stale: false });

            // Invalidating floor state cache must invalidate both replay cache and state-client request cache
            const invalidatedCount = invalidateFloorStateCache('memory_graph');
            expect(invalidatedCount).toBe(1);

            const r2 = await fsInst.get();
            expect(r2).toEqual({ ok: true, state: { nodes: { n1: { title: 'V2-from-vfs' } } } });
            expect((await client.getChatState('memory_graph__orphans')).state).toEqual({ stale: false });
        } finally {
            await fsInst.destroy();
        }
    });

    test('invalidatePresetStateCache and invalidateAllPresetStateRequestCache support targeted and full cache eviction', async () => {
        const serverStore = new Map([
            ['preset:openai|Default|orchestrator', { step: 1 }],
            ['preset:openai|Default|other_ns', { count: 10 }],
            ['preset:openai|Other|orchestrator', { step: 5 }],
        ]);
        const { client } = createClientWithServerStore(serverStore);

        const defaultTarget = { apiId: 'openai', name: 'Default' };
        const otherTarget = { apiId: 'openai', name: 'Other' };

        expect((await client.getPresetState('orchestrator', { target: defaultTarget })).state).toEqual({ step: 1 });
        expect((await client.getPresetState('other_ns', { target: defaultTarget })).state).toEqual({ count: 10 });
        expect((await client.getPresetState('orchestrator', { target: otherTarget })).state).toEqual({ step: 5 });

        serverStore.set('preset:openai|Default|orchestrator', { step: 2 });
        serverStore.set('preset:openai|Default|other_ns', { count: 20 });
        serverStore.set('preset:openai|Other|orchestrator', { step: 50 });

        // Without invalidation, cached v1 values are returned
        expect((await client.getPresetState('orchestrator', { target: defaultTarget })).state).toEqual({ step: 1 });

        // Targeted namespace invalidation
        await client.invalidatePresetStateCache({ target: defaultTarget, namespaces: ['orchestrator'] });
        expect((await client.getPresetState('orchestrator', { target: defaultTarget })).state).toEqual({ step: 2 });
        expect((await client.getPresetState('other_ns', { target: defaultTarget })).state).toEqual({ count: 10 });
        expect((await client.getPresetState('orchestrator', { target: otherTarget })).state).toEqual({ step: 5 });

        // Full preset-state cache clear (e.g. after LAN/S3 sync pull)
        await client.invalidatePresetStateCache();
        expect((await client.getPresetState('other_ns', { target: defaultTarget })).state).toEqual({ count: 20 });
        expect((await client.getPresetState('orchestrator', { target: otherTarget })).state).toEqual({ step: 50 });
    });

    test('invalidatePresetStateCache supports avatar-scoped eviction for character-bound preset states without touching other characters or globals', async () => {
        const aliceSlot1 = encodeBoundPresetStateKey('Alice.png', 'Slot1');
        const aliceSlot2 = encodeBoundPresetStateKey('Alice.png', 'Slot2');
        const bobSlot1 = encodeBoundPresetStateKey('Bob.png', 'Slot1');
        const serverStore = new Map([
            [`preset:openai|${aliceSlot1}|orchestrator`, { v: 1 }],
            [`preset:openai|${aliceSlot2}|memory`, { v: 10 }],
            [`preset:openai|${bobSlot1}|orchestrator`, { v: 100 }],
            ['preset:openai|GlobalPreset|orchestrator', { v: 1000 }],
        ]);
        const { client } = createClientWithServerStore(serverStore);

        const tAlice1 = { apiId: 'openai', name: aliceSlot1 };
        const tAlice2 = { apiId: 'openai', name: aliceSlot2 };
        const tBob1 = { apiId: 'openai', name: bobSlot1 };
        const tGlobal = { apiId: 'openai', name: 'GlobalPreset' };

        expect((await client.getPresetState('orchestrator', { target: tAlice1 })).state).toEqual({ v: 1 });
        expect((await client.getPresetState('memory', { target: tAlice2 })).state).toEqual({ v: 10 });
        expect((await client.getPresetState('orchestrator', { target: tBob1 })).state).toEqual({ v: 100 });
        expect((await client.getPresetState('orchestrator', { target: tGlobal })).state).toEqual({ v: 1000 });

        serverStore.set(`preset:openai|${aliceSlot1}|orchestrator`, { v: 2 });
        serverStore.set(`preset:openai|${aliceSlot2}|memory`, { v: 20 });
        serverStore.set(`preset:openai|${bobSlot1}|orchestrator`, { v: 200 });
        serverStore.set('preset:openai|GlobalPreset|orchestrator', { v: 2000 });

        await client.invalidatePresetStateCache({ target: { avatar: 'Alice.png' } });

        // Both Alice bound presets refresh, while Bob and global stay cached.
        expect((await client.getPresetState('orchestrator', { target: tAlice1 })).state).toEqual({ v: 2 });
        expect((await client.getPresetState('memory', { target: tAlice2 })).state).toEqual({ v: 20 });
        expect((await client.getPresetState('orchestrator', { target: tBob1 })).state).toEqual({ v: 100 });
        expect((await client.getPresetState('orchestrator', { target: tGlobal })).state).toEqual({ v: 1000 });
    });
});
