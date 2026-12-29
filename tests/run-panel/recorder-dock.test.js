/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeAll, beforeEach, afterEach, jest } from '@jest/globals';

import {
    createRunStore,
    createRecorder,
    createDock,
    RUN_HISTORY_NAMESPACE,
    runDocNamespace,
    parseRunKey,
    attachDock,
    openRunDock,
    toggleRunDock,
    getRunRecorder,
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

beforeAll(() => {
    if (!globalThis.matchMedia) {
        globalThis.matchMedia = () => ({
            matches: false,
            addEventListener: () => {},
            removeEventListener: () => {},
        });
    }
    if (!globalThis.requestAnimationFrame) {
        globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
    }
    if (!globalThis.cancelAnimationFrame) {
        globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
    }
    if (!globalThis.CSS) globalThis.CSS = {};
    if (typeof globalThis.CSS.escape !== 'function') {
        globalThis.CSS.escape = (s) => String(s).replace(/[^a-zA-Z0-9_\u00a0-\uffff-]/g, (c) => `\\${c}`);
    }
});

describe('run-panel recorder & dock', () => {
    beforeEach(() => {
        document.head.innerHTML = '';
        document.body.innerHTML = '';
        globalThis.localStorage.clear();
        serverEnv = createFakeServerGlobalState();
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('two stores emitting identical runIds are keyed by composite ${source}:${runId} and persisted in server Global State without touching localStorage', async () => {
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

        // Zero business data written to localStorage
        expect(globalThis.localStorage.length).toBe(0);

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

    test('dock exportTrace selects the exact ${source}:${runId} run when runIds collide', () => {
        const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1700000000000);
        const orchStore = createRunStore();
        const searchStore = createRunStore();
        const recorder = createRecorder();
        recorder.attach(orchStore, 'orchestrator');
        recorder.attach(searchStore, 'search');

        const orchRunId = orchStore.startRun({ mode: 'spec' });
        orchStore.finishRun({ runId: orchRunId, status: 'committed', finalText: 'orch-only-text' });
        const searchRunId = searchStore.startRun({ mode: 'search' });
        searchStore.finishRun({ runId: searchRunId, status: 'committed', finalText: 'search-only-text' });
        expect(orchRunId).toBe(searchRunId);

        let capturedBlob = null;
        globalThis.URL.createObjectURL = jest.fn((blob) => {
            capturedBlob = blob;
            return 'blob:test';
        });
        globalThis.URL.revokeObjectURL = jest.fn();
        jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

        const dock = createDock({ recorder });
        dock.open();
        // Latest started run is search, so dock displays search:${searchRunId}
        const moreBtn = document.querySelector('.rp-dock-more');
        moreBtn.click();
        const exportBtn = [...document.querySelectorAll('.rp-menu-item')].find(el => el.textContent.includes('Export trace'));
        exportBtn.click();

        expect(capturedBlob).not.toBeNull();
        const serialized = dock.serializeCurrentTrace();
        const parsed = JSON.parse(serialized);
        expect(parsed.source).toBe('search');
        expect(parsed.finalText).toBe('search-only-text');

        dock.destroy();
        recorder.detach();
        nowSpy.mockRestore();
    });

    test('accountsEnabled: true without handle returns empty history and never writes to Global State or localStorage', async () => {
        serverEnv.setAccountContext({ accountsEnabled: true, handle: null, settingsReady: true });
        const store = createRunStore();
        const recorder = createRecorder();
        recorder.attach(store, 'orchestrator');

        const runId = store.startRun({ mode: 'loop' });
        store.finishRun({ runId, status: 'committed', finalText: 'secret-chat-text' });
        await recorder.flush();

        expect(globalThis.localStorage.length).toBe(0);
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

    test('unbounded trace data stays completely intact in server Global State, dock details, and export', async () => {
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

        const dock = createDock({ recorder });
        dock.open();
        const exported = JSON.parse(dock.serializeCurrentTrace());
        expect(exported.finalText).toBe(longFinal);
        expect(exported.rounds[0].sections[1].body).toBe(longSection);
        expect(exported.rounds[0].sections[0].meta.args.param_20).toBe(`20:${longParamValue}`);

        // Expand the agent row in dock and confirm all 20 parameters and full text are rendered untruncated
        const agentHead = document.querySelector('.rp-dock-agent-head');
        agentHead.click();
        const dts = [...document.querySelectorAll('.rp-dock-detail .rp-kv dt')];
        const dds = [...document.querySelectorAll('.rp-dock-detail .rp-kv dd')];
        expect(dts).toHaveLength(20);
        expect(dts[19].textContent).toBe('param_20');
        expect(dds[19].textContent).toBe(`20:${longParamValue}`);
        expect(document.querySelector('.rp-dock-detail').textContent).not.toContain('…and');

        const resultTextBlock = [...document.querySelectorAll('.rp-dock-detail .rp-textblock')].find(el => el.textContent.startsWith('BBBB'));
        expect(resultTextBlock.textContent).toBe(longSection);

        dock.destroy();
        recorder.detach();
    });

    test('attachDock, openRunDock, toggleRunDock, getRunRecorder load styles idempotently and render safely without innerHTML', async () => {
        jest.useFakeTimers();
        try {
            const store = createRunStore();
            attachDock(store, { source: 'test-source' });
            attachDock(store, { source: 'test-source' });

            expect(document.querySelectorAll('link[href*="tokens.css"]')).toHaveLength(1);
            expect(document.querySelectorAll('link[href*="dock.css"]')).toHaveLength(1);

            const recorder = getRunRecorder();
            expect(recorder.hasSource('test-source')).toBe(true);

            await openRunDock();
            const dockEl = document.querySelector('.rp-dock');
            expect(dockEl).not.toBeNull();
            expect(dockEl.dataset.state).toBe('open');

            const runId = store.startRun({ mode: 'loop' });
            store.finishRun({ runId, status: 'committed', finalText: '<img src=x onerror="alert(1)"><script>boom()</script>' });
            jest.advanceTimersByTime(100);
            expect(dockEl.querySelector('img')).toBeNull();
            expect(dockEl.querySelector('script')).toBeNull();
            expect(dockEl.textContent).toContain('<img src=x onerror="alert(1)"><script>boom()</script>');

            await toggleRunDock();
            expect(dockEl.dataset.state).toBe('closed');
            await toggleRunDock();
            expect(dockEl.dataset.state).toBe('open');
        } finally {
            jest.useRealTimers();
        }
    });

    test('createDock before sign-in lazily reloads prefs on handle change and does not clobber signed-in prefs', () => {
        // Alice previously saved autoOpen: false and a custom position
        globalThis.localStorage.setItem('orchestraLens.dock.v1::alice', JSON.stringify({
            autoOpen: false,
            pos: { right: 88, bottom: 140 },
        }));
        globalThis.localStorage.setItem('orchestraLens.dock.v1::bob', JSON.stringify({
            autoOpen: true,
            pos: { right: 32, bottom: 96 },
        }));

        // Construct dock BEFORE sign-in (accountsEnabled: true, handle: null)
        serverEnv.setAccountContext({ accountsEnabled: true, handle: null, settingsReady: false });
        const store = createRunStore();
        const recorder = createRecorder();
        recorder.attach(store, 'orchestrator');

        const dock = createDock({ recorder });

        // Pre-sign-in toggle/save attempts must not clobber Alice's stored prefs
        dock.open();
        const moreBtn = document.querySelector('.rp-dock-more');
        moreBtn?.click();
        const autoItem = [...document.querySelectorAll('.rp-menu-item')].find(el => el.textContent.includes('Open automatically on run'));
        autoItem?.click();
        dock.close();
        expect(JSON.parse(globalThis.localStorage.getItem('orchestraLens.dock.v1::alice'))).toEqual({
            autoOpen: false,
            pos: { right: 88, bottom: 140 },
        });

        // Sign in as Alice -> starting a run respects Alice's autoOpen: false (goes to pill, not open)
        serverEnv.setAccountContext({ accountsEnabled: true, handle: 'alice', settingsReady: true });
        const runId = store.startRun({ mode: 'spec' });
        expect(dock.isOpen()).toBe(false);
        expect(document.querySelector('.rp-dock').dataset.state).toBe('pill');

        // Opening dock applies Alice's saved position and autoOpen: false
        dock.open();
        expect(document.querySelector('.rp-dock').style.right).toBe('88px');
        expect(document.querySelector('.rp-dock').style.bottom).toBe('140px');
        document.querySelector('.rp-dock-more').click();
        const aliceToggle = [...document.querySelectorAll('.rp-menu-item')].find(el => el.textContent.includes('Open automatically on run'));
        expect(aliceToggle.getAttribute('aria-checked')).toBe('false');
        document.querySelector('.rp-dock-more').click(); // close menu

        // Switch account to Bob -> refresh/open reloads Bob's prefs
        serverEnv.setAccountContext({ accountsEnabled: true, handle: 'bob', settingsReady: true });
        dock.open();
        expect(document.querySelector('.rp-dock').style.right).toBe('32px');
        expect(document.querySelector('.rp-dock').style.bottom).toBe('96px');
        document.querySelector('.rp-dock-more').click();
        const bobToggle = [...document.querySelectorAll('.rp-menu-item')].find(el => el.textContent.includes('Open automatically on run'));
        expect(bobToggle.getAttribute('aria-checked')).toBe('true');

        store.finishRun({ runId, status: 'committed', finalText: 'done' });
        dock.destroy();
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

    test('dock.destroy cancels pending toastTimer and renderSoon timers', async () => {
        jest.useFakeTimers();
        try {
            Object.defineProperty(navigator, 'clipboard', {
                configurable: true,
                value: { writeText: jest.fn(async () => {}) },
            });
            const store = createRunStore();
            const recorder = createRecorder();
            recorder.attach(store, 'orchestrator');
            const dock = createDock({ recorder });
            dock.open();

            const run1 = store.startRun({ mode: 'spec' });
            store.finishRun({ runId: run1, status: 'committed', finalText: 'done' });
            jest.advanceTimersByTime(100); // flush renderSoon so finalEl + copy button render

            // Click copy button to schedule toastTimer (1600ms)
            const copyBtn = document.querySelector('.rp-dock-final .lw-ibtn');
            expect(copyBtn).not.toBeNull();
            copyBtn.click();
            await Promise.resolve();
            await Promise.resolve();
            const toastEl = document.querySelector('.rp-dock-toast');
            expect(toastEl.hidden).toBe(false);

            // Now schedule a fresh renderSoon (60ms) before destroy
            const run2 = store.startRun({ mode: 'spec' });
            store.appendRound({ runId: run2, round: { id: 'r1', label: 'R1' } });
            jest.advanceTimersByTime(20); // flush recorder.emitSoon rAF (~16ms) -> schedules dock renderSoon (60ms)

            expect(jest.getTimerCount()).toBeGreaterThanOrEqual(3); // ticker + toastTimer + renderSoon

            dock.destroy();
            expect(jest.getTimerCount()).toBe(0);
            jest.advanceTimersByTime(5000);
            expect(toastEl.hidden).toBe(false); // toastTimer never fired after destroy
            recorder.detach();
        } finally {
            jest.useRealTimers();
        }
    });

    test('dock renders sd round labels, live partial images, prompts, and errors without dropping completed image sections', () => {
        jest.useFakeTimers();
        const sdStore = createRunStore();
        const recorder = createRecorder();
        recorder.attach(sdStore, 'sd');
        const dock = createDock({ recorder });
        try {
            dock.open();

            const runId = sdStore.startRun({ mode: 'image' });
            const roundId = sdStore.appendRound({ runId, round: { id: 'image-job-1', label: 'Message #4' } });
            const p0 = sdStore.ensureSection({ runId, roundId, section: { id: 'p0', kind: 'prompt', title: 'Prompt 1' } });
            sdStore.appendToSection({ runId, roundId, sectionId: p0, delta: '1girl, harbor lantern' });
            sdStore.setSectionStatus({ runId, roundId, sectionId: p0, status: 'done' });
            const img0 = sdStore.ensureSection({ runId, roundId, section: { id: 'img0', kind: 'image', title: 'Image 1' } });
            const img1 = sdStore.ensureSection({ runId, roundId, section: { id: 'img1', kind: 'image', title: 'Image 2' } });
            const unsafeImg = sdStore.ensureSection({ runId, roundId, section: { id: 'img2', kind: 'image', title: 'Image 3' } });

            jest.advanceTimersByTime(100);
            expect(document.querySelector('.rp-dock-agent-name')?.textContent).toBe('Message #4');

            // Complete Image 1 while Image 2 is still running; Image 3 gets an unsafe URL scheme
            sdStore.setSectionStatus({ runId, roundId, sectionId: img0, status: 'done', meta: { imageUrl: '/user/images/harbor-1.png' } });
            sdStore.setSectionStatus({ runId, roundId, sectionId: unsafeImg, status: 'done', meta: { imageUrl: 'javascript:alert(1)' } });
            jest.advanceTimersByTime(100);

            // Expand row and verify Image 1 renders <img> while Image 2 still shows Running and unsafe URL is ignored
            document.querySelector('.rp-dock-agent-head')?.click();
            const renderedImgs = [...document.querySelectorAll('.rp-dock-detail img.rp-step-image')];
            expect(renderedImgs.map(el => el.getAttribute('src'))).toEqual(['/user/images/harbor-1.png']);
            expect(document.querySelector('.rp-dock-detail')?.textContent).toContain('1girl, harbor lantern');
            expect(document.querySelector('.rp-dock-detail')?.textContent).toContain('Image 2');

            // Fail Image 2 and append Error 2
            sdStore.setSectionStatus({ runId, roundId, sectionId: img1, status: 'failed' });
            const err1 = sdStore.ensureSection({ runId, roundId, section: { id: 'err1', kind: 'error', title: 'Error 2' } });
            sdStore.appendToSection({ runId, roundId, sectionId: err1, delta: 'connection reset' });
            sdStore.setSectionStatus({ runId, roundId, sectionId: err1, status: 'failed' });
            sdStore.setRoundStatus({ runId, roundId, status: 'failed' });
            sdStore.finishRun({ runId, status: 'error' });
            jest.advanceTimersByTime(100);

            expect(document.querySelector('.rp-dock-detail img.rp-step-image')?.getAttribute('src')).toBe('/user/images/harbor-1.png');
            expect(document.querySelector('.rp-dock-detail .rp-step-err')?.textContent).toContain('connection reset');
        } finally {
            dock.destroy();
            recorder.detach();
            jest.useRealTimers();
        }
    });

});

describe('run-panel locale-data and theme contracts', () => {
    beforeEach(() => {
        document.head.innerHTML = '';
        document.body.innerHTML = '';
        globalThis.localStorage.clear();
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

    test('createDock reads shared theme from lens-shared/prefs.js', async () => {
        const { savePrefs } = await import('../../public/scripts/lens-shared/prefs.js');

        savePrefs({ theme: 'light' });
        const recorder = createRecorder();
        const dock = createDock({ recorder });
        expect(document.querySelector('.rpdock')?.getAttribute('data-theme')).toBe('light');
        dock.destroy();
        recorder.detach();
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

        const customStore = createRunStore();
        recorder.attach(customStore, 'custom_worker');
        const customRunId = customStore.startRun({ mode: 'custom_batch' });
        const dock = createDock({ recorder });
        dock.open();
        const titleText = document.querySelector('.rp-dock-name')?.textContent || '';
        expect(titleText).toContain('custom worker');
        expect(titleText).not.toContain('Orchestration');
        expect(titleText).not.toContain('Pipeline');

        customStore.finishRun({ runId: customRunId, status: 'done', finalText: 'neutral-result' });
        dock.setSize('large');
        const finalNote = document.querySelector('.rp-final-note')?.textContent || '';
        expect(finalNote).toBe('');

        dock.destroy();
        recorder.detach();
    });

});
