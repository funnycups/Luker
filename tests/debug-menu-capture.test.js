/**
 * @jest-environment jsdom
 */

import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';

const MENU_DOM = `
    <div id="debug-menu-list">
        <div class="debug-menu-item" data-debug-action="export-bundle"></div>
        <div class="debug-menu-item" data-debug-action="capture-heap" hidden></div>
        <div class="debug-menu-item" data-debug-action="capture-node-heap" hidden></div>
        <div class="debug-menu-item" data-debug-action="toggle-perf-recording" hidden></div>
        <div class="debug-menu-item luker-web-only" data-debug-action="download-perf-report"></div>
        <div class="debug-menu-item debug-menu-toggle luker-web-only" data-debug-action="toggle-self-profiling"></div>
    </div>`;

const item = (action) => document.querySelector(`#debug-menu-list [data-debug-action="${action}"]`);

describe('diagnostics menu capture entries', () => {
    const originalProfiler = globalThis.Profiler;
    let actions;
    let toggles;
    let toastr;
    let client;

    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

    beforeEach(() => {
        jest.resetModules();
        document.body.innerHTML = MENU_DOM;
        actions = new Map();
        toggles = [];
        toastr = { success: jest.fn(), error: jest.fn(), warning: jest.fn() };
        client = {
            readCaptureStatus: jest.fn(),
            requestNodeHeapSnapshot: jest.fn(),
            downloadArtifact: jest.fn(),
        };
        globalThis.toastr = toastr;

        jest.unstable_mockModule('../public/scripts/debug-export.js', () => ({
            registerDebugMenuAction: (action, handler) => actions.set(action, handler),
            setDebugMenuToggleState: (action, checked) => toggles.push([action, checked]),
        }));
        jest.unstable_mockModule('../public/scripts/i18n.js', () => ({
            translate: (text) => text,
        }));
        jest.unstable_mockModule('../public/scripts/renderer-capture-client.js', () => client);
    });

    afterEach(() => {
        delete window.LukerAndroid;
        delete window.LukerHarmony;
        delete globalThis.LukerDebugCapture;
        if (originalProfiler === undefined) {
            delete globalThis.Profiler;
        } else {
            globalThis.Profiler = originalProfiler;
        }
        document.documentElement.classList.remove('luker-native-client', 'luker-no-self-profiler');
        document.getElementById('debug-recording-indicator')?.remove();
    });

    async function loadModule() {
        return await import('../public/scripts/debug-menu-capture.js');
    }

    test('capture entries stay hidden when the Android bridge cannot capture', async () => {
        window.LukerAndroid = { exportDiagnosticsBundle: () => {} };

        const mod = await loadModule();
        mod.initDebugMenuCapture();

        expect(item('capture-heap').hidden).toBe(true);
        expect(item('toggle-perf-recording').hidden).toBe(true);
        expect(actions.has('capture-heap')).toBe(false);
        expect(document.documentElement.classList.contains('luker-native-client')).toBe(false);
    });

    test('capture entries stay hidden when the Harmony bridge has no capture methods', async () => {
        window.LukerHarmony = { setGenerationActive: () => {} };

        const mod = await loadModule();
        mod.initDebugMenuCapture();

        expect(item('capture-heap').hidden).toBe(true);
        expect(item('toggle-perf-recording').hidden).toBe(true);
        expect(actions.has('capture-heap')).toBe(false);
        expect(actions.has('toggle-perf-recording')).toBe(false);
        expect(document.documentElement.classList.contains('luker-native-client')).toBe(false);
    });

    test('a heap capture routes to the bridge and reports acceptance', async () => {
        const captureHeapSnapshot = jest.fn(() => true);
        window.LukerAndroid = { captureHeapSnapshot };

        const mod = await loadModule();
        mod.initDebugMenuCapture();

        expect(item('capture-heap').hidden).toBe(false);
        actions.get('capture-heap')();

        expect(captureHeapSnapshot).toHaveBeenCalledTimes(1);
        expect(toastr.success).toHaveBeenCalledTimes(1);
    });

    test('Harmony bridge with capture methods reveals entries, sets luker-native-client, and routes actions', async () => {
        const captureHeapSnapshot = jest.fn(() => true);
        const startPerformanceTrace = jest.fn(() => true);
        const stopPerformanceTrace = jest.fn(() => true);
        let recording = false;
        const isPerformanceTraceRecording = jest.fn(() => recording);
        window.LukerHarmony = {
            captureHeapSnapshot,
            startPerformanceTrace,
            stopPerformanceTrace,
            isPerformanceTraceRecording,
        };

        const mod = await loadModule();
        mod.initDebugMenuCapture();

        expect(document.documentElement.classList.contains('luker-native-client')).toBe(true);
        expect(item('capture-heap').hidden).toBe(false);
        expect(item('toggle-perf-recording').hidden).toBe(false);

        actions.get('capture-heap')();
        expect(captureHeapSnapshot).toHaveBeenCalledTimes(1);

        actions.get('toggle-perf-recording')();
        expect(startPerformanceTrace).toHaveBeenCalledTimes(1);
        expect(item('toggle-perf-recording').textContent).toBe('Stop Performance Recording');
        expect(document.getElementById('debug-recording-indicator')).not.toBeNull();

        recording = true;
        actions.get('toggle-perf-recording')();
        expect(stopPerformanceTrace).toHaveBeenCalledTimes(1);
        expect(item('toggle-perf-recording').textContent).toBe('Start Performance Recording');
        expect(document.getElementById('debug-recording-indicator')).toBeNull();
    });

    test('a second capture while one is in flight is refused', async () => {
        const captureHeapSnapshot = jest.fn(() => true);
        window.LukerAndroid = { captureHeapSnapshot };

        const mod = await loadModule();
        mod.initDebugMenuCapture();

        actions.get('capture-heap')();
        actions.get('capture-heap')();

        expect(captureHeapSnapshot).toHaveBeenCalledTimes(1);
        expect(toastr.warning).toHaveBeenCalledTimes(1);
    });

    test('the in-flight guard clears when the capture reports back', async () => {
        const captureHeapSnapshot = jest.fn(() => true);
        window.LukerAndroid = { captureHeapSnapshot };

        const mod = await loadModule();
        mod.initDebugMenuCapture();

        actions.get('capture-heap')();
        window.LukerDebugCapture.onCaptureReady('heap', {});
        actions.get('capture-heap')();

        expect(captureHeapSnapshot).toHaveBeenCalledTimes(2);
    });

    test('the recording entry takes its state from the bridge, not from memory', async () => {
        const isPerformanceTraceRecording = jest.fn(() => true);
        window.LukerAndroid = {
            startPerformanceTrace: jest.fn(),
            stopPerformanceTrace: jest.fn(),
            isPerformanceTraceRecording,
        };

        const mod = await loadModule();
        mod.initDebugMenuCapture();

        expect(isPerformanceTraceRecording).toHaveBeenCalled();
        expect(item('toggle-perf-recording').hidden).toBe(false);
        expect(item('toggle-perf-recording').textContent).toBe('Stop Performance Recording');
        expect(toggles).toContainEqual(['toggle-perf-recording', true]);
    });

    test('starting a recording flips the entry to the stop label', async () => {
        const startPerformanceTrace = jest.fn(() => true);
        window.LukerAndroid = {
            startPerformanceTrace,
            stopPerformanceTrace: jest.fn(() => true),
            isPerformanceTraceRecording: jest.fn(() => false),
        };

        const mod = await loadModule();
        mod.initDebugMenuCapture();

        expect(item('toggle-perf-recording').textContent).toBe('Start Performance Recording');

        actions.get('toggle-perf-recording')();

        expect(startPerformanceTrace).toHaveBeenCalledTimes(1);
        expect(item('toggle-perf-recording').textContent).toBe('Stop Performance Recording');
    });

    test('a native failure surfaces as an error toast carrying the reason', async () => {
        window.LukerAndroid = { captureHeapSnapshot: jest.fn(() => true) };

        const mod = await loadModule();
        mod.initDebugMenuCapture();

        actions.get('capture-heap')();
        window.LukerDebugCapture.onCaptureFailed('heap', 'renderer gone');

        expect(toastr.error).toHaveBeenCalledTimes(1);
        expect(String(toastr.error.mock.calls[0][0])).toContain('renderer gone');
    });

    test('onCaptureFailed for trace resets recording UI and indicator to bridge state and shows error toast', async () => {
        let recording = false;
        window.LukerHarmony = {
            startPerformanceTrace: jest.fn(() => true),
            stopPerformanceTrace: jest.fn(() => true),
            isPerformanceTraceRecording: jest.fn(() => recording),
        };

        const mod = await loadModule();
        mod.initDebugMenuCapture();

        actions.get('toggle-perf-recording')();
        expect(item('toggle-perf-recording').textContent).toBe('Stop Performance Recording');
        expect(document.getElementById('debug-recording-indicator')).not.toBeNull();

        recording = false;
        window.LukerDebugCapture.onCaptureFailed('trace', 'no target');

        expect(item('toggle-perf-recording').textContent).toBe('Start Performance Recording');
        expect(toggles[toggles.length - 1]).toEqual(['toggle-perf-recording', false]);
        expect(document.getElementById('debug-recording-indicator')).toBeNull();
        expect(toastr.error).toHaveBeenCalledTimes(1);
        expect(String(toastr.error.mock.calls[0][0])).toContain('no target');
    });

    test('onCaptureReady for trace reconciles recording UI with bridge state and shows success toast', async () => {
        let recording = true;
        window.LukerHarmony = {
            startPerformanceTrace: jest.fn(() => true),
            stopPerformanceTrace: jest.fn(() => true),
            isPerformanceTraceRecording: jest.fn(() => recording),
        };

        const mod = await loadModule();
        mod.initDebugMenuCapture();

        expect(item('toggle-perf-recording').textContent).toBe('Stop Performance Recording');
        expect(document.getElementById('debug-recording-indicator')).not.toBeNull();

        recording = false;
        window.LukerDebugCapture.onCaptureReady('trace');

        expect(item('toggle-perf-recording').textContent).toBe('Start Performance Recording');
        expect(toggles[toggles.length - 1]).toEqual(['toggle-perf-recording', false]);
        expect(document.getElementById('debug-recording-indicator')).toBeNull();
        expect(toastr.success).toHaveBeenCalledTimes(1);
    });

    test('onCaptureStateChanged silently reconciles UI with bridge state without emitting any toast', async () => {
        let recording = false;
        window.LukerHarmony = {
            startPerformanceTrace: jest.fn(() => true),
            stopPerformanceTrace: jest.fn(() => true),
            isPerformanceTraceRecording: jest.fn(() => recording),
        };

        const mod = await loadModule();
        mod.initDebugMenuCapture();

        // Start completion
        recording = true;
        window.LukerDebugCapture.onCaptureStateChanged();
        expect(item('toggle-perf-recording').textContent).toBe('Stop Performance Recording');
        expect(toggles[toggles.length - 1]).toEqual(['toggle-perf-recording', true]);
        expect(document.getElementById('debug-recording-indicator')).not.toBeNull();

        // Cooperative start cancel / empty nav finalize / reader EOF -> back to idle
        recording = false;
        window.LukerDebugCapture.onCaptureStateChanged();
        expect(item('toggle-perf-recording').textContent).toBe('Start Performance Recording');
        expect(toggles[toggles.length - 1]).toEqual(['toggle-perf-recording', false]);
        expect(document.getElementById('debug-recording-indicator')).toBeNull();

        // Cooperative start cancel after optimistic start
        actions.get('toggle-perf-recording')();
        toastr.success.mockClear();
        recording = false;
        window.LukerDebugCapture.onCaptureStateChanged();
        expect(item('toggle-perf-recording').textContent).toBe('Start Performance Recording');
        expect(document.getElementById('debug-recording-indicator')).toBeNull();

        expect(toastr.success).not.toHaveBeenCalled();
        expect(toastr.error).not.toHaveBeenCalled();
        expect(toastr.warning).not.toHaveBeenCalled();
    });

    test('a bridge that throws is reported, not swallowed', async () => {
        window.LukerAndroid = {
            captureHeapSnapshot: jest.fn(() => {
                throw new Error('bridge exploded');
            }),
        };

        const mod = await loadModule();
        mod.initDebugMenuCapture();

        actions.get('capture-heap')();

        expect(toastr.error).toHaveBeenCalledTimes(1);
    });

    test('a native client marks the document so web-only entries can hide', async () => {
        window.LukerAndroid = { captureHeapSnapshot: jest.fn(() => true) };

        const mod = await loadModule();
        mod.initDebugMenuCapture();

        expect(document.documentElement.classList.contains('luker-native-client')).toBe(true);
    });

    test('a failed recording-state query is reported and the entry stays hidden', async () => {
        window.LukerAndroid = {
            startPerformanceTrace: jest.fn(),
            stopPerformanceTrace: jest.fn(),
            isPerformanceTraceRecording: jest.fn(() => {
                throw new Error('no state');
            }),
        };

        const mod = await loadModule();
        mod.initDebugMenuCapture();

        expect(item('toggle-perf-recording').hidden).toBe(true);
        expect(toastr.error).toHaveBeenCalledTimes(1);
    });

    test('a recording session keeps a visible indicator until it stops', async () => {
        window.LukerAndroid = {
            startPerformanceTrace: jest.fn(() => true),
            stopPerformanceTrace: jest.fn(() => true),
            isPerformanceTraceRecording: jest.fn(() => true),
        };

        const mod = await loadModule();
        mod.initDebugMenuCapture();

        expect(document.getElementById('debug-recording-indicator')).not.toBeNull();

        actions.get('toggle-perf-recording')();

        expect(document.getElementById('debug-recording-indicator')).toBeNull();
    });

    test('stopping a recording blocks re-entry while draining and clears on ready, failure, or idle state change', async () => {
        let recording = true;
        const startPerformanceTrace = jest.fn(() => true);
        const stopPerformanceTrace = jest.fn(() => true);
        window.LukerAndroid = {
            startPerformanceTrace,
            stopPerformanceTrace,
            isPerformanceTraceRecording: jest.fn(() => recording),
        };

        const mod = await loadModule();
        mod.initDebugMenuCapture();

        // Trigger stop: native switches isPerformanceTraceRecording() to false while draining in background.
        actions.get('toggle-perf-recording')();
        recording = false;

        expect(stopPerformanceTrace).toHaveBeenCalledTimes(1);
        expect(toastr.success).toHaveBeenLastCalledWith(
            'Stopping performance recording. The file will be saved when ready.',
            'Diagnostics',
        );

        // Clicking again while stop drain is still in flight must warn instead of calling startPerformanceTrace.
        actions.get('toggle-perf-recording')();
        expect(startPerformanceTrace).not.toHaveBeenCalled();
        expect(toastr.warning).toHaveBeenCalledWith('A capture is already running.', 'Diagnostics');

        // Once native finishes draining and invokes onCaptureReady('trace'), starting again succeeds.
        window.LukerDebugCapture.onCaptureReady('trace');
        actions.get('toggle-perf-recording')();
        expect(startPerformanceTrace).toHaveBeenCalledTimes(1);
        recording = true;

        // Stop again and verify onCaptureFailed('trace') also clears the in-flight stop guard.
        actions.get('toggle-perf-recording')();
        recording = false;
        window.LukerDebugCapture.onCaptureFailed('trace', 'drain error');
        actions.get('toggle-perf-recording')();
        expect(startPerformanceTrace).toHaveBeenCalledTimes(2);
        recording = true;

        // Stop during pending handshake: native cancels and emits onCaptureStateChanged() with recording=false.
        actions.get('toggle-perf-recording')();
        recording = false;
        window.LukerDebugCapture.onCaptureStateChanged();
        actions.get('toggle-perf-recording')();
        expect(startPerformanceTrace).toHaveBeenCalledTimes(3);
    });

    test('backend node heap capture appears when nodeHeapAvailable is true without setting luker-native-client', async () => {
        client.readCaptureStatus.mockResolvedValue({ nodeHeapAvailable: true });
        client.requestNodeHeapSnapshot.mockResolvedValue({ name: 'luker-node-heap-1.heapsnapshot', bytes: 42 });

        const mod = await loadModule();
        mod.initDebugMenuCapture();
        await flush();

        expect(item('capture-heap').hidden).toBe(true);
        expect(item('capture-node-heap').hidden).toBe(false);
        expect(document.documentElement.classList.contains('luker-native-client')).toBe(false);

        actions.get('capture-node-heap')();
        await flush();

        expect(client.requestNodeHeapSnapshot).toHaveBeenCalledTimes(1);
        expect(client.downloadArtifact).toHaveBeenCalledWith('luker-node-heap-1.heapsnapshot');
        expect(toastr.success).toHaveBeenCalledTimes(1);
    });

    test('backend node heap capture also appears alongside the Android bridge', async () => {
        window.LukerAndroid = { captureHeapSnapshot: jest.fn(() => true) };
        client.readCaptureStatus.mockResolvedValue({ nodeHeapAvailable: true });

        const mod = await loadModule();
        mod.initDebugMenuCapture();
        await flush();

        expect(item('capture-heap').hidden).toBe(false);
        expect(item('capture-node-heap').hidden).toBe(false);
        expect(actions.has('capture-node-heap')).toBe(true);
    });

    test('marks document with luker-no-self-profiler when globalThis.Profiler is absent while keeping backend and native capture active', async () => {
        delete globalThis.Profiler;
        window.LukerHarmony = { captureHeapSnapshot: jest.fn(() => true) };
        client.readCaptureStatus.mockResolvedValue({ nodeHeapAvailable: true });

        const mod = await loadModule();
        mod.initDebugMenuCapture();
        await flush();

        expect(document.documentElement.classList.contains('luker-no-self-profiler')).toBe(true);
        expect(item('capture-node-heap').hidden).toBe(false);
        expect(item('capture-heap').hidden).toBe(false);
    });

    test('does not mark document with luker-no-self-profiler when globalThis.Profiler is supported', async () => {
        globalThis.Profiler = function Profiler() {};
        client.readCaptureStatus.mockResolvedValue({ nodeHeapAvailable: true });

        const mod = await loadModule();
        mod.initDebugMenuCapture();
        await flush();

        expect(document.documentElement.classList.contains('luker-no-self-profiler')).toBe(false);
        expect(item('capture-node-heap').hidden).toBe(false);
    });
});
