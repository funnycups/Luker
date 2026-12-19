import { afterEach, describe, expect, jest, test } from '@jest/globals';

import {
    attachDiffPatchTests,
    attachObjectPatchTests,
    buildObjectPatchOperations,
    buildObjectPatchOperationsAsync,
    buildObjectPatchOperationsWithWorker,
    cleanupObjectPatchWorker,
    decodeJsonPointerSegment,
    diffSerializedSettingsWithWorker,
    getActiveObjectPatchWorker,
    getJsonPointerValue,
    normalizeJsonObject,
    registerObjectPatchWorkerResetListener,
} from '../../public/scripts/lib/object-patch-worker.js';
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
    executeGroupChatSaveAttempt,
    formatPatchOpPreview,
    validateChatWriteAcknowledgement,
} from '../../public/scripts/chats/persistence.js';
import { createChatIntegrityStore } from '../../public/scripts/lib/chat-integrity-recovery.js';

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

function createFakeWorkerClass() {
    const instances = [];
    class FakeWorker {
        constructor(url, options) {
            this.url = url;
            this.options = options;
            this.messages = [];
            this.terminated = false;
            this.listeners = new Map();
            instances.push(this);
        }

        addEventListener(type, listener) {
            if (!this.listeners.has(type)) {
                this.listeners.set(type, new Set());
            }
            this.listeners.get(type).add(listener);
        }

        postMessage(message) {
            this.messages.push(message);
        }

        emitMessage(data) {
            for (const listener of this.listeners.get('message') || []) {
                listener({ data });
            }
        }

        terminate() {
            this.terminated = true;
        }
    }
    return { FakeWorker, instances };
}

function createTestHost(overrides = {}) {
    const state = {
        chat: overrides.chat ?? [{ mes: 'hi', is_user: true, is_system: false }],
        chatMetadata: overrides.chatMetadata ?? { integrity: 'int-1' },
        characters: overrides.characters ?? [{ avatar: 'Alice.png', chat: 'chat-1', name: 'Alice' }],
        thisChid: overrides.thisChid ?? 0,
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

    const presetManager = {
        getAllPresets: () => state.presetNames,
        getSelectedPresetName: () => state.selectedPresetName,
        resolvePresetName: (name) => state.presetNames.find((item) => item.toLowerCase() === String(name).toLowerCase()) || name,
    };

    const host = {
        getChat: () => state.chat,
        getChatMetadata: () => state.chatMetadata,
        getCharacters: () => state.characters,
        getThisChid: () => state.thisChid,
        getSelectedGroup: () => state.selectedGroup,
        getGroups: () => state.groups,
        getMainApi: () => state.mainApi,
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
    cleanupObjectPatchWorker();
    delete globalThis.Worker;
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

    test('buildObjectPatchOperationsAsync falls back synchronously when Worker is undefined', async () => {
        delete globalThis.Worker;
        const ops = await buildObjectPatchOperationsAsync({ name: 'old' }, { name: 'new' });
        expect(ops).toEqual([
            { op: 'test', path: '/name', value: expect.anything() },
            { op: 'replace', path: '/name', value: 'new' },
        ]);
        expect(getActiveObjectPatchWorker()).toBeNull();
    });

    test('buildObjectPatchOperationsWithWorker handles attachTests and maxOperations uniformly for objects and arrays without Worker', async () => {
        delete globalThis.Worker;

        const unguardedObjectOps = await buildObjectPatchOperationsWithWorker(
            { a: 1, keep: true },
            { a: 2, keep: true },
            { attachTests: false },
        );
        expect(unguardedObjectOps).toEqual([
            { op: 'replace', path: '/a', value: 2 },
        ]);

        const guardedArrayOps = await buildObjectPatchOperationsWithWorker(
            [{ mes: 'old' }],
            [{ mes: 'new' }],
            { attachTests: true },
        );
        expect(guardedArrayOps).toEqual([
            { op: 'test', path: '/0/mes', value: expect.anything() },
            { op: 'replace', path: '/0/mes', value: 'new' },
        ]);

        const unguardedArrayOps = await buildObjectPatchOperationsWithWorker(
            [{ mes: 'old' }],
            [{ mes: 'new' }],
            { attachTests: false },
        );
        expect(unguardedArrayOps).toEqual([
            { op: 'replace', path: '/0/mes', value: 'new' },
        ]);

        const cappedArrayOps = await buildObjectPatchOperationsWithWorker(
            [{ mes: 'a' }, { mes: 'b' }],
            [{ mes: 'x' }, { mes: 'y' }],
            { maxOperations: 1, attachTests: false },
        );
        expect(cappedArrayOps).toEqual([
            { op: 'replace', path: '', value: [{ mes: 'x' }, { mes: 'y' }] },
        ]);
    });

    test('buildObjectPatchOperationsAsync preserves attachTests when the worker rejects', async () => {
        const { FakeWorker, instances } = createFakeWorkerClass();
        globalThis.Worker = FakeWorker;
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

        try {
            const unguardedPromise = buildObjectPatchOperationsAsync(
                { name: 'old', keep: true },
                { name: 'new', keep: true },
                { attachTests: false },
            );
            const worker = instances[0];
            expect(worker.messages[0]).toMatchObject({ attachTests: false });
            worker.emitMessage({ id: worker.messages[0].id, ok: false, error: 'worker failed' });
            await expect(unguardedPromise).resolves.toEqual([
                { op: 'replace', path: '/name', value: 'new' },
            ]);

            const guardedPromise = buildObjectPatchOperationsAsync(
                { name: 'old', keep: true },
                { name: 'new', keep: true },
                { attachTests: true },
            );
            expect(worker.messages[1]).toMatchObject({ attachTests: true });
            worker.emitMessage({ id: worker.messages[1].id, ok: false, error: 'worker failed' });
            await expect(guardedPromise).resolves.toEqual([
                { op: 'test', path: '/name', value: expect.anything() },
                { op: 'replace', path: '/name', value: 'new' },
            ]);

            const defaultPromise = buildObjectPatchOperationsAsync(
                { name: 'old', keep: true },
                { name: 'new', keep: true },
            );
            expect(worker.messages[2]).toMatchObject({ attachTests: true });
            worker.emitMessage({ id: worker.messages[2].id, ok: false, error: 'worker failed' });
            await expect(defaultPromise).resolves.toEqual([
                { op: 'test', path: '/name', value: expect.anything() },
                { op: 'replace', path: '/name', value: 'new' },
            ]);
            expect(warnSpy).toHaveBeenCalledTimes(3);
        } finally {
            warnSpy.mockRestore();
        }
    });

    test('cleanupObjectPatchWorker rejects pending requests, clears timers, runs all listeners, and rethrows the first listener error', async () => {
        const { FakeWorker } = createFakeWorkerClass();
        globalThis.Worker = FakeWorker;

        const clearTimeoutSpy = jest.spyOn(globalThis, 'clearTimeout');
        const listenerError = new Error('listener 1 boom');
        const listener1 = jest.fn(() => {
            throw listenerError;
        });
        const listener2 = jest.fn();
        const unsubscribe1 = registerObjectPatchWorkerResetListener(listener1);
        const unsubscribe2 = registerObjectPatchWorkerResetListener(listener2);

        const snapshotStore = {
            getWorkerSeedPayload: jest.fn(() => ({ previousSerialized: '{"a":1}' })),
            markWorkerSeeded: jest.fn(),
        };

        try {
            const pendingPromise = diffSerializedSettingsWithWorker({ a: 1 }, '{"a":2}', { snapshotStore });
            expect(() => cleanupObjectPatchWorker(new Error('worker reset'))).toThrow(listenerError);

            await expect(pendingPromise).rejects.toThrow('worker reset');
            expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);
            expect(listener1).toHaveBeenCalledTimes(1);
            expect(listener2).toHaveBeenCalledTimes(1);
            expect(getActiveObjectPatchWorker()).toBeNull();
        } finally {
            unsubscribe1();
            unsubscribe2();
            clearTimeoutSpy.mockRestore();
        }
    });

    test('diffSerializedSettingsWithWorker tracks worker lifecycle and notifies reset listeners on cleanup', async () => {
        const { FakeWorker, instances } = createFakeWorkerClass();
        globalThis.Worker = FakeWorker;

        const resetListener = jest.fn();
        const unsubscribe = registerObjectPatchWorkerResetListener(resetListener);

        const snapshotStore = {
            getWorkerSeedPayload: jest.fn(() => ({ previousSerialized: '{"a":1}' })),
            markWorkerSeeded: jest.fn(),
        };

        try {
            const diffPromise = diffSerializedSettingsWithWorker({ a: 1 }, '{"a":2}', { snapshotStore });
            expect(instances).toHaveLength(1);
            const worker = instances[0];
            expect(getActiveObjectPatchWorker()).toBe(worker);
            expect(worker.url).toBe('/scripts/workers/object-patch-worker.js');
            expect(worker.options).toEqual({ type: 'module' });
            expect(worker.messages[0]).toMatchObject({
                action: 'diffSerializedSnapshot',
                snapshotKey: 'settings',
                nextSerialized: '{"a":2}',
                previousSerialized: '{"a":1}',
                maxOperations: 4000,
                attachTests: true,
            });

            const expectedOps = [{ op: 'replace', path: '/a', value: 2 }];
            worker.emitMessage({ id: worker.messages[0].id, ok: true, operations: expectedOps });
            const handle = await diffPromise;

            expect(snapshotStore.markWorkerSeeded).toHaveBeenCalledTimes(1);
            expect(handle.operations).toEqual(expectedOps);
            handle.commit();
            handle.discard();
            expect(worker.messages[1]).toEqual({ action: 'commitSnapshot', stageId: worker.messages[0].id });
            expect(worker.messages[2]).toEqual({ action: 'discardSnapshot', stageId: worker.messages[0].id });

            const pendingPromise = diffSerializedSettingsWithWorker({ a: 2 }, '{"a":3}', { snapshotStore });
            cleanupObjectPatchWorker(new Error('worker reset'));
            await expect(pendingPromise).rejects.toThrow('worker reset');

            expect(worker.terminated).toBe(true);
            expect(getActiveObjectPatchWorker()).toBeNull();
            expect(resetListener).toHaveBeenCalledTimes(1);
        } finally {
            unsubscribe();
        }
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
        delete globalThis.Worker;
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
    const state = {
        chat: overrides.chat ?? [{ mes: 'hi', is_user: true, is_system: false }],
        chatMetadata: overrides.chatMetadata ?? { integrity: 'int-1' },
        characters: overrides.characters ?? [{ avatar: 'Alice.png', chat: 'chat-1', name: 'Alice' }],
        thisChid: overrides.thisChid ?? 0,
        selectedGroup: overrides.selectedGroup ?? null,
        groups: overrides.groups ?? [],
        name2: overrides.name2 ?? 'Alice',
        neutralCharacterName: overrides.neutralCharacterName ?? 'Neutral',
        isChatSaving: overrides.isChatSaving ?? false,
        activeChatSaveContext: overrides.activeChatSaveContext ?? null,
        transitionInProgress: overrides.transitionInProgress ?? false,
        emittedEvents: [],
        toasts: { error: [], info: [], warning: [] },
        requests: [],
        ...overrides.state,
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
        getChat: () => state.chat,
        getChatMetadata: () => state.chatMetadata,
        getCharacters: () => state.characters,
        getThisChid: () => state.thisChid,
        getSelectedGroup: () => state.selectedGroup,
        getGroups: () => state.groups,
        getMainApi: () => 'openai',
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
        getChat: () => state.chat,
        getChatMetadata: () => state.chatMetadata,
        getCharacters: () => state.characters,
        getThisChid: () => state.thisChid,
        getSelectedGroup: () => state.selectedGroup,
        getGroups: () => state.groups,
        getName2: () => state.name2,
        neutralCharacterName: state.neutralCharacterName,
        getCurrentChatId: () => state.selectedGroup
            ? (state.groups.find((entry) => String(entry?.id || '') === String(state.selectedGroup))?.chat_id || '')
            : (state.characters[state.thisChid]?.chat || ''),
        getCharacterName: (character) => character?.name || '',
        getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        getIsChatSaving: () => state.isChatSaving,
        getActiveChatSaveContext: () => state.activeChatSaveContext,
        isChatTransitionInProgress: () => state.transitionInProgress,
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

    test('patch 409 falls straight through to /api/chats/group/save and full-save 409 triggers single loadGroupChat retry', async () => {
        const requests = [];
        let fullSaveAttempts = 0;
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
                        return createJsonResponse({ error: 'integrity' }, { status: 409 });
                    }
                    if (url === '/api/chats/group/save') {
                        fullSaveAttempts += 1;
                        if (fullSaveAttempts === 1) {
                            return createJsonResponse({ error: 'integrity' }, { status: 409 });
                        }
                        return createJsonResponse({ ok: true, integrity: 'g-int-recovered' });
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
            '/api/chats/group/save',
            '/api/chats/group/patch',
            '/api/chats/group/save',
        ]);
        expect(params.resolveChatWriteConflictForTarget).toHaveBeenCalledTimes(1);
        expect(params.loadGroupChat).toHaveBeenCalledTimes(1);
        expect(requests[2].body.integrity).toBe('g-int-server');
        expect(requests[3].body.chat[0].chat_metadata.integrity).toBe('g-int-server');
        expect(chatMetadata.integrity).toBe('g-int-recovered');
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
});
