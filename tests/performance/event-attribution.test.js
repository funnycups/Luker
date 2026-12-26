// SPDX-License-Identifier: AGPL-3.0-or-later

import { jest } from '@jest/globals';
import { EventEmitter } from '../../public/lib/eventemitter.js';
import { createEventAttributionTracker } from '../../public/scripts/performance/event-attribution.js';
import { PERF_THRESHOLDS } from '../../public/scripts/performance/thresholds.js';

describe('EventEmitter attribution', () => {
    test('attributes synchronous blocking listener and ignores async network wait', async () => {
        let clock = 1000;
        const alerts = [];
        const tracker = createEventAttributionTracker({ now: () => clock, onAlert: (a) => alerts.push(a) });
        const emitter = new EventEmitter();
        emitter.setEmitObserver(tracker.observer, { now: () => clock });

        emitter.on('worldinfo_updated', function fastAsyncWait() {
            return Promise.resolve().then(() => {
                clock += 1200; // simulates async wait after sync return
            });
        }, { pluginId: 'ext-async' });

        emitter.on('worldinfo_updated', function slowSyncWork() {
            clock += PERF_THRESHOLDS.EVENT_SYNC_ALERT_MS + 40;
        }, { pluginId: 'ext-slow' });

        await emitter.emit('worldinfo_updated');

        expect(alerts).toHaveLength(1);
        expect(alerts[0].kind).toBe('event_blocking');
        expect(alerts[0].suspectKey).toContain('ext-slow');
        const hotspots = tracker.getHotspots();
        expect(hotspots[0]).toMatchObject({ event: 'worldinfo_updated', pluginId: 'ext-slow', listenerName: 'slowSyncWork', hits: 1 });
        expect(hotspots[0].peakSyncMs).toBeGreaterThanOrEqual(540);
        expect(hotspots.find((h) => h.pluginId === 'ext-async')).toBeUndefined();
    });

    test('triggers sliding-window aggregate alert after 2 hits totaling >= 1500ms within 60s', () => {
        let clock = 10_000;
        const alerts = [];
        const tracker = createEventAttributionTracker({ now: () => clock, onAlert: (a) => alerts.push(a) });
        const emitter = new EventEmitter();
        emitter.setEmitObserver(tracker.observer, { now: () => clock });

        // Two hits of 400ms each (below single-hit 500ms) -> 800ms, no alert; 4th hit -> 1600ms >= 1500ms -> alert
        emitter.on('message_sent', function heavyHook() { clock += 400; }, { pluginId: 'ext-agg' });
        emitter.emitAndWait('message_sent');
        clock += 5000;
        emitter.emitAndWait('message_sent');
        expect(alerts).toHaveLength(0);
        clock += 5000;
        emitter.emitAndWait('message_sent');
        clock += 5000;
        emitter.emitAndWait('message_sent');
        expect(alerts).toHaveLength(1);
        expect(alerts[0].kind).toBe('event_blocking');
    });

    test('handles nested reentrant emit, listener throw, and observer throw without corrupting attribution or breaking listeners', () => {
        let clock = 5000;
        const tracker = createEventAttributionTracker({ now: () => clock });
        const emitter = new EventEmitter();
        const called = [];

        // Reentrant nested emit must measure self-exclusive sync time without throwing
        emitter.setEmitObserver((sample) => {
            tracker.observer(sample);
            if (sample.event === 'throw_observer') throw new Error('observer boom');
        }, { now: () => clock });

        emitter.on('outer_event', function outerFn() {
            clock += 30;
            emitter.emitAndWait('inner_event');
            clock += 20;
        }, { pluginId: 'ext-outer' });
        emitter.on('inner_event', function innerFn() {
            clock += 600;
            called.push('inner');
        }, { pluginId: 'ext-inner' });
        emitter.on('throw_observer', function throwingListener() {
            called.push('throwing');
            throw new Error('listener boom');
        }, { pluginId: 'ext-throw' });
        emitter.on('throw_observer', function nextListener() {
            called.push('next');
        }, { pluginId: 'ext-next' });

        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const traceSpy = jest.spyOn(console, 'trace').mockImplementation(() => {});
        try {
            emitter.emitAndWait('outer_event');
            emitter.emitAndWait('throw_observer');
        } finally {
            errSpy.mockRestore();
            traceSpy.mockRestore();
        }

        expect(called).toEqual(['inner', 'throwing', 'next']);
        const hotspots = tracker.getHotspots();
        const inner = hotspots.find((h) => h.pluginId === 'ext-inner');
        const outer = hotspots.find((h) => h.pluginId === 'ext-outer');
        expect(inner?.peakSyncMs).toBeGreaterThanOrEqual(600);
        expect(outer).toBeUndefined(); // outer exclusive sync time is 50ms, below hotspot recording threshold
    });

    test('records recent tracked business events within the 2000ms context window', () => {
        let clock = 20_000;
        const tracker = createEventAttributionTracker({ now: () => clock });
        const emitter = new EventEmitter();
        emitter.setEmitObserver(tracker.observer, { now: () => clock });

        emitter.emitAndWait('message_sent');
        clock += 1500;
        emitter.emitAndWait('worldinfo_updated');
        clock += 800;
        const recent = tracker.getRecentBusinessEvents(2000);
        expect(recent.map((e) => e.event)).toEqual(['worldinfo_updated']);
        expect(recent[0].deltaMs).toBe(800);
    });

    test('records business event at dispatch start before slow async listeners resolve', async () => {
        let clock = 30_000;
        const tracker = createEventAttributionTracker({ now: () => clock });
        const emitter = new EventEmitter();
        emitter.setEmitObserver(tracker.observer, { now: () => clock });

        let seenInFlight = [];
        let releaseListener;
        const waitGate = new Promise((resolve) => {
            releaseListener = resolve;
        });

        emitter.on('message_sent', async function slowAsyncListener() {
            clock += 250;
            seenInFlight = tracker.getRecentBusinessEvents(2000);
            await waitGate;
        }, { pluginId: 'ext-slow-async' });

        const emitPromise = emitter.emit('message_sent');
        expect(seenInFlight).toEqual([
            { event: 'message_sent', at: 30_000, deltaMs: 250 },
        ]);
        expect(tracker.getRecentBusinessEvents(2000)).toEqual([
            { event: 'message_sent', at: 30_000, deltaMs: 250 },
        ]);

        clock += 500;
        releaseListener();
        await emitPromise;

        expect(tracker.getRecentBusinessEvents(2000)).toEqual([
            { event: 'message_sent', at: 30_000, deltaMs: 750 },
        ]);
    });
});
