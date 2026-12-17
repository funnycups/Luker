/**
 * Client-only entries of the diagnostics menu.
 *
 * Renderer heap and performance trace entries appear only where a native capture
 * bridge (`window.LukerAndroid` or `window.LukerHarmony`) exposes the matching
 * capture methods and reports back through `window.LukerDebugCapture`. Backend
 * Node heap capture appears whenever the server reports `nodeHeapAvailable`.
 */
import { registerDebugMenuAction, setDebugMenuToggleState } from './debug-export.js';
import { translate } from './i18n.js';
import {
    downloadArtifact,
    readCaptureStatus,
    requestNodeHeapSnapshot,
} from './renderer-capture-client.js';
import { isSelfProfilerSupported } from './self-profiler.js';

const HEAP_ACTION = 'capture-heap';
const NODE_HEAP_ACTION = 'capture-node-heap';
const RECORDING_ACTION = 'toggle-perf-recording';

const START_LABEL = 'Start Performance Recording';
const STOP_LABEL = 'Stop Performance Recording';
const RECORDING_INDICATOR = 'Recording performance';

let heapCaptureInFlight = false;
let nodeHeapCaptureInFlight = false;
let traceStopInFlight = false;

function hasTraceMethods(candidate) {
    return typeof candidate.startPerformanceTrace === 'function'
        && typeof candidate.stopPerformanceTrace === 'function'
        && typeof candidate.isPerformanceTraceRecording === 'function';
}

function hasCaptureMethods(candidate) {
    if (!candidate || typeof candidate !== 'object') {
        return false;
    }
    return typeof candidate.captureHeapSnapshot === 'function' || hasTraceMethods(candidate);
}

function getBridge() {
    if (typeof window === 'undefined') {
        return null;
    }
    for (const candidate of [window.LukerAndroid, window.LukerHarmony]) {
        if (hasCaptureMethods(candidate)) {
            return candidate;
        }
    }
    return null;
}

function getItem(action) {
    return document.querySelector(`#debug-menu-list [data-debug-action="${action}"]`);
}

function setItemVisible(action, visible) {
    const item = getItem(action);
    if (item) {
        item.hidden = !visible;
    }
}

function isRecording() {
    const bridge = getBridge();
    if (!bridge || typeof bridge.isPerformanceTraceRecording !== 'function') {
        return false;
    }
    return !!bridge.isPerformanceTraceRecording();
}

function renderRecordingIndicator(recording) {
    const existing = document.getElementById('debug-recording-indicator');

    if (!recording) {
        if (existing) {
            existing.remove();
        }
        return;
    }

    if (existing) {
        return;
    }

    const indicator = document.createElement('div');
    indicator.id = 'debug-recording-indicator';
    indicator.setAttribute('role', 'status');
    indicator.dataset.i18n = RECORDING_INDICATOR;
    indicator.textContent = translate(RECORDING_INDICATOR);
    document.body.appendChild(indicator);
}

function renderRecordingState(recording) {
    const item = getItem(RECORDING_ACTION);
    const label = recording ? STOP_LABEL : START_LABEL;
    if (item) {
        item.dataset.i18n = label;
        item.textContent = translate(label);
    }
    setDebugMenuToggleState(RECORDING_ACTION, recording);
    renderRecordingIndicator(recording);
}

function captureHeapSnapshot() {
    const bridge = getBridge();
    if (!bridge || typeof bridge.captureHeapSnapshot !== 'function') {
        return;
    }
    if (heapCaptureInFlight) {
        toastr.warning(translate('A capture is already running.'), translate('Diagnostics'));
        return;
    }
    try {
        if (bridge.captureHeapSnapshot() === false) {
            toastr.error(translate('Failed to start the capture.'), translate('Diagnostics'));
            return;
        }
        heapCaptureInFlight = true;
        toastr.success(translate('Capture started. The file is saved when it finishes.'), translate('Diagnostics'));
    } catch (error) {
        console.error('[debug-menu-capture] heap capture failed', error);
        toastr.error(translate('Failed to start the capture.'), translate('Diagnostics'));
    }
}

function togglePerformanceTrace() {
    const bridge = getBridge();
    if (!bridge) {
        return;
    }
    if (traceStopInFlight) {
        toastr.warning(translate('A capture is already running.'), translate('Diagnostics'));
        return;
    }

    try {
        const recording = isRecording();
        const method = recording ? 'stopPerformanceTrace' : 'startPerformanceTrace';
        if (typeof bridge[method] !== 'function') {
            return;
        }

        if (bridge[method]() === false) {
            toastr.error(translate('Failed to change the recording state.'), translate('Diagnostics'));
            return;
        }
        if (recording) {
            traceStopInFlight = true;
        }
        renderRecordingState(!recording);
        toastr.success(
            recording
                ? translate('Stopping performance recording. The file will be saved when ready.')
                : translate('Performance recording started.'),
            translate('Diagnostics'),
        );
    } catch (error) {
        console.error('[debug-menu-capture] trace toggle failed', error);
        toastr.error(translate('Failed to change the recording state.'), translate('Diagnostics'));
    }
}

function captureNodeHeapSnapshotOnServer() {
    if (nodeHeapCaptureInFlight) {
        toastr.warning(translate('A capture is already running.'), translate('Diagnostics'));
        return;
    }

    nodeHeapCaptureInFlight = true;
    requestNodeHeapSnapshot()
        .then((result) => {
            downloadArtifact(result.name);
            toastr.success(translate('The capture is ready.'), translate('Diagnostics'));
        })
        .catch((error) => {
            console.error('[debug-menu-capture] backend heap capture failed', error);
            toastr.error(error.message, translate('Diagnostics'));
        })
        .finally(() => {
            nodeHeapCaptureInFlight = false;
        });
}

function onCaptureReady(kind) {
    if (kind === 'heap') {
        heapCaptureInFlight = false;
    } else if (kind === 'trace') {
        traceStopInFlight = false;
        renderRecordingState(isRecording());
    }
    toastr.success(translate('The capture is ready.'), translate('Diagnostics'));
}

function onCaptureFailed(kind, message) {
    if (kind === 'heap') {
        heapCaptureInFlight = false;
    } else if (kind === 'trace') {
        traceStopInFlight = false;
        renderRecordingState(isRecording());
    }
    toastr.error(message || translate('The capture failed.'), translate('Diagnostics'));
}

function onCaptureStateChanged() {
    const recording = isRecording();
    if (!recording) {
        traceStopInFlight = false;
    }
    renderRecordingState(recording);
}

function initBridgeCapture(bridge) {
    if (typeof bridge.captureHeapSnapshot === 'function') {
        setItemVisible(HEAP_ACTION, true);
        registerDebugMenuAction(HEAP_ACTION, captureHeapSnapshot);
    }

    if (hasTraceMethods(bridge)) {
        setItemVisible(RECORDING_ACTION, true);
        registerDebugMenuAction(RECORDING_ACTION, togglePerformanceTrace);
        try {
            renderRecordingState(isRecording());
        } catch (error) {
            console.error('[debug-menu-capture] recording state query failed', error);
            toastr.error(translate('Failed to read the recording state.'), translate('Diagnostics'));
            setItemVisible(RECORDING_ACTION, false);
        }
    }

    window.LukerDebugCapture = { onCaptureReady, onCaptureFailed, onCaptureStateChanged };
}

function initBackendHeapCapture() {
    const statusPromise = readCaptureStatus();
    if (!statusPromise || typeof statusPromise.then !== 'function') {
        return;
    }
    statusPromise
        .then((status) => {
            if (!status?.nodeHeapAvailable) {
                return;
            }
            setItemVisible(NODE_HEAP_ACTION, true);
            registerDebugMenuAction(NODE_HEAP_ACTION, captureNodeHeapSnapshotOnServer);
        })
        .catch((error) => {
            console.error('[debug-menu-capture] backend capture probe failed', error);
        });
}

/**
 * Reveal and wire whichever capture entries this build supports.
 */
export function initDebugMenuCapture() {
    document.documentElement.classList.toggle('luker-no-self-profiler', !isSelfProfilerSupported());

    const bridge = getBridge();
    document.documentElement.classList.toggle('luker-native-client', Boolean(bridge));
    if (bridge) {
        initBridgeCapture(bridge);
    }

    initBackendHeapCapture();
}
