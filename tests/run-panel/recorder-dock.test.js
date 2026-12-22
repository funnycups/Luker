/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeAll, beforeEach, afterEach, jest } from '@jest/globals';

import {
    createRunStore,
    createRecorder,
    createDock,
    HISTORY_KEY,
    parseRunKey,
    attachDock,
    openRunDock,
    toggleRunDock,
    getRunRecorder,
    getRunDockPrefs,
    setRunDockPrefs,
    resetRunDockPosition,
    subscribeRunDockPrefs,
} from '../../public/scripts/run-panel/index.js';
import { registerRunPanelLocaleData } from '../../public/scripts/run-panel/locale-data.js';
import { accountLocalStorage } from '../../public/scripts/lens-shared/current-account.js';

function createMemoryStorage() {
    const map = new Map();
    return {
        map,
        getItem(k) { return map.has(k) ? map.get(k) : null; },
        setItem(k, v) { map.set(k, String(v)); },
        removeItem(k) { map.delete(k); },
    };
}

function setAccountContext({ accountsEnabled = false, handle = null, settingsReady = true, translate = (s) => s } = {}) {
    globalThis.Luker = {
        getContext: () => ({
            accountsEnabled,
            currentUser: handle ? { handle } : null,
            settingsReady,
            translate,
            getCurrentLocale: () => 'en',
        }),
    };
}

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
        setAccountContext({ accountsEnabled: true, handle: 'alice', settingsReady: true });
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('two stores emitting identical runIds are keyed by composite ${source}:${runId} without collision', () => {
        const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1700000000000);
        const orchStore = createRunStore();
        const searchStore = createRunStore();
        const storage = accountLocalStorage();
        const recorder = createRecorder({ storage });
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

        const history = recorder.history();
        expect(history).toHaveLength(2);
        expect(history.map(r => r.runKey).sort()).toEqual([
            `orchestrator:${orchRunId}`,
            `search:${searchRunId}`,
        ]);
        expect(recorder.getRun(`orchestrator:${orchRunId}`)?.finalText).toBe('orch-output');
        expect(recorder.getRun(`search:${searchRunId}`)?.finalText).toBe('search-output');

        recorder.removeRun(`search:${searchRunId}`);
        const remaining = recorder.history();
        expect(remaining).toHaveLength(1);
        expect(remaining[0].source).toBe('orchestrator');
        expect(remaining[0].runId).toBe(orchRunId);

        const persisted = JSON.parse(globalThis.localStorage.getItem(`${HISTORY_KEY}::alice`));
        expect(persisted).toHaveLength(1);
        expect(persisted[0].source).toBe('orchestrator');

        recorder.detach();
        nowSpy.mockRestore();
    });

    test('dock exportTrace selects the exact ${source}:${runId} run when runIds collide', () => {
        const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1700000000000);
        const orchStore = createRunStore();
        const searchStore = createRunStore();
        const recorder = createRecorder({ storage: accountLocalStorage() });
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

    test('accountsEnabled: true without handle returns empty history and never writes to storage', () => {
        setAccountContext({ accountsEnabled: true, handle: null, settingsReady: true });
        const store = createRunStore();
        const recorder = createRecorder({ storage: accountLocalStorage() });
        recorder.attach(store, 'orchestrator');

        const runId = store.startRun({ mode: 'loop' });
        store.finishRun({ runId, status: 'committed', finalText: 'secret-chat-text' });

        expect(globalThis.localStorage.length).toBe(0);
        expect(recorder.history()).toEqual([]);

        recorder.detach();
    });

    test('corrupted localStorage JSON surfaces error and never overwrites existing entry with [snap]', () => {
        const corruptedRaw = '{not valid json!!!';
        globalThis.localStorage.setItem(`${HISTORY_KEY}::alice`, corruptedRaw);

        const errors = [];
        const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const store = createRunStore();
        const recorder = createRecorder({
            storage: accountLocalStorage(),
            onError: (err) => errors.push(err),
        });
        recorder.attach(store, 'orchestrator');

        const runId = store.startRun({ mode: 'loop' });
        store.finishRun({ runId, status: 'committed', finalText: 'new-run' });

        expect(errors.length).toBeGreaterThanOrEqual(1);
        expect(errors[0].type).toBe('parse');
        expect(recorder.getStorageError()?.type).toBe('parse');
        expect(consoleSpy).toHaveBeenCalled();
        expect(globalThis.localStorage.getItem(`${HISTORY_KEY}::alice`)).toBe(corruptedRaw);

        recorder.detach();
    });

    test('localStorage quota error surfaces error and preserves existing stored history intact', () => {
        const backing = createMemoryStorage();
        let throwQuota = false;
        const quotaStorage = {
            getHandle: () => 'alice',
            getItem: (k) => backing.getItem(k),
            setItem: (k, v) => {
                if (throwQuota) {
                    throw new DOMException('Quota exceeded', 'QuotaExceededError');
                }
                backing.setItem(k, v);
            },
            removeItem: (k) => backing.removeItem(k),
        };

        const errors = [];
        const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const store = createRunStore();
        const recorder = createRecorder({
            storage: quotaStorage,
            onError: (err) => errors.push(err),
        });
        recorder.attach(store, 'orchestrator');

        for (let i = 1; i <= 3; i++) {
            const id = store.startRun({ mode: 'loop' });
            store.finishRun({ runId: id, status: 'committed', finalText: `run-${i}` });
        }
        const beforeFailure = backing.getItem(HISTORY_KEY);
        expect(JSON.parse(beforeFailure)).toHaveLength(3);

        throwQuota = true;
        const id4 = store.startRun({ mode: 'loop' });
        store.finishRun({ runId: id4, status: 'committed', finalText: 'run-4' });

        expect(errors.length).toBeGreaterThanOrEqual(1);
        expect(errors[0].type).toBe('quota');
        expect(recorder.getStorageError()?.type).toBe('quota');
        expect(consoleSpy).toHaveBeenCalled();
        expect(backing.getItem(HISTORY_KEY)).toBe(beforeFailure);

        recorder.detach();
    });

    test('unbounded trace data stays completely intact in history, dock details, and export', () => {
        const longFinal = 'F'.repeat(60000);
        const longSection = 'B'.repeat(60000);
        const longParamValue = 'P'.repeat(2500);
        const argsObj = {};
        for (let i = 1; i <= 20; i++) {
            argsObj[`param_${i}`] = `${i}:${longParamValue}`;
        }

        const store = createRunStore();
        const recorder = createRecorder({ storage: accountLocalStorage() });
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
        await new Promise((r) => setTimeout(r, 80));
        expect(dockEl.querySelector('img')).toBeNull();
        expect(dockEl.querySelector('script')).toBeNull();
        expect(dockEl.textContent).toContain('<img src=x onerror="alert(1)"><script>boom()</script>');

        await toggleRunDock();
        expect(dockEl.dataset.state).toBe('closed');
        await toggleRunDock();
        expect(dockEl.dataset.state).toBe('open');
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
        setAccountContext({ accountsEnabled: true, handle: null, settingsReady: false });
        const store = createRunStore();
        const recorder = createRecorder({ storage: accountLocalStorage() });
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
        setAccountContext({ accountsEnabled: true, handle: 'alice', settingsReady: true });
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
        setAccountContext({ accountsEnabled: true, handle: 'bob', settingsReady: true });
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

    test('recorder resets owner, history, and storageError when signed out and reloads on re-sign-in', () => {
        globalThis.localStorage.setItem(`${HISTORY_KEY}::alice`, '{corrupted');
        const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const recorder = createRecorder({ storage: accountLocalStorage() });

        expect(recorder.history()).toEqual([]);
        expect(recorder.getStorageError()?.type).toBe('parse');

        // Sign out: history and storageError both clear
        setAccountContext({ accountsEnabled: true, handle: null, settingsReady: true });
        expect(recorder.history()).toEqual([]);
        expect(recorder.getStorageError()).toBeNull();

        // Storage gets repaired and same user signs back in: must reload from storage
        globalThis.localStorage.setItem(`${HISTORY_KEY}::alice`, JSON.stringify([
            { source: 'orchestrator', runId: 7, status: 'committed', finalText: 'fresh' },
        ]));
        setAccountContext({ accountsEnabled: true, handle: 'alice', settingsReady: true });
        expect(recorder.history()).toHaveLength(1);
        expect(recorder.getRun('orchestrator:7')?.finalText).toBe('fresh');
        expect(recorder.getStorageError()).toBeNull();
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
            const recorder = createRecorder({ storage: accountLocalStorage() });
            recorder.attach(store, 'orchestrator');
            const dock = createDock({ recorder });
            dock.open();

            const run1 = store.startRun({ mode: 'spec' });
            store.finishRun({ runId: run1, status: 'committed', finalText: 'done' });
            jest.advanceTimersByTime(60); // flush renderSoon so finalEl + copy button render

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

    test('dock renders sd round labels, live partial images, prompts, and errors without dropping completed image sections', async () => {
        const sdStore = createRunStore();
        const recorder = createRecorder({ storage: accountLocalStorage() });
        recorder.attach(sdStore, 'sd');
        const dock = createDock({ recorder });
        dock.open();

        const runId = sdStore.startRun({ mode: 'image' });
        const roundId = sdStore.appendRound({ runId, round: { id: 'image-job-1', label: 'Message #4' } });
        const p0 = sdStore.ensureSection({ runId, roundId, section: { id: 'p0', kind: 'prompt', title: 'Prompt 1' } });
        sdStore.appendToSection({ runId, roundId, sectionId: p0, delta: '1girl, harbor lantern' });
        sdStore.setSectionStatus({ runId, roundId, sectionId: p0, status: 'done' });
        const img0 = sdStore.ensureSection({ runId, roundId, section: { id: 'img0', kind: 'image', title: 'Image 1' } });
        const img1 = sdStore.ensureSection({ runId, roundId, section: { id: 'img1', kind: 'image', title: 'Image 2' } });
        const unsafeImg = sdStore.ensureSection({ runId, roundId, section: { id: 'img2', kind: 'image', title: 'Image 3' } });

        await new Promise(r => setTimeout(r, 90));
        expect(document.querySelector('.rp-dock-agent-name')?.textContent).toBe('Message #4');

        // Complete Image 1 while Image 2 is still running; Image 3 gets an unsafe URL scheme
        sdStore.setSectionStatus({ runId, roundId, sectionId: img0, status: 'done', meta: { imageUrl: '/user/images/harbor-1.png' } });
        sdStore.setSectionStatus({ runId, roundId, sectionId: unsafeImg, status: 'done', meta: { imageUrl: 'javascript:alert(1)' } });
        await new Promise(r => setTimeout(r, 90));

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
        await new Promise(r => setTimeout(r, 90));

        expect(document.querySelector('.rp-dock-detail img.rp-step-image')?.getAttribute('src')).toBe('/user/images/harbor-1.png');
        expect(document.querySelector('.rp-dock-detail .rp-step-err')?.textContent).toContain('connection reset');

        dock.destroy();
        recorder.detach();
    });

    test('mobile compact viewport uses floating window (small & large), honors defaultSize prefs, and keeps mobilePos separate from desktop pos', () => {
        const origMatchMedia = globalThis.matchMedia;
        const origW = globalThis.innerWidth;
        const origH = globalThis.innerHeight;
        let isCompactViewport = true;
        globalThis.matchMedia = (q) => ({
            matches: q === '(max-width: 640px)' ? isCompactViewport : false,
            addEventListener: () => {},
            removeEventListener: () => {},
        });
        globalThis.innerWidth = 390;
        globalThis.innerHeight = 844;

        try {
            globalThis.localStorage.setItem('orchestraLens.dock.v1::alice', JSON.stringify({
                autoOpen: true,
                pos: { right: 64, bottom: 110 },
                mobilePos: { right: 18, bottom: 92 },
            }));

            const orchStore = createRunStore();
            const searchStore = createRunStore();
            const recorder = createRecorder({ storage: accountLocalStorage() });
            recorder.attach(orchStore, 'orchestrator');
            recorder.attach(searchStore, 'search');

            const seenPrefs = [];
            const unsub = subscribeRunDockPrefs((p) => seenPrefs.push(p));

            const dock = createDock({ recorder });
            const searchRun = searchStore.startRun({ mode: 'search' });

            const dockEl = document.querySelector('.rp-dock');
            const scrimEl = document.querySelector('.rp-dock-scrim');
            expect(dock.isOpen()).toBe(true);
            expect(dockEl.classList.contains('is-compact')).toBe(true);
            expect(dockEl.dataset.size).toBe('small');
            expect(scrimEl.hidden).toBe(true);
            expect(dockEl.style.right).toBe('18px');
            expect(dockEl.style.bottom).toBe('92px');

            // Menu default-size radio goes through setRunDockPrefs and syncs sibling live docks' _applyExternalPrefs
            const siblingDock = createDock({ recorder });
            siblingDock.open();
            expect(siblingDock.getSize()).toBe('small');
            dockEl.querySelector('.rp-dock-more').click();
            const menuLargeBtn = [...dockEl.querySelectorAll('.rp-menu-item')].find(el => el.textContent.includes('Open in large window by default'));
            menuLargeBtn.click();
            expect(siblingDock.getSize()).toBe('large');
            siblingDock.destroy();
            setRunDockPrefs({ defaultSize: 'small' });

            // Switch defaultSize to large via shared prefs API -> live dock updates and shows centered floating modal
            setRunDockPrefs({ defaultSize: 'large' });
            expect(getRunDockPrefs().defaultSize).toBe('large');
            expect(seenPrefs[seenPrefs.length - 1]?.defaultSize).toBe('large');
            expect(dockEl.dataset.size).toBe('large');
            expect(scrimEl.hidden).toBe(false);
            expect(dockEl.style.right).toBe('');
            expect(dockEl.style.left).toBe('12px');

            // User temporarily shrinks to small during search run, then collapses to pill
            dock.setSize('small');
            expect(dockEl.dataset.size).toBe('small');
            searchStore.finishRun({ runId: searchRun, status: 'committed', finalText: 'found' });
            dock.close();

            // Starting a new orchestrator run re-opens in configured defaultSize ('large')
            const orchRun = orchStore.startRun({ mode: 'spec' });
            expect(dock.isOpen()).toBe(true);
            expect(dockEl.dataset.size).toBe('large');
            orchStore.finishRun({ runId: orchRun, status: 'committed', finalText: 'planned' });

            // Desktop pos remained untouched while on mobile; resetRunDockPosition clears both
            const beforeReset = JSON.parse(globalThis.localStorage.getItem('orchestraLens.dock.v1::alice'));
            expect(beforeReset.pos).toEqual({ right: 64, bottom: 110 });
            expect(beforeReset.mobilePos).toEqual({ right: 18, bottom: 92 });

            resetRunDockPosition();
            const afterReset = JSON.parse(globalThis.localStorage.getItem('orchestraLens.dock.v1::alice'));
            expect(afterReset.pos).toBeUndefined();
            expect(afterReset.mobilePos).toBeUndefined();

            // Reset defaultSize back to small and test touch double-tap on header + pill drag without accidental open
            setRunDockPrefs({ defaultSize: 'small' });
            dock.open();
            expect(dockEl.dataset.size).toBe('small');

            const headEl = dockEl.querySelector('.rp-dock-head');
            const firePtr = (el, type, props = {}) => {
                const ev = new Event(type, { bubbles: true, cancelable: true });
                Object.assign(ev, { pointerId: 1, pointerType: 'touch', button: 0, clientX: 180, clientY: 560, ...props });
                el.dispatchEvent(ev);
            };

            // Micro-jitter (<6px) does not drag; second tap within 320ms toggles size small -> large
            const initialRight = dockEl.style.right;
            firePtr(headEl, 'pointerdown', { clientX: 180, clientY: 560 });
            firePtr(headEl, 'pointermove', { clientX: 182, clientY: 561 });
            firePtr(headEl, 'pointerup', { clientX: 182, clientY: 561 });
            expect(dockEl.style.right).toBe(initialRight);
            expect(dockEl.dataset.size).toBe('small');

            firePtr(headEl, 'pointerdown', { clientX: 181, clientY: 560 });
            firePtr(headEl, 'pointerup', { clientX: 181, clientY: 560 });
            expect(dockEl.dataset.size).toBe('large');

            // Double-tap again toggles large -> small
            firePtr(headEl, 'pointerdown', { clientX: 180, clientY: 100 });
            firePtr(headEl, 'pointerup', { clientX: 180, clientY: 100 });
            firePtr(headEl, 'pointerdown', { clientX: 181, clientY: 100 });
            firePtr(headEl, 'pointerup', { clientX: 181, clientY: 100 });
            expect(dockEl.dataset.size).toBe('small');

            // Collapse to pill and test pill drag (>=6px) saves mobilePillPos and suppresses accidental click-to-open
            const collapseBtn = [...headEl.querySelectorAll('button')].find(b => b.title === 'Collapse');
            collapseBtn.click();
            const pillEl = document.querySelector('.rp-dock-pill');
            expect(pillEl.hidden).toBe(false);

            firePtr(pillEl, 'pointerdown', { clientX: 300, clientY: 740 });
            firePtr(pillEl, 'pointermove', { clientX: 240, clientY: 660 });
            firePtr(pillEl, 'pointerup', { clientX: 240, clientY: 660 });
            pillEl.querySelector('.rp-dock-pill-main').click(); // synthetic post-drag click must be ignored
            expect(dock.isOpen()).toBe(false);
            const savedAfterPillDrag = JSON.parse(globalThis.localStorage.getItem('orchestraLens.dock.v1::alice'));
            expect(savedAfterPillDrag.mobilePillPos).toBeDefined();

            // Clean tap on pill opens dock normally
            pillEl.querySelector('.rp-dock-pill-main').click();
            expect(dock.isOpen()).toBe(true);

            resetRunDockPosition();
            expect(JSON.parse(globalThis.localStorage.getItem('orchestraLens.dock.v1::alice')).mobilePillPos).toBeUndefined();

            // Regression: releasing outside head (e.g. from large mode) must clear drag state independently of buttons guard
            dock.setSize('large');
            firePtr(headEl, 'pointerdown', { pointerType: 'mouse', pointerId: 1, buttons: 1, clientX: 180, clientY: 120 });
            firePtr(document.body, 'pointerup', { pointerType: 'mouse', pointerId: 1, buttons: 0, clientX: 180, clientY: 300 });
            dock.setSize('small');
            const rightBeforeHeadHover = dockEl.style.right;
            const bottomBeforeHeadHover = dockEl.style.bottom;
            firePtr(headEl, 'pointermove', { pointerType: 'mouse', pointerId: 1, buttons: 1, clientX: 100, clientY: 400 });
            expect(dockEl.style.right).toBe(rightBeforeHeadHover);
            expect(dockEl.style.bottom).toBe(bottomBeforeHeadHover);

            // Missing pointerup + mouse buttons=0 move aborts head drag without moving dock
            firePtr(headEl, 'pointerdown', { pointerType: 'mouse', pointerId: 1, buttons: 1, clientX: 180, clientY: 560 });
            firePtr(headEl, 'pointermove', { pointerType: 'mouse', pointerId: 1, buttons: 0, clientX: 100, clientY: 400 });
            expect(dockEl.style.right).toBe(rightBeforeHeadHover);
            expect(dockEl.style.bottom).toBe(bottomBeforeHeadHover);

            // Regression: releasing outside pill after <6px move cleans up listeners,
            // default mobile pill position (bottom: 150px) clears Workbench's compact entry pill (96..138px),
            // and clicking .rp-dock-pill-x right after dragging the pill closes it on the first click.
            const liveCollapseBtn = [...headEl.querySelectorAll('button')].find(b => b.title === 'Collapse');
            liveCollapseBtn.click();
            expect(pillEl.hidden).toBe(false);
            expect(pillEl.style.left).not.toMatch(/px$/);
            expect(pillEl.style.right).toBe('12px');
            expect(pillEl.style.top).toBe(`${844 - 150}px`);
            const pillRightBeforeHover = pillEl.style.right;
            const pillTopBeforeHover = pillEl.style.top;
            firePtr(pillEl, 'pointerdown', { pointerType: 'mouse', pointerId: 1, buttons: 1, clientX: 300, clientY: 660 });
            firePtr(document.body, 'pointerup', { pointerType: 'mouse', pointerId: 1, buttons: 0, clientX: 302, clientY: 661 });
            firePtr(pillEl, 'pointermove', { pointerType: 'mouse', pointerId: 1, buttons: 1, clientX: 200, clientY: 500 });
            expect(pillEl.style.left).not.toMatch(/px$/);
            expect(pillEl.style.right).toBe(pillRightBeforeHover);
            expect(pillEl.style.top).toBe(pillTopBeforeHover);

            // Drag pill (>=6px) without clicking pillMain, then click .rp-dock-pill-x -> closes on first click
            firePtr(pillEl, 'pointerdown', { pointerType: 'touch', pointerId: 2, clientX: 300, clientY: 660 });
            firePtr(pillEl, 'pointermove', { pointerType: 'touch', pointerId: 2, clientX: 240, clientY: 580 });
            firePtr(pillEl, 'pointerup', { pointerType: 'touch', pointerId: 2, clientX: 240, clientY: 580 });
            pillEl.querySelector('.rp-dock-pill-x').click();
            expect(pillEl.hidden).toBe(true);
            expect(dock.isOpen()).toBe(false);

            unsub();
            dock.destroy();
            recorder.detach();
        } finally {
            globalThis.matchMedia = origMatchMedia;
            globalThis.innerWidth = origW;
            globalThis.innerHeight = origH;
        }
    });

    test('dock pill anchors via right, clears mobile composer at 641-1000px, and re-places on same-length finish', () => {
        const origMatchMedia = globalThis.matchMedia;
        const origW = globalThis.innerWidth;
        const origH = globalThis.innerHeight;
        const origGetComputedStyle = globalThis.getComputedStyle;
        jest.useFakeTimers();
        try {
            globalThis.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} });
            globalThis.innerWidth = 768;
            globalThis.innerHeight = 1024;
            setAccountContext({
                accountsEnabled: true,
                handle: 'alice',
                settingsReady: true,
                translate: (key) => ({
                    'Search': '搜索',
                    'Searching': '搜索中',
                    'Complete': '完成',
                    '${0} ${1}': '${0}${1}',
                    '${0} s': '${0} 秒',
                }[key] ?? key),
            });
            globalThis.localStorage.setItem('orchestraLens.dock.v1::alice', JSON.stringify({
                autoOpen: false,
            }));

            const searchStore = createRunStore();
            const recorder = createRecorder({ storage: accountLocalStorage() });
            recorder.attach(searchStore, 'search');
            const dock = createDock({ recorder });
            const pillEl = document.querySelector('.rp-dock-pill');
            const closeBtn = pillEl.querySelector('.rp-dock-pill-x');

            // Simulate browser layout where closing hidden -> visible widens the pill,
            // and mid-entrance rp-pill-in animation applies translateY(6px).
            const origRect = pillEl.getBoundingClientRect.bind(pillEl);
            let pillTransform = 'matrix(1, 0, 0, 1, 0, 6)';
            globalThis.getComputedStyle = (el, ...rest) => {
                const cs = origGetComputedStyle(el, ...rest);
                if (el !== pillEl) return cs;
                return new Proxy(cs, {
                    get(target, prop) {
                        if (prop === 'transform') return pillTransform;
                        const v = target[prop];
                        return typeof v === 'function' ? v.bind(target) : v;
                    },
                });
            };
            pillEl.getBoundingClientRect = () => {
                const width = closeBtn.hidden ? 130 : 165;
                const height = 34;
                const ty = pillTransform === 'none' ? 0 : 6;
                return {
                    left: 768 - width,
                    right: 768,
                    top: ty,
                    bottom: ty + height,
                    width,
                    height,
                    x: 768 - width,
                    y: ty,
                    toJSON: () => origRect(),
                };
            };

            const nowSpy = jest.spyOn(performance, 'now').mockReturnValue(10_000);
            const runId = searchStore.startRun({ mode: 'search' });
            nowSpy.mockReturnValue(19_500); // 9.5s -> "搜索中 · 9.5 秒" (11 chars, closeBtn hidden)
            dock.refresh();

            expect(pillEl.hidden).toBe(false);
            expect(pillEl.textContent).toBe('搜索中 · 9.5 秒');
            expect(pillEl.textContent.length).toBe(11);
            expect(closeBtn.hidden).toBe(true);
            expect(pillEl.style.left).not.toMatch(/px$/);
            expect(pillEl.style.right).toBe('20px');
            // Clears full-width mobile composer (bottom: 150) and strips translateY(6px) animation offset.
            expect(pillEl.style.top).toBe(`${1024 - 150 - 34}px`);

            // Drag pill all the way to the left edge so a wider pill must re-clamp right margin.
            pillTransform = 'none';
            const firePtr = (el, type, props = {}) => {
                const ev = new Event(type, { bubbles: true, cancelable: true });
                Object.assign(ev, { pointerId: 1, pointerType: 'mouse', button: 0, buttons: 1, ...props });
                el.dispatchEvent(ev);
            };
            firePtr(pillEl, 'pointerdown', { clientX: 700, clientY: 850 });
            firePtr(globalThis, 'pointermove', { clientX: 0, clientY: 850 });
            firePtr(globalThis, 'pointerup', { clientX: 0, clientY: 850, buttons: 0 });
            expect(pillEl.style.right).toBe(`${768 - 130 - 6}px`);

            // Finish at 18s -> "搜索完成 · 18 秒" (also 11 chars, but closeBtn becomes visible and width grows to 165px).
            nowSpy.mockReturnValue(28_000);
            searchStore.finishRun({ runId, status: 'committed', finalText: 'found' });
            jest.advanceTimersByTime(60);

            expect(pillEl.textContent).toBe('搜索完成 · 18 秒');
            expect(pillEl.textContent.length).toBe(11);
            expect(closeBtn.hidden).toBe(false);
            expect(pillEl.style.left).not.toMatch(/px$/);
            // Re-clamped using the new 165px width so the left edge stays 6px inside the viewport.
            expect(pillEl.style.right).toBe(`${768 - 165 - 6}px`);

            // orientationchange schedules late re-place and destroy cleans up all timers.
            globalThis.dispatchEvent(new Event('orientationchange'));
            dock.destroy();
            expect(jest.getTimerCount()).toBe(0);

            recorder.detach();
            nowSpy.mockRestore();
        } finally {
            jest.useRealTimers();
            globalThis.getComputedStyle = origGetComputedStyle;
            globalThis.matchMedia = origMatchMedia;
            globalThis.innerWidth = origW;
            globalThis.innerHeight = origH;
        }
    });

    test('closed dock and hidden scrim skip positioning on keyboard dismiss, update when shown, and cache pill metrics', async () => {
        const origMatchMedia = globalThis.matchMedia;
        const origVV = globalThis.visualViewport;
        const origInnerW = Object.getOwnPropertyDescriptor(window, 'innerWidth');
        const origInnerH = Object.getOwnPropertyDescriptor(window, 'innerHeight');

        const vvListeners = new Map();
        const mockVV = {
            width: 390,
            height: 844,
            offsetLeft: 0,
            offsetTop: 0,
            scale: 1,
            addEventListener: (ev, fn) => {
                if (!vvListeners.has(ev)) vvListeners.set(ev, new Set());
                vvListeners.get(ev).add(fn);
            },
            removeEventListener: (ev, fn) => vvListeners.get(ev)?.delete(fn),
            emit(ev) {
                for (const fn of [...(vvListeners.get(ev) || [])]) fn();
            },
        };
        const flushFrame = () => new Promise(resolve => requestAnimationFrame(resolve));

        globalThis.matchMedia = (q) => ({
            matches: q === '(max-width: 640px)' ? window.innerWidth <= 640 : false,
            addEventListener: () => {},
            removeEventListener: () => {},
        });
        Object.defineProperty(globalThis, 'visualViewport', { value: mockVV, configurable: true });
        Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
        Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true });

        const runStore = createRunStore();
        const recorder = createRecorder({ storage: accountLocalStorage() });
        recorder.attach(runStore, 'search');
        const dock = createDock({ recorder, container: document.body });
        const dockEl = document.querySelector('.rp-dock');
        const scrimEl = document.querySelector('.rp-dock-scrim');
        const pillEl = document.querySelector('.rp-dock-pill');

        let scrimMeasures = 0;
        const origScrimBCR = scrimEl.getBoundingClientRect.bind(scrimEl);
        scrimEl.getBoundingClientRect = () => {
            scrimMeasures++;
            return { ...origScrimBCR(), left: 0, top: 0, width: 0, height: 0 };
        };

        let pillMeasures = 0;
        const origPillBCR = pillEl.getBoundingClientRect.bind(pillEl);
        pillEl.getBoundingClientRect = () => {
            pillMeasures++;
            return {
                ...origPillBCR(),
                left: window.innerWidth - 150,
                right: window.innerWidth,
                top: 0,
                bottom: 34,
                width: 150,
                height: 34,
            };
        };

        try {
            // Closed dock + hidden scrim: mount and repeated keyboard resize/scroll events do zero layout work.
            expect(scrimEl.hidden).toBe(true);
            expect(scrimEl.style.width).toBe('');
            expect(dockEl.style.cssText).toBe('');

            Object.defineProperty(window, 'innerHeight', { value: 520, configurable: true });
            mockVV.height = 520;
            window.dispatchEvent(new Event('resize'));
            mockVV.emit('resize');
            mockVV.emit('scroll');
            await flushFrame();

            Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true });
            mockVV.height = 844;
            window.dispatchEvent(new Event('resize'));
            mockVV.emit('resize');
            mockVV.emit('scroll');
            window.dispatchEvent(new Event('orientationchange'));
            await flushFrame();

            expect(scrimMeasures).toBe(0);
            expect(pillMeasures).toBe(0);
            expect(scrimEl.style.width).toBe('');
            expect(dockEl.style.cssText).toBe('');

            // Opening in large mode after hidden rotation immediately calibrates and sizes the scrim once.
            Object.defineProperty(window, 'innerWidth', { value: 412, configurable: true });
            Object.defineProperty(window, 'innerHeight', { value: 915, configurable: true });
            mockVV.width = 412;
            mockVV.height = 915;
            dock.open();
            dock.setSize('large');

            expect(scrimEl.hidden).toBe(false);
            expect(scrimMeasures).toBe(1);
            expect(scrimEl.style.width).toBe('412px');
            expect(scrimEl.style.height).toBe('915px');
            expect(parseInt(dockEl.style.width, 10)).toBeGreaterThan(240);

            // Keyboard dismiss while large scrim is visible updates height smoothly without extra forced recalibration.
            Object.defineProperty(window, 'innerHeight', { value: 600, configurable: true });
            mockVV.height = 600;
            window.dispatchEvent(new Event('resize'));
            mockVV.emit('resize');
            mockVV.emit('scroll');
            await flushFrame();

            expect(scrimEl.style.height).toBe('600px');
            expect(scrimMeasures).toBe(1);

            // Collapse into visible pill: hidden dock & scrim stay untouched, and same-width keyboard resize / drag
            // reuses cached pill metrics without forcing getBoundingClientRect() on every event.
            Object.defineProperty(window, 'innerHeight', { value: 915, configurable: true });
            mockVV.height = 915;
            const runId = runStore.startRun({ mode: 'search' });
            runStore.finishRun({ runId, status: 'committed', finalText: 'done' });
            dock.setSize('small');
            const collapseBtn = [...dockEl.querySelectorAll('.rp-dock-head button')].find(b => b.title === 'Collapse');
            collapseBtn.click();

            expect(pillEl.hidden).toBe(false);
            expect(scrimEl.hidden).toBe(true);
            const pillMeasuresAfterShow = pillMeasures;
            const dockStyleWhenPill = dockEl.style.cssText;
            const scrimMeasuresWhenPill = scrimMeasures;

            Object.defineProperty(window, 'innerHeight', { value: 560, configurable: true });
            mockVV.height = 560;
            window.dispatchEvent(new Event('resize'));
            mockVV.emit('resize');
            mockVV.emit('scroll');
            await flushFrame();

            expect(pillEl.style.top).toBe(`${560 - 34 - 150}px`);
            expect(pillMeasures).toBe(pillMeasuresAfterShow);
            expect(scrimMeasures).toBe(scrimMeasuresWhenPill);
            expect(dockEl.style.cssText).toBe(dockStyleWhenPill);

            // Dragging the pill moves smoothly and persists mobilePillPos without extra getBoundingClientRect() per move.
            const firePtr = (el, type, props = {}) => {
                const ev = new Event(type, { bubbles: true, cancelable: true });
                Object.assign(ev, { pointerId: 9, pointerType: 'touch', button: 0, clientX: 300, clientY: 400, ...props });
                el.dispatchEvent(ev);
            };
            firePtr(pillEl, 'pointerdown', { clientX: 300, clientY: 400 });
            const measuresAfterDown = pillMeasures;
            firePtr(globalThis, 'pointermove', { clientX: 250, clientY: 360 });
            firePtr(globalThis, 'pointermove', { clientX: 220, clientY: 330 });
            firePtr(globalThis, 'pointerup', { clientX: 220, clientY: 330 });

            expect(pillMeasures).toBe(measuresAfterDown);
            const saved = JSON.parse(globalThis.localStorage.getItem('orchestraLens.dock.v1::alice'));
            expect(saved.mobilePillPos).toBeDefined();
        } finally {
            dock.destroy();
            recorder.detach();
            globalThis.matchMedia = origMatchMedia;
            Object.defineProperty(globalThis, 'visualViewport', { value: origVV, configurable: true });
            if (origInnerW) Object.defineProperty(window, 'innerWidth', origInnerW);
            if (origInnerH) Object.defineProperty(window, 'innerHeight', origInnerH);
        }
    });
});

describe('run-panel locale-data and theme contracts', () => {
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
        const recorder = createRecorder({ storage: accountLocalStorage() });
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
        const recorder = createRecorder({ storage: accountLocalStorage() });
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

    test('preserves expanded text blocks and scrollTop across re-renders, records aborted end timestamps, and handles Escape in large mode', async () => {
        const store = createRunStore();
        const recorder = createRecorder({ storage: accountLocalStorage() });
        recorder.attach(store, 'worker');
        const runId = store.startRun({ mode: 'custom' });
        const roundId = store.appendRound({ runId, round: { id: 'r1', label: 'Step 1' } });
        const longText = Array.from({ length: 24 }, (_, i) => `Line ${i + 1}: ${'x'.repeat(40)}`).join('\n');
        store.ensureSection({ runId, roundId, section: { id: 's1', kind: 'text', title: 'Output' } });
        store.appendToSection({ runId, roundId, sectionId: 's1', delta: longText });

        const dock = createDock({ recorder });
        const docEscBubble = jest.fn();
        document.addEventListener('keydown', docEscBubble);
        try {
            dock.open();
            dock.setSize('large');

            // Expand the agent row, then expand the long text block
            document.querySelector('.rp-dock-agent-head').click();
            const moreBtn = document.querySelector('.rp-textblock-more');
            expect(moreBtn).not.toBeNull();
            moreBtn.click();
            const block = document.querySelector('.rp-textblock');
            expect(block.classList.contains('is-folded')).toBe(false);
            block.scrollTop = 120;

            // Refresh rebuilds DOM: expanded state and scrollTop must survive
            dock.refresh();
            const rebuiltBlock = document.querySelector('.rp-textblock');
            expect(rebuiltBlock.classList.contains('is-folded')).toBe(false);
            expect(rebuiltBlock.scrollTop).toBe(120);

            // Aborted section records end timestamp
            store.setSectionStatus({ runId, roundId, sectionId: 's1', status: 'aborted' });
            expect(recorder.current().times[`${roundId}/s1`].end).toBeDefined();

            // Even when focus falls back to document.body while dock is large, Escape shrinks dock and does not leak
            document.body.focus();
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
            expect(dock.getSize()).toBe('small');
            expect(docEscBubble).not.toHaveBeenCalled();

            // Upper open <dialog> must prevent dock from intercepting Escape
            dock.setSize('large');
            const modal = document.createElement('dialog');
            modal.setAttribute('open', '');
            document.body.appendChild(modal);
            try {
                document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
                expect(dock.getSize()).toBe('large');
            } finally {
                modal.remove();
            }
        } finally {
            document.removeEventListener('keydown', docEscBubble);
            dock.destroy();
            recorder.detach();
        }
    });
});
