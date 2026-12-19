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
