import { afterEach, describe, expect, jest, test } from '@jest/globals';

import {
    attachDiffPatchTests,
    attachObjectPatchTests,
    buildDiffablePatchOperations,
    buildObjectPatchOperations,
    buildObjectPatchOperationsAsync,
    decodeJsonPointerSegment,
    getJsonPointerValue,
    normalizeJsonObject,
} from '../../public/scripts/lib/object-patch-worker.js';
import { fingerprintJsonValue } from '../../public/scripts/lib/json-fingerprint.js';
import { applyJsonPatch } from '../../src/storage/repositories/json-patch.js';
import {
    buildChatMessagePatchOperations,
    buildChatMetadataPatchOperations,
    buildChatMetadataPatchOperationsAsync,
    createChatStateClient,
    extractTopMessageIndexFromPath,
    getChatMessageMutationMeta,
} from '../../public/scripts/chats/state-client.js';
import {
    createChatPersistenceController,
    createTargetBoundDebouncedSave,
    executeGroupChatSaveAttempt,
    formatPatchOpPreview,
    validateChatWriteAcknowledgement,
} from '../../public/scripts/chats/persistence.js';
import { createMessagesApi } from '../../public/scripts/messages-core.js';
import { createChatIntegrityStore } from '../../public/scripts/lib/chat-integrity-recovery.js';
import { createBeforeUnloadCoordinator } from '../../public/scripts/lib/before-unload-coordinator.js';
import {
    appRuntimeState,
    resetAllRuntimeStores,
    setActiveChatSaveContext,
    setCharacters,
    setChat,
    setChatMetadata,
    setChatSaving,
    setMainApi,
    setName2,
    setThisChid,
} from '../../public/scripts/state/index.js';

function createJsonResponse(body, { status = 200, statusText = 'OK' } = {}) {
    const serialized = JSON.stringify(body);
    const makeResponse = () => ({
        ok: status >= 200 && status < 300,
        status,
        statusText,
        json: async () => JSON.parse(serialized),
        text: async () => serialized,
        clone: () => makeResponse(),
    });
    return makeResponse();
}

function createTestHost(overrides = {}) {
    resetAllRuntimeStores();
    const initial = {
        chat: overrides.chat ?? [{ mes: 'hi', is_user: true, is_system: false }],
        chatMetadata: overrides.chatMetadata ?? { integrity: 'int-1' },
        characters: overrides.characters ?? [{ avatar: 'Alice.png', chat: 'chat-1', name: 'Alice' }],
        thisChid: Object.hasOwn(overrides, 'thisChid') ? overrides.thisChid : 0,
        selectedGroup: overrides.selectedGroup ?? null,
        groups: overrides.groups ?? [],
        mainApi: overrides.mainApi ?? 'openai',
        presetNames: overrides.presetNames ?? ['Default', 'Renamed'],
        selectedPresetName: overrides.selectedPresetName ?? 'Default',
        emittedEvents: [],
        toasts: [],
        invalidations: [],
        floorVarOps: [],
        metadataSaveCount: 0,
        chatConditionalSaveCount: 0,
        ...overrides.state,
    };

    setChat(initial.chat);
    setChatMetadata(initial.chatMetadata);
    setCharacters(initial.characters);
    setThisChid(initial.thisChid);
    setMainApi(initial.mainApi);

    const state = {
        get chat() { return appRuntimeState.chatSession.chat; },
        set chat(v) { setChat(v); },
        get chatMetadata() { return appRuntimeState.chatSession.chat_metadata; },
        set chatMetadata(v) { setChatMetadata(v); },
        get characters() { return appRuntimeState.characterCatalog.characters; },
        set characters(v) { setCharacters(v); },
        get thisChid() { return appRuntimeState.characterCatalog.this_chid; },
        set thisChid(v) { setThisChid(v); },
        selectedGroup: initial.selectedGroup,
        groups: initial.groups,
        get mainApi() { return appRuntimeState.generationRuntime.main_api; },
        set mainApi(v) { setMainApi(v); },
        presetNames: initial.presetNames,
        selectedPresetName: initial.selectedPresetName,
        emittedEvents: initial.emittedEvents,
        toasts: initial.toasts,
        invalidations: initial.invalidations,
        floorVarOps: initial.floorVarOps,
        metadataSaveCount: initial.metadataSaveCount,
        chatConditionalSaveCount: initial.chatConditionalSaveCount,
    };

    const presetManager = {
        getAllPresets: () => state.presetNames,
        getSelectedPresetName: () => state.selectedPresetName,
        resolvePresetName: (name) => state.presetNames.find((item) => item.toLowerCase() === String(name).toLowerCase()) || name,
    };

    const host = {
        getSelectedGroup: () => state.selectedGroup,
        getGroups: () => state.groups,
        getCharacterName: (character) => character?.name || '',
        getPresetManager: () => presetManager,
        getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        loadGroupChat: jest.fn(async () => []),
        ensureMessageMediaIsArray: jest.fn((message) => message),
        saveMetadataDebounced: jest.fn(() => { state.metadataSaveCount += 1; }),
        pushFloorVarOp: jest.fn((messageId, op) => { state.floorVarOps.push({ messageId, op }); }),
        saveChatConditional: jest.fn(async () => { state.chatConditionalSaveCount += 1; }),
        eventSource: {
            emit: jest.fn((type, payload) => { state.emittedEvents.push({ type, payload }); }),
        },
        event_types: { CHAT_WRITE_CONFLICT: 'CHAT_WRITE_CONFLICT' },
        toastr: {
            warning: jest.fn((message, title, opts) => { state.toasts.push({ message, title, opts }); }),
        },
        t: (strings, ...values) => strings.reduce((acc, part, idx) => acc + part + (idx < values.length ? values[idx] : ''), ''),
        readStateEnvelope: jest.fn(async () => ({ data: null })),
        invalidateStateResources: jest.fn(async (...args) => { state.invalidations.push(args); }),
        fetchImpl: jest.fn(async () => createJsonResponse({ ok: true })),
        ...overrides.host,
    };

    return { state, host, client: createChatStateClient(host) };
}

afterEach(() => {
    resetAllRuntimeStores();
});

describe('object-patch-worker leaf', () => {
    test('normalizes JSON objects and resolves JSON pointer segments', () => {
        expect(normalizeJsonObject({ a: 1, dropped: undefined })).toEqual({ a: 1 });
        expect(normalizeJsonObject(['not-object'])).toEqual({});
        expect(decodeJsonPointerSegment('a~1b~0c')).toBe('a/b~c');
        expect(getJsonPointerValue({ 'a/b': [{ x: 42 }] }, '/a~1b/0/x')).toEqual({ found: true, value: 42 });
        expect(getJsonPointerValue({ arr: [1] }, '/arr/-')).toEqual({ found: false, value: undefined });
        expect(attachDiffPatchTests({ a: 1 }, [{ op: 'replace', path: '/a', value: 2 }])).toEqual([
            { op: 'test', path: '/a', value: expect.anything() },
            { op: 'replace', path: '/a', value: 2 },
        ]);
        expect(attachObjectPatchTests({ a: 1, b: 2 }, [
            { op: 'replace', path: '/a', value: 3 },
            { op: 'remove', path: '/b' },
        ])).toEqual([
            { op: 'test', path: '/a', value: expect.anything() },
            { op: 'replace', path: '/a', value: 3 },
            { op: 'test', path: '/b', value: expect.anything() },
            { op: 'remove', path: '/b' },
        ]);
    });

    test('buildObjectPatchOperations attaches test guards and caps large diffs with full replace', () => {
        const guarded = buildObjectPatchOperations({ a: 1, keep: true }, { a: 2, keep: true });
        expect(guarded).toEqual([
            { op: 'test', path: '/a', value: expect.anything() },
            { op: 'replace', path: '/a', value: 2 },
        ]);

        const capped = buildObjectPatchOperations(
            { a: 1, b: 2, c: 3 },
            { a: 10, b: 20, c: 30 },
            { maxOperations: 2 },
        );
        expect(capped).toEqual([
            { op: 'replace', path: '', value: { a: 10, b: 20, c: 30 } },
        ]);

        expect(buildObjectPatchOperations({ a: 1 }, null)).toEqual([]);
    });

    test('buildObjectPatchOperationsAsync preserves attachTests and returns guarded RFC 6902 ops', async () => {
        const guarded = await buildObjectPatchOperationsAsync({ name: 'old' }, { name: 'new' });
        expect(guarded).toEqual([
            { op: 'test', path: '/name', value: expect.anything() },
            { op: 'replace', path: '/name', value: 'new' },
        ]);

        const unguarded = await buildObjectPatchOperationsAsync(
            { name: 'old', keep: true },
            { name: 'new', keep: true },
            { attachTests: false },
        );
        expect(unguarded).toEqual([
            { op: 'replace', path: '/name', value: 'new' },
        ]);
    });

    test('buildDiffablePatchOperations handles attachTests and maxOperations uniformly for objects and arrays', () => {
        const unguardedObjectOps = buildDiffablePatchOperations(
            { a: 1, keep: true },
            { a: 2, keep: true },
            { attachTests: false },
        );
        expect(unguardedObjectOps).toEqual([
            { op: 'replace', path: '/a', value: 2 },
        ]);

        const guardedArrayOps = buildDiffablePatchOperations(
            [{ mes: 'old' }],
            [{ mes: 'new' }],
            { attachTests: true },
        );
        expect(guardedArrayOps).toEqual([
            { op: 'test', path: '/0/mes', value: expect.anything() },
            { op: 'replace', path: '/0/mes', value: 'new' },
        ]);

        const unguardedArrayOps = buildDiffablePatchOperations(
            [{ mes: 'old' }],
            [{ mes: 'new' }],
            { attachTests: false },
        );
        expect(unguardedArrayOps).toEqual([
            { op: 'replace', path: '/0/mes', value: 'new' },
        ]);

        const cappedArrayOps = buildDiffablePatchOperations(
            [{ mes: 'a' }, { mes: 'b' }],
            [{ mes: 'x' }, { mes: 'y' }],
            { maxOperations: 1, attachTests: false },
        );
        expect(cappedArrayOps).toEqual([
            { op: 'replace', path: '', value: [{ mes: 'x' }, { mes: 'y' }] },
        ]);
    });

    test('emits compact hashed test ops for large replaced strings and removed objects compatible with server applyJsonPatch', () => {
        const hugeOld = 'const data = "' + 'a'.repeat(100_000) + '";';
        const hugeNew = hugeOld + '//1';
        const removedEntry = { id: 'entry-1', body: 'b'.repeat(50_000) };
        const initial = {
            extension_settings: {
                scripts: [{ id: 's1', content: hugeOld }, removedEntry],
            },
        };
        const next = {
            extension_settings: {
                scripts: [{ id: 's1', content: hugeNew }],
            },
        };

        const operations = buildObjectPatchOperations(initial, next, {
            maxOperations: 4000,
            attachTests: true,
        });

        const testOps = operations.filter(op => op.op === 'test');
        expect(testOps).toEqual([
            { op: 'test', path: '/extension_settings/scripts/0/content', hash: fingerprintJsonValue(hugeOld) },
            { op: 'test', path: '/extension_settings/scripts/1', hash: fingerprintJsonValue(removedEntry) },
        ]);
        expect(JSON.stringify(operations).length).toBeLessThan(hugeNew.length + 1000);
        expect(applyJsonPatch(initial, operations)).toEqual(next);
    });
});

describe('chats state-client pure helpers', () => {
    test('extractTopMessageIndexFromPath and getChatMessageMutationMeta compute expected positions', () => {
        expect(extractTopMessageIndexFromPath('/2/extra/key')).toBe(2);
        expect(extractTopMessageIndexFromPath('/-/mes')).toBeNull();
        expect(extractTopMessageIndexFromPath('2/mes')).toBeNull();

        const messages = [
            { is_user: true, is_system: false },
            { is_user: false, is_system: true },
            { is_user: false, is_system: false },
        ];
        expect(getChatMessageMutationMeta(2, messages)).toEqual({
            messageId: 2,
            playableSeq: 2,
            assistantSeq: 1,
            isUser: false,
            isAssistant: true,
            isSystem: false,
        });
        expect(getChatMessageMutationMeta(9, messages)).toBeNull();
    });

    test('buildChatMessagePatchOperations and buildChatMetadataPatchOperations exclude integrity and attach guards', async () => {
        const previousMessages = [{ mes: 'hello', extra: {} }];
        const nextMessages = [{ mes: 'world', extra: { dropped: undefined } }];
        const messageOps = await buildChatMessagePatchOperations(previousMessages, nextMessages);
        expect(messageOps).toEqual([
            { op: 'test', path: '/0', value: { mes: 'hello', extra: {} } },
            { op: 'replace', path: '/0/mes', value: 'world' },
        ]);

        const syncMetaOps = buildChatMetadataPatchOperations(
            { integrity: 'old', title: 'before' },
            { integrity: 'new', title: 'after' },
        );
        const asyncMetaOps = await buildChatMetadataPatchOperationsAsync(
            { integrity: 'old', title: 'before' },
            { integrity: 'new', title: 'after' },
        );
        expect(syncMetaOps).toEqual([
            { op: 'test', path: '/title', value: expect.anything() },
            { op: 'replace', path: '/title', value: 'after' },
        ]);
        expect(asyncMetaOps).toEqual(syncMetaOps);
    });
});

describe('createChatStateClient', () => {
    test('manages targets, cloned snapshots, force-overwrite flags, integrity updates, and FIFO write serialization', async () => {
        const { state, client } = createTestHost();
        const target = client.resolveChatStateTarget();
        expect(target).toEqual({
            is_group: false,
            avatar_url: 'Alice.png',
            file_name: 'chat-1',
            char_name: 'Alice',
        });
        expect(client.isActiveChatStateTarget(target)).toBe(true);

        const initialMessages = [{ mes: 'first' }];
        client.seedChatMessageSnapshot(target, initialMessages);
        initialMessages[0].mes = 'mutated';
        expect(client.getChatMessageSnapshot(target)).toEqual([{ mes: 'first' }]);

        client.seedChatMetadataSnapshot(target, { integrity: 'int-1', note: 'saved' });
        client.applyIntegrityFromWritePayloadToTarget({ integrity: 'int-2' }, target, state.chatMetadata);
        expect(state.chatMetadata.integrity).toBe('int-2');

        client.markTargetForForceOverwriteOnNextSave(target, 'snapshot-409-recovery');
        expect(client.hasPendingForceOverwrite(target)).toBe(true);
        expect(client.consumePendingForceOverwrite(target)).toBe('snapshot-409-recovery');
        expect(client.hasPendingForceOverwrite(target)).toBe(false);

        const order = [];
        const p1 = client.runSerializedChatWrite(async () => {
            order.push('start-1');
            await Promise.resolve();
            order.push('fail-1');
            throw new Error('boom');
        });
        const p2 = client.runSerializedChatWrite(async () => {
            order.push('start-2');
            order.push('end-2');
            return 'ok-2';
        });

        await expect(p1).rejects.toThrow('boom');
        await expect(p2).resolves.toBe('ok-2');
        expect(order).toEqual(['start-1', 'fail-1', 'start-2', 'end-2']);
    });

    test('performs chat state CRUD including 409 retry on patchChatState', async () => {
        let serverState = { count: 1 };
        let patchAttempts = 0;
        const { host, client } = createTestHost({
            host: {
                readStateEnvelope: jest.fn(async () => ({ data: { ...serverState } })),
                fetchImpl: jest.fn(async (url, init) => {
                    if (url === '/api/chats/state/patch') {
                        patchAttempts += 1;
                        if (patchAttempts === 1) {
                            serverState = { count: 2 };
                            return createJsonResponse({ error: 'conflict' }, { status: 409, statusText: 'Conflict' });
                        }
                        const body = JSON.parse(init.body);
                        const replaceOp = body.operations.find((op) => op.op === 'replace' && op.path === '/count');
                        if (replaceOp) {
                            serverState = { count: replaceOp.value };
                        }
                        return createJsonResponse({ ok: true });
                    }
                    if (url === '/api/chats/state/delete') {
                        serverState = null;
                        return createJsonResponse({ ok: true });
                    }
                    throw new Error(`Unexpected URL: ${url}`);
                }),
            },
        });

        const getRes = await client.getChatState('my-plugin');
        expect(getRes).toEqual({ ok: true, state: { count: 1 } });

        const patchRes = await client.patchChatState('my-plugin', [{ op: 'replace', path: '/count', value: 3 }]);
        expect(patchRes).toEqual({ ok: true });
        expect(patchAttempts).toBe(2);
        expect(serverState).toEqual({ count: 3 });

        const updateRes = await client.updateChatState(
            'my-plugin',
            (current) => ({ count: current.count + 1 }),
            { asyncDiff: false },
        );
        expect(updateRes).toEqual({ ok: true, state: { count: 4 }, updated: true });
        expect(serverState).toEqual({ count: 4 });

        const longReducerFailure = `boom: ${'corrupted_commit_detail_'.repeat(8)}`;
        const thrownUpdateRes = await client.updateChatState('my-plugin', () => {
            throw new Error(longReducerFailure);
        });
        expect(thrownUpdateRes).toEqual({
            ok: false,
            reason: 'VALIDATION_ARGS',
            hint: `reducer threw: ${longReducerFailure}`,
        });

        const deleteRes = await client.deleteChatState('my-plugin');
        expect(deleteRes).toEqual({ ok: true });
        expect(host.fetchImpl).toHaveBeenCalledWith(
            '/api/chats/state/delete',
            expect.objectContaining({ method: 'POST' }),
        );
    });

    test('performs preset state CRUD, deleteAllPresetState, and renamePresetStateTarget', async () => {
        const calls = [];
        const { client } = createTestHost({
            host: {
                readStateEnvelope: jest.fn(async () => ({ data: { enabled: true } })),
                fetchImpl: jest.fn(async (url, init) => {
                    calls.push({ url, body: JSON.parse(init.body) });
                    return createJsonResponse({ ok: true });
                }),
            },
        });

        expect(await client.getPresetState('ext')).toEqual({ ok: true, state: { enabled: true } });
        expect(await client.patchPresetState('ext', [{ op: 'replace', path: '/enabled', value: false }])).toEqual({ ok: true });
        expect(await client.deleteAllPresetState({ apiId: 'openai', name: 'default' })).toEqual({ ok: true });
        expect(await client.renamePresetStateTarget(
            { apiId: 'openai', name: 'default' },
            { apiId: 'openai', name: 'renamed' },
        )).toBe(true);

        expect(calls.map((c) => c.url)).toEqual([
            '/api/presets/state/patch',
            '/api/presets/state/delete-all',
            '/api/presets/state/rename',
        ]);
        expect(calls[1].body).toEqual({ apiId: 'openai', name: 'Default' });
        expect(calls[2].body).toEqual({ apiId: 'openai', oldName: 'Default', newName: 'Renamed' });
    });

    test('resolveChatWriteConflictForTarget handles integrity rotation, snapshot recovery, and corrupted server snapshots', async () => {
        const { state, client } = createTestHost({
            host: {
                fetchImpl: jest.fn(async (url) => {
                    if (url === '/api/chats/get') {
                        return createJsonResponse([
                            { chat_metadata: { integrity: 'int-server' } },
                            { mes: 'server-version' },
                        ]);
                    }
                    throw new Error(`Unexpected URL: ${url}`);
                }),
            },
        });
        const target = client.resolveChatStateTarget();

        client.seedChatMessageSnapshot(target, [{ mes: 'client-version' }]);
        const integrityRes = await client.resolveChatWriteConflictForTarget(
            createJsonResponse({ error: 'integrity', current_integrity: 'int-server' }, { status: 409 }),
            target,
            state.chatMetadata,
            0,
            { endpoint: '/api/chats/patch', opSummary: 'replace /0/mes', sentIntegrity: 'int-1' },
        );
        expect(integrityRes).toBe('integrity');
        expect(state.chatMetadata.integrity).toBe('int-server');
        expect(client.getChatMessageSnapshot(target)).toBeNull();
        expect(client.hasPendingForceOverwrite(target)).toBe(false);
        expect(state.emittedEvents[0].type).toBe('CHAT_WRITE_CONFLICT');

        client.seedChatMessageSnapshot(target, [{ mes: 'client-version' }]);
        const snapshotRes = await client.resolveChatWriteConflictForTarget(
            createJsonResponse({ error: 'snapshot' }, { status: 409 }),
            target,
            state.chatMetadata,
            0,
            { endpoint: '/api/chats/patch' },
        );
        expect(snapshotRes).toBe('snapshot');
        expect(client.consumePendingForceOverwrite(target)).toBe('snapshot-409-recovery');

        const corruptedHost = createTestHost({
            host: {
                fetchImpl: jest.fn(async () => createJsonResponse({ corrupted: true }, { status: 500 })),
            },
        });
        const corruptedTarget = corruptedHost.client.resolveChatStateTarget();
        corruptedHost.client.seedChatMessageSnapshot(corruptedTarget, [{ mes: 'local' }]);
        const corruptedRes = await corruptedHost.client.resolveChatWriteConflictForTarget(
            createJsonResponse({ error: 'snapshot' }, { status: 409 }),
            corruptedTarget,
            corruptedHost.state.chatMetadata,
            0,
            { endpoint: '/api/chats/patch' },
        );
        expect(corruptedRes).toBe('snapshot');
        expect(corruptedHost.client.hasPendingForceOverwrite(corruptedTarget)).toBe(false);
    });
});

function createPersistenceHarness(overrides = {}) {
    resetAllRuntimeStores();
    const initial = {
        chat: overrides.chat ?? [{ mes: 'hi', is_user: true, is_system: false }],
        chatMetadata: overrides.chatMetadata ?? { integrity: 'int-1' },
        characters: overrides.characters ?? [{ avatar: 'Alice.png', chat: 'chat-1', name: 'Alice' }],
        thisChid: Object.hasOwn(overrides, 'thisChid') ? overrides.thisChid : 0,
        selectedGroup: overrides.selectedGroup ?? null,
        groups: overrides.groups ?? [],
        name2: overrides.name2 ?? 'Alice',
        isChatSaving: overrides.isChatSaving ?? false,
        activeChatSaveContext: overrides.activeChatSaveContext ?? null,
        transitionInProgress: overrides.transitionInProgress ?? false,
        chatLoadFailed: overrides.chatLoadFailed ?? false,
        chatSavesPaused: overrides.chatSavesPaused ?? false,
        emittedEvents: [],
        toasts: { error: [], info: [], warning: [] },
        requests: [],
        ...overrides.state,
    };

    setChat(initial.chat);
    setChatMetadata(initial.chatMetadata);
    setCharacters(initial.characters);
    setThisChid(initial.thisChid);
    setName2(initial.name2);
    setChatSaving(initial.isChatSaving);
    setActiveChatSaveContext(initial.activeChatSaveContext);
    setMainApi('openai');

    const state = {
        get chat() { return appRuntimeState.chatSession.chat; },
        set chat(v) { setChat(v); },
        get chatMetadata() { return appRuntimeState.chatSession.chat_metadata; },
        set chatMetadata(v) { setChatMetadata(v); },
        get characters() { return appRuntimeState.characterCatalog.characters; },
        set characters(v) { setCharacters(v); },
        get thisChid() { return appRuntimeState.characterCatalog.this_chid; },
        set thisChid(v) { setThisChid(v); },
        selectedGroup: initial.selectedGroup,
        groups: initial.groups,
        get name2() { return appRuntimeState.chatSession.name2; },
        set name2(v) { setName2(v); },
        get isChatSaving() { return appRuntimeState.chatSession.isChatSaving; },
        set isChatSaving(v) { setChatSaving(v); },
        get activeChatSaveContext() { return appRuntimeState.chatSession.activeChatSaveContext; },
        set activeChatSaveContext(v) { setActiveChatSaveContext(v); },
        transitionInProgress: initial.transitionInProgress,
        chatLoadFailed: initial.chatLoadFailed,
        chatSavesPaused: initial.chatSavesPaused,
        emittedEvents: initial.emittedEvents,
        toasts: initial.toasts,
        requests: initial.requests,
    };

    const getActiveTarget = () => {
        if (state.selectedGroup) {
            const group = state.groups.find((entry) => String(entry?.id || '') === String(state.selectedGroup));
            return group?.chat_id ? { is_group: true, id: group.chat_id } : null;
        }
        const character = state.characters[state.thisChid];
        if (!character?.avatar || !character?.chat) {
            return null;
        }
        return {
            is_group: false,
            avatar_url: character.avatar,
            file_name: character.chat,
            char_name: character.name || '',
        };
    };

    const chatIntegrityStore = createChatIntegrityStore({
        getActiveTarget,
        getLiveChatMetadata: () => state.chatMetadata,
    });

    const toastr = {
        error: jest.fn((message, title, opts) => { state.toasts.error.push({ message, title, opts }); }),
        info: jest.fn((message, title, opts) => { state.toasts.info.push({ message, title, opts }); }),
        warning: jest.fn((message, title, opts) => { state.toasts.warning.push({ message, title, opts }); }),
    };
    const t = (strings, ...values) => strings.reduce((acc, part, idx) => acc + part + (idx < values.length ? values[idx] : ''), '');

    const defaultFetch = jest.fn(async (url, init) => {
        state.requests.push({ url, init, body: typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body });
        return createJsonResponse({ ok: true, integrity: 'int-next' });
    });

    const stateClient = createChatStateClient({
        chatIntegrityStore,
        getSelectedGroup: () => state.selectedGroup,
        getGroups: () => state.groups,
        getCharacterName: (character) => character?.name || '',
        getPresetManager: () => ({ getAllPresets: () => [], getSelectedPresetName: () => '', resolvePresetName: (n) => n }),
        getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        loadGroupChat: overrides.loadGroupChat ?? jest.fn(async () => []),
        ensureMessageMediaIsArray: (msg) => msg,
        saveMetadataDebounced: jest.fn(),
        pushFloorVarOp: jest.fn(),
        saveChatConditional: jest.fn(async () => {}),
        eventSource: { emit: jest.fn((type, payload) => { state.emittedEvents.push({ type, payload }); }) },
        event_types: { CHAT_WRITE_CONFLICT: 'CHAT_WRITE_CONFLICT' },
        toastr,
        t,
        fetchImpl: overrides.fetchImpl ?? defaultFetch,
    });

    const compressRequest = overrides.compressRequest ?? jest.fn(async (req) => ({ ...req, _compressed: true }));
    const waitUntilCondition = overrides.waitUntilCondition ?? jest.fn(async (predicate) => {
        if (!predicate()) {
            throw new Error('timeout');
        }
    });
    const isEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b);

    const persistenceHost = {
        chatIntegrityStore,
        getSelectedGroup: () => state.selectedGroup,
        getGroups: () => state.groups,
        getCurrentChatId: () => state.selectedGroup
            ? (state.groups.find((entry) => String(entry?.id || '') === String(state.selectedGroup))?.chat_id || '')
            : (state.characters[state.thisChid]?.chat || ''),
        getCharacterName: (character) => character?.name || '',
        getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        cancelDebouncedChatSave: overrides.cancelDebouncedChatSave ?? jest.fn(),
        isChatTransitionInProgress: () => state.transitionInProgress,
        isChatLoadFailed: () => state.chatLoadFailed,
        isChatSavesPaused: () => state.chatSavesPaused,
        resolveChatStateTarget: stateClient.resolveChatStateTarget,
        rememberChatMessageSnapshot: stateClient.rememberChatMessageSnapshot,
        rememberChatMetadataSnapshot: stateClient.rememberChatMetadataSnapshot,
        getChatMessageSnapshot: stateClient.getChatMessageSnapshot,
        refreshSnapshotIntegrityFromActiveLive: stateClient.refreshSnapshotIntegrityFromActiveLive,
        refreshChatWriteSnapshotsFromServer: stateClient.refreshChatWriteSnapshotsFromServer,
        applyIntegrityFromWritePayloadToTarget: stateClient.applyIntegrityFromWritePayloadToTarget,
        invalidateChatWriteSnapshot: stateClient.invalidateChatWriteSnapshot,
        resolveChatWriteConflictForTarget: stateClient.resolveChatWriteConflictForTarget,
        consumePendingForceOverwrite: stateClient.consumePendingForceOverwrite,
        applyOrRefreshConflictSnapshot: stateClient.applyOrRefreshConflictSnapshot,
        applyServerChatSnapshot: stateClient.applyServerChatSnapshot,
        runSerializedChatWrite: stateClient.runSerializedChatWrite,
        saveGroupChat: overrides.saveGroupChat ?? jest.fn(async () => true),
        saveTokenCacheDebounced: jest.fn(),
        saveItemizedPromptsDebounced: jest.fn(),
        compressRequest,
        waitUntilCondition,
        isEqual,
        toastr,
        t,
        fetchImpl: overrides.fetchImpl ?? defaultFetch,
        ...overrides.host,
    };

    const controller = createChatPersistenceController(persistenceHost);
    return {
        state,
        chatIntegrityStore,
        stateClient,
        controller,
        persistenceHost,
        toastr,
        compressRequest,
        waitUntilCondition,
        fetchImpl: persistenceHost.fetchImpl,
    };
}

function createGroupSaveParams(overrides = {}) {
    const groups = overrides.groups ?? [{ id: 'g-1', chat_id: 'gc-1' }];
    const chat = overrides.chat ?? [{ mes: 'hello', is_user: false }];
    const chatMetadata = overrides.chatMetadata ?? { integrity: 'g-int-1' };
    const target = { is_group: true, id: 'gc-1' };
    const store = createChatIntegrityStore({
        getActiveTarget: () => target,
        getLiveChatMetadata: () => chatMetadata,
    });
    const toastr = {
        error: jest.fn(),
        warning: jest.fn(),
    };
    const t = (strings, ...values) => strings.reduce((acc, part, idx) => acc + part + (idx < values.length ? values[idx] : ''), '');
    const defaultFetch = jest.fn(async () => createJsonResponse({ ok: true, integrity: 'g-int-2' }));

    const params = {
        groupId: 'g-1',
        shouldSaveGroup: false,
        force: false,
        retryAttempt: 0,
        context: null,
        groups,
        chat,
        chatMetadata,
        getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        loadGroupChat: jest.fn(async () => []),
        editGroup: jest.fn(async () => {}),
        seedChatMetadataSnapshot: store.rememberMetadataSnapshot,
        seedChatMessageSnapshot: store.rememberMessageSnapshot,
        getChatMetadataSnapshot: store.getMetadataSnapshot,
        getChatMessageSnapshot: store.getMessageSnapshot,
        buildChatMetadataPatchOperationsAsync,
        buildChatMessagePatchOperations,
        applyIntegrityFromWritePayloadToTarget: store.applyIntegrityFromWritePayloadToTarget,
        consumePendingForceOverwrite: store.consumePendingForceOverwrite,
        refreshSnapshotIntegrityFromActiveLive: store.refreshSnapshotIntegrityFromActiveLive,
        resolveChatWriteConflictForTarget: jest.fn(async () => 'none'),
        invalidateChatWriteSnapshot: store.invalidateWriteSnapshot,
        isChatTransitionInProgress: () => false,
        toastr,
        t,
        fetchImpl: defaultFetch,
        ...overrides.params,
    };

    return { params, store, target, chat, chatMetadata, toastr };
}

describe('chats persistence helpers', () => {
    test('formatPatchOpPreview previews up to three operations and counts remainder', () => {
        expect(formatPatchOpPreview([])).toBe('');
        expect(formatPatchOpPreview([
            { op: 'replace', path: '/0/mes', value: 'x' },
            { op: 'remove', path: '/1' },
        ])).toBe('replace /0/mes, remove /1');
        expect(formatPatchOpPreview([
            { op: 'test', path: '/0' },
            { op: 'replace', path: '/0/mes' },
            { op: 'add', path: '/1' },
            { op: 'remove', path: '/2' },
            { op: 'replace', path: '/3/mes' },
        ])).toBe('test /0, replace /0/mes, add /1, +2 more');
    });

    test('validateChatWriteAcknowledgement validates { ok: true, integrity } and toggles useGenericSaveToast', async () => {
        await expect(validateChatWriteAcknowledgement(createJsonResponse({ ok: true, integrity: '  int-9  ' })))
            .resolves.toEqual({ ok: true, integrity: '  int-9  ' });

        await expect(validateChatWriteAcknowledgement(createJsonResponse({ ok: true, integrity: '   ' })))
            .rejects.toMatchObject({ message: 'Invalid chat write acknowledgement' });

        try {
            await validateChatWriteAcknowledgement(createJsonResponse({ ok: false, integrity: 'int-9' }));
            throw new Error('should have thrown');
        } catch (error) {
            expect(error.message).toBe('Invalid chat write acknowledgement');
            expect(error.useGenericSaveToast).toBeUndefined();
        }

        try {
            await validateChatWriteAcknowledgement(
                { ok: true, json: async () => { throw new SyntaxError('bad json'); } },
                { useGenericSaveToast: true },
            );
            throw new Error('should have thrown');
        } catch (error) {
            expect(error.message).toBe('Invalid chat write acknowledgement');
            expect(error.useGenericSaveToast).toBe(true);
        }
    });
});

describe('executeGroupChatSaveAttempt', () => {
    test('patch path seeds snapshot pre-await with takeOwnership and applies returned integrity', async () => {
        let resolveFetch;
        const fetchPromise = new Promise((resolve) => { resolveFetch = resolve; });
        const requests = [];
        let snapshotDuringFetch = null;
        let snapshotRefMatchesContext = false;

        const contextMessages = [{ mes: 'updated', is_user: false }];
        const { params, store, target, chatMetadata } = createGroupSaveParams({
            chat: [{ mes: 'updated', is_user: false }],
            params: {
                shouldSaveGroup: true,
                context: {
                    groupId: 'g-1',
                    target: { is_group: true, id: 'gc-1' },
                    metadataSnapshot: { integrity: 'g-int-1' },
                    messagesSnapshot: contextMessages,
                },
                fetchImpl: jest.fn(async (url, init) => {
                    requests.push({ url, body: JSON.parse(init.body) });
                    snapshotDuringFetch = store.getMessageSnapshot(target);
                    snapshotRefMatchesContext = store.getRawMessageSnapshot(target) === contextMessages;
                    contextMessages[0].mes = 'mutated-during-await';
                    return await fetchPromise;
                }),
            },
        });
        store.rememberMessageSnapshot(target, [{ mes: 'original', is_user: false }]);
        store.rememberMetadataSnapshot(target, { integrity: 'g-int-1' });

        const savePromise = executeGroupChatSaveAttempt(params);
        await Promise.resolve();
        await Promise.resolve();

        expect(requests).toHaveLength(1);
        expect(requests[0].url).toBe('/api/chats/group/patch');
        expect(snapshotDuringFetch).toEqual([{ mes: 'updated', is_user: false }]);
        expect(snapshotRefMatchesContext).toBe(true);

        resolveFetch(createJsonResponse({ ok: true, integrity: 'g-int-2' }));
        await expect(savePromise).resolves.toBe(true);
        expect(chatMetadata.integrity).toBe('g-int-2');
        expect(store.getMetadataSnapshot(target).integrity).toBe('g-int-2');
        expect(params.editGroup).toHaveBeenCalledWith('g-1', false, false);
    });

    test('zero message diffs falls to /api/chats/group/meta/patch or no-ops when metadata unchanged', async () => {
        const unchanged = createGroupSaveParams({
            chat: [{ mes: 'same' }],
            chatMetadata: { integrity: 'g-int-1', note: 'v1' },
        });
        unchanged.store.rememberMessageSnapshot(unchanged.target, [{ mes: 'same' }]);
        unchanged.store.rememberMetadataSnapshot(unchanged.target, { integrity: 'g-int-1', note: 'v1' });
        await expect(executeGroupChatSaveAttempt(unchanged.params)).resolves.toBe(true);
        expect(unchanged.params.fetchImpl).not.toHaveBeenCalled();

        const requests = [];
        const metaChanged = createGroupSaveParams({
            chat: [{ mes: 'same' }],
            chatMetadata: { integrity: 'g-int-1', note: 'v2' },
            params: {
                fetchImpl: jest.fn(async (url, init) => {
                    requests.push({ url, body: JSON.parse(init.body) });
                    return createJsonResponse({ ok: true, integrity: 'g-int-meta' });
                }),
            },
        });
        metaChanged.store.rememberMessageSnapshot(metaChanged.target, [{ mes: 'same' }]);
        metaChanged.store.rememberMetadataSnapshot(metaChanged.target, { integrity: 'g-int-1', note: 'v1' });
        await expect(executeGroupChatSaveAttempt(metaChanged.params)).resolves.toBe(true);
        expect(requests).toHaveLength(1);
        expect(requests[0].url).toBe('/api/chats/group/meta/patch');
        expect(metaChanged.chatMetadata.integrity).toBe('g-int-meta');
    });

    test('patch 409 enters conflict resolution directly without blind /api/chats/group/save fallback and retries once after loadGroupChat', async () => {
        const requests = [];
        let patchAttempts = 0;
        const { params, store, target, chatMetadata } = createGroupSaveParams({
            chat: [{ mes: 'new-content' }],
            chatMetadata: { integrity: 'g-int-1' },
            params: {
                loadGroupChat: jest.fn(async () => [
                    { chat_metadata: { integrity: 'g-int-server' } },
                    { mes: 'server-content' },
                ]),
                resolveChatWriteConflictForTarget: jest.fn(async (response, conflictTarget, metadata, retryAttempt) => {
                    if (response.status === 409 && retryAttempt === 0) {
                        return 'integrity';
                    }
                    return 'none';
                }),
                fetchImpl: jest.fn(async (url, init) => {
                    requests.push({ url, body: JSON.parse(init.body) });
                    if (url === '/api/chats/group/patch') {
                        patchAttempts += 1;
                        if (patchAttempts === 1) {
                            return createJsonResponse({ error: 'integrity' }, { status: 409 });
                        }
                        return createJsonResponse({ ok: true, integrity: 'g-int-server' });
                    }
                    throw new Error(`Unexpected URL: ${url}`);
                }),
            },
        });
        store.rememberMessageSnapshot(target, [{ mes: 'old-content' }]);
        store.rememberMetadataSnapshot(target, { integrity: 'g-int-1' });

        await expect(executeGroupChatSaveAttempt(params)).resolves.toBe(true);
        expect(requests.map((r) => r.url)).toEqual([
            '/api/chats/group/patch',
            '/api/chats/group/patch',
        ]);
        expect(params.resolveChatWriteConflictForTarget).toHaveBeenCalledTimes(1);
        expect(params.loadGroupChat).toHaveBeenCalledTimes(1);
        expect(requests[1].body.integrity).toBe('g-int-server');
        expect(chatMetadata.integrity).toBe('g-int-server');
    });

    test('invalid group ack throws plain Error without useGenericSaveToast', async () => {
        const { params, store, target } = createGroupSaveParams({
            chat: [{ mes: 'new' }],
            params: {
                fetchImpl: jest.fn(async () => createJsonResponse({ ok: true, integrity: '' })),
            },
        });
        store.rememberMessageSnapshot(target, [{ mes: 'old' }]);
        store.rememberMetadataSnapshot(target, { integrity: 'g-int-1' });

        try {
            await executeGroupChatSaveAttempt(params);
            throw new Error('should have thrown');
        } catch (error) {
            expect(error.message).toBe('Invalid chat write acknowledgement');
            expect(error.useGenericSaveToast).toBeUndefined();
        }
    });
});

describe('createChatPersistenceController', () => {
    test('solo saveChat uses /api/chats/patch and on patch 409 immediately resolves conflict and recursively retries', async () => {
        const requests = [];
        let patchAttempts = 0;
        const harness = createPersistenceHarness({
            chat: [{ mes: 'edited' }],
            chatMetadata: { integrity: 'int-1' },
            fetchImpl: jest.fn(async (url, init) => {
                requests.push({ url, body: typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body });
                if (url === '/api/chats/patch') {
                    patchAttempts += 1;
                    if (patchAttempts === 1) {
                        return createJsonResponse({ error: 'integrity', current_integrity: 'int-server' }, { status: 409 });
                    }
                    return createJsonResponse({ ok: true, integrity: 'int-2' });
                }
                if (url === '/api/chats/get') {
                    return createJsonResponse([
                        { chat_metadata: { integrity: 'int-server' } },
                        { mes: 'before' },
                    ]);
                }
                throw new Error(`Unexpected URL: ${url}`);
            }),
        });
        const target = harness.stateClient.resolveChatStateTarget();
        harness.stateClient.seedChatMessageSnapshot(target, [{ mes: 'before' }]);
        harness.stateClient.seedChatMetadataSnapshot(target, { integrity: 'int-1' });

        await harness.controller.saveChat();

        expect(requests.map((r) => r.url)).toEqual([
            '/api/chats/patch',
            '/api/chats/get',
            '/api/chats/patch',
        ]);
        expect(requests[2].body.integrity).toBe('int-server');
        expect(harness.state.chatMetadata.integrity).toBe('int-2');
        expect(harness.compressRequest).not.toHaveBeenCalled();
    });

    test('zero-op solo save delegates to metadata patch or no-ops without hitting full save', async () => {
        const requests = [];
        const harness = createPersistenceHarness({
            chat: [{ mes: 'same' }],
            chatMetadata: { integrity: 'int-1', title: 'updated-title' },
            fetchImpl: jest.fn(async (url, init) => {
                requests.push({ url, body: JSON.parse(init.body) });
                return createJsonResponse({ ok: true, integrity: 'int-meta' });
            }),
        });
        const target = harness.stateClient.resolveChatStateTarget();
        harness.stateClient.seedChatMessageSnapshot(target, [{ mes: 'same' }]);
        harness.stateClient.seedChatMetadataSnapshot(target, { integrity: 'int-1', title: 'old-title' });

        await harness.controller.saveChat();
        expect(requests.map((r) => r.url)).toEqual(['/api/chats/meta/patch']);
        expect(harness.state.chatMetadata.integrity).toBe('int-meta');
        expect(harness.compressRequest).not.toHaveBeenCalled();

        requests.length = 0;
        await harness.controller.saveChat();
        expect(requests).toHaveLength(0);
    });

    test('full solo /api/chats/save uses compressRequest and sets ackError.useGenericSaveToast = true on invalid ack', async () => {
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const harness = createPersistenceHarness({
            chat: [{ mes: 'full-save' }],
            chatMetadata: { integrity: 'int-1' },
            fetchImpl: jest.fn(async () => createJsonResponse({ ok: true, integrity: '' })),
        });
        const target = harness.stateClient.resolveChatStateTarget();
        harness.stateClient.seedChatMessageSnapshot(target, [{ mes: 'initial' }]);

        try {
            await harness.controller.saveChat({ force: true });

            expect(harness.compressRequest).toHaveBeenCalledTimes(1);
            expect(harness.fetchImpl).toHaveBeenCalledWith(
                '/api/chats/save',
                expect.objectContaining({ _compressed: true, method: 'POST' }),
            );
            expect(errorSpy).toHaveBeenCalledTimes(1);
            expect(errorSpy.mock.calls[0][0]).toMatchObject({
                message: 'Invalid chat write acknowledgement',
                useGenericSaveToast: true,
            });
            expect(harness.toastr.error).toHaveBeenCalledWith(
                'Check the server connection and reload the page to prevent data loss.',
                'Chat could not be saved',
            );
            expect(harness.stateClient.getChatMessageSnapshot(target)).toBeNull();
        } finally {
            errorSpy.mockRestore();
        }
    });

    test('appendChatMessages and patchChatMessages route solo and group writes and update integrity', async () => {
        const solo = createPersistenceHarness({
            chat: [{ mes: 'm0' }],
            chatMetadata: { integrity: 's-1' },
            fetchImpl: jest.fn(async (url, init) => {
                solo.state.requests.push({ url, body: JSON.parse(init.body) });
                if (url === '/api/chats/append') {
                    return createJsonResponse({ ok: true, appended: 1, integrity: 's-2' });
                }
                if (url === '/api/chats/patch') {
                    return createJsonResponse({ ok: true, integrity: 's-3' });
                }
                throw new Error(`Unexpected URL: ${url}`);
            }),
        });
        const soloTarget = solo.stateClient.resolveChatStateTarget();
        solo.stateClient.seedChatMessageSnapshot(soloTarget, [{ mes: 'm0' }]);

        await expect(solo.controller.appendChatMessages([{ mes: 'm1', is_user: true }])).resolves.toBe(true);
        expect(solo.state.chatMetadata.integrity).toBe('s-2');
        await expect(solo.controller.patchChatMessages([{ op: 'replace', path: '/0/mes', value: 'm0-edited' }])).resolves.toBe(true);
        expect(solo.state.chatMetadata.integrity).toBe('s-3');
        expect(solo.state.requests.map((r) => r.url)).toEqual(['/api/chats/append', '/api/chats/patch']);

        const group = createPersistenceHarness({
            selectedGroup: 'g-1',
            groups: [{ id: 'g-1', chat_id: 'gc-1' }],
            chat: [{ mes: 'gm0' }],
            chatMetadata: { integrity: 'g-1' },
            fetchImpl: jest.fn(async (url, init) => {
                group.state.requests.push({ url, body: JSON.parse(init.body) });
                if (url === '/api/chats/group/append') {
                    return createJsonResponse({ ok: true, appended: 1, integrity: 'g-2' });
                }
                if (url === '/api/chats/group/patch') {
                    return createJsonResponse({ ok: true, integrity: 'g-3' });
                }
                throw new Error(`Unexpected URL: ${url}`);
            }),
        });
        const groupTarget = group.stateClient.resolveChatStateTarget();
        // Uninitialized group snapshot must decline append so caller performs full save.
        await expect(group.controller.appendChatMessages([{ mes: 'gm1' }])).resolves.toBe(false);
        expect(group.state.requests).toHaveLength(0);

        group.stateClient.seedChatMessageSnapshot(groupTarget, [{ mes: 'gm0' }]);
        await expect(group.controller.appendChatMessages([{ mes: 'gm1' }])).resolves.toBe(true);
        expect(group.state.chatMetadata.integrity).toBe('g-2');
        await expect(group.controller.patchChatMessages([{ op: 'replace', path: '/0/mes', value: 'gm0-edited' }])).resolves.toBe(true);
        expect(group.state.chatMetadata.integrity).toBe('g-3');
        expect(group.state.requests.map((r) => r.url)).toEqual(['/api/chats/group/append', '/api/chats/group/patch']);
    });

    test('shouldBlockChatSwitchWhileSaving and waitForChatSwitchAvailability track live isChatSaving and activeChatSaveContext', async () => {
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const harness = createPersistenceHarness({
            waitUntilCondition: jest.fn(async (predicate) => {
                if (predicate()) return;
                throw new Error('timeout');
            }),
        });

        try {
            expect(harness.controller.shouldBlockChatSwitchWhileSaving()).toBe(false);

            harness.state.isChatSaving = true;
            harness.state.activeChatSaveContext = null;
            expect(harness.controller.shouldBlockChatSwitchWhileSaving()).toBe(true);
            await expect(harness.controller.waitForChatSwitchAvailability()).resolves.toBe(false);
            expect(harness.toastr.info).toHaveBeenCalledTimes(1);

            harness.state.activeChatSaveContext = { kind: 'character' };
            expect(harness.controller.shouldBlockChatSwitchWhileSaving()).toBe(false);
            await expect(harness.controller.waitForChatSwitchAvailability()).resolves.toBe(true);
            await expect(harness.controller.waitForChatSwitchAvailability({ requireCompletedSave: true })).resolves.toBe(false);

            harness.state.isChatSaving = false;
            await expect(harness.controller.waitForChatSwitchAvailability({ requireCompletedSave: true })).resolves.toBe(true);
        } finally {
            warnSpy.mockRestore();
        }
    });

    test('resolves globalThis.fetch dynamically when fetchImpl is omitted on host', async () => {
        const originalFetch = globalThis.fetch;
        const initialFetch = jest.fn(async () => {
            throw new Error('initial globalThis.fetch should not be captured eagerly');
        });
        const replacementCalls = [];
        let integrityCounter = 1;
        const replacementFetch = jest.fn(async (url) => {
            replacementCalls.push(url);
            integrityCounter += 1;
            if (url === '/api/chats/append') {
                return createJsonResponse({ ok: true, appended: 1, integrity: `dyn-${integrityCounter}` });
            }
            return createJsonResponse({ ok: true, integrity: `dyn-${integrityCounter}` });
        });

        try {
            globalThis.fetch = initialFetch;
            const harness = createPersistenceHarness({
                chat: [{ mes: 'm0' }],
                chatMetadata: { integrity: 'dyn-1' },
                host: { fetchImpl: undefined },
            });
            const target = harness.stateClient.resolveChatStateTarget();
            harness.stateClient.seedChatMessageSnapshot(target, [{ mes: 'm0' }]);
            harness.stateClient.seedChatMetadataSnapshot(target, { integrity: 'dyn-1' });

            // Replace globalThis.fetch after controller creation.
            globalThis.fetch = replacementFetch;

            await expect(harness.controller.appendChatMessages([{ mes: 'm1', is_user: true }])).resolves.toBe(true);
            await expect(harness.controller.patchChatMessages([{ op: 'replace', path: '/0/mes', value: 'm0-patched' }])).resolves.toBe(true);
            harness.state.chatMetadata.title = 'updated';
            await expect(harness.controller.saveChatMetadata()).resolves.toBe(true);
            await harness.controller.saveChat({ force: true });

            expect(initialFetch).not.toHaveBeenCalled();
            expect(replacementCalls).toEqual([
                '/api/chats/append',
                '/api/chats/patch',
                '/api/chats/meta/patch',
                '/api/chats/save',
            ]);
        } finally {
            globalThis.fetch = originalFetch;
        }
    });

    test('positional saveChat arguments target the requested chat file, merge metadata, slice at mesId, and preserve active chat integrity', async () => {
        const traceSpy = jest.spyOn(console, 'trace').mockImplementation(() => {});
        const requests = [];
        let branchSaveSeq = 0;
        const harness = createPersistenceHarness({
            chat: [
                { mes: 'm0', is_user: true },
                { mes: 'm1', is_user: false },
                { mes: 'm2', is_user: true },
                { mes: 'm3', is_user: false },
            ],
            chatMetadata: { integrity: 'int-active-1', base_note: 'keep' },
            compressRequest: jest.fn(async (req) => req),
            fetchImpl: jest.fn(async (url, init) => {
                const body = JSON.parse(init.body);
                requests.push({ url, body });
                branchSaveSeq += 1;
                return createJsonResponse({ ok: true, integrity: `int-branch-${branchSaveSeq}` });
            }),
        });
        const activeTarget = harness.stateClient.resolveChatStateTarget();
        harness.stateClient.seedChatMessageSnapshot(activeTarget, harness.state.chat);
        harness.stateClient.seedChatMetadataSnapshot(activeTarget, { integrity: 'int-active-1', base_note: 'keep' });

        try {
            await harness.controller.saveChat('my_branch', { branch_note: 'b1' }, 1);

            expect(requests).toHaveLength(1);
            expect(requests[0].url).toBe('/api/chats/save');
            expect(requests[0].body.file_name).toBe('my_branch');
            expect(requests[0].body.chat[0].chat_metadata).toEqual({
                base_note: 'keep',
                branch_note: 'b1',
            });
            expect(requests[0].body.chat.slice(1)).toEqual([
                { mes: 'm0', is_user: true },
                { mes: 'm1', is_user: false },
            ]);
            expect(harness.state.chatMetadata.integrity).toBe('int-active-1');
            expect(harness.stateClient.getChatMessageSnapshot(activeTarget)).toHaveLength(4);
            expect(harness.stateClient.getChatMetadataSnapshot(activeTarget)).toEqual({
                integrity: 'int-active-1',
                base_note: 'keep',
            });

            const branchTarget = {
                is_group: false,
                avatar_url: 'Alice.png',
                file_name: 'my_branch',
                char_name: 'Alice',
            };
            expect(harness.stateClient.getChatMessageSnapshot(branchTarget)).toEqual([
                { mes: 'm0', is_user: true },
                { mes: 'm1', is_user: false },
            ]);
            expect(harness.stateClient.getChatMetadataSnapshot(branchTarget)).toEqual({
                base_note: 'keep',
                branch_note: 'b1',
                integrity: 'int-branch-1',
            });

            // Follow-up positional save to the same branch uses incremental patch with the branch's own integrity.
            await harness.controller.saveChat('my_branch', { branch_note: 'b2' }, 2);

            expect(requests).toHaveLength(2);
            expect(requests[1].url).toBe('/api/chats/patch');
            expect(requests[1].body.file_name).toBe('my_branch');
            expect(requests[1].body.integrity).toBe('int-branch-1');
            expect(requests[1].body.chat_metadata).toEqual({
                base_note: 'keep',
                branch_note: 'b2',
                integrity: 'int-branch-1',
            });
            expect(harness.state.chatMetadata.integrity).toBe('int-active-1');
        } finally {
            traceSpy.mockRestore();
        }
    });

    test('saveChat honors explicit options.chatData with mesId slicing without overwriting active chat when chatName differs', async () => {
        const requests = [];
        const harness = createPersistenceHarness({
            chat: [{ mes: 'live-0' }, { mes: 'live-1' }],
            chatMetadata: { integrity: 'int-live-1', live_meta: true },
            compressRequest: jest.fn(async (req) => req),
            fetchImpl: jest.fn(async (url, init) => {
                requests.push({ url, body: JSON.parse(init.body) });
                return createJsonResponse({ ok: true, integrity: `int-resp-${requests.length}` });
            }),
        });
        const activeTarget = harness.stateClient.resolveChatStateTarget();
        harness.stateClient.seedChatMessageSnapshot(activeTarget, harness.state.chat);
        harness.stateClient.seedChatMetadataSnapshot(activeTarget, { integrity: 'int-live-1', live_meta: true });

        const customChatData = [
            { mes: 'custom-0', is_user: true },
            { mes: 'custom-1', is_user: false },
            { mes: 'custom-2', is_user: true },
        ];

        await harness.controller.saveChat({
            chatName: 'snapshot_branch',
            withMetadata: { snapshot_tag: 'v1' },
            mesId: 1,
            chatData: customChatData,
        });

        expect(requests).toHaveLength(1);
        expect(requests[0].url).toBe('/api/chats/save');
        expect(requests[0].body.file_name).toBe('snapshot_branch');
        expect(requests[0].body.chat[0].chat_metadata).toEqual({
            live_meta: true,
            snapshot_tag: 'v1',
        });
        expect(requests[0].body.chat.slice(1)).toEqual([
            { mes: 'custom-0', is_user: true },
            { mes: 'custom-1', is_user: false },
        ]);
        expect(harness.state.chatMetadata.integrity).toBe('int-live-1');

        // Saving explicit chatData onto the active chat itself updates the active chat and rotates active integrity.
        await harness.controller.saveChat({
            chatData: customChatData,
            mesId: 0,
        });

        expect(requests).toHaveLength(2);
        expect(requests[1].body.file_name).toBe('chat-1');
        expect(harness.state.chatMetadata.integrity).toBe('int-resp-2');
        expect(harness.stateClient.getChatMessageSnapshot(activeTarget)).toEqual([
            { mes: 'custom-0', is_user: true },
        ]);
    });

    test('appendChatMessages collects all deduplicated luker_generation_id values without truncating at 8', async () => {
        const debugSpy = jest.spyOn(console, 'debug').mockImplementation(() => {});
        const harness = createPersistenceHarness({
            chat: [{ mes: 'm0' }],
            chatMetadata: { integrity: 's-1' },
            fetchImpl: jest.fn(async () => createJsonResponse({ ok: true, appended: 12, integrity: 's-2' })),
        });
        const target = harness.stateClient.resolveChatStateTarget();
        harness.stateClient.seedChatMessageSnapshot(target, [{ mes: 'm0' }]);

        const twelveMessages = Array.from({ length: 12 }, (_, idx) => ({
            mes: `msg-${idx}`,
            extra: { luker_generation_id: `gen-${idx + 1}` },
        }));

        try {
            await expect(harness.controller.appendChatMessages(twelveMessages)).resolves.toBe(true);
            const appendLog = debugSpy.mock.calls.find(([tag, payload]) => tag === '[ChatWrite]' && Array.isArray(payload?.generation_ids));
            expect(appendLog).toBeDefined();
            expect(appendLog[1].generation_ids).toEqual(
                Array.from({ length: 12 }, (_, idx) => `gen-${idx + 1}`),
            );
        } finally {
            debugSpy.mockRestore();
        }
    });

    test('synchronizes live isChatSaving and beforeUnload warning across all persistence entrypoints and overlapping saves', async () => {
        const gates = [];
        const gateWaiters = new Map();
        const waitForGate = (index) => {
            if (gates.length > index) {
                return Promise.resolve(gates[index]);
            }
            const waiter = Promise.withResolvers();
            gateWaiters.set(index, waiter.resolve);
            return waiter.promise;
        };
        let integritySeq = 1;
        const harness = createPersistenceHarness({
            chat: [{ mes: 'm0', is_user: true }],
            chatMetadata: { integrity: 'int-1', note: 'v1' },
            compressRequest: jest.fn(async (req) => req),
            fetchImpl: jest.fn((url, init) => {
                const gate = Promise.withResolvers();
                const index = gates.length;
                const entry = { url, body: JSON.parse(init.body), ...gate };
                gates.push(entry);
                const notify = gateWaiters.get(index);
                if (notify) {
                    gateWaiters.delete(index);
                    notify(entry);
                }
                return gate.promise;
            }),
        });
        const target = harness.stateClient.resolveChatStateTarget();
        harness.stateClient.seedChatMessageSnapshot(target, [{ mes: 'm0', is_user: true }]);
        harness.stateClient.seedChatMetadataSnapshot(target, { integrity: 'int-1', note: 'v1' });

        const beforeUnload = createBeforeUnloadCoordinator({
            hasUnloadGuard: () => false,
            isGenerationActive: () => false,
            hasActiveMessageEdit: () => false,
            getSendTextareaValue: () => '',
            isChatSaving: () => harness.state.isChatSaving,
            hasPendingChatSaveTimeout: () => false,
            cancelTtsPlay: () => {},
            getStreamingProcessor: () => null,
            isStreamingRecoverable: () => false,
            flushTokenCacheSave: () => {},
            flushItemizedPromptsSave: () => {},
            saveChatConditional: (...args) => harness.controller.saveChatConditional(...args),
        });

        const nextAck = (extra = {}) => {
            integritySeq += 1;
            return createJsonResponse({ ok: true, integrity: `int-${integritySeq}`, ...extra });
        };

        // 1. Direct appendChatMessages
        const appendPromise = harness.controller.appendChatMessages([{ mes: 'm1', is_user: false }]);
        expect(harness.state.isChatSaving).toBe(true);
        expect(beforeUnload.shouldWarnBeforeUnload()).toBe(true);
        expect(harness.controller.shouldBlockChatSwitchWhileSaving()).toBe(true);
        (await waitForGate(0)).resolve(nextAck({ appended: 1 }));
        await expect(appendPromise).resolves.toBe(true);
        expect(harness.state.isChatSaving).toBe(false);
        expect(beforeUnload.shouldWarnBeforeUnload()).toBe(false);

        // 2. Direct patchChatMessages
        const patchPromise = harness.controller.patchChatMessages([{ op: 'replace', path: '/0/mes', value: 'm0-edited' }]);
        expect(harness.state.isChatSaving).toBe(true);
        expect(beforeUnload.shouldWarnBeforeUnload()).toBe(true);
        (await waitForGate(1)).resolve(nextAck());
        await expect(patchPromise).resolves.toBe(true);
        expect(harness.state.isChatSaving).toBe(false);

        // 3. Direct saveChatMetadata
        const metaPromise = harness.controller.saveChatMetadata({ note: 'v2' });
        expect(harness.state.isChatSaving).toBe(true);
        expect(beforeUnload.shouldWarnBeforeUnload()).toBe(true);
        (await waitForGate(2)).resolve(nextAck());
        await expect(metaPromise).resolves.toBe(true);
        expect(harness.state.isChatSaving).toBe(false);

        // 4. Direct saveChat in-flight + overlapping saveChatConditional + overlapping saveMetadata
        const directSavePromise = harness.controller.saveChat({ force: true });
        const gate3 = await waitForGate(3);
        harness.state.chat.push({ mes: 'm2', is_user: true });
        const conditionalSavePromise = harness.controller.saveChatConditional();
        const saveMetadataPromise = harness.controller.saveMetadata({ withMetadata: { note: 'v3' } });

        expect(harness.state.isChatSaving).toBe(true);
        expect(beforeUnload.shouldWarnBeforeUnload()).toBe(true);
        expect(harness.controller.shouldBlockChatSwitchWhileSaving()).toBe(true);

        // Finish direct saveChat while conditionalSave & saveMetadata remain queued/in-flight
        gate3.resolve(nextAck());
        await directSavePromise;
        expect(harness.state.isChatSaving).toBe(true);
        expect(beforeUnload.shouldWarnBeforeUnload()).toBe(true);
        // Only context-scoped saves remain active, so regular chat switch is unblocked while completion wait still sees saving
        expect(harness.controller.shouldBlockChatSwitchWhileSaving()).toBe(false);

        // Finish saveChatConditional while saveMetadata remains queued/in-flight
        (await waitForGate(4)).resolve(nextAck());
        await conditionalSavePromise;
        expect(harness.state.isChatSaving).toBe(true);
        expect(beforeUnload.shouldWarnBeforeUnload()).toBe(true);

        // Finish saveMetadata -> all in-flight writes settle to 0
        (await waitForGate(5)).resolve(nextAck());
        await saveMetadataPromise;
        expect(harness.state.isChatSaving).toBe(false);
        expect(harness.state.activeChatSaveContext).toBeNull();
        expect(beforeUnload.shouldWarnBeforeUnload()).toBe(false);
    });

    test('saveChatConditional surfaces an actionable toastr.error notification and resets saving state when write fails', async () => {
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const harness = createPersistenceHarness({
            selectedGroup: 'g-1',
            groups: [{ id: 'g-1', chat_id: 'gc-1' }],
            chat: [{ mes: 'hello' }],
            chatMetadata: { integrity: 'g-int-1' },
            saveGroupChat: jest.fn(async () => {
                throw new Error('Disk quota exceeded while writing group chat');
            }),
        });

        try {
            await harness.controller.saveChatConditional();

            expect(errorSpy).toHaveBeenCalledWith('Error saving chat', expect.any(Error));
            expect(harness.toastr.error).toHaveBeenCalledWith(
                'Disk quota exceeded while writing group chat',
                'Chat could not be saved',
            );
            expect(harness.state.isChatSaving).toBe(false);
            expect(harness.state.activeChatSaveContext).toBeNull();
        } finally {
            errorSpy.mockRestore();
        }
    });

    test('solo saveMetadata fallback, saveChatConditional after close, and queued incremental writes isolate snapshotted targets across chat switches', async () => {
        const gates = [];
        const harness = createPersistenceHarness({
            characters: [
                { avatar: 'Alice.png', chat: 'chat-a', name: 'Alice' },
                { avatar: 'Bob.png', chat: 'chat-b', name: 'Bob' },
            ],
            thisChid: 0,
            chat: [{ mes: 'Alice original message', is_user: false }],
            chatMetadata: { integrity: 'int-alice-1', note: 'n1' },
            fetchImpl: jest.fn((url, init) => {
                const body = typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body;
                harness.state.requests.push({ url, body });
                return new Promise((resolve) => {
                    gates.push({ url, body, resolve });
                });
            }),
        });

        const waitForGateCount = async (count) => {
            for (let i = 0; i < 30 && gates.length < count; i += 1) {
                await new Promise((r) => setTimeout(r, 0));
            }
            expect(gates.length).toBeGreaterThanOrEqual(count);
        };

        // 1. Solo saveMetadata starts on Alice; user switches to Bob while /api/chats/meta/patch is in flight;
        // meta/patch fails (500) and falls back to saveChatInternal -> MUST write Alice's message, NOT Bob's!
        const metaSavePromise = harness.controller.saveMetadata({ withMetadata: { note: 'n2' } });
        await waitForGateCount(1);
        expect(gates[0].url).toBe('/api/chats/meta/patch');

        harness.state.thisChid = 1;
        harness.state.chat = [{ mes: 'BOB SECRET MESSAGE', is_user: false }];
        harness.state.chatMetadata = { integrity: 'int-bob-1' };

        gates[0].resolve(createJsonResponse({ error: 'meta patch failed' }, 500));
        await waitForGateCount(2);
        expect(gates[1].url).toBe('/api/chats/save');
        expect(gates[1].body.file_name).toBe('chat-a');
        expect(gates[1].body.avatar_url).toBe('Alice.png');
        expect(gates[1].body.chat.slice(1)).toEqual([{ mes: 'Alice original message', is_user: false }]);

        gates[1].resolve(createJsonResponse({ ok: true, integrity: 'int-alice-2' }));
        await metaSavePromise;

        // 2. Solo saveChatConditional captures Bob's snapshot, then chat closes (live metadata emptied) before write runs
        const closeSavePromise = harness.controller.saveChatConditional();
        // Also queue an append on Bob before closing/switching
        const queuedAppendPromise = harness.controller.appendChatMessages([{ mes: 'Bob appended', is_user: true }]);
        await waitForGateCount(3);
        expect(gates[2].url).toBe('/api/chats/save');

        // Simulate chat closed while gate[2] is in flight (before queuedAppend runs!)
        harness.state.thisChid = 0;
        harness.state.chat = [{ mes: 'Back on Alice', is_user: false }];
        harness.state.chatMetadata = {};

        gates[2].resolve(createJsonResponse({ ok: true, integrity: 'int-bob-2' }));
        await closeSavePromise;

        await waitForGateCount(4);
        expect(gates[3].url).toBe('/api/chats/append');
        expect(gates[3].body.file_name).toBe('chat-b');
        expect(gates[3].body.avatar_url).toBe('Bob.png');
        expect(gates[3].body.integrity).toBe('int-bob-2');
        gates[3].resolve(createJsonResponse({ ok: true, integrity: 'int-bob-3', appended: 1 }));
        await expect(queuedAppendPromise).resolves.toBe(true);
        expect(harness.toastr.error).not.toHaveBeenCalled();
    });

    test('enqueue gate drops transition writes across all entrypoints without borrowing post-load live integrity', async () => {
        const gates = [];
        const harness = createPersistenceHarness({
            characters: [
                { avatar: 'Alice.png', chat: 'chat-a', name: 'Alice' },
                { avatar: 'Alice.png', chat: 'chat-b', name: 'Alice' },
            ],
            thisChid: 0,
            chat: [{ mes: 'A-msg-edited', is_user: false }],
            chatMetadata: { integrity: 'int-a-1', variables: { turn: 1 } },
            fetchImpl: jest.fn((url, init) => {
                const body = typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body;
                harness.state.requests.push({ url, body });
                return new Promise((resolve) => {
                    gates.push({ url, body, resolve });
                });
            }),
        });
        const targetA = harness.stateClient.resolveChatStateTarget();
        harness.stateClient.seedChatMessageSnapshot(targetA, [{ mes: 'A-msg-old', is_user: false }]);
        harness.stateClient.seedChatMetadataSnapshot(targetA, { integrity: 'int-a-1', variables: { turn: 1 } });

        // 1. Hold chat-a write at the head of the serialized write queue.
        const saveAPromise = harness.controller.saveChatConditional();
        for (let i = 0; i < 20 && gates.length < 1; i += 1) {
            await Promise.resolve();
        }
        expect(gates).toHaveLength(1);
        expect(gates[0].url).toBe('/api/chats/patch');
        expect(gates[0].body.file_name).toBe('chat-a');

        // 2. Switch to chat-b on the same character; chat-b is still loading (empty chat, empty metadata, transition=true).
        harness.state.characters[0].chat = 'chat-b';
        harness.state.chat = [];
        harness.state.chatMetadata = {};
        harness.state.transitionInProgress = true;

        // 3. Every write entrypoint invoked during the transition window must reject upfront without enqueueing or toasting.
        await expect(harness.controller.saveChatConditional()).resolves.toBe(false);
        await expect(harness.controller.saveMetadata({ withMetadata: { temp: 1 } })).resolves.toBe(false);
        await expect(harness.controller.saveChatMetadata({ temp: 2 })).resolves.toBe(false);
        await expect(harness.controller.saveChat()).resolves.toBe(false);
        await expect(harness.controller.appendChatMessages([{ mes: 'stray', is_user: true }])).resolves.toBe(false);
        await expect(harness.controller.patchChatMessages([{ op: 'replace', path: '/0/mes', value: 'x' }])).resolves.toBe(false);
        expect(harness.controller.buildActiveChatSaveContext()).toBeNull();
        expect(harness.toastr.error).not.toHaveBeenCalled();

        // 4. Finish loading chat-b with valid content, metadata, variables, and integrity, then release chat-a's response.
        const targetB = harness.stateClient.resolveChatStateTarget();
        const loadedB = [
            { mes: 'B-0', is_user: false },
            { mes: 'B-1', is_user: true },
            { mes: 'B-2', is_user: false },
        ];
        const metaB = { integrity: 'int-b-1', main_chat: 'chat-a', variables: { score: 42 } };
        harness.state.chat = loadedB.map((m) => ({ ...m }));
        harness.state.chatMetadata = { ...metaB };
        harness.state.transitionInProgress = false;
        harness.stateClient.seedChatMessageSnapshot(targetB, loadedB);
        harness.stateClient.seedChatMetadataSnapshot(targetB, metaB);

        gates[0].resolve(createJsonResponse({ ok: true, integrity: 'int-a-2' }));
        await expect(saveAPromise).resolves.toBe(true);

        // 5. No write request may ever target chat-b, and chat-b snapshots & live state remain intact.
        expect(harness.state.requests).toHaveLength(1);
        expect(harness.state.requests[0].body.file_name).toBe('chat-a');
        expect(harness.state.chatMetadata).toEqual(metaB);
        expect(harness.stateClient.getChatMessageSnapshot(targetB)).toEqual(loadedB);
        expect(harness.stateClient.getChatMetadataSnapshot(targetB)).toEqual(metaB);
        expect(harness.toastr.error).not.toHaveBeenCalled();
    });

    test('execution layer rejects explicit contexts lacking their own write authority even when live integrity is valid', async () => {
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const harness = createPersistenceHarness({
            chat: [{ mes: 'Loaded-0', is_user: false }, { mes: 'Loaded-1', is_user: true }],
            chatMetadata: { integrity: 'int-live-valid', main_chat: 'parent-chat' },
        });
        const target = harness.stateClient.resolveChatStateTarget();
        harness.stateClient.seedChatMessageSnapshot(target, harness.state.chat);
        harness.stateClient.seedChatMetadataSnapshot(target, harness.state.chatMetadata);

        const unauthorizedContext = {
            kind: 'character',
            target,
            characterId: 0,
            avatarUrl: 'Alice.png',
            fileName: 'chat-1',
            charName: 'Alice',
            chatIdSnapshot: 'chat-1',
            metadataSnapshot: {},
            messagesSnapshot: [],
        };

        try {
            await expect(harness.controller.saveChatInternal({ _context: unauthorizedContext })).resolves.toBe(false);
            await expect(harness.controller.saveChat({ _context: unauthorizedContext })).resolves.toBe(false);
            await expect(harness.controller.saveChatMetadataForContext(undefined, 0, unauthorizedContext)).resolves.toBe(false);
            await expect(harness.controller.saveCapturedChatContext(unauthorizedContext)).resolves.toBe(false);

            const groupSetup = createGroupSaveParams({
                chat: [{ mes: 'Group-loaded' }],
                chatMetadata: { integrity: 'g-live-valid' },
                params: {
                    context: {
                        kind: 'group',
                        groupId: 'g-1',
                        target: { is_group: true, id: 'gc-1' },
                        metadataSnapshot: {},
                        messagesSnapshot: [],
                    },
                },
            });
            await expect(executeGroupChatSaveAttempt(groupSetup.params)).resolves.toBe(false);
            expect(groupSetup.params.fetchImpl).not.toHaveBeenCalled();

            expect(harness.state.requests).toHaveLength(0);
            expect(harness.state.chatMetadata.integrity).toBe('int-live-valid');
        } finally {
            errorSpy.mockRestore();
        }
    });

    test('distinguishes unloaded refusal, targetless drop, legitimate empty-chat clear, and boolean failure results', async () => {
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            // 1. Non-transition missing integrity refuses writes and alerts user.
            const halfOpen = createPersistenceHarness({
                chat: [],
                chatMetadata: {},
                transitionInProgress: false,
            });
            await expect(halfOpen.controller.saveChatConditional()).resolves.toBe(false);
            await expect(halfOpen.controller.saveMetadata()).resolves.toBe(false);
            await expect(halfOpen.controller.saveChat()).resolves.toBe(false);
            await expect(halfOpen.controller.appendChatMessages([{ mes: 'x' }])).resolves.toBe(false);
            await expect(halfOpen.controller.patchChatMessages([{ op: 'replace', path: '/0/mes', value: 'x' }])).resolves.toBe(false);
            expect(halfOpen.state.requests).toHaveLength(0);
            expect(halfOpen.toastr.error).toHaveBeenCalled();

            // 2. Solo targetless state drops incremental writes upfront instead of queueing null context across switches.
            const targetless = createPersistenceHarness({
                characters: [],
                thisChid: undefined,
                chat: [],
                chatMetadata: {},
            });
            await expect(targetless.controller.appendChatMessages([{ mes: 'orphan' }])).resolves.toBe(false);
            await expect(targetless.controller.patchChatMessages([{ op: 'replace', path: '/0/mes', value: 'x' }])).resolves.toBe(false);
            await expect(targetless.controller.saveChatConditional()).resolves.toBe(false);
            expect(targetless.state.requests).toHaveLength(0);

            // 3. Legitimate empty-chat clear when loaded with valid integrity succeeds and returns true.
            const legitClear = createPersistenceHarness({
                chat: [],
                chatMetadata: { integrity: 'int-loaded-1' },
                fetchImpl: jest.fn(async (url, init) => {
                    legitClear.state.requests.push({ url, body: JSON.parse(init.body) });
                    return createJsonResponse({ ok: true, integrity: 'int-loaded-2' });
                }),
            });
            const legitTarget = legitClear.stateClient.resolveChatStateTarget();
            legitClear.stateClient.seedChatMessageSnapshot(legitTarget, [{ mes: 'only-msg', is_user: true }]);
            legitClear.stateClient.seedChatMetadataSnapshot(legitTarget, { integrity: 'int-loaded-1' });
            await expect(legitClear.controller.saveChatConditional()).resolves.toBe(true);
            expect(legitClear.state.requests).toHaveLength(1);
            expect(legitClear.state.requests[0].url).toBe('/api/chats/patch');
            expect(legitClear.state.requests[0].body.operations).toEqual([
                { op: 'test', path: '/0', value: { mes: 'only-msg', is_user: true } },
                { op: 'remove', path: '/0' },
            ]);

            // 4. Server 503 failure returns false across saveChatConditional, saveMetadata, and saveChat.
            const failing = createPersistenceHarness({
                chat: [{ mes: 'edited', is_user: true }],
                chatMetadata: { integrity: 'int-fail-1', note: 'n2' },
                compressRequest: jest.fn(async (req) => req),
                fetchImpl: jest.fn(async () => createJsonResponse({ error: 'storage_read_only' }, { status: 503 })),
            });
            const failTarget = failing.stateClient.resolveChatStateTarget();
            failing.stateClient.seedChatMessageSnapshot(failTarget, [{ mes: 'original', is_user: true }]);
            failing.stateClient.seedChatMetadataSnapshot(failTarget, { integrity: 'int-fail-1', note: 'n1' });

            await expect(failing.controller.saveChatConditional()).resolves.toBe(false);
            await expect(failing.controller.saveMetadata()).resolves.toBe(false);
            await expect(failing.controller.saveChat({ force: true })).resolves.toBe(false);
        } finally {
            errorSpy.mockRestore();
        }
    });

    test('blocks all write entrypoints while chat saves are paused (/ask) or after chatLoadFailed', async () => {
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const paused = createPersistenceHarness({
                characters: [
                    { avatar: 'Alice.png', chat: 'chat-a', name: 'Alice' },
                    { avatar: 'Bob.png', chat: 'chat-b', name: 'Bob' },
                ],
                thisChid: 1, // Temporarily switched to Bob during /ask
                chat: [{ mes: 'Alice message', is_user: false }],
                chatMetadata: { integrity: 'int-alice-valid', variables: { owner: 'Alice' } },
                chatSavesPaused: true,
            });
            await expect(paused.controller.saveChatConditional()).resolves.toBe(false);
            await expect(paused.controller.saveMetadata({ withMetadata: { temp: 1 } })).resolves.toBe(false);
            await expect(paused.controller.saveChatMetadata({ temp: 2 })).resolves.toBe(false);
            await expect(paused.controller.saveChat()).resolves.toBe(false);
            await expect(paused.controller.appendChatMessages([{ mes: 'stray' }])).resolves.toBe(false);
            await expect(paused.controller.patchChatMessages([{ op: 'replace', path: '/0/mes', value: 'x' }])).resolves.toBe(false);
            expect(paused.controller.buildActiveChatSaveContext()).toBeNull();
            expect(paused.state.requests).toHaveLength(0);

            const failed = createPersistenceHarness({
                chat: [{ mes: 'Loaded message', is_user: false }],
                chatMetadata: { integrity: 'int-loaded' },
                chatLoadFailed: true,
            });
            const explicitCtx = {
                kind: 'character',
                target: failed.stateClient.resolveChatStateTarget(),
                characterId: 0,
                avatarUrl: 'Alice.png',
                fileName: 'chat-1',
                charName: 'Alice',
                chatIdSnapshot: 'chat-1',
                metadataSnapshot: { integrity: 'int-loaded' },
                messagesSnapshot: [{ mes: 'Loaded message', is_user: false }],
                authorized: true,
            };
            await expect(failed.controller.saveChatConditional()).resolves.toBe(false);
            await expect(failed.controller.saveMetadata()).resolves.toBe(false);
            await expect(failed.controller.saveChatMetadata()).resolves.toBe(false);
            await expect(failed.controller.saveChat()).resolves.toBe(false);
            await expect(failed.controller.saveChat({ _context: explicitCtx })).resolves.toBe(false);
            await expect(failed.controller.saveChatInternal({ _context: explicitCtx })).resolves.toBe(false);
            await expect(failed.controller.saveCapturedChatContext(explicitCtx)).resolves.toBe(false);
            await expect(failed.controller.appendChatMessages([{ mes: 'stray' }])).resolves.toBe(false);
            await expect(failed.controller.patchChatMessages([{ op: 'replace', path: '/0/mes', value: 'x' }])).resolves.toBe(false);
            expect(failed.state.requests).toHaveLength(0);
        } finally {
            warnSpy.mockRestore();
        }
    });

    test('group enqueue gate drops transition writes across queued group switches and surfaces corrupted conflict payloads', async () => {
        const gates = [];
        const groupSaveCalls = [];
        const harness = createPersistenceHarness({
            selectedGroup: 'g-1',
            groups: [
                { id: 'g-1', chat_id: 'gc-a' },
                { id: 'g-2', chat_id: 'gc-b' },
            ],
            chat: [{ mes: 'Group A message', is_user: false }],
            chatMetadata: { integrity: 'int-ga-1', variables: { scene: 'harbor' } },
            saveGroupChat: jest.fn(async (groupId, _shouldSave, _force, _retry, ctx) => {
                groupSaveCalls.push({ groupId, chatId: ctx?.target?.id, metadata: ctx?.metadataSnapshot });
                return await new Promise((resolve) => {
                    gates.push({ groupId, resolve });
                });
            }),
        });
        const targetGA = harness.stateClient.resolveChatStateTarget();
        harness.stateClient.seedChatMessageSnapshot(targetGA, [{ mes: 'Group A message', is_user: false }]);
        harness.stateClient.seedChatMetadataSnapshot(targetGA, { integrity: 'int-ga-1', variables: { scene: 'harbor' } });

        // Hold g-1 save at the head of the serialized write queue.
        const saveGAPromise = harness.controller.saveChatConditional();
        for (let i = 0; i < 20 && gates.length < 1; i += 1) {
            await Promise.resolve();
        }
        expect(gates).toHaveLength(1);
        expect(groupSaveCalls[0].chatId).toBe('gc-a');

        // Switch to g-2 mid-load (transition=true, empty chat & metadata).
        harness.state.selectedGroup = 'g-2';
        harness.state.chat = [];
        harness.state.chatMetadata = {};
        harness.state.transitionInProgress = true;

        await expect(harness.controller.saveChatConditional()).resolves.toBe(false);
        await expect(harness.controller.saveMetadata({ withMetadata: { x: 1 } })).resolves.toBe(false);
        await expect(harness.controller.saveChatMetadata({ x: 2 })).resolves.toBe(false);
        await expect(harness.controller.appendChatMessages([{ mes: 'stray' }])).resolves.toBe(false);
        await expect(harness.controller.patchChatMessages([{ op: 'replace', path: '/0/mes', value: 'x' }])).resolves.toBe(false);
        expect(harness.toastr.error).not.toHaveBeenCalled();

        // Finish loading g-2 and release g-1 write.
        const targetGB = harness.stateClient.resolveChatStateTarget();
        harness.state.chat = [{ mes: 'Group B loaded', is_user: false }];
        harness.state.chatMetadata = { integrity: 'int-gb-1', variables: { scene: 'tower' } };
        harness.state.transitionInProgress = false;
        harness.stateClient.seedChatMessageSnapshot(targetGB, harness.state.chat);
        harness.stateClient.seedChatMetadataSnapshot(targetGB, harness.state.chatMetadata);

        gates[0].resolve(true);
        await expect(saveGAPromise).resolves.toBe(true);
        expect(groupSaveCalls).toHaveLength(1);
        expect(harness.state.chatMetadata).toEqual({ integrity: 'int-gb-1', variables: { scene: 'tower' } });

        // Corrupted or malformed group payload returned by loadGroupChat during 409 recovery must throw cleanly.
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const corruptGroup = createGroupSaveParams({
                chat: [{ mes: 'm1' }],
                chatMetadata: { integrity: 'g-int-1' },
                params: {
                    resolveChatWriteConflictForTarget: jest.fn(async () => 'integrity'),
                    loadGroupChat: jest.fn(async () => ({ corrupted: true })),
                    fetchImpl: jest.fn(async () => createJsonResponse({ error: 'integrity', current_integrity: 'g-int-2' }, { status: 409 })),
                },
            });
            await expect(executeGroupChatSaveAttempt(corruptGroup.params)).rejects.toMatchObject({
                corrupted: true,
                message: 'Server reported corrupted chat',
            });

            const malformedGroup = createGroupSaveParams({
                chat: [{ mes: 'm1' }],
                chatMetadata: { integrity: 'g-int-1' },
                params: {
                    resolveChatWriteConflictForTarget: jest.fn(async () => 'integrity'),
                    loadGroupChat: jest.fn(async () => ({ invalid: 'not-an-array' })),
                    fetchImpl: jest.fn(async () => createJsonResponse({ error: 'integrity', current_integrity: 'g-int-2' }, { status: 409 })),
                },
            });
            await expect(executeGroupChatSaveAttempt(malformedGroup.params)).rejects.toMatchObject({
                useGenericSaveToast: true,
                message: 'Expected a chat message array',
            });
        } finally {
            warnSpy.mockRestore();
        }
    });

    test('distinguishes temporary assistant noop from real Assistant card transitions or unloaded targets', async () => {
        // 1. Genuine temporary assistant chat (no group, no character, not transitioning) treats saves as noop (true).
        const tempAssistant = createPersistenceHarness({
            characters: [],
            thisChid: undefined,
            selectedGroup: null,
            name2: 'Assistant',
            chat: [{ mes: 'hello', is_user: true }],
            chatMetadata: {},
            transitionInProgress: false,
        });
        await expect(tempAssistant.controller.saveChatConditional()).resolves.toBe(true);
        await expect(tempAssistant.controller.appendChatMessages([{ mes: 'reply' }])).resolves.toBe(true);
        expect(tempAssistant.state.requests).toHaveLength(0);

        // 2. Permanent Assistant character card (this_chid defined, chat not yet resolved) must drop (false), never noop.
        const permAssistantCard = createPersistenceHarness({
            characters: [{ avatar: 'assistant.png', chat: '', name: 'Assistant' }],
            thisChid: 0,
            selectedGroup: null,
            name2: 'Assistant',
            chat: [],
            chatMetadata: {},
            transitionInProgress: false,
        });
        await expect(permAssistantCard.controller.saveChatConditional()).resolves.toBe(false);
        await expect(permAssistantCard.controller.saveMetadata()).resolves.toBe(false);
        expect(permAssistantCard.state.requests).toHaveLength(0);

        // 3. Transitioning even with neutral name2 and no active target must drop (false), never noop.
        const transitioningNeutral = createPersistenceHarness({
            characters: [],
            thisChid: undefined,
            selectedGroup: null,
            name2: 'Assistant',
            chat: [],
            chatMetadata: {},
            transitionInProgress: true,
        });
        await expect(transitioningNeutral.controller.saveChatConditional()).resolves.toBe(false);
        expect(transitioningNeutral.state.requests).toHaveLength(0);
    });

    test('saveMetadata alerts on exhausted 409 conflicts and cross-file saveChat keeps active integrity isolated', async () => {
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            // 1. Exhausted 409 conflict on saveMetadata surfaces an error toast even when throwOnError is false.
            const conflictHarness = createPersistenceHarness({
                chat: [{ mes: 'hello', is_user: true }],
                chatMetadata: { integrity: 'int-1', note: 'updated' },
                fetchImpl: jest.fn(async (url) => {
                    if (url === '/api/chats/meta/patch') {
                        return createJsonResponse({ error: 'integrity', current_integrity: 'int-server' }, { status: 409 });
                    }
                    if (url === '/api/chats/get') {
                        return createJsonResponse([
                            { chat_metadata: { integrity: 'int-server', note: 'old' } },
                            { mes: 'hello', is_user: true },
                        ]);
                    }
                    return createJsonResponse({ ok: true, integrity: 'int-next' });
                }),
            });
            const cTarget = conflictHarness.stateClient.resolveChatStateTarget();
            conflictHarness.stateClient.seedChatMessageSnapshot(cTarget, [{ mes: 'hello', is_user: true }]);
            conflictHarness.stateClient.seedChatMetadataSnapshot(cTarget, { integrity: 'int-1', note: 'old' });

            await expect(conflictHarness.controller.saveMetadata()).resolves.toBe(false);
            expect(conflictHarness.toastr.error).toHaveBeenCalledWith(
                'Chat metadata conflict could not be resolved.',
                'Chat could not be saved',
            );

            // 2. Cross-file saveChat strips active chat integrity and never mints it back from live metadata.
            const crossHarness = createPersistenceHarness({
                chat: [{ mes: 'branch-0', is_user: false }, { mes: 'branch-1', is_user: true }],
                chatMetadata: { integrity: 'int-active-parent', variables: { k: 'v' } },
                compressRequest: jest.fn(async (req) => req),
                fetchImpl: jest.fn(async (url, init) => {
                    crossHarness.state.requests.push({ url, body: JSON.parse(init.body) });
                    return createJsonResponse({ ok: true, integrity: 'int-new-branch' });
                }),
            });
            const activeTarget = crossHarness.stateClient.resolveChatStateTarget();
            crossHarness.stateClient.seedChatMessageSnapshot(activeTarget, crossHarness.state.chat);
            crossHarness.stateClient.seedChatMetadataSnapshot(activeTarget, crossHarness.state.chatMetadata);

            await expect(crossHarness.controller.saveChat({
                chatName: 'chat-new-branch',
                withMetadata: { main_chat: 'chat-1' },
                mesId: 0,
            })).resolves.toBe(true);
            expect(crossHarness.state.requests).toHaveLength(1);
            expect(crossHarness.state.requests[0].url).toBe('/api/chats/save');
            expect(crossHarness.state.requests[0].body.file_name).toBe('chat-new-branch');
            expect(crossHarness.state.requests[0].body.chat[0].chat_metadata.integrity).toBeUndefined();
            expect(crossHarness.state.requests[0].body.chat[0].chat_metadata.main_chat).toBe('chat-1');
            expect(crossHarness.state.requests[0].body.chat.slice(1)).toEqual([{ mes: 'branch-0', is_user: false }]);
            expect(crossHarness.state.chatMetadata.integrity).toBe('int-active-parent');
        } finally {
            errorSpy.mockRestore();
            warnSpy.mockRestore();
        }
    });

    test('appendChatMessages honors options.atIndex across early saves, chat switches, batch addMessages, null snapshots, and length divergence', async () => {
        // 1. Omitted atIndex preserves backward-compatible append against previousMessages.length.
        //    Explicit atIndex replaces already-saved slots in the same write lock (even without lukerGenerationId and across a chat switch).
        const gates = [];
        const harness = createPersistenceHarness({
            characters: [
                { avatar: 'Alice.png', chat: 'chat-a', name: 'Alice' },
                { avatar: 'Bob.png', chat: 'chat-b', name: 'Bob' },
            ],
            thisChid: 0,
            chat: [{ mes: 'q0', is_user: true }],
            chatMetadata: { integrity: 'int-a-1' },
            fetchImpl: jest.fn((url, init) => {
                const body = JSON.parse(init.body);
                harness.state.requests.push({ url, body });
                if (body.file_name === 'chat-a' && url === '/api/chats/patch' && body.operations?.some(op => op.op === 'replace' && op.path === '/1')) {
                    return Promise.resolve(createJsonResponse({ ok: true, integrity: 'int-a-3' }));
                }
                if (body.file_name === 'chat-a' && gates.length === 0) {
                    return new Promise((resolve) => {
                        gates.push({ url, body, resolve });
                    });
                }
                return Promise.resolve(createJsonResponse({
                    ok: true,
                    appended: Array.isArray(body.messages) ? body.messages.length : undefined,
                    integrity: `int-seq-${harness.state.requests.length + 1}`,
                }));
            }),
        });
        const targetA = harness.stateClient.resolveChatStateTarget();
        harness.stateClient.seedChatMessageSnapshot(targetA, [{ mes: 'q0', is_user: true }]);
        harness.stateClient.seedChatMetadataSnapshot(targetA, { integrity: 'int-a-1' });

        // Early extension save captures partial reply at slot 1 while in flight.
        const replySlot = { name: 'Alice', is_user: false, is_system: false, mes: 'partial' };
        harness.state.chat.push(replySlot);
        const earlySavePromise = harness.controller.saveChatConditional();
        for (let i = 0; i < 20 && gates.length < 1; i += 1) {
            await Promise.resolve();
        }
        expect(gates).toHaveLength(1);
        expect(gates[0].url).toBe('/api/chats/patch');

        // Turn finishes (no lukerGenerationId, e.g. takeover or non-Luker provider) and queues appendChatMessages with atIndex: 1,
        // then user immediately switches to Bob before earlySave resolves.
        replySlot.mes = 'final without gen id';
        const appendPromise = harness.controller.appendChatMessages([replySlot], 0, { atIndex: 1 });
        harness.state.thisChid = 1;
        harness.state.chat = [{ mes: 'Bob message', is_user: true }];
        harness.state.chatMetadata = { integrity: 'int-b-1' };

        gates[0].resolve(createJsonResponse({ ok: true, integrity: 'int-a-2' }));
        await expect(earlySavePromise).resolves.toBe(true);
        await expect(appendPromise).resolves.toBe(true);

        // Must commit final reply via guarded replace /1 on Alice's chat rather than appending twice or returning false into a stale epoch.
        expect(harness.state.requests.map((r) => r.url)).toEqual(['/api/chats/patch', '/api/chats/patch']);
        expect(harness.state.requests[1].body).toMatchObject({
            file_name: 'chat-a',
            integrity: 'int-a-2',
            operations: [
                { op: 'test', path: '/1', value: { name: 'Alice', is_user: false, is_system: false, mes: 'partial' } },
                { op: 'replace', path: '/1', value: { name: 'Alice', is_user: false, is_system: false, mes: 'final without gen id' } },
            ],
        });
        expect(harness.stateClient.getChatMessageSnapshot(targetA)).toEqual([
            { mes: 'q0', is_user: true },
            { name: 'Alice', is_user: false, is_system: false, mes: 'final without gen id' },
        ]);

        // 2. Omitted atIndex on Bob still appends using previousMessages.length (backward compatibility for third-party callers).
        const targetB = harness.stateClient.resolveChatStateTarget();
        harness.stateClient.seedChatMessageSnapshot(targetB, [{ mes: 'Bob message', is_user: true }]);
        harness.stateClient.seedChatMetadataSnapshot(targetB, { integrity: 'int-b-1' });
        harness.state.requests.length = 0;

        await expect(harness.controller.appendChatMessages([{ mes: 'ext note', is_user: false }])).resolves.toBe(true);
        expect(harness.state.requests).toHaveLength(1);
        expect(harness.state.requests[0].url).toBe('/api/chats/append');
        expect(harness.state.requests[0].body.expected_message_count).toBe(1);

        // 3. Invalid or divergent atIndex returns false without issuing a blind append; null snapshot still forwards expected_message_count: atIndex.
        harness.state.requests.length = 0;
        await expect(harness.controller.appendChatMessages([{ mes: 'bad-slot' }], 0, { atIndex: -1 })).resolves.toBe(false);
        await expect(harness.controller.appendChatMessages([{ mes: 'gap-slot' }], 0, { atIndex: 5 })).resolves.toBe(false);
        expect(harness.state.requests).toHaveLength(0);

        harness.stateClient.invalidateChatWriteSnapshot(targetB);
        await expect(harness.controller.appendChatMessages([{ mes: 'null-snap-slot-2' }], 0, { atIndex: 2 })).resolves.toBe(true);
        expect(harness.state.requests).toHaveLength(1);
        expect(harness.state.requests[0].url).toBe('/api/chats/append');
        expect(harness.state.requests[0].body.expected_message_count).toBe(2);

        // 4. createMessagesApi.addMessages passes atIndex for contiguous tail batches so an early saveChatConditional inside MESSAGE_SENT/MESSAGE_RECEIVED never double-appends.
        const batchHarness = createPersistenceHarness({
            chat: [{ mes: 'seed', is_user: true }],
            chatMetadata: { integrity: 'int-batch-1' },
            fetchImpl: jest.fn(async (url, init) => {
                const body = JSON.parse(init.body);
                batchHarness.state.requests.push({ url, body });
                return createJsonResponse({
                    ok: true,
                    appended: Array.isArray(body.messages) ? body.messages.length : undefined,
                    integrity: `int-batch-${batchHarness.state.requests.length + 1}`,
                });
            }),
        });
        const batchTarget = batchHarness.stateClient.resolveChatStateTarget();
        batchHarness.stateClient.seedChatMessageSnapshot(batchTarget, [{ mes: 'seed', is_user: true }]);
        batchHarness.stateClient.seedChatMetadataSnapshot(batchTarget, { integrity: 'int-batch-1' });

        let mutateStructureDuringEmit = false;
        const messagesApi = createMessagesApi({
            getChat: () => batchHarness.state.chat,
            getChatMetadata: () => batchHarness.state.chatMetadata,
            appendChatMessages: batchHarness.controller.appendChatMessages,
            saveChatConditional: batchHarness.controller.saveChatConditional,
            eventSource: {
                emit: async (eventType, index) => {
                    if (eventType === 'message_received' && index === 2) {
                        if (mutateStructureDuringEmit) {
                            batchHarness.state.chat.push({ mes: 'listener-extra-tail', is_user: false });
                        }
                        await batchHarness.controller.saveChatConditional();
                    }
                },
            },
            event_types: {
                MESSAGE_SENT: 'message_sent',
                MESSAGE_RECEIVED: 'message_received',
                USER_MESSAGE_RENDERED: 'user_message_rendered',
                CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
            },
            chatElement: { find: () => ({ length: 0 }) },
        });

        const addedIndices = await messagesApi.addMessages([
            { mes: 'batch-user', is_user: true },
            { mes: 'batch-assistant', is_user: false },
        ]);
        expect(addedIndices).toEqual([1, 2]);
        expect(batchHarness.state.requests.some((r) => r.url === '/api/chats/append')).toBe(false);
        expect(batchHarness.stateClient.getChatMessageSnapshot(batchTarget)).toEqual([
            { mes: 'seed', is_user: true },
            { mes: 'batch-user', is_user: true },
            { mes: 'batch-assistant', is_user: false },
        ]);

        // When an event listener alters chat length so indices are no longer a contiguous tail append, addMessages falls back to saveChatConditional without appending duplicates.
        batchHarness.state.requests.length = 0;
        mutateStructureDuringEmit = true;
        batchHarness.state.chat.splice(1);
        batchHarness.stateClient.seedChatMessageSnapshot(batchTarget, [{ mes: 'seed', is_user: true }]);
        await messagesApi.addMessages([
            { mes: 'second-user', is_user: true },
            { mes: 'second-assistant', is_user: false },
        ]);
        expect(batchHarness.state.requests.some((r) => r.url === '/api/chats/append')).toBe(false);
        expect(batchHarness.stateClient.getChatMessageSnapshot(batchTarget)).toEqual([
            { mes: 'seed', is_user: true },
            { mes: 'second-user', is_user: true },
            { mes: 'second-assistant', is_user: false },
            { mes: 'listener-extra-tail', is_user: false },
        ]);
    });
});

describe('createTargetBoundDebouncedSave', () => {
    test('fires for matching target, coalesces rapid schedules, and aborts at schedule or fire time on target/open/transition/suspended/cancel boundaries', async () => {
        jest.useFakeTimers();
        try {
            let currentTargetKey = 'chat:Alice.png:chat-a';
            let openEpoch = 1;
            let transitioning = false;
            let suspended = false;
            let externalTimer = null;
            const aborts = [];
            const onFire = jest.fn(async () => {});

            const debounced = createTargetBoundDebouncedSave({
                delayMs: 500,
                getTargetKey: () => currentTargetKey,
                watchChatOpens: () => {
                    const captured = openEpoch;
                    return () => captured !== openEpoch;
                },
                isChatTransitionInProgress: () => transitioning,
                isWriteSuspended: () => suspended,
                getTimerHandle: () => externalTimer,
                setTimerHandle: (h) => { externalTimer = h; },
                onAbort: (reason) => aborts.push(reason),
                onFire,
            });

            // 1. Rapid schedules coalesce into a single fire on the matching target.
            debounced.schedule();
            jest.advanceTimersByTime(300);
            debounced.schedule();
            jest.advanceTimersByTime(300);
            expect(onFire).not.toHaveBeenCalled();
            jest.advanceTimersByTime(200);
            await Promise.resolve();
            expect(onFire).toHaveBeenCalledTimes(1);
            expect(externalTimer).toBeNull();

            // 2. Switching to another chat on the same character aborts the pending save.
            debounced.schedule();
            currentTargetKey = 'chat:Alice.png:chat-b';
            jest.advanceTimersByTime(500);
            await Promise.resolve();
            expect(onFire).toHaveBeenCalledTimes(1);
            expect(aborts.at(-1)).toBe('chat_target_changed');

            // 3. Re-opening even the same chat key invalidates the stale timer via watchChatOpens.
            debounced.schedule();
            openEpoch += 1;
            jest.advanceTimersByTime(500);
            await Promise.resolve();
            expect(onFire).toHaveBeenCalledTimes(1);
            expect(aborts.at(-1)).toBe('chat_open_changed');

            // 4. Active chat transition aborts both at fire time and upfront at schedule time.
            debounced.schedule();
            transitioning = true;
            jest.advanceTimersByTime(500);
            await Promise.resolve();
            expect(onFire).toHaveBeenCalledTimes(1);
            expect(aborts.at(-1)).toBe('chat_transition_in_progress');

            debounced.schedule();
            expect(externalTimer).toBeNull();
            transitioning = false;
            jest.advanceTimersByTime(1000);
            await Promise.resolve();
            expect(onFire).toHaveBeenCalledTimes(1);

            // 5. Suspended writes (/ask or chatLoadFailed) abort at schedule time and cancel any pending timer.
            debounced.schedule();
            expect(externalTimer).not.toBeNull();
            suspended = true;
            debounced.schedule();
            expect(externalTimer).toBeNull();
            expect(aborts.at(-1)).toBe('chat_saves_suspended');
            suspended = false;
            jest.advanceTimersByTime(1000);
            await Promise.resolve();
            expect(onFire).toHaveBeenCalledTimes(1);

            // 6. Empty target key aborts upfront without arming a timer.
            const savedKey = currentTargetKey;
            currentTargetKey = '';
            debounced.schedule();
            expect(externalTimer).toBeNull();
            expect(aborts.at(-1)).toBe('no_active_target');
            currentTargetKey = savedKey;

            // 7. Explicit cancel prevents firing and clears the timer mirror.
            debounced.schedule();
            expect(externalTimer).not.toBeNull();
            expect(debounced.cancel()).toBe(true);
            expect(externalTimer).toBeNull();
            jest.advanceTimersByTime(1000);
            await Promise.resolve();
            expect(onFire).toHaveBeenCalledTimes(1);
        } finally {
            jest.useRealTimers();
        }
    });
});
