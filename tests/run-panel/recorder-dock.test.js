// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';

import {
    createRunStore,
    createRecorder,
    RUN_HISTORY_NAMESPACE,
    runDocNamespace,
    parseRunKey,
} from '../../public/scripts/run-panel/index.js';
import { registerRunPanelLocaleData } from '../../public/scripts/run-panel/locale-data.js';

function createFakeServerGlobalState() {
    /** @type {Map<string, Map<string, object>>} */
    const storesByHandle = new Map();
    const listeners = new Map();
    let failGet = null;
    let failUpdate = null;
    let currentState = {
        accountsEnabled: true,
        handle: 'alice',
        settingsReady: true,
        translate: (s) => s,
    };

    function bucketFor(handle) {
        const key = handle || '__anonymous__';
        if (!storesByHandle.has(key)) storesByHandle.set(key, new Map());
        return storesByHandle.get(key);
    }

    function activeBucket() {
        return bucketFor(currentState.handle || (currentState.accountsEnabled ? '' : 'default'));
    }

    const ctx = {
        get accountsEnabled() { return currentState.accountsEnabled; },
        get currentUser() { return currentState.handle ? { handle: currentState.handle } : null; },
        get settingsReady() { return currentState.settingsReady; },
        translate: (s) => currentState.translate(s),
        getCurrentLocale: () => 'en',
        eventTypes: {
            VFS_MUTATED: 'ai_vfs_mutated',
        },
        eventSource: {
            on(evt, fn) {
                if (!listeners.has(evt)) listeners.set(evt, new Set());
                listeners.get(evt).add(fn);
            },
            off(evt, fn) { listeners.get(evt)?.delete(fn); },
            removeListener(evt, fn) { listeners.get(evt)?.delete(fn); },
            emit(evt, payload) {
                for (const fn of [...(listeners.get(evt) || [])]) fn(payload);
            },
        },
        getGlobalState: jest.fn(async (ns) => {
            if (failGet) {
                const err = failGet;
                failGet = null;
                return { ok: false, state: null, reason: 'http_error', hint: String(err?.message || err) };
            }
            const raw = activeBucket().get(ns);
            return { ok: true, state: raw ? JSON.parse(JSON.stringify(raw)) : null };
        }),
        getGlobalStateBatch: jest.fn(async (namespaces) => {
            if (failGet) {
                const err = failGet;
                failGet = null;
                return { ok: false, results: new Map(), reason: 'http_error', hint: String(err?.message || err) };
            }
            const bucket = activeBucket();
            const results = new Map();
            for (const ns of namespaces) {
                const raw = bucket.get(ns);
                results.set(ns, { ok: true, state: raw ? JSON.parse(JSON.stringify(raw)) : null });
            }
            return { ok: true, results };
        }),
        updateGlobalState: jest.fn(async (ns, updater) => {
            if (failUpdate) {
                const err = failUpdate;
                failUpdate = null;
                return { ok: false, reason: 'http_error', hint: String(err?.message || err) };
            }
            const bucket = activeBucket();
            const cur = bucket.get(ns);
            const clone = cur ? JSON.parse(JSON.stringify(cur)) : {};
            const next = await updater(clone, { attempt: 0, namespace: ns });
            if (next === undefined || next === null) {
                return { ok: true, state: clone, updated: false };
            }
            const stored = JSON.parse(JSON.stringify(next));
            bucket.set(ns, stored);
            return { ok: true, state: JSON.parse(JSON.stringify(stored)), updated: true };
        }),
        deleteGlobalState: jest.fn(async (ns) => {
            activeBucket().delete(ns);
            return { ok: true };
        }),
    };

    const setAccountContext = ({ accountsEnabled = false, handle = null, settingsReady = true, translate = (s) => s } = {}) => {
        currentState = { accountsEnabled, handle, settingsReady, translate };
        globalThis.Luker = { getContext: () => ctx };
    };

    setAccountContext({ accountsEnabled: true, handle: 'alice', settingsReady: true });

    return {
        ctx,
        bucketFor,
        setAccountContext,
        setFailNextGet: (err) => { failGet = err; },
        setFailNextUpdate: (err) => { failUpdate = err; },
    };
}

let serverEnv;

describe('run-panel recorder', () => {
    beforeEach(() => {
        serverEnv = createFakeServerGlobalState();
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('two stores emitting identical runIds are keyed by composite ${source}:${runId} and persisted in server Global State', async () => {
        const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1700000000000);
        const orchStore = createRunStore();
        const searchStore = createRunStore();
        const recorder = createRecorder();
        recorder.attach(orchStore, 'orchestrator');
        recorder.attach(searchStore, 'search');

        const stopOrch = jest.fn();
        const stopSearch = jest.fn();

        const orchRunId = orchStore.startRun({ mode: 'spec', stopFn: stopOrch });
        const searchRunId = searchStore.startRun({ mode: 'search', stopFn: stopSearch });
        expect(orchRunId).toBe(searchRunId);

        expect(recorder.stop(`search:${searchRunId}`)).toBe(true);
        expect(stopSearch).toHaveBeenCalledTimes(1);
        expect(stopOrch).not.toHaveBeenCalled();

        orchStore.finishRun({ runId: orchRunId, status: 'committed', finalText: 'orch-output' });
        searchStore.finishRun({ runId: searchRunId, status: 'committed', finalText: 'search-output' });
        await recorder.flush();

        const history = recorder.history();
        expect(history).toHaveLength(2);
        expect(history.map(r => r.runKey).sort()).toEqual([
            `orchestrator:${orchRunId}`,
            `search:${searchRunId}`,
        ]);
        expect(recorder.getRun(`orchestrator:${orchRunId}`)?.finalText).toBe('orch-output');
        expect(recorder.getRun(`search:${searchRunId}`)?.finalText).toBe('search-output');

        recorder.removeRun(`search:${searchRunId}`);
        await recorder.flush();
        const remaining = recorder.history();
        expect(remaining).toHaveLength(1);
        expect(remaining[0].source).toBe('orchestrator');
        expect(remaining[0].runId).toBe(orchRunId);

        // Persisted in server Global State index + body doc, deleted run body cleaned up
        const aliceDocs = serverEnv.bucketFor('alice');
        const indexDoc = aliceDocs.get(RUN_HISTORY_NAMESPACE);
        expect(indexDoc?.entries).toHaveLength(1);
        expect(indexDoc.entries[0].source).toBe('orchestrator');
        expect(aliceDocs.has(runDocNamespace(`orchestrator:${orchRunId}`))).toBe(true);
        expect(aliceDocs.has(runDocNamespace(`search:${searchRunId}`))).toBe(false);

        // Fresh recorder (simulating another browser/reload) hydrates from server Global State
        const reloaded = createRecorder();
        await reloaded.refresh();
        expect(reloaded.history()).toHaveLength(1);
        expect(reloaded.getRun(`orchestrator:${orchRunId}`)?.finalText).toBe('orch-output');

        reloaded.detach();
        recorder.detach();
        nowSpy.mockRestore();
    });

    test('accountsEnabled: true without handle returns empty history and never writes to Global State', async () => {
        serverEnv.setAccountContext({ accountsEnabled: true, handle: null, settingsReady: true });
        const store = createRunStore();
        const recorder = createRecorder();
        recorder.attach(store, 'orchestrator');

        const runId = store.startRun({ mode: 'loop' });
        store.finishRun({ runId, status: 'committed', finalText: 'secret-chat-text' });
        await recorder.flush();

        expect(serverEnv.ctx.updateGlobalState).not.toHaveBeenCalled();
        expect(recorder.history()).toEqual([]);

        recorder.detach();
    });

    test('server load failure surfaces error and preserves existing server and in-memory state intact', async () => {
        const errors = [];
        const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const store = createRunStore();
        const recorder = createRecorder({
            onError: (err) => errors.push(err),
        });
        recorder.attach(store, 'orchestrator');

        const runId = store.startRun({ mode: 'loop' });
        store.finishRun({ runId, status: 'committed', finalText: 'persisted-run' });
        await recorder.flush();
        expect(recorder.history()).toHaveLength(1);

        serverEnv.setFailNextGet(new Error('503 backend unavailable'));
        await recorder.refresh();

        expect(errors.length).toBeGreaterThanOrEqual(1);
        expect(errors[0].type).toBe('load');
        expect(recorder.getStorageError()?.type).toBe('load');
        expect(consoleSpy).toHaveBeenCalled();
        // Existing cache and server state stay intact
        expect(recorder.history()).toHaveLength(1);
        expect(recorder.history()[0].finalText).toBe('persisted-run');

        recorder.detach();
    });

    test('server write failure surfaces error, rolls back optimistic entry, and preserves previous server history intact', async () => {
        const errors = [];
        const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const store = createRunStore();
        const recorder = createRecorder({
            onError: (err) => errors.push(err),
        });
        recorder.attach(store, 'orchestrator');

        for (let i = 1; i <= 3; i++) {
            const id = store.startRun({ mode: 'loop' });
            store.finishRun({ runId: id, status: 'committed', finalText: `run-${i}` });
        }
        await recorder.flush();
        const beforeFailure = JSON.stringify(serverEnv.bucketFor('alice').get(RUN_HISTORY_NAMESPACE));
        expect(JSON.parse(beforeFailure).entries).toHaveLength(3);

        serverEnv.setFailNextUpdate(new Error('storage write rejected'));
        const id4 = store.startRun({ mode: 'loop' });
        store.finishRun({ runId: id4, status: 'committed', finalText: 'run-4' });
        await recorder.flush();

        expect(errors.length).toBeGreaterThanOrEqual(1);
        expect(errors[0].type).toBe('storage');
        expect(recorder.getStorageError()?.type).toBe('storage');
        expect(consoleSpy).toHaveBeenCalled();
        expect(JSON.stringify(serverEnv.bucketFor('alice').get(RUN_HISTORY_NAMESPACE))).toBe(beforeFailure);
        expect(recorder.history()).toHaveLength(3);

        recorder.detach();
    });

    test('unbounded trace data stays completely intact in server Global State and trace serialization', async () => {
        const longFinal = 'F'.repeat(60000);
        const longSection = 'B'.repeat(60000);
        const longParamValue = 'P'.repeat(2500);
        const argsObj = {};
        for (let i = 1; i <= 20; i++) {
            argsObj[`param_${i}`] = `${i}:${longParamValue}`;
        }

        const store = createRunStore();
        const recorder = createRecorder();
        recorder.attach(store, 'orchestrator');

        const runId = store.startRun({ mode: 'loop' });
        const roundId = store.appendRound({ runId, round: { id: 'agent-1', label: 'Round 1' } });
        const tcId = store.ensureSection({
            runId,
            roundId,
            section: { id: 'tool-1', kind: 'tool_call', title: 'Tool: search_tool', meta: { args: argsObj } },
        });
        store.appendToSection({ runId, roundId, sectionId: tcId, delta: JSON.stringify(argsObj) });
        store.setSectionStatus({ runId, roundId, sectionId: tcId, status: 'done' });

        const trId = store.ensureSection({
            runId,
            roundId,
            section: { id: 'tool-result-1', kind: 'tool_result', title: 'Tool: search_tool', meta: { ok: true } },
        });
        store.appendToSection({ runId, roundId, sectionId: trId, delta: longSection });
        store.setSectionStatus({ runId, roundId, sectionId: trId, status: 'done' });

        store.finishRun({ runId, status: 'committed', finalText: longFinal });
        await recorder.flush();

        const saved = recorder.history()[0];
        expect(saved.finalText).toBe(longFinal);
        expect(saved.rounds[0].sections[1].body).toBe(longSection);

        const exported = JSON.parse(recorder.serializeRunTrace(saved));
        expect(exported.finalText).toBe(longFinal);
        expect(exported.rounds[0].sections[1].body).toBe(longSection);
        expect(exported.rounds[0].sections[0].meta.args.param_20).toBe(`20:${longParamValue}`);

        recorder.detach();
    });

    test('recorder resets owner, history, and storageError when signed out and reloads from server Global State on re-sign-in', async () => {
        const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        serverEnv.setFailNextGet(new Error('temporary outage'));
        const recorder = createRecorder();

        await recorder.refresh();
        expect(recorder.history()).toEqual([]);
        expect(recorder.getStorageError()?.type).toBe('load');

        // Sign out: history and storageError both clear
        serverEnv.setAccountContext({ accountsEnabled: true, handle: null, settingsReady: true });
        expect(recorder.history()).toEqual([]);
        expect(recorder.getStorageError()).toBeNull();

        // Server now has a saved run for alice and alice signs back in
        const docNs = runDocNamespace('orchestrator:7');
        serverEnv.bucketFor('alice').set(RUN_HISTORY_NAMESPACE, {
            version: 2,
            entries: [{ runKey: 'orchestrator:7', docNs, source: 'orchestrator', runId: 7, startedAtWall: 1700000001000 }],
        });
        serverEnv.bucketFor('alice').set(docNs, {
            version: 1,
            run: { source: 'orchestrator', runId: 7, runKey: 'orchestrator:7', status: 'committed', finalText: 'fresh', startedAtWall: 1700000001000 },
        });
        serverEnv.setAccountContext({ accountsEnabled: true, handle: 'alice', settingsReady: true });
        await recorder.refresh();
        expect(recorder.history()).toHaveLength(1);
        expect(recorder.getRun('orchestrator:7')?.finalText).toBe('fresh');
        expect(recorder.getStorageError()).toBeNull();

        recorder.detach();
        consoleSpy.mockRestore();
    });

    test('parseRunKey handles { source, runKey } without runId', () => {
        expect(parseRunKey({ source: 'orchestrator', runKey: 'orchestrator:42' })).toEqual({
            source: 'orchestrator',
            runId: '42',
            runKey: 'orchestrator:42',
        });
        expect(parseRunKey({ source: 'search', runKey: '7' })).toEqual({
            source: 'search',
            runId: '7',
            runKey: 'search:7',
        });
    });
});

describe('run-panel locale-data and neutral label contracts', () => {
    beforeEach(() => {
        serverEnv = createFakeServerGlobalState();
    });

    test('registerRunPanelLocaleData registers matching zh-cn and zh-tw key sets without unescaped semicolons', () => {
        const captured = {};
        registerRunPanelLocaleData((locale, data) => {
            captured[locale] = data;
        });

        expect(Object.keys(captured)).toEqual(['zh-cn', 'zh-tw']);
        const cnKeys = Object.keys(captured['zh-cn']).sort();
        const twKeys = Object.keys(captured['zh-tw']).sort();
        expect(cnKeys).toEqual(twKeys);

        for (const key of cnKeys) {
            expect(key.replace(/\\;/g, '')).not.toContain(';');
        }
    });

    test('renders neutral labels for generic or unlabelled sources without defaulting to orchestrator or Pipeline', async () => {
        const { runKeyOf } = await import('../../public/scripts/run-panel/recorder.js');
        const { buildRunView } = await import('../../public/scripts/run-panel/dock-model.js');
        const { modeInfo } = await import('../../public/scripts/run-panel/dock-i18n.js');

        expect(runKeyOf('', 42)).toBe('run:42');
        expect(buildRunView({ runId: 42, status: 'done', rounds: [] })?.source).toBe('run');
        expect(modeInfo('custom_batch').label).toBe('custom batch');

        const store = createRunStore();
        const recorder = createRecorder();
        recorder.attach(store);
        const defaultRunId = store.startRun({ mode: 'custom_batch' });
        store.finishRun({ runId: defaultRunId, status: 'done', finalText: 'batch-done' });
        expect(recorder.current()?.source).toBe('run');
        expect(recorder.current()?.runKey).toBe(`run:${defaultRunId}`);

        recorder.detach();
    });
});
