// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, test, expect, jest } from '@jest/globals';
import {
    disposeDeferredChatRehydrations,
    flushDeferredChatRehydrations,
    getPendingDeferredChatRehydrations,
    rehydrateMutations,
} from '../../public/scripts/ai-bridge/rehydrate.js';
import { createAiBridgeClient } from '../../public/scripts/ai-bridge/client.js';
import {
    isGenerationInFlight,
    resetGenerationRuntimeStore,
    setIsGroupGenerating,
    setIsSendPress,
    setStreamingProcessor,
    streamingProcessor,
} from '../../public/scripts/state/generation-runtime-store.js';

async function flushAsync(turns = 2) {
    for (let i = 0; i < turns; i += 1) {
        await new Promise((resolve) => setImmediate(resolve));
    }
}

describe('ai-bridge targeted live cache rehydration', () => {
    afterEach(() => {
        disposeDeferredChatRehydrations({ clearQueue: true });
        resetGenerationRuntimeStore();
    });

    function makeDeps(overrides = {}) {
        const worldInfoCache = new Map([
            ['LoreBookA', { entries: {} }],
            ['LoreBookB', { entries: {} }],
        ]);
        const mgApi = {
            reloadActiveStore: jest.fn(async () => ({ ok: true })),
            syncVectorsForMutation: jest.fn(async () => ({ skipped: false })),
        };
        const presetManager = {
            apiId: 'openai',
            getSelectedPresetName: jest.fn(() => 'MyPreset'),
            getSelectedPresetOrigin: jest.fn(() => ({ kind: 'global' })),
            updateList: jest.fn(),
        };
        return {
            invalidateResourceReadsByPrefix: jest.fn(),
            invalidateStateResources: jest.fn(async () => {}),
            invalidatePresetResourceReads: jest.fn(),
            invalidatePresetListResourceReads: jest.fn(),
            invalidatePresetStateCache: jest.fn(async () => {}),
            invalidateWorldInfoResourceReads: jest.fn(),
            invalidateWorldInfoListResourceReads: jest.fn(),
            reconcileServerSettingsDelta: jest.fn(),
            invalidateCharacterResource: jest.fn(async () => {}),
            refreshCharacterList: jest.fn(async () => {}),
            refreshCharacter: jest.fn(async () => {}),
            refreshCharacterBoundPreset: jest.fn(async () => {}),
            refreshPreset: jest.fn(async () => {}),
            renamePreset: jest.fn(async () => {}),
            refreshTheme: jest.fn(async () => {}),
            refreshPowerUserUi: jest.fn(async () => {}),
            refreshMovingUi: jest.fn(async () => {}),
            refreshUserAvatar: jest.fn(async () => {}),
            refreshWorldInfoSettingsUi: jest.fn(async () => {}),
            refreshOpenAiSettingsUi: jest.fn(async () => {}),
            refreshFonts: jest.fn(async () => {}),
            refreshBackgrounds: jest.fn(async () => {}),
            refreshAvatars: jest.fn(async () => {}),
            worldInfoCache,
            updateWorldInfoList: jest.fn(async () => {}),
            getOpenWorldInfoEditorBook: jest.fn(() => 'LoreBookA'),
            reloadWorldInfoEditor: jest.fn(),
            invalidateFloorStateCache: jest.fn(),
            isGenerationInFlight: jest.fn(() => false),
            hasActiveChat: jest.fn(() => true),
            reloadCurrentChat: jest.fn(async () => {}),
            getExtensionApi: jest.fn((name) => (name === 'memory-graph' ? mgApi : null)),
            emitEvent: jest.fn(async () => {}),
            eventTypes: {
                SETTINGS_UPDATED: 'settings_updated',
                WORLDINFO_SETTINGS_UPDATED: 'worldinfo_settings_updated',
                PRESET_CHANGED: 'preset_changed',
                PRESET_RENAMED: 'preset_renamed',
                PRESET_DELETED: 'preset_deleted',
            },
            getPresetManager: jest.fn(() => presetManager),
            mgApi,
            presetManager,
            ...overrides,
        };
    }

    test('rehydrates settings, ext_settings, and regex_allowlist via delta reconciliation without page reload', async () => {
        const deps = makeDeps();
        const deltaOps = [{ op: 'replace', path: '/power_user/theme', value: 'dark' }];

        const out = await rehydrateMutations([
            { domain: 'settings', target: 'power_user', action: 'write', settingsDelta: { operations: deltaOps } },
            { domain: 'ext_settings', target: 'memory_graph', action: 'write' },
            { domain: 'regex_allowlist', target: 'allowlist', action: 'write' },
        ], deps);

        expect(out.errors).toEqual([]);
        expect(deps.invalidateResourceReadsByPrefix).toHaveBeenCalledWith('/api/settings/');
        expect(deps.reconcileServerSettingsDelta).toHaveBeenCalledWith(deltaOps);
        // Emits SETTINGS_UPDATED once for the batch instead of spamming per mutation
        expect(deps.emitEvent).toHaveBeenCalledTimes(1);
        expect(deps.emitEvent).toHaveBeenCalledWith('settings_updated');
    });

    test('rehydrates character, bound_preset, and character_state mutations selectively without broad prefix invalidation', async () => {
        const deps = makeDeps();

        const out = await rehydrateMutations([
            { domain: 'character', target: { avatar: 'Alice.png' }, action: 'write' },
            { domain: 'bound_preset', target: { avatar: 'Alice.png', name: 'CardPreset' }, action: 'write' },
            { domain: 'character_state', target: { avatar: 'Alice.png', namespace: 'rpg' }, action: 'write' },
        ], deps);

        expect(out.errors).toEqual([]);
        expect(deps.invalidateCharacterResource).toHaveBeenCalledWith('Alice.png');
        expect(deps.invalidateStateResources).toHaveBeenCalledWith('/api/characters/state/get', { avatar: 'Alice.png' }, ['rpg']);
        expect(deps.invalidateResourceReadsByPrefix).not.toHaveBeenCalledWith('/api/characters/');
        expect(deps.invalidateResourceReadsByPrefix).not.toHaveBeenCalledWith('/api/presets/');
        expect(deps.refreshCharacter).toHaveBeenCalledWith('Alice.png');
        expect(deps.refreshCharacterBoundPreset).toHaveBeenCalledWith({ avatar: 'Alice.png', name: 'CardPreset' });
    });

    test('rehydrates preset and worldbook mutations selectively', async () => {
        const deps = makeDeps();

        const out = await rehydrateMutations([
            { domain: 'preset', target: { apiId: 'openai', name: 'MyPreset' }, action: 'write' },
            { domain: 'worldbook', target: { name: 'LoreBookA' }, action: 'write' },
        ], deps);

        expect(out.errors).toEqual([]);
        expect(deps.invalidatePresetResourceReads).toHaveBeenCalledWith('openai', 'MyPreset');
        expect(deps.invalidatePresetListResourceReads).not.toHaveBeenCalled();
        expect(deps.invalidateResourceReadsByPrefix).not.toHaveBeenCalledWith('/api/presets/');
        expect(deps.refreshPreset).toHaveBeenCalledWith({ apiId: 'openai', name: 'MyPreset' });
        expect(deps.emitEvent).toHaveBeenCalledWith('preset_changed', { apiId: 'openai', name: 'MyPreset' });

        expect(deps.worldInfoCache.has('LoreBookA')).toBe(false);
        expect(deps.worldInfoCache.has('LoreBookB')).toBe(true);
        expect(deps.invalidateWorldInfoResourceReads).toHaveBeenCalledWith('LoreBookA');
        expect(deps.invalidateWorldInfoListResourceReads).toHaveBeenCalledTimes(1);
        expect(deps.updateWorldInfoList).toHaveBeenCalledTimes(1);
        expect(deps.reloadWorldInfoEditor).toHaveBeenCalledWith('LoreBookA', false);
    });

    test('rehydrates preset rename with settingsDelta, targeted read/state invalidation, and PRESET_RENAMED without fake PRESET_DELETED', async () => {
        const deps = makeDeps();
        const deltaOps = [{ op: 'replace', path: '/oai_settings/preset_settings_openai', value: 'NewPreset' }];

        const out = await rehydrateMutations([
            {
                domain: 'preset',
                target: { apiId: 'openai', name: 'OldPreset', newName: 'NewPreset' },
                action: 'rename',
                settingsDelta: { operations: deltaOps },
            },
            {
                domain: 'preset_state',
                target: { apiId: 'openai', name: 'NewPreset', namespace: 'orchestrator' },
                action: 'write',
            },
        ], deps);

        expect(out.errors).toEqual([]);
        expect(deps.reconcileServerSettingsDelta).toHaveBeenCalledWith(deltaOps);
        expect(deps.invalidatePresetResourceReads).toHaveBeenCalledWith('openai', ['OldPreset', 'NewPreset']);
        expect(deps.invalidatePresetListResourceReads).toHaveBeenCalledWith('openai');
        expect(deps.invalidatePresetStateCache).toHaveBeenCalledWith({ target: { apiId: 'openai', name: 'OldPreset' } });
        expect(deps.invalidatePresetStateCache).toHaveBeenCalledWith({ target: { apiId: 'openai', name: 'NewPreset' } });
        expect(deps.invalidatePresetStateCache).toHaveBeenCalledWith({
            target: { apiId: 'openai', name: 'NewPreset' },
            namespaces: ['orchestrator'],
        });
        expect(deps.invalidateResourceReadsByPrefix).not.toHaveBeenCalledWith('/api/presets/');
        expect(deps.invalidateResourceReadsByPrefix).not.toHaveBeenCalledWith('/api/state/');
        expect(deps.renamePreset).toHaveBeenCalledWith({ apiId: 'openai', oldName: 'OldPreset', newName: 'NewPreset' });
        expect(deps.emitEvent).toHaveBeenCalledWith('preset_renamed', {
            apiId: 'openai',
            oldName: 'OldPreset',
            newName: 'NewPreset',
        });
        expect(deps.emitEvent).not.toHaveBeenCalledWith('preset_deleted', expect.anything());
    });

    test('rehydrates chat and floor_state with exact chatKey matching and defers reload during active generation until GENERATION_ENDED', async () => {
        const depsIdle = makeDeps({
            isGenerationInFlight: jest.fn(() => false),
            getActiveChatKey: () => 'Alice/chat_1',
            invalidateChatStateCache: jest.fn(),
        });
        await rehydrateMutations([
            { domain: 'floor_state', target: { chatKey: 'Alice/chat_1', namespace: 'rpg_vars' }, action: 'write' },
            { domain: 'chat', target: 'Alice/chat_1', action: 'write' },
        ], depsIdle);

        expect(depsIdle.invalidateResourceReadsByPrefix).not.toHaveBeenCalledWith('/api/chats/');
        expect(depsIdle.invalidateChatStateCache).toHaveBeenCalled();
        expect(depsIdle.invalidateFloorStateCache).toHaveBeenCalledWith('rpg_vars');
        expect(depsIdle.reloadCurrentChat).toHaveBeenCalledTimes(1);

        // #-bearing chat keys match active chat without truncation across string and object targets
        const depsHash = makeDeps({
            isGenerationInFlight: jest.fn(() => false),
            getActiveChatKey: () => 'Alice #1/Branch #2',
            invalidateChatStateCache: jest.fn(),
        });
        await rehydrateMutations([
            { domain: 'chat', target: 'Alice #1/Branch #2', action: 'write' },
            { domain: 'memory_graph', target: 'Alice #1/Branch #2', action: 'write', meta: { upsertedNodeIds: ['n_hash'] } },
            { domain: 'floor_state', target: { chatKey: 'Alice #1/Branch #2', namespace: 'quest#2' }, action: 'write' },
        ], depsHash);
        expect(depsHash.reloadCurrentChat).toHaveBeenCalledTimes(1);
        expect(depsHash.mgApi.reloadActiveStore).toHaveBeenCalledTimes(1);
        expect(depsHash.invalidateFloorStateCache).toHaveBeenCalledWith('quest#2');

        // Cross-tab mismatch: mutation targets Bob/chat_9 while active tab is Alice/chat_1 -> never reload Alice
        const depsCrossTab = makeDeps({
            isGenerationInFlight: jest.fn(() => false),
            getActiveChatKey: () => 'Alice/chat_1',
            invalidateChatStateCache: jest.fn(),
        });
        await rehydrateMutations([
            { domain: 'chat', target: 'Bob/chat_9', action: 'write' },
            { domain: 'memory_graph', target: 'Bob/chat_9', action: 'write', meta: { upsertedNodeIds: ['n1'] } },
        ], depsCrossTab);
        expect(depsCrossTab.invalidateResourceReadsByPrefix).not.toHaveBeenCalledWith('/api/chats/');
        expect(depsCrossTab.invalidateChatStateCache).toHaveBeenCalled();
        expect(depsCrossTab.reloadCurrentChat).not.toHaveBeenCalled();
        expect(depsCrossTab.mgApi.reloadActiveStore).not.toHaveBeenCalled();

        // In-flight generation: queues deferred rehydration and flushes on GENERATION_ENDED
        let generating = true;
        const listeners = new Map();
        const fakeEs = {
            on(ev, fn) {
                if (!listeners.has(ev)) listeners.set(ev, new Set());
                listeners.get(ev).add(fn);
            },
            emit(ev) {
                for (const fn of listeners.get(ev) || []) fn();
            },
        };
        const depsBusy = makeDeps({
            isGenerationInFlight: jest.fn(() => generating),
            getActiveChatKey: () => 'Alice/chat_1',
            eventSource: fakeEs,
            eventTypes: { GENERATION_ENDED: 'generation_ended' },
        });
        await rehydrateMutations([
            { domain: 'chat', target: 'Alice/chat_1', action: 'write' },
        ], depsBusy);

        expect(depsBusy.reloadCurrentChat).not.toHaveBeenCalled();
        expect(getPendingDeferredChatRehydrations()).toContain('Alice/chat_1');

        generating = false;
        fakeEs.emit('generation_ended');
        await flushAsync();
        expect(depsBusy.reloadCurrentChat).toHaveBeenCalledTimes(1);
        expect(getPendingDeferredChatRehydrations()).toEqual([]);
        await flushDeferredChatRehydrations();
    });

    test('flushes deferred chat rehydration on real production streaming lifecycle (events fire while streamingProcessor is non-null, followed by setStreamingProcessor(null)), holds on Stop before save, handles swipe pre-token abort, and cleans up listeners on dispose', async () => {
        const listeners = new Map();
        const fakeEs = {
            on(ev, fn) {
                if (!listeners.has(ev)) listeners.set(ev, new Set());
                listeners.get(ev).add(fn);
            },
            off(ev, fn) {
                listeners.get(ev)?.delete(fn);
            },
            async emit(ev, ...args) {
                for (const fn of [...(listeners.get(ev) || [])]) {
                    await fn(...args);
                }
            },
            listenerCount(ev) {
                return listeners.get(ev)?.size || 0;
            },
        };

        // Simulate an async extension listener on CHARACTER_MESSAGE_RENDERED so that any microtask queued
        // during emit(CHARACTER_MESSAGE_RENDERED) executes BEFORE onFinishStreaming returns, matching real production!
        fakeEs.on('character_message_rendered', async () => {
            await flushAsync();
        });

        const reloadCurrentChat = jest.fn(async () => {});
        const fakeCtx = {
            characterId: 0,
            characters: [{ avatar: 'Alice.png', chat: 'chat_1' }],
            getCurrentChatId: () => 'chat_1',
            isGenerating: () => isGenerationInFlight(),
            get streamingProcessor() { return streamingProcessor; },
            reloadCurrentChat,
            eventSource: fakeEs,
            eventTypes: {
                GENERATION_ENDED: 'generation_ended',
                GENERATION_STOPPED: 'generation_stopped',
                GROUP_WRAPPER_FINISHED: 'group_wrapper_finished',
                MESSAGE_RECEIVED: 'message_received',
                CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
            },
        };

        // 1. Streaming starts: both is_send_press and streamingProcessor are active in generation-runtime-store
        const activeProc = { isFinished: false, isStopped: false };
        setIsSendPress(true);
        setStreamingProcessor(activeProc);

        await rehydrateMutations([
            { domain: 'chat', target: 'Alice/chat_1', action: 'write' },
        ], {
            getContext: () => fakeCtx,
            invalidateResourceReadsByPrefix: jest.fn(),
            invalidateFloorStateCache: jest.fn(),
            invalidateChatStateCache: jest.fn(),
        });

        expect(reloadCurrentChat).not.toHaveBeenCalled();
        expect(getPendingDeferredChatRehydrations()).toContain('Alice/chat_1');

        // 2. User clicks Stop: is_send_press flips false, proc.isFinished may already be true, and
        //    GENERATION_STOPPED + GENERATION_ENDED fire BEFORE onFinishStreaming() persists the partial reply.
        //    Must NOT reload while streamingProcessor is still non-null!
        activeProc.isFinished = true;
        setIsSendPress(false);
        await fakeEs.emit('generation_stopped');
        await fakeEs.emit('generation_ended');
        await flushAsync();
        expect(reloadCurrentChat).not.toHaveBeenCalled();
        expect(getPendingDeferredChatRehydrations()).toContain('Alice/chat_1');

        // 3. Real production order in streaming-processor.js:onFinishStreaming() -> orchestrator.js:2315:
        //    saveChatConditional() finishes, then markUIGenStopped() synchronously sets is_send_press=false
        //    and emits GENERATION_ENDED WITHOUT await, immediately followed in the same synchronous turn by
        //    `await es.emit(MESSAGE_RECEIVED)` and `await es.emit(CHARACTER_MESSAGE_RENDERED)` WHILE
        //    streamingProcessor is STILL non-null!
        void fakeEs.emit('generation_ended');
        await fakeEs.emit('message_received');
        await fakeEs.emit('character_message_rendered');
        expect(reloadCurrentChat).not.toHaveBeenCalled();
        expect(getPendingDeferredChatRehydrations()).toContain('Alice/chat_1');
        // Watchers MUST remain bound after the back-to-back synchronous GENERATION_ENDED + MESSAGE_RECEIVED burst!
        expect(fakeEs.listenerCount('generation_ended')).toBe(1);

        //    ONLY AFTER onFinishStreaming() returns does orchestrator.js:2315 call setStreamingProcessor(null),
        //    with ZERO subsequent EventSource events! Must flush via onGenerationRuntimeSettled without starving!
        setStreamingProcessor(null);
        await flushAsync();
        expect(reloadCurrentChat).toHaveBeenCalledTimes(1);
        expect(getPendingDeferredChatRehydrations()).toEqual([]);
        // Rehydration listener on generation_ended was cleanly unbound once queue drained
        expect(fakeEs.listenerCount('generation_ended')).toBe(0);

        // 4. Swipe / continue aborted before first token: orchestrator finally clears streamingProcessor
        //    with ZERO MESSAGE_RECEIVED / CHARACTER_MESSAGE_RENDERED events -> must still flush!
        setIsSendPress(true);
        setStreamingProcessor({ isFinished: false });
        await rehydrateMutations([
            { domain: 'chat', target: 'Alice/chat_1', action: 'write' },
        ], {
            getContext: () => fakeCtx,
            invalidateResourceReadsByPrefix: jest.fn(),
            invalidateFloorStateCache: jest.fn(),
            invalidateChatStateCache: jest.fn(),
        });
        expect(reloadCurrentChat).toHaveBeenCalledTimes(1);
        expect(getPendingDeferredChatRehydrations()).toContain('Alice/chat_1');

        setIsSendPress(false);
        expect(reloadCurrentChat).toHaveBeenCalledTimes(1);
        setStreamingProcessor(null);
        await flushAsync();
        expect(reloadCurrentChat).toHaveBeenCalledTimes(2);
        expect(getPendingDeferredChatRehydrations()).toEqual([]);

        // 5. Group chat completion uses setIsGroupGenerating(true -> false) + GROUP_WRAPPER_FINISHED -> flushes cleanly
        setIsGroupGenerating(true);
        const groupListeners = new Map();
        const groupEs = {
            on(ev, fn) {
                if (!groupListeners.has(ev)) groupListeners.set(ev, new Set());
                groupListeners.get(ev).add(fn);
            },
            off(ev, fn) {
                groupListeners.get(ev)?.delete(fn);
            },
            emit(ev) {
                for (const fn of groupListeners.get(ev) || []) fn();
            },
        };
        const groupReload = jest.fn(async () => {});
        const groupCtx = {
            groupId: 'grp-1',
            groups: [{ id: 'grp-1', chat_id: 'group_chat_1' }],
            getCurrentChatId: () => 'group_chat_1',
            isGenerating: () => isGenerationInFlight(),
            get streamingProcessor() { return streamingProcessor; },
            reloadCurrentChat: groupReload,
            eventSource: groupEs,
            eventTypes: {
                GENERATION_ENDED: 'generation_ended',
                GROUP_WRAPPER_FINISHED: 'group_wrapper_finished',
                MESSAGE_RECEIVED: 'message_received',
                CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
            },
        };

        await rehydrateMutations([
            { domain: 'chat', target: 'group:grp-1/group_chat_1', action: 'write' },
        ], {
            getContext: () => groupCtx,
            invalidateResourceReadsByPrefix: jest.fn(),
            invalidateFloorStateCache: jest.fn(),
            invalidateChatStateCache: jest.fn(),
        });
        expect(groupReload).not.toHaveBeenCalled();

        setIsGroupGenerating(false);
        groupEs.emit('group_wrapper_finished');
        await flushAsync();
        expect(groupReload).toHaveBeenCalledTimes(1);
        expect(getPendingDeferredChatRehydrations()).toEqual([]);

        // 6. Disposing deferred rehydration watchers (directly or via client.disconnect()) unregisters listeners without leaking
        const { FakeWebSocket: LocalFakeWs } = (() => {
            class Ws {
                static CONNECTING = 0;
                static OPEN = 1;
                static CLOSED = 3;
            }
            return { FakeWebSocket: Ws };
        })();
        const bridgeClient = createAiBridgeClient({
            WebSocketImpl: LocalFakeWs,
            fetchFn: jest.fn(),
            getContext: () => fakeCtx,
        });
        setIsSendPress(true);
        await rehydrateMutations([
            { domain: 'chat', target: 'Alice/chat_1', action: 'write' },
        ], {
            getContext: () => fakeCtx,
            invalidateResourceReadsByPrefix: jest.fn(),
            invalidateFloorStateCache: jest.fn(),
            invalidateChatStateCache: jest.fn(),
        });
        expect(fakeEs.listenerCount('generation_ended')).toBe(1);
        expect(getPendingDeferredChatRehydrations()).toEqual(['Alice/chat_1']);
        bridgeClient.disconnect();
        expect(fakeEs.listenerCount('generation_ended')).toBe(0);
        expect(getPendingDeferredChatRehydrations()).toEqual([]);
        setIsSendPress(false);
        await flushAsync();
        expect(reloadCurrentChat).toHaveBeenCalledTimes(2);

        // 7. Concurrent deferred mutation arriving while an in-flight flush check is suspended is merged without loss
        const mgApi = {
            reloadActiveStore: jest.fn(async () => {}),
            syncVectorsForMutation: jest.fn(async () => {}),
        };
        const fakeCtxWithMg = {
            ...fakeCtx,
            getExtensionApi: (id) => (id === 'memory-graph' ? mgApi : null),
        };
        setIsSendPress(true);
        setStreamingProcessor({ isFinished: false });
        await rehydrateMutations([
            { domain: 'chat', target: 'Alice/chat_1', action: 'write' },
        ], {
            getContext: () => fakeCtxWithMg,
            invalidateResourceReadsByPrefix: jest.fn(),
            invalidateFloorStateCache: jest.fn(),
            invalidateChatStateCache: jest.fn(),
        });

        // Kick off an explicit flush while still in-flight, and concurrently enqueue a memory_graph update
        // before the suspended flush check resolves
        const pendingFlush = flushDeferredChatRehydrations();
        await rehydrateMutations([
            {
                domain: 'memory_graph',
                target: 'Alice/chat_1',
                action: 'write',
                meta: { upsertedNodeIds: ['node-merged'], deletedNodeIds: [] },
            },
        ], {
            getContext: () => fakeCtxWithMg,
            invalidateResourceReadsByPrefix: jest.fn(),
            invalidateFloorStateCache: jest.fn(),
            invalidateChatStateCache: jest.fn(),
        });
        await pendingFlush;

        setIsSendPress(false);
        setStreamingProcessor(null);
        await flushAsync();
        expect(reloadCurrentChat).toHaveBeenCalledTimes(3);
        expect(mgApi.reloadActiveStore).toHaveBeenCalledTimes(1);
        expect(mgApi.syncVectorsForMutation).toHaveBeenCalledWith({
            upsertedNodeIds: ['node-merged'],
            deletedNodeIds: [],
        });
        expect(getPendingDeferredChatRehydrations()).toEqual([]);
    });

    test('recovers cleanly when reloadCurrentChat throws and preserves post-dispose flush signals across clear epochs', async () => {
        const listeners = new Map();
        const fakeEs = {
            on(ev, fn) {
                if (!listeners.has(ev)) listeners.set(ev, new Set());
                listeners.get(ev).add(fn);
            },
            off(ev, fn) {
                listeners.get(ev)?.delete(fn);
            },
            emit(ev) {
                for (const fn of [...(listeners.get(ev) || [])]) {
                    fn();
                }
            },
            listenerCount(ev) {
                return listeners.get(ev)?.size || 0;
            },
        };

        let reloadImpl = async () => {
            throw new Error('transient reload failure');
        };
        const reloadCurrentChat = jest.fn(async () => reloadImpl());
        const fakeCtx = {
            characterId: 0,
            characters: [{ avatar: 'Alice.png', chat: 'chat_1' }],
            getCurrentChatId: () => 'chat_1',
            isGenerating: () => isGenerationInFlight(),
            get streamingProcessor() { return streamingProcessor; },
            reloadCurrentChat,
            eventSource: fakeEs,
            eventTypes: {
                GENERATION_ENDED: 'generation_ended',
            },
        };
        const baseOverrides = {
            getContext: () => fakeCtx,
            invalidateResourceReadsByPrefix: jest.fn(),
            invalidateFloorStateCache: jest.fn(),
            invalidateChatStateCache: jest.fn(),
        };

        // 1. reloadCurrentChat() throws during deferred flush -> activeFlushCount resets to 0, listeners unbind, next cycle works
        const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            setIsSendPress(true);
            await rehydrateMutations([{ domain: 'chat', target: 'Alice/chat_1', action: 'write' }], baseOverrides);
            expect(getPendingDeferredChatRehydrations()).toEqual(['Alice/chat_1']);

            setIsSendPress(false);
            await flushAsync();
            expect(reloadCurrentChat).toHaveBeenCalledTimes(1);
            expect(getPendingDeferredChatRehydrations()).toEqual([]);
            expect(fakeEs.listenerCount('generation_ended')).toBe(0);
        } finally {
            consoleErrorSpy.mockRestore();
        }

        // Subsequent deferred cycle is not deadlocked after the earlier exception
        let resolveSlowReload;
        reloadImpl = () => new Promise((resolve) => {
            resolveSlowReload = resolve;
        });

        // 2. While reloadCurrentChat() is suspended in flight, dispose({ clearQueue: true }) advances clearEpoch,
        //    and a new generation queues + settles before the old reload resolves -> must NOT lose the post-dispose flush signal!
        setIsSendPress(true);
        await rehydrateMutations([{ domain: 'chat', target: 'Alice/chat_1', action: 'write' }], baseOverrides);
        setIsSendPress(false);
        await flushAsync();
        expect(reloadCurrentChat).toHaveBeenCalledTimes(2);
        expect(typeof resolveSlowReload).toBe('function');

        disposeDeferredChatRehydrations({ clearQueue: true });

        reloadImpl = async () => {};
        setIsSendPress(true);
        await rehydrateMutations([{ domain: 'chat', target: 'Alice/chat_1', action: 'write' }], baseOverrides);
        expect(getPendingDeferredChatRehydrations()).toEqual(['Alice/chat_1']);
        // Settle the new generation while the previous epoch's slow reloadCurrentChat is still suspended
        setIsSendPress(false);
        expect(reloadCurrentChat).toHaveBeenCalledTimes(2);

        resolveSlowReload();
        await flushAsync();
        expect(reloadCurrentChat).toHaveBeenCalledTimes(3);
        expect(getPendingDeferredChatRehydrations()).toEqual([]);
        expect(fakeEs.listenerCount('generation_ended')).toBe(0);

        // 3. A queued flush microtask invalidated by dispose({ clearQueue: true }) in the same turn must NOT swallow
        //    a fresh flush microtask scheduled in the new epoch before the stale microtask drains
        setIsSendPress(true);
        await rehydrateMutations([{ domain: 'chat', target: 'Alice/chat_1', action: 'write' }], baseOverrides);

        // Queue new-epoch enqueue + generation settle continuations ahead of the stale flush microtask
        const nextEpochEnqueue = rehydrateMutations([{ domain: 'chat', target: 'Alice/chat_1', action: 'write' }], baseOverrides);
        const nextEpochSettle = Promise.resolve().then(() => {
            setIsSendPress(false);
        });
        // Schedule stale epoch flush microtask, then immediately dispose({ clearQueue: true }) synchronously
        fakeEs.emit('generation_ended');
        disposeDeferredChatRehydrations({ clearQueue: true });

        await Promise.all([nextEpochEnqueue, nextEpochSettle]);
        await flushAsync();
        expect(reloadCurrentChat).toHaveBeenCalledTimes(4);
        expect(getPendingDeferredChatRehydrations()).toEqual([]);
        expect(fakeEs.listenerCount('generation_ended')).toBe(0);
    });

    test('rehydrates global_state, quick_reply, preset delete, worldbook delete settingsDelta, and regex panel refresh', async () => {
        const removeDeletedPreset = jest.fn(async () => {});
        const refreshQuickReplySet = jest.fn(async () => {});
        const refreshRegexPanel = jest.fn();
        const deps = makeDeps({
            removeDeletedPreset,
            refreshQuickReplySet,
            refreshRegexPanel,
            eventTypes: {
                SETTINGS_UPDATED: 'settings_updated',
                PRESET_CHANGED: 'preset_changed',
                PRESET_DELETED: 'preset_deleted',
            },
        });

        const deltaOps = [{ op: 'replace', path: '/world_info_settings/world_info/globalSelect', value: [] }];
        const out = await rehydrateMutations([
            { domain: 'global_state', target: 'my_ns', action: 'write' },
            { domain: 'quick_reply', target: 'DefaultSet', action: 'write' },
            { domain: 'worldbook', target: 'LoreBookA', action: 'delete', settingsDelta: { operations: deltaOps } },
            { domain: 'preset', target: 'openai:OldPreset', action: 'delete' },
            { domain: 'regex:global', target: 'regex', action: 'write' },
        ], deps);

        expect(out.errors).toEqual([]);
        expect(deps.invalidateStateResources).toHaveBeenCalledWith('/api/state/get', {}, ['my_ns']);
        expect(deps.invalidateResourceReadsByPrefix).not.toHaveBeenCalledWith('/api/state/');
        expect(deps.invalidateResourceReadsByPrefix).toHaveBeenCalledWith('/api/quick-replies');
        expect(deps.invalidatePresetResourceReads).toHaveBeenCalledWith('openai', 'OldPreset');
        expect(deps.invalidatePresetListResourceReads).toHaveBeenCalledWith('openai');
        expect(deps.invalidatePresetStateCache).toHaveBeenCalledWith({ target: { apiId: 'openai', name: 'OldPreset' } });
        expect(refreshQuickReplySet).toHaveBeenCalledWith({ name: 'DefaultSet', action: 'write' });
        expect(deps.reconcileServerSettingsDelta).toHaveBeenCalledWith(deltaOps);
        expect(removeDeletedPreset).toHaveBeenCalledWith({ apiId: 'openai', name: 'OldPreset' });
        expect(deps.emitEvent).toHaveBeenCalledWith('preset_deleted', { apiId: 'openai', name: 'OldPreset' });
        expect(refreshRegexPanel).toHaveBeenCalledTimes(1);
    });

    test('always delegates worldbook eviction through deps.evictWorldInfoCache when provided', async () => {
        const evictWorldInfoCache = jest.fn(async () => {});
        const deps = makeDeps({ evictWorldInfoCache });
        await rehydrateMutations([
            { domain: 'worldbook', target: { name: 'LoreBookA' }, action: 'write' },
        ], deps);

        expect(evictWorldInfoCache).toHaveBeenCalledTimes(1);
        expect(evictWorldInfoCache).toHaveBeenCalledWith('LoreBookA');
        expect(deps.worldInfoCache.has('LoreBookA')).toBe(true);
    });

    test('rehydrates theme activation/edit, admin_config, WI/OpenAI settings deltas, comfy workflows, and skills without page reload', async () => {
        const sdApi = { refreshComfyWorkflows: jest.fn(async () => {}) };
        const wbApi = { notify: jest.fn() };
        const deps = makeDeps({
            getExtensionApi: jest.fn((name) => {
                if (name === 'sd') return sdApi;
                if (name === 'workbench') return wbApi;
                return null;
            }),
        });
        const themeDelta = [{ op: 'replace', path: '/power_user/theme', value: 'MyTheme' }];
        const wiDelta = [{ op: 'replace', path: '/world_info_settings/world_info_depth', value: 6 }];
        const oaiDelta = [{ op: 'replace', path: '/oai_settings/temp_openai', value: 0.9 }];

        const out = await rehydrateMutations([
            { domain: 'theme', target: { name: 'MyTheme', source: 'user' }, action: 'activate', settingsDelta: { operations: themeDelta } },
            { domain: 'settings', target: 'world_info', action: 'write', settingsDelta: { operations: wiDelta } },
            { domain: 'settings', target: 'chat_completion', action: 'write', settingsDelta: { operations: oaiDelta } },
            { domain: 'comfy_workflow', target: 'flux', action: 'write' },
            { domain: 'skill', target: 'workbench/demo/SKILL.md', action: 'write' },
            { domain: 'admin_config', target: 'config.yaml', action: 'write' },
        ], deps);

        expect(out.errors).toEqual([]);
        expect(deps.invalidateResourceReadsByPrefix).toHaveBeenCalledWith('/api/themes/');
        expect(deps.refreshTheme).toHaveBeenCalledWith({
            action: 'activate',
            name: 'MyTheme',
            newName: '',
            source: 'user',
        });
        expect(deps.refreshPowerUserUi).not.toHaveBeenCalled();
        expect(deps.refreshWorldInfoSettingsUi).toHaveBeenCalledWith(wiDelta);
        expect(deps.emitEvent).toHaveBeenCalledWith('worldinfo_settings_updated');
        expect(deps.refreshOpenAiSettingsUi).toHaveBeenCalledWith(oaiDelta);
        expect(sdApi.refreshComfyWorkflows).toHaveBeenCalledTimes(1);
        expect(wbApi.notify).toHaveBeenCalledTimes(1);
    });

    test('rehydrates memory_graph store reload and incremental vector sync', async () => {
        const deps = makeDeps();

        const out = await rehydrateMutations([
            {
                domain: 'memory_graph',
                target: { chatId: 'chat_1' },
                action: 'write',
                meta: { upsertedNodeIds: ['n1'], deletedNodeIds: ['n2'] },
            },
        ], deps);

        expect(out.errors).toEqual([]);
        expect(deps.invalidateFloorStateCache).toHaveBeenCalledWith('memory_graph');
        expect(deps.mgApi.reloadActiveStore).toHaveBeenCalledTimes(1);
        expect(deps.mgApi.syncVectorsForMutation).toHaveBeenCalledWith({
            upsertedNodeIds: ['n1'],
            deletedNodeIds: ['n2'],
        });
    });

    test('snapshots previousBody before getOneCharacter({ preserveChat: true }), refreshes open character editor, and emits CHARACTER_EDITED', async () => {
        let currentStoredBody = { temperature: 0.7, max_tokens: 512 };
        const getOneCharacter = jest.fn(async (_avatar, opts) => {
            expect(opts).toEqual({ preserveChat: true });
            currentStoredBody = { temperature: 1.15, max_tokens: 1024 };
        });
        const syncSavedCharacterBoundPreset = jest.fn(async () => {});
        const promptManagerRender = jest.fn();
        const selectSelectedCharacter = jest.fn();
        const emitEvent = jest.fn(async () => {});

        const fakeCtx = {
            characterId: 0,
            characters: [{ avatar: 'Alice.png', name: 'Alice' }],
            getOneCharacter,
            presets: {
                getSelected: () => ({ collection: 'openai', name: 'CardPreset', origin: { kind: 'character', avatar: 'Alice.png' } }),
                getStored: () => ({ body: currentStoredBody }),
            },
            eventTypes: { CHARACTER_EDITED: 'character_edited' },
        };

        // 1. bound_preset rehydration must pass distinct pre-refresh previousBody vs post-refresh body
        const boundOut = await rehydrateMutations(
            [{ domain: 'bound_preset', target: { avatar: 'Alice.png', name: 'CardPreset' }, action: 'write' }],
            {
                getContext: () => fakeCtx,
                invalidateCharacterResource: jest.fn(async () => {}),
                invalidateResourceReadsByPrefix: jest.fn(),
                openaiMod: {
                    getActiveCardBoundGhostSnapshot: () => ({ name: 'CardPreset', body: { temperature: 0.7, max_tokens: 512 } }),
                    syncSavedCharacterBoundPreset,
                    promptManager: { render: promptManagerRender },
                },
                selectSelectedCharacter,
                emitEvent,
            },
        );

        expect(boundOut.errors).toEqual([]);
        expect(getOneCharacter).toHaveBeenCalledWith('Alice.png', { preserveChat: true });
        expect(syncSavedCharacterBoundPreset).toHaveBeenCalledTimes(1);
        const syncCall = syncSavedCharacterBoundPreset.mock.calls[0][0];
        expect(syncCall.name).toBe('CardPreset');
        expect(syncCall.previousBody).not.toBe(syncCall.body);
        expect(syncCall.previousBody).toEqual({ temperature: 0.7, max_tokens: 512 });
        expect(syncCall.body).toEqual({ temperature: 1.15, max_tokens: 1024 });
        expect(promptManagerRender).toHaveBeenCalledWith(false);

        // 2. character rehydration calls getOneCharacter({ preserveChat: true }), refreshes editor inputs,
        //    syncs active bound preset, and emits CHARACTER_EDITED
        currentStoredBody = { temperature: 1.15, max_tokens: 1024 };
        getOneCharacter.mockImplementationOnce(async (_avatar, opts) => {
            expect(opts).toEqual({ preserveChat: true });
            currentStoredBody = { temperature: 1.4, max_tokens: 2048 };
        });

        const charOut = await rehydrateMutations(
            [{ domain: 'character', target: { avatar: 'Alice.png' }, action: 'write' }],
            {
                getContext: () => fakeCtx,
                invalidateCharacterResource: jest.fn(async () => {}),
                invalidateResourceReadsByPrefix: jest.fn(),
                openaiMod: {
                    getActiveCardBoundGhostSnapshot: () => ({ name: 'CardPreset', body: { temperature: 1.15, max_tokens: 1024 } }),
                    syncSavedCharacterBoundPreset,
                    promptManager: { render: promptManagerRender },
                },
                selectSelectedCharacter,
                emitEvent,
            },
        );

        expect(charOut.errors).toEqual([]);
        expect(selectSelectedCharacter).toHaveBeenCalledWith(0, { switchMenu: false });
        expect(syncSavedCharacterBoundPreset).toHaveBeenCalledTimes(2);
        expect(syncSavedCharacterBoundPreset.mock.calls[1][0]).toEqual({
            name: 'CardPreset',
            previousBody: { temperature: 1.15, max_tokens: 1024 },
            body: { temperature: 1.4, max_tokens: 2048 },
        });
        expect(emitEvent).toHaveBeenCalledWith('character_edited', { detail: { avatar: 'Alice.png' } });
    });

    test('rehydrates card_app, character lifecycle (create/rename/delete), worldbook rename, and moving_ui', async () => {
        const cardAppApi = {
            isActive: jest.fn(() => true),
            getCharId: jest.fn(() => 'Alice'),
            reloadCardApp: jest.fn(async () => {}),
        };
        const deps = makeDeps({
            getExtensionApi: jest.fn((name) => (name === 'card-app' ? cardAppApi : null)),
            getOpenWorldInfoEditorBook: jest.fn(() => 'NewBook'),
        });

        const out = await rehydrateMutations([
            { domain: 'card_app', target: { avatar: 'Alice.png', charId: 'Alice', path: 'index.html' }, action: 'write' },
            { domain: 'character', target: { avatar: 'Old.png', newAvatar: 'New.png' }, action: 'rename' },
            { domain: 'worldbook', target: { name: 'LoreBookA', newName: 'NewBook' }, action: 'rename' },
            { domain: 'moving_ui', target: 'Compact', action: 'write' },
        ], deps);

        expect(out.errors).toEqual([]);
        expect(deps.invalidateResourceReadsByPrefix).toHaveBeenCalledWith('/api/card-apps/');
        expect(cardAppApi.reloadCardApp).toHaveBeenCalledTimes(1);
        expect(deps.invalidateResourceReadsByPrefix).toHaveBeenCalledWith('/api/characters/');
        expect(deps.invalidateCharacterResource).toHaveBeenCalledWith('Old.png');
        expect(deps.invalidateCharacterResource).toHaveBeenCalledWith('New.png');
        expect(deps.refreshCharacterList).toHaveBeenCalledTimes(1);
        expect(deps.invalidateWorldInfoResourceReads).toHaveBeenCalledWith('LoreBookA');
        expect(deps.invalidateWorldInfoResourceReads).toHaveBeenCalledWith('NewBook');
        expect(deps.reloadWorldInfoEditor).toHaveBeenCalledWith('NewBook', false);
        expect(deps.invalidateResourceReadsByPrefix).toHaveBeenCalledWith('/api/moving-ui');
        expect(deps.refreshMovingUi).toHaveBeenCalledWith({ name: 'Compact', action: 'write' });
        expect(deps.emitEvent).toHaveBeenCalledWith('settings_updated');
    });

    test('applies chat embedded settingsDelta, preserves non-theme powerUserOps alongside theme mutations, refreshes user_avatar, and forwards syncVectors', async () => {
        const deps = makeDeps();
        const out = await rehydrateMutations([
            {
                domain: 'chat',
                target: { chatKey: 'Alice/chat1' },
                action: 'delete',
                settingsDelta: {
                    operations: [
                        { op: 'replace', path: '/user_avatar', value: 'hero.png' },
                        { op: 'replace', path: '/power_user/theme', value: 'Nocturne' },
                        { op: 'replace', path: '/power_user/font_scale', value: 1.25 },
                    ],
                },
            },
            { domain: 'theme', target: { name: 'Nocturne' }, action: 'activate' },
            { domain: 'memory_graph', target: { chatKey: 'Alice/chat1' }, action: 'delete', meta: { upsertedNodeIds: [], deletedNodeIds: [], syncVectors: true } },
        ], deps);

        expect(out.errors).toEqual([]);
        expect(deps.reconcileServerSettingsDelta).toHaveBeenCalledTimes(1);
        expect(deps.refreshUserAvatar).toHaveBeenCalledTimes(1);
        expect(deps.refreshPowerUserUi).toHaveBeenCalledWith([
            { op: 'replace', path: '/power_user/font_scale', value: 1.25 },
        ]);
        expect(deps.mgApi.syncVectorsForMutation).toHaveBeenCalledWith({
            upsertedNodeIds: [],
            deletedNodeIds: [],
            syncVectors: true,
        });
    });

    test('rehydrates fonts, backgrounds, avatars, and sprites asset mutations', async () => {
        const deps = makeDeps();
        const out = await rehydrateMutations([
            { domain: 'fonts', target: 'f_abc123', action: 'create' },
            { domain: 'backgrounds', target: 'scifi/deck.png', action: 'create' },
            { domain: 'avatars', target: 'player.png', action: 'create' },
            { domain: 'sprites', target: 'Alice', action: 'create' },
        ], deps);

        expect(out.errors).toEqual([]);
        expect(deps.invalidateResourceReadsByPrefix).toHaveBeenCalledWith('/api/fonts/');
        expect(deps.invalidateResourceReadsByPrefix).toHaveBeenCalledWith('/api/backgrounds/');
        expect(deps.invalidateResourceReadsByPrefix).toHaveBeenCalledWith('/api/avatars/');
        expect(deps.invalidateResourceReadsByPrefix).toHaveBeenCalledWith('/api/sprites/');
        expect(deps.refreshFonts).toHaveBeenCalledTimes(1);
        expect(deps.refreshBackgrounds).toHaveBeenCalledTimes(1);
        expect(deps.refreshAvatars).toHaveBeenCalledTimes(1);
    });
});

describe('ai-bridge WebSocket client protocol', () => {
    function createFakeSocketClass() {
        const instances = [];
        class FakeWebSocket {
            static CONNECTING = 0;
            static OPEN = 1;
            static CLOSED = 3;
            constructor(url, protocols) {
                this.url = url;
                this.protocols = protocols;
                this.readyState = FakeWebSocket.CONNECTING;
                this.sent = [];
                this.closed = false;
                instances.push(this);
            }
            send(frame) {
                this.sent.push(JSON.parse(frame));
            }
            close() {
                this.closed = true;
                this.readyState = FakeWebSocket.CLOSED;
                this.onclose?.({});
            }
            triggerOpen() {
                this.readyState = FakeWebSocket.OPEN;
                this.onopen?.({});
            }
            triggerMessage(payload) {
                this.onmessage?.({ data: JSON.stringify(payload) });
            }
        }
        return { FakeWebSocket, instances };
    }

    test('authenticates with /api/ws-ticket, sends hello/context_update, routes mutations, and handles RPC + cancel', async () => {
        const { FakeWebSocket, instances } = createFakeSocketClass();
        const listeners = new Map();
        const fakeEventSource = {
            on(ev, fn) {
                if (!listeners.has(ev)) listeners.set(ev, new Set());
                listeners.get(ev).add(fn);
            },
            off(ev, fn) {
                listeners.get(ev)?.delete(fn);
            },
            emit(ev) {
                for (const fn of listeners.get(ev) || []) fn();
            },
        };

        let activeChatId = 'chat-1';
        const rehydrate = jest.fn(async () => ({ applied: [], errors: [] }));
        const flushSettings = jest.fn(async () => {});
        const flushWorld = jest.fn(async () => {});
        let capturedSignal = null;
        let resolveSlowRpc = null;

        const dispatchRpc = jest.fn(async (action, params, { signal }) => {
            if (action === 'app_snapshot') {
                return { ok: true, refCount: 3, params };
            }
            if (action === 'slow_rpc') {
                capturedSignal = signal;
                return await new Promise((resolve, reject) => {
                    resolveSlowRpc = resolve;
                    signal.addEventListener('abort', () => {
                        const err = new Error('Cancelled');
                        err.code = 'aborted';
                        reject(err);
                    }, { once: true });
                });
            }
            throw new Error(`Unknown action: ${action}`);
        });

        const fetchFn = jest.fn(async (url) => {
            expect(url).toBe('/api/ws-ticket');
            return {
                ok: true,
                status: 200,
                json: async () => ({ ticket: 'tok_abc123' }),
            };
        });

        const client = createAiBridgeClient({
            WebSocketImpl: FakeWebSocket,
            fetchFn,
            getLocation: () => ({ protocol: 'https:', host: 'luker.local:8000' }),
            getHeaders: () => ({ 'X-CSRF-Token': 'csrf-1' }),
            getContext: () => ({
                characterId: 0,
                characters: [{ avatar: 'Alice.png', chat: activeChatId }],
                groupId: null,
                groups: [],
                getCurrentChatId: () => activeChatId,
                mainApi: 'openai',
                presets: {
                    getSelected: () => ({ collection: 'openai', name: 'StoryPreset', origin: { kind: 'global' } }),
                },
                eventSource: fakeEventSource,
                eventTypes: {
                    CHAT_CHANGED: 'chat_changed',
                    PRESET_CHANGED: 'preset_changed',
                    CHARACTER_EDITED: 'character_edited',
                    SETTINGS_UPDATED: 'settings_updated',
                },
                flushPendingSettingsSave: flushSettings,
            }),
            flushPendingWorldEntries: flushWorld,
            supportsImages: () => true,
            rehydrate,
            dispatchRpc,
        });

        await client.connect();
        expect(instances).toHaveLength(1);
        const ws = instances[0];
        expect(ws.url).toBe('wss://luker.local:8000/api/ai/ws-bridge');
        expect(ws.protocols).toEqual(['luker-ws-ticket.tok_abc123']);

        ws.triggerOpen();
        expect(client.isConnected()).toBe(true);
        expect(ws.sent[0]).toMatchObject({
            type: 'hello',
            tabId: client.getTabId(),
            context: {
                tabId: client.getTabId(),
                characterAvatar: 'Alice.png',
                groupId: null,
                chatId: 'chat-1',
                isGroup: false,
                presetRef: { apiId: 'openai', name: 'StoryPreset', origin: { kind: 'global' } },
                acceptsImages: true,
            },
        });
        expect(typeof ws.sent[0].context.focusedAt).toBe('number');

        // Pointer change triggers context_update
        activeChatId = 'chat-2';
        fakeEventSource.emit('chat_changed');
        expect(ws.sent[1]).toMatchObject({
            type: 'context_update',
            tabId: client.getTabId(),
            context: { chatId: 'chat-2' },
        });

        // ai_vfs_mutated routes to rehydrate
        const mutations = [{ domain: 'worldbook', target: { name: 'Lore' }, action: 'write' }];
        ws.triggerMessage({ type: 'ai_vfs_mutated', sourceTabId: 'other-tab', mutations });
        await flushAsync();
        expect(rehydrate).toHaveBeenCalledWith(mutations);

        // rpc_request succeeds and sends rpc_response
        ws.triggerMessage({ type: 'rpc_request', callId: 'c1', action: 'app_snapshot', params: { depth: 4 } });
        await flushAsync();
        expect(ws.sent.find((m) => m.type === 'rpc_response' && m.callId === 'c1')).toEqual({
            type: 'rpc_response',
            callId: 'c1',
            ok: true,
            result: { ok: true, refCount: 3, params: { depth: 4 } },
        });

        // rpc_cancel aborts in-flight RPC signal
        ws.triggerMessage({ type: 'rpc_request', callId: 'c2', action: 'slow_rpc', params: {} });
        await flushAsync();
        expect(capturedSignal).not.toBeNull();
        expect(capturedSignal.aborted).toBe(false);
        ws.triggerMessage({ type: 'rpc_cancel', callId: 'c2' });
        await flushAsync();
        expect(capturedSignal.aborted).toBe(true);
        expect(ws.sent.find((m) => m.type === 'rpc_response' && m.callId === 'c2')).toMatchObject({
            type: 'rpc_response',
            callId: 'c2',
            ok: false,
            code: 'aborted',
        });
        expect(typeof resolveSlowRpc).toBe('function');

        // flushPendingWrites flushes settings + world entries
        await client.flushPendingWrites();
        expect(flushSettings).toHaveBeenCalledTimes(1);
        expect(flushWorld).toHaveBeenCalledTimes(1);

        client.disconnect();
        expect(client.isConnected()).toBe(false);
    });

    test('guards duplicate sockets during CONNECTING and aborts socket creation if disconnect() runs during fetchTicket()', async () => {
        const { FakeWebSocket, instances } = createFakeSocketClass();

        // Case 1: concurrent connect() while socket is still in CONNECTING (readyState === 0)
        const fastFetch = jest.fn(async () => ({
            ok: true,
            status: 200,
            json: async () => ({ ticket: 'tok_connecting' }),
        }));
        const client1 = createAiBridgeClient({
            WebSocketImpl: FakeWebSocket,
            fetchFn: fastFetch,
            getLocation: () => ({ protocol: 'http:', host: 'localhost:8000' }),
            getHeaders: () => ({}),
            getContext: () => ({}),
        });

        await client1.connect();
        expect(instances).toHaveLength(1);
        expect(instances[0].readyState).toBe(FakeWebSocket.CONNECTING);

        // Second connect() while CONNECTING must reuse the in-flight socket, not open another
        await client1.connect();
        expect(instances).toHaveLength(1);
        expect(fastFetch).toHaveBeenCalledTimes(1);
        client1.disconnect();

        // Case 2: disconnect() called while fetchTicket() is still pending
        let resolveTicket;
        const slowFetch = jest.fn(() => new Promise((resolve) => {
            resolveTicket = () => resolve({
                ok: true,
                status: 200,
                json: async () => ({ ticket: 'tok_late' }),
            });
        }));
        const client2 = createAiBridgeClient({
            WebSocketImpl: FakeWebSocket,
            fetchFn: slowFetch,
            getLocation: () => ({ protocol: 'http:', host: 'localhost:8000' }),
            getHeaders: () => ({}),
            getContext: () => ({}),
        });

        const pendingConnect = client2.connect();
        client2.disconnect();
        resolveTicket();
        const connectedResult = await pendingConnect;

        expect(connectedResult).toBe(false);
        expect(instances).toHaveLength(1); // No new socket created after disconnect()
        expect(client2.isConnected()).toBe(false);
    });

    test('replies pong to server ping frames, tears down stale sockets, and checks Workbench slot media_inlining instead of RP chat setting', async () => {
        const { FakeWebSocket, instances } = createFakeSocketClass();
        const client = createAiBridgeClient({
            WebSocketImpl: FakeWebSocket,
            fetchFn: jest.fn(async () => ({
                ok: true,
                status: 200,
                json: async () => ({ ticket: 'tok_hb' }),
            })),
            getLocation: () => ({ protocol: 'http:', host: 'localhost:8000' }),
            getHeaders: () => ({}),
            staleThresholdMs: 60,
            staleCheckIntervalMs: 20,
            getContext: () => ({
                mainApi: 'openai',
                // Main RP chat has media_inlining: false, while Workbench slot uses a stored preset with media_inlining: true
                chatCompletionSettings: { media_inlining: false, chat_completion_source: 'openai' },
                extensionSettings: { workbench: { ai: { ask: { preset: 'WorkbenchVisionPreset' } } } },
                resolveTaskAi: () => ({ apiPresetName: '', llmPresetName: 'WorkbenchVisionPreset' }),
                presets: {
                    getStored: ({ name }) => (name === 'WorkbenchVisionPreset' ? { body: { media_inlining: true } } : null),
                },
            }),
        });

        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
        try {
            await client.connect();
            const ws = instances[0];
            ws.triggerOpen();

            // Workbench slot accepts images even though main RP chat disabled media_inlining
            expect(ws.sent[0].context.acceptsImages).toBe(true);

            // Server ping triggers immediate pong reply
            ws.triggerMessage({ type: 'ping', ts: 12345 });
            await flushAsync();
            expect(ws.sent.some((f) => f.type === 'pong' && f.ts === 12345)).toBe(true);

            // Stopping server frames past staleThresholdMs tears down zombie socket
            await jest.advanceTimersByTimeAsync(110);
            expect(ws.closed).toBe(true);
            expect(client.isConnected()).toBe(false);
        } finally {
            client.disconnect();
            jest.useRealTimers();
        }
    });

    test('late onclose from superseded socket never aborts in-flight RPCs or disconnects replacement socket', async () => {
        const instances = [];
        class DeferredCloseWebSocket {
            static CONNECTING = 0;
            static OPEN = 1;
            static CLOSED = 3;
            constructor(url, protocols) {
                this.url = url;
                this.protocols = protocols;
                this.readyState = DeferredCloseWebSocket.CONNECTING;
                this.sent = [];
                this.closed = false;
                instances.push(this);
            }
            send(frame) {
                this.sent.push(JSON.parse(frame));
            }
            close() {
                this.closed = true;
                this.readyState = DeferredCloseWebSocket.CLOSED;
                // Intentionally defer onclose to simulate a late browser close event from ws1 after ws2 is active
            }
            triggerOpen() {
                this.readyState = DeferredCloseWebSocket.OPEN;
                this.onopen?.({});
            }
            triggerMessage(payload) {
                this.onmessage?.({ data: JSON.stringify(payload) });
            }
            triggerClose() {
                this.readyState = DeferredCloseWebSocket.CLOSED;
                this.onclose?.({});
            }
        }

        let ws2Signal = null;
        let resolveWs2Rpc = null;
        const dispatchRpc = jest.fn(async (action, _params, { signal }) => {
            if (action === 'slow_ws2') {
                ws2Signal = signal;
                return await new Promise((resolve, reject) => {
                    resolveWs2Rpc = resolve;
                    signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
                });
            }
            return { ok: true };
        });

        const client = createAiBridgeClient({
            WebSocketImpl: DeferredCloseWebSocket,
            fetchFn: jest.fn(async () => ({
                ok: true,
                status: 200,
                json: async () => ({ ticket: `tok_${instances.length + 1}` }),
            })),
            getLocation: () => ({ protocol: 'http:', host: 'localhost:8000' }),
            getHeaders: () => ({}),
            staleThresholdMs: 40,
            staleCheckIntervalMs: 15,
            getContext: () => ({}),
            dispatchRpc,
        });

        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
        try {
            await client.connect();
            const ws1 = instances[0];
            ws1.triggerOpen();
            expect(client.isConnected()).toBe(true);

            // Stale monitor closes ws1 without ws1's onclose firing yet, then reconnect opens ws2
            await jest.advanceTimersByTimeAsync(80);
            expect(ws1.closed).toBe(true);
            await client.connect();
            expect(instances).toHaveLength(2);
            const ws2 = instances[1];
            ws2.triggerOpen();
            expect(client.isConnected()).toBe(true);

            // Start an in-flight RPC on ws2
            ws2.triggerMessage({ type: 'rpc_request', callId: 'call_ws2', action: 'slow_ws2', params: {} });
            await flushAsync();
            expect(ws2Signal).not.toBeNull();
            expect(ws2Signal.aborted).toBe(false);

            // Late onclose fires from superseded ws1 -> must be ignored completely
            ws1.triggerClose();
            await flushAsync();
            expect(client.isConnected()).toBe(true);
            expect(ws2Signal.aborted).toBe(false);

            // ws2 RPC completes normally
            resolveWs2Rpc({ ok: true, survived: true });
            await flushAsync();
            expect(ws2.sent.find((f) => f.type === 'rpc_response' && f.callId === 'call_ws2')).toEqual({
                type: 'rpc_response',
                callId: 'call_ws2',
                ok: true,
                result: { ok: true, survived: true },
            });
        } finally {
            client.disconnect();
            jest.useRealTimers();
        }
    });

    test('createAiBridgeClient replies response_too_large when an RPC response exceeds maxPayloadBytes without dropping socket or concurrent RPCs', async () => {
        const instances = [];
        class InMemoryWebSocket {
            static OPEN = 1;
            static CLOSED = 3;
            constructor() {
                this.readyState = InMemoryWebSocket.OPEN;
                this.sent = [];
                this.closed = false;
                instances.push(this);
            }
            send(raw) {
                this.sent.push(JSON.parse(raw));
            }
            close() {
                this.closed = true;
                this.readyState = InMemoryWebSocket.CLOSED;
                this.onclose?.({});
            }
        }

        let finishConcurrent;
        const concurrentGate = new Promise((resolve) => { finishConcurrent = resolve; });

        const client = createAiBridgeClient({
            maxPayloadBytes: 2048,
            staleCheckIntervalMs: 0,
            WebSocketImpl: InMemoryWebSocket,
            fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ ticket: 'tok_1' }) }),
            getLocation: () => ({ protocol: 'http:', host: '127.0.0.1:8000' }),
            getHeaders: () => ({}),
            getContext: () => ({}),
            dispatchRpc: async (action) => {
                if (action === 'huge_capture') return { blob: 'X'.repeat(8192) };
                if (action === 'concurrent_op') {
                    await concurrentGate;
                    return { ok: true };
                }
                return { echo: action };
            },
        });

        await client.connect();
        expect(typeof client.getTabId()).toBe('string');
        expect(client.getTabId().length).toBeGreaterThan(0);
        const ws = instances[0];
        ws.onopen?.({});

        ws.onmessage?.({ data: JSON.stringify({ type: 'rpc_request', callId: 'c_concurrent', action: 'concurrent_op', params: {} }) });
        ws.onmessage?.({ data: JSON.stringify({ type: 'rpc_request', callId: 'c_huge', action: 'huge_capture', params: {} }) });
        await new Promise((resolve) => setImmediate(resolve));

        expect(ws.closed).toBe(false);
        expect(ws.sent.find((f) => f.callId === 'c_huge')).toMatchObject({
            type: 'rpc_response',
            callId: 'c_huge',
            ok: false,
            code: 'response_too_large',
        });

        finishConcurrent();
        await new Promise((resolve) => setImmediate(resolve));
        expect(ws.sent.find((f) => f.callId === 'c_concurrent')).toEqual({
            type: 'rpc_response',
            callId: 'c_concurrent',
            ok: true,
            result: { ok: true },
        });
        client.disconnect();
    });
});
