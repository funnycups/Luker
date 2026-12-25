/**
 * @jest-environment jsdom
 */
import { jest } from '@jest/globals';
import { createRunStore, createRunPanel } from '../../public/scripts/run-panel/index.js';
import { createActivityPill } from '../../public/scripts/activity-pill.js';

const t = (s) => String(s);
const flushActivations = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
const publicPrefixes = ['luker-orch-run-panel', 'luker-search-tools-run-panel'];
const stopThroughControl = ({ root }) => root.querySelector('[data-action="stop"]').click();
const disposalExits = [
    { name: 'destroy running', exit: () => {}, status: 'running', calls: [] },
    { name: 'finish then destroy', exit: ({ store, runId }) => store.finishRun({ runId, status: 'committed' }), status: 'committed', calls: [] },
    { name: 'clear then destroy', exit: ({ store }) => store.clearCurrentRun(), status: null, calls: [] },
    { name: 'stop then destroy', exit: stopThroughControl, status: 'aborted', calls: ['stop'] },
    { name: 'abort then destroy', exit: stopThroughControl, status: 'aborted', calls: ['abort'] },
    { name: 'onStop then destroy', exit: stopThroughControl, status: 'aborted', calls: ['onStop'] },
];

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
    if (!globalThis.CSS) globalThis.CSS = {};
    if (typeof globalThis.CSS.escape !== 'function') {
        globalThis.CSS.escape = (s) => String(s).replace(/[^a-zA-Z0-9_\u00a0-\uffff-]/g, (c) => `\\${c}`);
    }
});

describe('createRunPanel', () => {
    test.each(publicPrefixes.flatMap(idPrefix => disposalExits.map(scenario => ({ idPrefix, ...scenario }))))('$idPrefix queued activation cannot remount after $name', async scenario => {
        const { idPrefix } = scenario;
        const store = createRunStore();
        const liveStore = createRunStore();
        const controlCalls = [];
        let runId;
        const stop = source => () => {
            controlCalls.push(source);
            store.finishRun({ runId, status: 'aborted' });
        };
        const panel = createRunPanel({ store, t, idPrefix, onStop: scenario.name === 'onStop then destroy' ? stop('onStop') : undefined });
        const livePanel = createRunPanel({ store: liveStore, t, idPrefix: 'surviving-run-panel' });
        try {
            panel.init();
            livePanel.init();
            runId = store.startRun({ mode: 'search', stopFn: scenario.name === 'stop then destroy' ? stop('stop') : null, abortFn: stop('abort') });
            const liveRunId = liveStore.startRun({ mode: 'search' });
            const root = document.getElementById(idPrefix);
            const liveRoot = document.getElementById('surviving-run-panel');
            root.querySelector('[data-action="close"]').click();
            liveRoot.querySelector('[data-action="close"]').click();
            const pill = document.getElementById(`${idPrefix}-pill`);
            const livePill = document.getElementById('surviving-run-panel-pill');
            const host = livePill.parentElement;
            const css = document.querySelector('link[href="/css/activity-pill.css"]');
            pill.click();
            scenario.exit({ store, runId, root });
            panel.destroy();
            expect(document.getElementById(idPrefix)).toBeNull();
            expect(document.getElementById(`${idPrefix}-pill`)).toBeNull();
            await flushActivations();
            expect(document.getElementById(idPrefix)).toBeNull();
            expect(document.getElementById(`${idPrefix}-pill`)).toBeNull();
            expect(document.getElementById(`${idPrefix}-css`)).toBeNull();
            expect(store.getCurrentRun()?.status ?? null).toBe(scenario.status);
            expect(controlCalls).toEqual(scenario.calls);
            expect(livePill.isConnected).toBe(true);
            expect(document.querySelector('.activity-pill-host')).toBe(host);
            expect(document.querySelector('link[href="/css/activity-pill.css"]')).toBe(css);
            expect(host.hidden).toBe(false);
            liveStore.appendRound({ runId: liveRunId, round: { id: 'still-subscribed', label: 'Live work' } });
            expect(liveRoot.querySelectorAll('.round')).toHaveLength(1);
            livePill.click();
            await flushActivations();
            expect(liveRoot.dataset.state).toBe('open');
            store.clearCurrentRun();
            store.startRun({ mode: 'search' });
            expect(document.getElementById(idPrefix)).toBeNull();
        } finally {
            panel.destroy();
            livePanel.destroy();
        }
    });

    test.each(publicPrefixes)('%s can explicitly initialize and open a new owner after queued-owner destruction', async idPrefix => {
        const store = createRunStore();
        const panel = createRunPanel({ store, t, idPrefix });
        try {
            panel.init();
            store.startRun({ mode: 'search' });
            const oldRoot = document.getElementById(idPrefix);
            oldRoot.querySelector('[data-action="close"]').click();
            document.getElementById(`${idPrefix}-pill`).click();
            panel.destroy();
            panel.init();
            panel.open();
            const newRoot = document.getElementById(idPrefix);
            expect(newRoot).not.toBe(oldRoot);
            await flushActivations();
            expect(document.getElementById(idPrefix)).toBe(newRoot);
            expect(newRoot.dataset.state).toBe('open');
            store.clearCurrentRun();
            const runId = store.startRun({ mode: 'search' });
            store.appendRound({ runId, round: { id: 'new-owner', label: 'New work' } });
            expect(newRoot.querySelectorAll('.round')).toHaveLength(1);
            expect(document.querySelectorAll('.activity-pill-host')).toHaveLength(1);
        } finally { panel.destroy(); }
    });

    test.each(['luker-orch-run-panel', 'luker-search-tools-run-panel'])('%s close/reopen/finish shares placement without stale pills', async idPrefix => {
        const store = createRunStore();
        const panel = createRunPanel({ store, t, idPrefix, autoOpen: true });
        const sync = createActivityPill({ id: 'sync-test', onOpen: () => {}, onError: error => { throw error; } });
        sync.update({ visible: true, text: 'Syncing Cloud', tone: 'running', loading: true });
        panel.init();
        const runId = store.startRun({ mode: 'search' });
        const root = document.getElementById(idPrefix);
        const pill = document.getElementById(`${idPrefix}-pill`);
        expect(pill.hidden).toBe(true);
        root.querySelector('[data-action="close"]').click();
        expect(pill.hidden).toBe(false);
        expect(pill.classList.contains('luker-run-panel-pill')).toBe(true);
        expect(pill.parentElement).toBe(sync.element.parentElement);
        pill.click();
        await Promise.resolve();
        expect(root.dataset.state).toBe('open');
        expect(pill.hidden).toBe(true);
        root.querySelector('.panel-backdrop').click();
        expect(pill.hidden).toBe(false);
        store.finishRun({ runId, status: 'committed' });
        expect(pill.hidden).toBe(true);
        panel.destroy();
        expect(sync.element.isConnected).toBe(true);
        sync.destroy();
    });

    test.each(['finish', 'clear'])('%s hides a closed running entry and leaves no timers after destruction', action => {
        const store = createRunStore();
        const panel = createRunPanel({ store, t, idPrefix: 'terminal-panel' });
        panel.init();
        const runId = store.startRun({ mode: 'director' });
        document.querySelector('#terminal-panel [data-action="close"]').click();
        const pill = document.getElementById('terminal-panel-pill');
        if (action === 'finish') store.finishRun({ runId, status: 'error', error: 'request failed' });
        else store.clearCurrentRun();
        expect(pill.hidden).toBe(true);
        panel.destroy();
        store.clearCurrentRun();
        expect(document.getElementById('terminal-panel')).toBeNull();
        expect(document.querySelector('.activity-pill-host')).toBeNull();
    });

    test('autoOpen false remains lazy and explicit opening hides a running capsule', () => {
        const store = createRunStore();
        const panel = createRunPanel({ store, t, idPrefix: 'manual-panel', autoOpen: false });
        panel.init();
        store.startRun({ mode: 'search' });
        expect(document.getElementById('manual-panel')).toBeNull();
        panel.open();
        document.querySelector('#manual-panel [data-action="close"]').click();
        panel.open();
        expect(document.getElementById('manual-panel-pill').hidden).toBe(true);
        panel.destroy();
    });
    test('auto-opens on a non-quiet RUN_STARTED and renders a round', () => {
        const store = createRunStore();
        const panel = createRunPanel({ store, t, idPrefix: 'test-run-panel' });
        panel.init();
        const runId = store.startRun({ mode: 'search' });
        const root = document.getElementById('test-run-panel');
        expect(root).not.toBeNull();
        expect(root.dataset.state).toBe('open');
        store.appendRound({ runId, round: { id: 'round-1', label: 'Round 1' } });
        expect(root.querySelectorAll('.round')).toHaveLength(1);
        panel.destroy();
    });

    test('does not auto-open on a quiet run', () => {
        const store = createRunStore();
        const panel = createRunPanel({ store, t, idPrefix: 'test-run-panel-quiet' });
        panel.init();
        store.startRun({ mode: 'search', quiet: true });
        expect(document.getElementById('test-run-panel-quiet')).toBeNull();
        panel.destroy();
    });

    test('open() with no run paints an empty state', () => {
        const store = createRunStore();
        const panel = createRunPanel({ store, t, idPrefix: 'test-run-panel-empty' });
        panel.open();
        const body = document.querySelector('#test-run-panel-empty .panel-body');
        expect(body.querySelector('.empty-state')).not.toBeNull();
        panel.destroy();
    });

    test('destroy() removes the panel DOM and pill', () => {
        const store = createRunStore();
        const panel = createRunPanel({ store, t, idPrefix: 'test-run-panel-destroy' });
        panel.init();
        store.startRun({ mode: 'search' });
        expect(document.getElementById('test-run-panel-destroy')).not.toBeNull();
        panel.destroy();
        expect(document.getElementById('test-run-panel-destroy')).toBeNull();
        expect(document.getElementById('test-run-panel-destroy-pill')).toBeNull();
    });

    test('destroy() tears down renderer timers', () => {
        const store = createRunStore();
        const panel = createRunPanel({ store, t, idPrefix: 'test-run-panel-teardown' });
        const clearSpy = jest.spyOn(globalThis, 'clearInterval');
        panel.init();
        store.startRun({ mode: 'search' });
        panel.destroy();
        expect(clearSpy).toHaveBeenCalled();
        clearSpy.mockRestore();
    });

    test('renderer streams section bytes and auto-folds on done', async () => {
        const store = createRunStore();
        const panel = createRunPanel({ store, t, idPrefix: 'test-run-panel-render' });
        panel.init();
        const runId = store.startRun({ mode: 'search' });
        const roundId = store.appendRound({ runId, round: { id: 'round-1', label: 'Round 1' } });
        const sectionId = store.ensureSection({ runId, roundId, section: { id: 'text', kind: 'text', title: 'Text' } });
        store.appendToSection({ runId, roundId, sectionId, delta: 'hello ' });
        store.appendToSection({ runId, roundId, sectionId, delta: 'world' });
        await new Promise((resolve) => setTimeout(resolve, 20));
        const pre = document.querySelector('#test-run-panel-render [data-section-id="text"] pre');
        expect(pre.textContent).toBe('hello world');
        store.setSectionStatus({ runId, roundId, sectionId, status: 'done' });
        const details = document.querySelector('#test-run-panel-render [data-section-id="text"] > details');
        expect(details.open).toBe(false);
        panel.destroy();
    });

    describe('layout from the chat column gutter', () => {
        const originalWidth = window.innerWidth;
        function setViewport(width, sheldWidth) {
            Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
            if (sheldWidth) document.documentElement.style.setProperty('--sheldWidth', sheldWidth);
            else document.documentElement.style.removeProperty('--sheldWidth');
        }
        afterEach(() => setViewport(originalWidth, null));

        test('desktop with a gutter that fits the sidebar auto-opens the sidebar', () => {
            setViewport(1280, '50vw');
            const store = createRunStore();
            const panel = createRunPanel({ store, t, idPrefix: 'test-run-panel-wide' });
            panel.init();
            store.startRun({ mode: 'search' });
            const root = document.getElementById('test-run-panel-wide');
            expect(root.dataset.layout).toBe('sidebar');
            expect(root.dataset.state).toBe('open');
            expect(document.getElementById('test-run-panel-wide-pill').hidden).toBe(true);
            panel.destroy();
        });

        test('desktop with a gutter narrower than the sidebar uses the drawer, stays closed and shows the pill', async () => {
            setViewport(1280, '70vw');
            const store = createRunStore();
            const panel = createRunPanel({ store, t, idPrefix: 'test-run-panel-narrow' });
            panel.init();
            store.startRun({ mode: 'search' });
            const root = document.getElementById('test-run-panel-narrow');
            expect(root.dataset.layout).toBe('drawer');
            expect(root.dataset.state).toBe('closed');
            const pill = document.getElementById('test-run-panel-narrow-pill');
            expect(pill.hidden).toBe(false);
            pill.click();
            await Promise.resolve();
            expect(root.dataset.state).toBe('open');
            panel.destroy();
        });

        test('mobile viewports keep auto-opening the drawer', () => {
            setViewport(800, '100vw');
            const store = createRunStore();
            const panel = createRunPanel({ store, t, idPrefix: 'test-run-panel-mobile' });
            panel.init();
            store.startRun({ mode: 'search' });
            const root = document.getElementById('test-run-panel-mobile');
            expect(root.dataset.layout).toBe('drawer');
            expect(root.dataset.state).toBe('open');
            panel.destroy();
        });

        test('changing Chat Width while mounted recomputes the layout', async () => {
            setViewport(1280, '50vw');
            const store = createRunStore();
            const panel = createRunPanel({ store, t, idPrefix: 'test-run-panel-recompute' });
            panel.init();
            store.startRun({ mode: 'search' });
            const root = document.getElementById('test-run-panel-recompute');
            expect(root.dataset.layout).toBe('sidebar');
            document.documentElement.style.setProperty('--sheldWidth', '70vw');
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(root.dataset.layout).toBe('drawer');
            panel.destroy();
        });

        test('ignores unrelated root style mutations and height-only window resizes', async () => {
            setViewport(1280, '50vw');
            const store = createRunStore();
            const panel = createRunPanel({ store, t, idPrefix: 'test-run-panel-resize-noop' });
            panel.init();
            store.startRun({ mode: 'search' });
            const root = document.getElementById('test-run-panel-resize-noop');
            expect(root.dataset.layout).toBe('sidebar');

            const gcsSpy = jest.spyOn(window, 'getComputedStyle');
            try {
                // Soft-keyboard height resize mutates --doc-height, position, and fires window resize with unchanged innerWidth.
                document.documentElement.style.setProperty('--doc-height', '461px');
                document.documentElement.style.position = 'fixed';
                window.dispatchEvent(new Event('resize'));
                await new Promise((resolve) => setTimeout(resolve, 0));
                document.documentElement.style.position = '';
                document.documentElement.style.setProperty('--doc-height', '821px');
                window.dispatchEvent(new Event('resize'));
                await new Promise((resolve) => setTimeout(resolve, 0));

                expect(gcsSpy).not.toHaveBeenCalled();
                expect(root.dataset.layout).toBe('sidebar');

                // Changing innerWidth still recomputes layout.
                Object.defineProperty(window, 'innerWidth', { configurable: true, value: 800 });
                window.dispatchEvent(new Event('resize'));
                expect(root.dataset.layout).toBe('drawer');
            } finally {
                gcsSpy.mockRestore();
                document.documentElement.style.removeProperty('--doc-height');
                document.documentElement.style.removeProperty('position');
                panel.destroy();
            }
        });
    });

    test('pillOnStart keeps a closed panel and exposes capsule state across run lifecycle', async () => {
        const store = createRunStore();
        const pillFormatter = (run) => {
            const active = run.rounds.filter(r => r.status === 'running').length;
            if (active) return { visible: true, text: `Working ${active}`, tone: 'running', loading: true };
            const failed = run.rounds.filter(r => r.status === 'failed').length;
            return failed
                ? { visible: true, text: `Failed ${failed}`, tone: 'error', loading: false }
                : { visible: false };
        };
        const panel = createRunPanel({ store, t, idPrefix: 'pill-start-panel', autoOpen: false, pillOnStart: true, pillFormatter });
        try {
            panel.init();
            const runId = store.startRun({ mode: 'image' });
            const roundId = store.appendRound({ runId, round: { id: 'round-1', label: 'Generation #1' } });
            const root = document.getElementById('pill-start-panel');
            const pill = document.getElementById('pill-start-panel-pill');
            expect(root.dataset.state).toBe('closed');
            expect(pill.hidden).toBe(false);
            expect(pill.textContent).toContain('Working 1');
            expect(pill.dataset.tone).toBe('running');

            store.setRoundStatus({ runId, roundId, status: 'failed' });
            store.finishRun({ runId, status: 'error' });
            expect(pill.hidden).toBe(false);
            expect(pill.textContent).toContain('Failed 1');
            expect(pill.dataset.tone).toBe('error');

            pill.click();
            await flushActivations();
            expect(root.dataset.state).toBe('open');
            expect(pill.hidden).toBe(true);
            root.querySelector('[data-action="close"]').click();
            expect(pill.hidden).toBe(false);
            expect(pill.textContent).toContain('Failed 1');
        } finally {
            panel.destroy();
        }
    });

    test('summaryFormatter replaces the default run counters', () => {
        const store = createRunStore();
        const panel = createRunPanel({
            store,
            t,
            idPrefix: 'summary-panel',
            autoOpen: true,
            summaryFormatter: (run) => `Images ${run.rounds.length}`,
        });
        try {
            panel.init();
            const runId = store.startRun({ mode: 'image' });
            store.appendRound({ runId, round: { id: 'round-1', label: 'Generation #1' } });
            const summary = document.querySelector('#summary-panel .panel-summary');
            expect(summary.textContent).toBe('Images 1');
        } finally {
            panel.destroy();
        }
    });

    test('image section renders meta.imageUrl and keepOpenKinds leaves it expanded', () => {
        const store = createRunStore();
        const panel = createRunPanel({
            store,
            t,
            idPrefix: 'image-panel',
            autoOpen: true,
            keepOpenKinds: ['image'],
        });
        try {
            panel.init();
            const runId = store.startRun({ mode: 'image' });
            const roundId = store.appendRound({ runId, round: { id: 'round-1', label: 'Generation #1' } });
            const sectionId = store.ensureSection({ runId, roundId, section: { id: 'image', kind: 'image', title: 'Image' } });
            store.setSectionStatus({ runId, roundId, sectionId, status: 'done', meta: { imageUrl: '/user/images/result.png' } });
            const section = document.querySelector('#image-panel [data-section-id="image"]');
            const image = section.querySelector('img.section-image');
            expect(image).not.toBeNull();
            expect(image.getAttribute('src')).toBe('/user/images/result.png');
            expect(section.querySelector('a.section-image-link').getAttribute('href')).toBe('/user/images/result.png');
            expect(section.querySelector(':scope > details').open).toBe(true);
        } finally {
            panel.destroy();
        }
    });

    test('pillOnStart exposes onOpen and refreshPill for custom capsule state', () => {
        const store = createRunStore();
        let capsuleText = 'alpha';
        let opened = 0;
        const panel = createRunPanel({
            store,
            t,
            idPrefix: 'refresh-pill-panel',
            autoOpen: false,
            pillOnStart: true,
            pillFormatter: () => ({ visible: true, text: capsuleText, tone: 'running', loading: true }),
            onOpen: () => { opened += 1; },
        });
        try {
            panel.init();
            store.startRun({ mode: 'image' });
            const root = document.getElementById('refresh-pill-panel');
            const pill = document.getElementById('refresh-pill-panel-pill');
            expect(pill.textContent).toContain('alpha');

            capsuleText = 'beta';
            panel.refreshPill();
            expect(pill.textContent).toContain('beta');

            panel.open();
            expect(opened).toBe(1);
            expect(root.dataset.state).toBe('open');
        } finally {
            panel.destroy();
        }
    });

    test('autoCollapseRounds false leaves completed rounds expanded', () => {
        const store = createRunStore();
        const panel = createRunPanel({
            store,
            t,
            idPrefix: 'rounds-open-panel',
            autoOpen: true,
            autoCollapseRounds: false,
        });
        try {
            panel.init();
            const runId = store.startRun({ mode: 'image' });
            store.appendRound({ runId, round: { id: 'round-1', label: 'Generation #1' } });
            store.finishRun({ runId, status: 'committed' });
            const roundDetails = document.querySelector('#rounds-open-panel [data-round-id="round-1"] > details');
            expect(roundDetails.open).toBe(true);
        } finally {
            panel.destroy();
        }
    });

    test('clears pending rAF appends on new run, rejects unsafe image URLs, and handles aborted status', async () => {
        const store = createRunStore();
        const rafQueue = [];
        const origRaf = globalThis.requestAnimationFrame;
        globalThis.requestAnimationFrame = (cb) => { rafQueue.push(cb); return rafQueue.length; };
        const panel = createRunPanel({
            store,
            t,
            idPrefix: 'safety-panel',
            autoOpen: true,
        });
        try {
            panel.init();
            const run1 = store.startRun({ mode: 'chat' });
            store.appendRound({ runId: run1, round: { id: 'round-1', label: 'Round 1' } });
            store.ensureSection({ runId: run1, roundId: 'round-1', section: { id: 's1', kind: 'text', title: 'Out' } });
            store.appendToSection({ runId: run1, roundId: 'round-1', sectionId: 's1', delta: 'STALE-DELTA' });
            // Clear and start a new run reusing identical round/section ids before rAF flushes
            store.clearCurrentRun();
            const run2 = store.startRun({ mode: 'chat' });
            store.appendRound({ runId: run2, round: { id: 'round-1', label: 'Round 1' } });
            store.ensureSection({ runId: run2, roundId: 'round-1', section: { id: 's1', kind: 'text', title: 'Out' } });
            store.appendToSection({ runId: run2, roundId: 'round-1', sectionId: 's1', delta: 'FRESH' });
            while (rafQueue.length) rafQueue.shift()();

            const pre = document.querySelector('#safety-panel [data-section-id="s1"] pre');
            expect(pre.textContent).toBe('FRESH');

            // Unsafe javascript: image URL must not render an anchor
            store.ensureSection({
                runId: run2,
                roundId: 'round-1',
                section: { id: 'img', kind: 'image', title: 'Bad', meta: { imageUrl: 'javascript:alert(1)' } },
            });
            expect(document.querySelector('#safety-panel [data-section-id="img"] .section-image-link')).toBeNull();

            // Aborted section auto-collapses like done/failed
            store.setSectionStatus({ runId: run2, roundId: 'round-1', sectionId: 's1', status: 'aborted' });
            expect(document.querySelector('#safety-panel [data-section-id="s1"] > details').open).toBe(false);
        } finally {
            globalThis.requestAnimationFrame = origRaf;
            panel.destroy();
        }
    });

    test('resolves default stylesheet URL with asset base and escapes translated title attributes', () => {
        const prevBase = globalThis.__LUKER_ASSET_BASE__;
        globalThis.__LUKER_ASSET_BASE__ = '/subpath';
        const store = createRunStore();
        const panel = createRunPanel({
            store,
            t: (s) => (s === 'Stop' ? 'Stop "now" <xss>' : s),
            idPrefix: 'asset-escape-panel',
            autoOpen: true,
        });
        try {
            panel.init();
            panel.open();
            const link = document.getElementById('asset-escape-panel-css');
            expect(link.getAttribute('href')).toBe('/subpath/scripts/run-panel/panel.css');
            const stopBtn = document.querySelector('#asset-escape-panel [data-action="stop"]');
            expect(stopBtn.getAttribute('title')).toBe('Stop "now" <xss>');
            expect(stopBtn.parentElement.querySelector('xss')).toBeNull();
        } finally {
            panel.destroy();
            if (prevBase === undefined) delete globalThis.__LUKER_ASSET_BASE__;
            else globalThis.__LUKER_ASSET_BASE__ = prevBase;
        }
    });
});
