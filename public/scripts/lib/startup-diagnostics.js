function formatStartupError(error) {
    if (error == null) {
        return null;
    }
    if (typeof error === 'string') {
        return error;
    }
    if (typeof error === 'object') {
        const stack = typeof error.stack === 'string' ? error.stack.trim() : '';
        if (stack) {
            return stack;
        }
        const name = typeof error.name === 'string' && error.name.trim() ? error.name.trim() : 'Error';
        const message = typeof error.message === 'string' ? error.message.trim() : '';
        if (message) {
            return `${name}: ${message}`;
        }
    }
    return String(error);
}

function summarizeErrorOneLine(error) {
    const formatted = formatStartupError(error);
    if (!formatted) {
        return '';
    }
    return formatted.split('\n')[0];
}

function getNativeBridges() {
    if (typeof window === 'undefined') {
        return [];
    }
    return [window.LukerAndroid, window.LukerIOS, window.LukerHarmony].filter(Boolean);
}

function defaultPersistSnapshot(json) {
    for (const bridge of getNativeBridges()) {
        if (typeof bridge.writeStartupDiagnostics === 'function') {
            try {
                bridge.writeStartupDiagnostics(json);
            } catch (error) {
                console.error('[startup-diagnostics] native writeStartupDiagnostics failed:', error);
            }
        }
    }
}

function defaultPushTrail(category, text) {
    for (const bridge of getNativeBridges()) {
        if (typeof bridge.pushDebugTrail === 'function') {
            try {
                bridge.pushDebugTrail(category, String(text ?? ''));
            } catch (error) {
                console.error('[startup-diagnostics] native pushDebugTrail failed:', error);
            }
        }
    }
}

/**
 * Creates a structured startup diagnostics recorder that tracks startup stages,
 * tasks, and per-extension activation steps independently of rolling log buffers.
 * @param {object} [options]
 * @param {() => number} [options.now] Clock source in epoch milliseconds
 * @param {(json: string) => void} [options.persistSnapshot] Sink for full JSON snapshot persistence
 * @param {(category: string, text: string) => void} [options.pushTrail] Sink for milestone trail lines
 */
export function createStartupDiagnostics({
    now = () => Date.now(),
    persistSnapshot = defaultPersistSnapshot,
    pushTrail = defaultPushTrail,
} = {}) {
    let state = null;
    const stageIndex = new Map();
    const taskIndex = new Map();
    const extensionIndex = new Map();

    function makeInitialState() {
        const ts = now();
        return {
            schemaVersion: 1,
            startedAt: new Date(ts).toISOString(),
            updatedAt: new Date(ts).toISOString(),
            completedAt: null,
            status: 'running',
            currentStage: 'init',
            appInitialized: false,
            appReady: false,
            stages: [],
            tasks: [],
            extensions: {
                status: 'pending',
                discoveredCount: 0,
                manifestCount: 0,
                missingManifests: [],
                autoUpdateStatus: 'skipped',
                settingsLoadedEmitted: false,
                items: [],
            },
            fatalError: null,
        };
    }

    function ensureState() {
        if (!state) {
            state = makeInitialState();
        }
        return state;
    }

    function touch() {
        const current = ensureState();
        current.updatedAt = new Date(now()).toISOString();
        return current;
    }

    function getSnapshot() {
        const current = ensureState();
        const copy = JSON.parse(JSON.stringify(current));
        for (const stage of copy.stages) {
            delete stage._startMs;
        }
        for (const task of copy.tasks) {
            delete task._startMs;
        }
        for (const item of copy.extensions.items) {
            delete item._startMs;
        }
        return copy;
    }

    function flush() {
        const snapshot = getSnapshot();
        persistSnapshot(JSON.stringify(snapshot));
        return snapshot;
    }

    function trail(message) {
        pushTrail('startup', message);
    }

    function begin() {
        stageIndex.clear();
        taskIndex.clear();
        extensionIndex.clear();
        state = makeInitialState();
        trail('firstLoadInit start');
        flush();
    }

    function enterStage(name) {
        const current = touch();
        const ts = now();
        current.currentStage = name;
        const entry = {
            name,
            status: 'running',
            startedAt: new Date(ts).toISOString(),
            durationMs: null,
            error: null,
            _startMs: ts,
        };
        stageIndex.set(name, entry);
        current.stages.push(entry);
        trail(`stage start: ${name}`);
        flush();
    }

    function completeStage(name) {
        const current = touch();
        const entry = stageIndex.get(name);
        if (entry) {
            entry.status = 'done';
            entry.durationMs = Math.max(0, now() - entry._startMs);
            delete entry._startMs;
        }
        trail(`stage done: ${name}${entry?.durationMs != null ? ` (${entry.durationMs}ms)` : ''}`);
        flush();
        return current;
    }

    function failStage(name, error) {
        const current = touch();
        const formatted = formatStartupError(error);
        const entry = stageIndex.get(name);
        if (entry) {
            entry.status = 'failed';
            entry.durationMs = Math.max(0, now() - entry._startMs);
            entry.error = formatted;
            delete entry._startMs;
        }
        trail(`stage failed: ${name} — ${summarizeErrorOneLine(error)}`);
        flush();
        return current;
    }

    function taskStart(stage, name) {
        const current = touch();
        const ts = now();
        const key = `${stage}:${name}`;
        const entry = {
            stage,
            name,
            status: 'running',
            startedAt: new Date(ts).toISOString(),
            durationMs: null,
            error: null,
            _startMs: ts,
        };
        taskIndex.set(key, entry);
        current.tasks.push(entry);
        flush();
    }

    function taskDone(stage, name) {
        touch();
        const entry = taskIndex.get(`${stage}:${name}`);
        if (entry) {
            entry.status = 'done';
            entry.durationMs = Math.max(0, now() - entry._startMs);
            delete entry._startMs;
        }
    }

    function taskFailed(stage, name, error) {
        touch();
        const formatted = formatStartupError(error);
        const entry = taskIndex.get(`${stage}:${name}`);
        if (entry) {
            entry.status = 'failed';
            entry.durationMs = Math.max(0, now() - entry._startMs);
            entry.error = formatted;
            delete entry._startMs;
        }
        trail(`task failed: [${stage}] ${name} — ${summarizeErrorOneLine(error)}`);
        flush();
    }

    function recordExtensionDiscovery({ discoveredCount = 0, manifestCount = 0, missingManifests = [] } = {}) {
        const current = touch();
        current.extensions.status = 'discovered';
        current.extensions.discoveredCount = discoveredCount;
        current.extensions.manifestCount = manifestCount;
        current.extensions.missingManifests = [...missingManifests];
        trail(`extensions discovered: ${discoveredCount} (manifests=${manifestCount}, missing=${missingManifests.length})`);
        flush();
    }

    function setExtensionAutoUpdateStatus(status, error = null) {
        const current = touch();
        current.extensions.autoUpdateStatus = status;
        if (error) {
            trail(`extensions auto-update ${status}: ${summarizeErrorOneLine(error)}`);
        } else {
            trail(`extensions auto-update: ${status}`);
        }
        flush();
    }

    function ensureExtensionItem(name, loadingOrder = null) {
        const current = touch();
        let item = extensionIndex.get(name);
        if (!item) {
            const ts = now();
            item = {
                name,
                loadingOrder: Number.isFinite(loadingOrder) ? loadingOrder : null,
                status: 'running',
                step: 'queued',
                startedAt: new Date(ts).toISOString(),
                durationMs: null,
                error: null,
                reason: null,
                _startMs: ts,
            };
            extensionIndex.set(name, item);
            current.extensions.items.push(item);
        }
        return item;
    }

    function extensionStart(name, loadingOrder = null) {
        const current = touch();
        current.extensions.status = 'activating';
        const ts = now();
        const item = ensureExtensionItem(name, loadingOrder);
        item.loadingOrder = Number.isFinite(loadingOrder) ? loadingOrder : null;
        item.status = 'running';
        item.step = 'locale';
        item.startedAt = new Date(ts).toISOString();
        item.durationMs = null;
        item.error = null;
        item.reason = null;
        item._startMs = ts;
        flush();
    }

    function extensionStep(name, step) {
        touch();
        const item = ensureExtensionItem(name);
        item.step = step;
        flush();
    }

    function extensionDone(name) {
        touch();
        const item = ensureExtensionItem(name);
        item.status = 'done';
        item.step = 'done';
        if (typeof item._startMs === 'number') {
            item.durationMs = Math.max(0, now() - item._startMs);
            delete item._startMs;
        }
        flush();
    }

    function extensionFailed(name, error) {
        touch();
        const item = ensureExtensionItem(name);
        item.status = 'failed';
        item.step = 'failed';
        item.error = formatStartupError(error);
        if (typeof item._startMs === 'number') {
            item.durationMs = Math.max(0, now() - item._startMs);
            delete item._startMs;
        }
        trail(`extension failed: ${name} — ${summarizeErrorOneLine(error)}`);
        flush();
    }

    function extensionSkipped(name, loadingOrder, reason) {
        touch();
        const item = ensureExtensionItem(name, loadingOrder);
        item.status = 'skipped';
        item.step = 'skipped';
        item.reason = reason;
        item.durationMs = 0;
        delete item._startMs;
    }

    function markExtensionsActivated() {
        const current = touch();
        const hasFailures = current.extensions.items.some((item) => item.status === 'failed');
        current.extensions.status = hasFailures ? 'completed_with_errors' : 'completed';
        const doneCount = current.extensions.items.filter((item) => item.status === 'done').length;
        const failedCount = current.extensions.items.filter((item) => item.status === 'failed').length;
        const skippedCount = current.extensions.items.filter((item) => item.status === 'skipped').length;
        trail(`extensions activated: done=${doneCount} failed=${failedCount} skipped=${skippedCount}`);
        flush();
    }

    function markExtensionSettingsLoaded() {
        const current = touch();
        current.extensions.settingsLoadedEmitted = true;
        trail('EXTENSION_SETTINGS_LOADED emitted');
        flush();
    }

    function markAppInitialized() {
        const current = touch();
        current.appInitialized = true;
        trail('APP_INITIALIZED emitted');
        flush();
    }

    function markAppReady() {
        const current = touch();
        current.appReady = true;
        trail('APP_READY emitted');
        flush();
    }

    function complete() {
        const current = touch();
        const hasTaskFailure = current.tasks.some((task) => task.status === 'failed');
        const hasStageFailure = current.stages.some((stage) => stage.status === 'failed');
        const hasExtensionFailure = current.extensions.items.some((item) => item.status === 'failed');
        current.currentStage = 'complete';
        current.completedAt = new Date(now()).toISOString();
        current.status = (hasTaskFailure || hasStageFailure || hasExtensionFailure)
            ? 'completed_with_errors'
            : 'completed';
        trail(`firstLoadInit ${current.status}`);
        flush();
    }

    function failFatal(error) {
        const current = touch();
        current.status = 'failed';
        current.fatalError = formatStartupError(error);
        trail(`firstLoadInit fatal: ${summarizeErrorOneLine(error)}`);
        flush();
    }

    return {
        begin,
        enterStage,
        completeStage,
        failStage,
        taskStart,
        taskDone,
        taskFailed,
        recordExtensionDiscovery,
        setExtensionAutoUpdateStatus,
        extensionStart,
        extensionStep,
        extensionDone,
        extensionFailed,
        extensionSkipped,
        markExtensionsActivated,
        markExtensionSettingsLoaded,
        markAppInitialized,
        markAppReady,
        complete,
        failFatal,
        getSnapshot,
        flush,
    };
}

export const startupDiagnostics = createStartupDiagnostics();

export function getStartupDiagnosticsSnapshot() {
    return startupDiagnostics.getSnapshot();
}

/**
 * Flushes the latest startup diagnostics snapshot to native shells before
 * exporting a diagnostics bundle. On older native shells that only expose
 * `pushDebugTrail` (without `writeStartupDiagnostics`), appends a compact
 * startup summary line to the trail so the exported zip still carries it.
 */
export function flushStartupDiagnosticsToNative() {
    const snapshot = startupDiagnostics.flush();
    for (const bridge of getNativeBridges()) {
        if (typeof bridge.writeStartupDiagnostics !== 'function' && typeof bridge.pushDebugTrail === 'function') {
            const runningTasks = snapshot.tasks.filter((task) => task.status === 'running').map((task) => `${task.stage}:${task.name}`);
            const failedTasks = snapshot.tasks.filter((task) => task.status === 'failed').map((task) => `${task.stage}:${task.name}`);
            const runningExtensions = snapshot.extensions.items.filter((item) => item.status === 'running').map((item) => `${item.name}@${item.step}`);
            const failedExtensions = snapshot.extensions.items.filter((item) => item.status === 'failed').map((item) => item.name);
            const summary = `snapshot status=${snapshot.status} stage=${snapshot.currentStage} appReady=${snapshot.appReady} runningTasks=[${runningTasks.join(',')}] failedTasks=[${failedTasks.join(',')}] runningExt=[${runningExtensions.join(',')}] failedExt=[${failedExtensions.join(',')}]`;
            try {
                bridge.pushDebugTrail('startup', summary);
            } catch (error) {
                console.error('[startup-diagnostics] native pushDebugTrail summary failed:', error);
            }
        }
    }
    return snapshot;
}
