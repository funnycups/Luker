// SPDX-License-Identifier: AGPL-3.0-or-later

import { createDomProbe } from '../../public/scripts/performance/dom-probe.js';
import { createLongFrameObserver, pickPrimaryLongFrameScript } from '../../public/scripts/performance/long-frame-observer.js';
import { aggregateProfilerTrace, runOnDemandSelfProfile } from '../../public/scripts/performance/self-profile-sampler.js';

describe('DOM probe, LongFrame observer, and on-demand Self-Profiler', () => {
    test('detects monotonic iframe DOM growth across 3 samples and tolerates cross-origin SecurityError (Review Focus #2)', () => {
        let clock = 0;
        let iframeNodes = 10_000;
        const alerts = [];
        const sameOriginFrame = {
            id: 'card-frame',
            src: '',
            hasAttribute: (k) => k === 'srcdoc',
            getAttribute: (k) => (k === 'srcdoc' ? '<div></div>' : null),
            className: 'mes_iframe',
            contentDocument: {
                getElementsByTagName: (tag) => (tag === '*' ? { length: iframeNodes } : []),
                querySelectorAll: () => { throw new Error('querySelectorAll must not be called'); },
            },
        };
        const crossOriginFrame = {
            id: 'x-frame',
            src: 'https://example.invalid/embed',
            hasAttribute: () => false,
            getAttribute: () => null,
            className: '',
            get contentDocument() { throw new DOMException('Blocked', 'SecurityError'); },
        };
        const fakeDoc = {
            visibilityState: 'visible',
            getElementsByTagName: (tag) => {
                if (tag === '*') return { length: 4000 };
                if (tag === 'iframe') return [sameOriginFrame, crossOriginFrame];
                if (tag === 'script') return [{ src: 'https://cdn.example/a.js', async: true, defer: false }];
                return [];
            },
            querySelectorAll: () => { throw new Error('querySelectorAll must not be called'); },
        };

        const probe = createDomProbe({ documentRef: fakeDoc, now: () => clock, onAlert: (a) => alerts.push(a) });
        probe.sampleNow();
        clock += 10_000; iframeNodes += 2500; probe.sampleNow();
        clock += 10_000; iframeNodes += 2600; probe.sampleNow();
        clock += 10_000; iframeNodes += 2600; probe.sampleNow();

        expect(alerts).toHaveLength(1);
        expect(alerts[0].kind).toBe('dom_growth');
        const trend = probe.getTrendSnapshot();
        expect(trend.iframes[0]).toMatchObject({ id: 'card-frame', isSrcdoc: true, crossOrigin: false, nodes: 17_700 });
        expect(trend.iframes[1]).toMatchObject({ id: 'x-frame', crossOrigin: true, nodes: null });
        expect(probe.getInjectedScripts()).toEqual([{ src: 'https://cdn.example/a.js', async: true, defer: false }]);
    });

    test('does not alert on static large chat (>80000 nodes with zero growth)', () => {
        let clock = 0;
        const alerts = [];
        const fakeDoc = {
            visibilityState: 'visible',
            getElementsByTagName: (tag) => (tag === '*' ? { length: 90_000 } : []),
        };
        const probe = createDomProbe({ documentRef: fakeDoc, now: () => clock, onAlert: (a) => alerts.push(a) });
        for (let i = 0; i < 4; i++) {
            probe.sampleNow();
            clock += 10_000;
        }
        expect(alerts).toHaveLength(0);
    });

    test('alerts when total nodes exceed 80000 with steady positive growth even below 5000 net delta', () => {
        let clock = 0;
        let mainNodes = 80_000;
        const alerts = [];
        const fakeDoc = {
            visibilityState: 'visible',
            getElementsByTagName: (tag) => (tag === '*' ? { length: mainNodes } : []),
        };
        const probe = createDomProbe({ documentRef: fakeDoc, now: () => clock, onAlert: (a) => alerts.push(a) });
        probe.sampleNow();
        clock += 10_000; mainNodes += 100; probe.sampleNow();
        clock += 10_000; mainNodes += 100; probe.sampleNow();
        clock += 10_000; mainNodes += 100; probe.sampleNow();

        expect(alerts).toHaveLength(1);
        expect(alerts[0]).toMatchObject({ kind: 'dom_growth', triggerRule: 'high_water_growth', totalNodes: 80_300 });
    });

    test('collects per-drawer and chat node counts via getElementsByTagName without calling querySelectorAll', () => {
        const makeNode = (id, classes, nodeCount, children = []) => ({
            id,
            children,
            classList: { contains: (cls) => classes.includes(cls) },
            getElementsByTagName: (tag) => (tag === '*' ? { length: nodeCount } : []),
            querySelectorAll: () => { throw new Error('querySelectorAll must not be called'); },
        });
        const leftPanel = makeNode('left-nav-panel', ['drawer-content', 'closedDrawer'], 2400);
        const wiPanel = makeNode('WorldInfo', ['drawer-content', 'openDrawer'], 8500);
        const holder = makeNode('top-settings-holder', [], 12_000, [
            makeNode('ai-config-button', ['drawer'], 2410, [leftPanel]),
            makeNode('wi-settings-button', ['drawer'], 8510, [wiPanel]),
        ]);
        const chat = makeNode('chat', [], 1800);
        const fakeDoc = {
            visibilityState: 'visible',
            getElementById: (id) => ({ 'top-settings-holder': holder, chat }[id] ?? null),
            getElementsByTagName: (tag) => (tag === '*' ? { length: 15_000 } : []),
            querySelectorAll: () => { throw new Error('querySelectorAll must not be called'); },
        };

        const probe = createDomProbe({ documentRef: fakeDoc, now: () => 1000 });
        const snap = probe.sampleNow();
        expect(snap.topContainers).toEqual({
            topSettingsHolder: 12_000,
            chat: 1800,
            drawers: {
                'left-nav-panel': { nodes: 2400, open: false },
                WorldInfo: { nodes: 8500, open: true },
            },
        });
        expect(probe.getTrendSnapshot().topContainers).toEqual(snap.topContainers);
    });

    test('pauses DOM probe while hidden, resumes on visibilitychange, and computes captureDiff without mutating trend', () => {
        let clock = 0;
        let mainNodes = 1000;
        let iframeNodes = 200;
        const listeners = new Map();
        const idleCallbacks = [];
        const sameOriginFrame = {
            id: 'f-main',
            src: '',
            hasAttribute: (k) => k === 'srcdoc',
            getAttribute: (k) => (k === 'srcdoc' ? '<p></p>' : null),
            className: '',
            contentDocument: { getElementsByTagName: (tag) => (tag === '*' ? { length: iframeNodes } : []) },
        };
        const fakeDoc = {
            visibilityState: 'hidden',
            addEventListener: (type, fn) => listeners.set(type, fn),
            removeEventListener: (type, fn) => {
                if (listeners.get(type) === fn) listeners.delete(type);
            },
            getElementsByTagName: (tag) => {
                if (tag === '*') return { length: mainNodes };
                if (tag === 'iframe') return [sameOriginFrame];
                return [];
            },
        };

        const originalSetTimeout = globalThis.setTimeout;
        const scheduledTimers = [];
        globalThis.setTimeout = (fn, delay) => {
            const id = scheduledTimers.length + 1;
            scheduledTimers.push({ id, fn, delay, cleared: false });
            return id;
        };
        const originalClearTimeout = globalThis.clearTimeout;
        globalThis.clearTimeout = (id) => {
            const entry = scheduledTimers.find((t) => t.id === id);
            if (entry) entry.cleared = true;
        };

        try {
            const probe = createDomProbe({
                documentRef: fakeDoc,
                now: () => clock,
                scheduleIdle: (cb) => idleCallbacks.push(cb),
            });

            probe.start();
            expect(scheduledTimers).toHaveLength(0);

            fakeDoc.visibilityState = 'visible';
            listeners.get('visibilitychange')();
            expect(scheduledTimers).toHaveLength(1);
            expect(scheduledTimers[0].delay).toBe(10_000);

            // Fire timer -> queues idle callback
            scheduledTimers[0].fn();
            expect(idleCallbacks).toHaveLength(1);

            // Hiding before idle callback runs skips sampling
            fakeDoc.visibilityState = 'hidden';
            listeners.get('visibilitychange')();
            idleCallbacks.shift()();
            expect(probe.getTrendSnapshot().samples).toHaveLength(0);

            // Capture diff uses current DOM without appending trend sample
            const baseline = probe.sampleNow();
            expect(probe.getTrendSnapshot().samples).toHaveLength(1);
            clock += 3_000;
            mainNodes += 50;
            iframeNodes += 400;
            const diff = probe.captureDiff(baseline);
            expect(diff).toMatchObject({
                elapsedMs: 3_000,
                mainDelta: 50,
                iframeTotalDelta: 400,
                totalDelta: 450,
            });
            expect(diff.iframeDeltas[0]).toMatchObject({ id: 'f-main', deltaNodes: 400 });
            expect(probe.getTrendSnapshot().samples).toHaveLength(1);

            probe.stop();
            expect(listeners.size).toBe(0);
        } finally {
            globalThis.setTimeout = originalSetTimeout;
            globalThis.clearTimeout = originalClearTimeout;
        }
    });

    test('prefers long-animation-frame with recent event tags, falls back to longtask explicitly', () => {
        let emitEntries = null;
        class FakeObserver {
            static supportedEntryTypes = ['longtask'];
            constructor(cb) { emitEntries = cb; }
            observe(opts) { this.opts = opts; }
            disconnect() {}
        }
        const alerts = [];
        const observer = createLongFrameObserver({
            PerformanceObserverCtor: FakeObserver,
            getRecentEvents: () => [{ event: 'worldinfo_updated', deltaMs: 120 }],
            now: () => 50_000,
            onAlert: (a) => alerts.push(a),
        });
        observer.start();
        expect(observer.getApiMode()).toBe('longtask');
        emitEntries({
            getEntries: () => [{
                startTime: 49_000,
                duration: 1200,
                attribution: [{ containerType: 'iframe', containerSrc: 'about:srcdoc', containerId: 'f1', containerName: '' }],
            }],
        });
        expect(alerts).toHaveLength(1);
        expect(alerts[0].kind).toBe('sustained_long_frames');
        const [longTaskRecord] = observer.getRecentLongFrames();
        expect(longTaskRecord.recentEvents).toEqual([{ event: 'worldinfo_updated', deltaMs: 120 }]);
        expect(longTaskRecord.forcedStyleAndLayoutMs).toBeNull();
    });

    test('selects long-animation-frame over longtask, extracts scripts, and alerts on 3-frame window', () => {
        let emitEntries = null;
        let disconnected = false;
        let clock = 20_000;
        class FakeLoafObserver {
            static supportedEntryTypes = ['longtask', 'long-animation-frame'];
            constructor(cb) { emitEntries = cb; }
            observe(opts) { this.opts = opts; }
            disconnect() { disconnected = true; }
        }
        const alerts = [];
        const observer = createLongFrameObserver({
            PerformanceObserverCtor: FakeLoafObserver,
            getRecentEvents: (windowMs) => [{ event: 'message_received', deltaMs: 80, windowMs }],
            now: () => clock,
            onAlert: (a) => alerts.push(a),
        });
        observer.start();
        expect(observer.getApiMode()).toBe('long-animation-frame');

        const makeLoaf = (startTime, duration, blockingDuration) => ({
            startTime,
            duration,
            blockingDuration,
            renderStart: startTime + 100,
            styleAndLayoutStart: startTime + 120,
            firstUIEventTimestamp: startTime + 5,
            scripts: [{
                sourceURL: 'about:srcdoc',
                sourceFunctionName: 'flushUi',
                sourceCharPosition: 42,
                invoker: 'TimerHandler:setInterval',
                invokerType: 'classic-script',
                duration: 58,
                forcedStyleAndLayoutDuration: 26,
            }],
        });

        // Expired buffered frame outside 15s sliding window is ignored
        emitEntries({ getEntries: () => [makeLoaf(1_000, 1_500, 1_450)] });
        expect(alerts).toHaveLength(0);
        expect(observer.getRecentLongFrames()).toHaveLength(0);

        // Single frames at or above 1000 ms trigger single_frame alerts immediately
        clock = 21_000;
        emitEntries({ getEntries: () => [makeLoaf(20_500, 1_000, 950)] });
        clock = 24_000;
        emitEntries({ getEntries: () => [makeLoaf(23_500, 1_100, 1_050)] });
        expect(alerts).toHaveLength(2);
        expect(alerts[0]).toMatchObject({ kind: 'sustained_long_frames', triggerRule: 'single_frame' });

        // Three 990 ms frames sum to 2970 ms (< 3000 ms); fourth frame crosses the sliding_window threshold
        observer.reset();
        alerts.length = 0;
        clock = 40_000;
        emitEntries({ getEntries: () => [makeLoaf(39_500, 990, 990)] });
        emitEntries({ getEntries: () => [makeLoaf(39_700, 990, 990)] });
        expect(alerts).toHaveLength(0);
        emitEntries({ getEntries: () => [makeLoaf(39_900, 990, 990)] });
        expect(alerts).toHaveLength(0);
        emitEntries({ getEntries: () => [makeLoaf(39_950, 100, 100)] });
        expect(alerts).toHaveLength(1);
        expect(alerts[0]).toMatchObject({ kind: 'sustained_long_frames', triggerRule: 'sliding_window', frameCount: 4 });
        expect(observer.getRecentLongFrames()[0].scripts[0]).toMatchObject({
            sourceURL: 'about:srcdoc',
            sourceFunctionName: 'flushUi',
            sourceCharPosition: 42,
            invoker: 'TimerHandler:setInterval',
            invokerType: 'classic-script',
            durationMs: 58,
            forcedStyleAndLayoutMs: 26,
        });

        observer.stop();
        expect(disconnected).toBe(true);
    });

    test('reports apiMode none when PerformanceObserver lacks supported entry types', () => {
        const observer = createLongFrameObserver({ PerformanceObserverCtor: null });
        observer.start();
        expect(observer.getApiMode()).toBe('none');
        expect(observer.getRecentLongFrames()).toEqual([]);
        observer.stop();
    });

    test('aggregates ProfilerTrace hotspots, respects manual profiler, rejects concurrent runs, and aborts cleanly (Review Focus #3)', async () => {
        const summary = aggregateProfilerTrace({
            resources: ['https://app/a.js'],
            frames: [
                { name: 'outer', resourceId: 0, line: 10, column: 1 },
                { name: 'inner', resourceId: 0, line: 25, column: 4 },
            ],
            stacks: [{ frameId: 0 }, { frameId: 1, parentId: 0 }],
            samples: [{ stackId: 1 }, { stackId: 1 }, { stackId: 0 }],
        });
        expect(summary.sampleCount).toBe(3);
        expect(summary.hotFunctions[0]).toMatchObject({ functionName: 'inner', selfSamples: 2, totalSamples: 2 });
        expect(summary.hotFunctions[1]).toMatchObject({ functionName: 'outer', selfSamples: 1, totalSamples: 3 });

        // Manual global profiler active -> skip without stopping it
        const skipped = await runOnDemandSelfProfile({
            durationMs: 50,
            isManualProfilerActive: () => true,
            ProfilerCtor: class {},
        });
        expect(skipped).toMatchObject({ ok: false, skipped: true, reason: 'manual_profiler_active' });

        // Concurrent call rejected + AbortSignal cleans up
        let stopCount = 0;
        class FakeProfiler {
            constructor() { this.stopped = false; }
            addEventListener() {}
            async stop() { this.stopped = true; stopCount += 1; return { resources: [], frames: [], stacks: [], samples: [] }; }
        }
        const ac = new AbortController();
        const first = runOnDemandSelfProfile({ durationMs: 5000, signal: ac.signal, ProfilerCtor: FakeProfiler, isManualProfilerActive: () => false });
        const second = await runOnDemandSelfProfile({ durationMs: 50, ProfilerCtor: FakeProfiler, isManualProfilerActive: () => false });
        expect(second).toMatchObject({ ok: false, reason: 'profile_in_progress' });
        ac.abort();
        const aborted = await first;
        expect(aborted).toMatchObject({ ok: false, reason: 'aborted' });
        expect(stopCount).toBe(1);
    });

    test('handles unsupported profiler, bufferFull completion, and recursive stack deduplication', async () => {
        const unsupported = await runOnDemandSelfProfile({
            durationMs: 20,
            ProfilerCtor: null,
            isManualProfilerActive: () => false,
        });
        expect(unsupported).toMatchObject({ ok: false, reason: 'unsupported' });

        let observedOpts = null;
        let bufferFullCb = null;
        let stopped = false;
        class CompletingProfiler {
            constructor(opts) {
                observedOpts = opts;
                this.stopped = false;
            }
            addEventListener(event, cb) {
                if (event === 'samplebufferfull') bufferFullCb = cb;
            }
            async stop() {
                this.stopped = true;
                stopped = true;
                if (bufferFullCb) bufferFullCb();
                return {
                    resources: ['https://app/rec.js'],
                    frames: [{ name: 'recurse', resourceId: 0, line: 5, column: 2 }],
                    stacks: [
                        { frameId: 0, parentId: 1 },
                        { frameId: 0, parentId: 0 },
                    ],
                    samples: [{ stackId: 1 }],
                };
            }
        }

        const result = await runOnDemandSelfProfile({
            durationMs: 10,
            ProfilerCtor: CompletingProfiler,
            isManualProfilerActive: () => false,
        });
        expect(observedOpts).toEqual({ sampleInterval: 10, maxBufferSize: 1000 });
        expect(stopped).toBe(true);
        expect(result).toMatchObject({
            ok: true,
            sampleCount: 1,
            bufferFull: true,
        });
        expect(result.hotFunctions).toEqual([{
            url: 'https://app/rec.js',
            functionName: 'recurse',
            line: 5,
            column: 2,
            selfSamples: 1,
            totalSamples: 1,
        }]);
    });

    test('disambiguates duplicate iframe src keys and srcdoc fallback suspectKey labels', () => {
        let clock = 0;
        let dupFrameTwoNodes = 1000;
        let srcdocZeroNodes = 1000;
        let srcdocOneNodes = 1000;
        const dupAlerts = [];
        const dupDoc = {
            visibilityState: 'visible',
            getElementsByTagName: (tag) => {
                if (tag === '*') return { length: 500 };
                if (tag === 'iframe') {
                    return [
                        {
                            id: '',
                            src: 'https://dup.example/widget',
                            hasAttribute: () => false,
                            getAttribute: (k) => (k === 'src' ? 'https://dup.example/widget' : null),
                            className: '',
                            contentDocument: { getElementsByTagName: (t) => (t === '*' ? { length: 1000 } : []) },
                        },
                        {
                            id: '',
                            src: 'https://dup.example/widget',
                            hasAttribute: () => false,
                            getAttribute: (k) => (k === 'src' ? 'https://dup.example/widget' : null),
                            className: '',
                            contentDocument: { getElementsByTagName: (t) => (t === '*' ? { length: dupFrameTwoNodes } : []) },
                        },
                    ];
                }
                return [];
            },
        };

        const dupProbe = createDomProbe({ documentRef: dupDoc, now: () => clock, onAlert: (a) => dupAlerts.push(a) });
        const baseline = dupProbe.sampleNow();
        clock += 10_000; dupFrameTwoNodes += 2000; dupProbe.sampleNow();
        clock += 10_000; dupFrameTwoNodes += 2000; dupProbe.sampleNow();
        clock += 10_000; dupFrameTwoNodes += 2000; dupProbe.sampleNow();

        expect(dupAlerts).toHaveLength(1);
        expect(dupAlerts[0]).toMatchObject({
            kind: 'dom_growth',
            triggerRule: 'monotonic_growth',
            suspectKey: 'dom_growth|iframe:https://dup.example/widget#1',
            netGrowthNodes: 6000,
        });
        const diff = dupProbe.captureDiff(baseline);
        expect(diff.iframeDeltas.map((f) => ({ key: f.key, beforeNodes: f.beforeNodes, afterNodes: f.afterNodes, deltaNodes: f.deltaNodes }))).toEqual([
            { key: 'src:https://dup.example/widget', beforeNodes: 1000, afterNodes: 1000, deltaNodes: 0 },
            { key: 'src:https://dup.example/widget#1', beforeNodes: 1000, afterNodes: 7000, deltaNodes: 6000 },
        ]);

        const srcdocAlerts = [];
        const srcdocDoc = {
            visibilityState: 'visible',
            getElementsByTagName: (tag) => {
                if (tag === '*') return { length: 500 };
                if (tag === 'iframe') {
                    return [
                        {
                            id: '',
                            src: '',
                            hasAttribute: (k) => k === 'srcdoc',
                            getAttribute: (k) => (k === 'srcdoc' ? '<div></div>' : null),
                            className: '',
                            contentDocument: { getElementsByTagName: (t) => (t === '*' ? { length: srcdocZeroNodes } : []) },
                        },
                        {
                            id: '',
                            src: '',
                            hasAttribute: (k) => k === 'srcdoc',
                            getAttribute: (k) => (k === 'srcdoc' ? '<div></div>' : null),
                            className: '',
                            contentDocument: { getElementsByTagName: (t) => (t === '*' ? { length: srcdocOneNodes } : []) },
                        },
                    ];
                }
                return [];
            },
        };
        const srcdocProbe = createDomProbe({ documentRef: srcdocDoc, now: () => clock, onAlert: (a) => srcdocAlerts.push(a) });
        srcdocProbe.sampleNow();
        clock += 10_000; srcdocZeroNodes += 2000; srcdocProbe.sampleNow();
        clock += 10_000; srcdocZeroNodes += 2000; srcdocProbe.sampleNow();
        clock += 10_000; srcdocZeroNodes += 2000; srcdocProbe.sampleNow();
        srcdocProbe.sampleNow();
        clock += 10_000; srcdocOneNodes += 2000; srcdocProbe.sampleNow();
        clock += 10_000; srcdocOneNodes += 2000; srcdocProbe.sampleNow();
        clock += 10_000; srcdocOneNodes += 2000; srcdocProbe.sampleNow();

        expect(srcdocAlerts.map((a) => a.suspectKey)).toEqual([
            'dom_growth|iframe:about:srcdoc#0',
            'dom_growth|iframe:about:srcdoc#1',
        ]);
    });

    test('alerts on combined multi-iframe monotonic growth >= 5000 even when totalNodes < 80000', () => {
        let clock = 0;
        let frameA = 1000;
        let frameB = 1000;
        const alerts = [];
        const fakeDoc = {
            visibilityState: 'visible',
            getElementsByTagName: (tag) => {
                if (tag === '*') return { length: 2000 };
                if (tag === 'iframe') {
                    return [
                        {
                            id: 'a',
                            src: '',
                            hasAttribute: () => false,
                            getAttribute: () => null,
                            className: '',
                            contentDocument: { getElementsByTagName: (t) => (t === '*' ? { length: frameA } : []) },
                        },
                        {
                            id: 'b',
                            src: '',
                            hasAttribute: () => false,
                            getAttribute: () => null,
                            className: '',
                            contentDocument: { getElementsByTagName: (t) => (t === '*' ? { length: frameB } : []) },
                        },
                    ];
                }
                return [];
            },
        };
        const probe = createDomProbe({ documentRef: fakeDoc, now: () => clock, onAlert: (a) => alerts.push(a) });
        probe.sampleNow();
        clock += 10_000; frameA += 1000; frameB += 1000; probe.sampleNow();
        clock += 10_000; frameA += 1000; frameB += 1000; probe.sampleNow();
        clock += 10_000; frameA += 1000; frameB += 1000; probe.sampleNow();

        expect(alerts).toHaveLength(1);
        expect(alerts[0]).toMatchObject({
            kind: 'dom_growth',
            triggerRule: 'monotonic_growth',
            suspectKey: 'dom_growth|total',
            netGrowthNodes: 6000,
            totalNodes: 10_000,
        });
    });

    test('ignores stale custom scheduleIdle callbacks and cancels timeout fallback with clearTimeout', () => {
        const listeners = new Map();
        const idleCallbacks = [];
        const fakeDoc = {
            visibilityState: 'visible',
            addEventListener: (type, fn) => listeners.set(type, fn),
            removeEventListener: (type, fn) => {
                if (listeners.get(type) === fn) listeners.delete(type);
            },
            getElementsByTagName: (tag) => (tag === '*' ? { length: 100 } : []),
        };

        const originalSetTimeout = globalThis.setTimeout;
        const originalClearTimeout = globalThis.clearTimeout;
        const originalCancelIdle = globalThis.cancelIdleCallback;
        const originalRequestIdle = globalThis.requestIdleCallback;
        const timers = [];
        const clearedTimerIds = [];
        const canceledIdleIds = [];

        globalThis.setTimeout = (fn, delay) => {
            const id = timers.length + 1;
            timers.push({ id, fn, delay });
            return id;
        };
        globalThis.clearTimeout = (id) => {
            clearedTimerIds.push(id);
        };
        globalThis.requestIdleCallback = undefined;
        globalThis.cancelIdleCallback = (id) => {
            canceledIdleIds.push(id);
        };

        try {
            const customProbe = createDomProbe({
                documentRef: fakeDoc,
                scheduleIdle: (cb) => idleCallbacks.push(cb),
            });
            customProbe.start();
            expect(timers).toHaveLength(1);
            timers[0].fn();
            expect(idleCallbacks).toHaveLength(1);

            // Hide then show before the stale custom idle callback executes
            fakeDoc.visibilityState = 'hidden';
            listeners.get('visibilitychange')();
            fakeDoc.visibilityState = 'visible';
            listeners.get('visibilitychange')();
            expect(timers).toHaveLength(2);

            idleCallbacks.shift()();
            expect(customProbe.getTrendSnapshot().samples).toHaveLength(0);
            expect(timers).toHaveLength(2);
            customProbe.stop();

            // Timeout fallback must cancel via clearTimeout, never cancelIdleCallback
            timers.length = 0;
            clearedTimerIds.length = 0;
            canceledIdleIds.length = 0;
            const fallbackProbe = createDomProbe({ documentRef: fakeDoc });
            fallbackProbe.start();
            timers[0].fn();
            const fallbackTimerId = timers[1].id;
            expect(timers[1].delay).toBe(0);
            fallbackProbe.stop();
            expect(clearedTimerIds).toContain(fallbackTimerId);
            expect(canceledIdleIds).toHaveLength(0);
        } finally {
            globalThis.setTimeout = originalSetTimeout;
            globalThis.clearTimeout = originalClearTimeout;
            globalThis.requestIdleCallback = originalRequestIdle;
            globalThis.cancelIdleCallback = originalCancelIdle;
        }
    });

    test('default manual profiler check ignores stale localStorage preference when profiler is null', async () => {
        const hadLocalStorage = Object.prototype.hasOwnProperty.call(globalThis, 'localStorage');
        const prevLocalStorage = hadLocalStorage ? globalThis.localStorage : undefined;
        const prevState = globalThis.__lukerSelfProfilerState;
        Object.defineProperty(globalThis, 'localStorage', {
            configurable: true,
            value: {
                getItem: (key) => (key === 'luker.selfProfilingEnabled' ? '1' : null),
            },
        });
        globalThis.__lukerSelfProfilerState = { profiler: null };

        class FakeProfiler {
            constructor() { this.stopped = false; }
            addEventListener() {}
            async stop() {
                this.stopped = true;
                return { resources: [], frames: [], stacks: [], samples: [] };
            }
        }

        try {
            const ran = await runOnDemandSelfProfile({ durationMs: 10, ProfilerCtor: FakeProfiler });
            expect(ran.ok).toBe(true);

            globalThis.__lukerSelfProfilerState = { profiler: { stopped: false } };
            const skipped = await runOnDemandSelfProfile({ durationMs: 10, ProfilerCtor: FakeProfiler });
            expect(skipped).toMatchObject({ ok: false, skipped: true, reason: 'manual_profiler_active' });
        } finally {
            globalThis.__lukerSelfProfilerState = prevState;
            if (hadLocalStorage) {
                Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: prevLocalStorage });
            } else {
                delete globalThis.localStorage;
            }
        }
    });

    test('surfaces stopError on abort and on post-construction failure', async () => {
        const warnings = [];
        const originalWarn = console.warn;
        console.warn = (...args) => warnings.push(args);
        try {
            class FailingStopOnAbortProfiler {
                constructor() { this.stopped = false; }
                addEventListener() {}
                async stop() { throw new Error('stop failed after abort'); }
            }
            const ac = new AbortController();
            const abortRun = runOnDemandSelfProfile({
                durationMs: 5000,
                signal: ac.signal,
                ProfilerCtor: FailingStopOnAbortProfiler,
                isManualProfilerActive: () => false,
            });
            ac.abort();
            const aborted = await abortRun;
            expect(aborted).toMatchObject({
                ok: false,
                reason: 'aborted',
                stopError: 'stop failed after abort',
            });
            expect(warnings).toHaveLength(1);

            class FailingPostCtorProfiler {
                constructor() { this.stopped = false; }
                addEventListener() { throw new Error('listener registration failed'); }
                async stop() { throw new Error('cleanup stop failed'); }
            }
            const failed = await runOnDemandSelfProfile({
                durationMs: 10,
                ProfilerCtor: FailingPostCtorProfiler,
                isManualProfilerActive: () => false,
            });
            expect(failed).toMatchObject({
                ok: false,
                reason: 'profiler_start_failed',
                error: 'listener registration failed',
                stopError: 'cleanup stop failed',
            });
        } finally {
            console.warn = originalWarn;
        }
    });

    test('readSnapshot leaves trend samples untouched and captureDiff(null) sets iframe deltaNodes to null', () => {
        let clock = 0;
        let mainNodes = 100;
        let iframeNodes = 50;
        const alerts = [];
        const fakeDoc = {
            visibilityState: 'visible',
            getElementsByTagName: (tag) => {
                if (tag === '*') return { length: mainNodes };
                if (tag === 'iframe') {
                    return [{
                        id: 'f1',
                        src: '',
                        hasAttribute: () => false,
                        getAttribute: () => null,
                        className: '',
                        contentDocument: { getElementsByTagName: (t) => (t === '*' ? { length: iframeNodes } : []) },
                    }];
                }
                return [];
            },
        };

        const probe = createDomProbe({ documentRef: fakeDoc, now: () => clock, onAlert: (a) => alerts.push(a) });
        const snap = probe.readSnapshot();
        expect(snap).toMatchObject({ mainNodes: 100, iframeTotalNodes: 50, totalNodes: 150 });
        expect(probe.getTrendSnapshot().samples).toHaveLength(0);

        const diffWithoutBaseline = probe.captureDiff(null);
        expect(diffWithoutBaseline.before).toBeNull();
        expect(diffWithoutBaseline.mainDelta).toBe(0);
        expect(diffWithoutBaseline.totalDelta).toBe(0);
        expect(diffWithoutBaseline.iframeDeltas[0]).toMatchObject({
            id: 'f1',
            beforeNodes: null,
            afterNodes: 50,
            deltaNodes: null,
        });
        expect(alerts).toHaveLength(0);

        clock += 10_000;
        mainNodes = 120;
        iframeNodes = 80;
        const diffWithReadSnapshot = probe.captureDiff(snap);
        expect(diffWithReadSnapshot).toMatchObject({ elapsedMs: 10_000, mainDelta: 20, iframeTotalDelta: 30, totalDelta: 50 });
        expect(probe.getTrendSnapshot().samples).toHaveLength(0);
    });

    test('pickPrimaryLongFrameScript chooses longest durationMs, breaks ties by forcedStyleAndLayoutMs then index 0, and skips expired getRecentEvents calls', () => {
        expect(pickPrimaryLongFrameScript([])).toBeNull();
        expect(pickPrimaryLongFrameScript([
            { sourceURL: 'tiny.js', durationMs: 1, forcedStyleAndLayoutMs: 0 },
            { sourceURL: 'culprit.js', durationMs: 1200, forcedStyleAndLayoutMs: 10 },
        ])?.sourceURL).toBe('culprit.js');
        expect(pickPrimaryLongFrameScript([
            { sourceURL: 'tie-a.js', durationMs: 500, forcedStyleAndLayoutMs: 5 },
            { sourceURL: 'tie-b.js', durationMs: 500, forcedStyleAndLayoutMs: 25 },
        ])?.sourceURL).toBe('tie-b.js');
        expect(pickPrimaryLongFrameScript([
            { sourceURL: 'first.js', durationMs: 500, forcedStyleAndLayoutMs: 25 },
            { sourceURL: 'second.js', durationMs: 500, forcedStyleAndLayoutMs: 25 },
        ])?.sourceURL).toBe('first.js');

        let emitEntries = null;
        let recentEventsCalls = 0;
        class FakeLoafObserver {
            static supportedEntryTypes = ['long-animation-frame'];
            constructor(cb) { emitEntries = cb; }
            observe() {}
            disconnect() {}
        }
        const alerts = [];
        const observedRecords = [];
        const observer = createLongFrameObserver({
            PerformanceObserverCtor: FakeLoafObserver,
            getRecentEvents: () => {
                recentEventsCalls += 1;
                return [];
            },
            now: () => 50_000,
            onAlert: (a) => alerts.push(a),
        });
        const unsubscribe = observer.addEntryListener((record) => observedRecords.push(record));
        observer.start();

        emitEntries({
            getEntries: () => [{
                startTime: 10_000,
                duration: 1500,
                blockingDuration: 1450,
                scripts: [{ sourceURL: 'old.js', duration: 1500, forcedStyleAndLayoutDuration: 0 }],
            }],
        });
        expect(recentEventsCalls).toBe(0);
        expect(observedRecords).toHaveLength(0);

        emitEntries({
            getEntries: () => [{
                startTime: 49_000,
                duration: 1201,
                blockingDuration: 1151,
                scripts: [
                    { sourceURL: 'tiny.js', duration: 1, forcedStyleAndLayoutDuration: 0 },
                    { sourceURL: 'culprit.js', duration: 1200, forcedStyleAndLayoutDuration: 40 },
                ],
            }],
        });
        expect(recentEventsCalls).toBe(1);
        expect(observedRecords).toHaveLength(1);
        expect(alerts).toHaveLength(1);
        expect(alerts[0].suspectKey).toBe('long_frame|culprit.js');
        expect(alerts[0].summary).toContain('culprit.js');

        unsubscribe();
        emitEntries({
            getEntries: () => [{ startTime: 49_500, duration: 200, blockingDuration: 150, scripts: [] }],
        });
        expect(observedRecords).toHaveLength(1);
        observer.stop();
    });
});
