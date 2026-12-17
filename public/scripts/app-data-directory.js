export const DATA_DIRECTORY_RESULT_EVENT = 'luker:data-directory-result';

const DATA_DIRECTORY_BRIDGES = [
    { name: 'LukerAndroid', kind: 'android' },
    { name: 'LukerIOS', kind: 'ios' },
    { name: 'LukerDesktop', kind: 'desktop' },
];

/**
 * Finds the native bridge that exposes `getDataDirectory()`.
 * @param {Window|object} win Window-like object to inspect.
 * @returns {{ kind: 'android'|'ios'|'desktop', bridge: object } | null} Detected bridge, or null in plain browsers.
 */
export function getNativeDataDirectoryBridge(win = window) {
    for (const { name, kind } of DATA_DIRECTORY_BRIDGES) {
        const bridge = win?.[name];
        if (bridge && typeof bridge === 'object' && typeof bridge.getDataDirectory === 'function') {
            return { kind, bridge };
        }
    }
    return null;
}

/**
 * Parses a JSON string or returns an object payload as-is.
 * @param {unknown} raw Raw payload from a native bridge.
 * @returns {object|null} Parsed object, or null when empty or non-object.
 */
function parseBridgePayload(raw) {
    let parsed = raw;
    if (typeof parsed === 'string') {
        const trimmed = parsed.trim();
        if (!trimmed) {
            return null;
        }
        parsed = JSON.parse(trimmed);
    }
    if (!parsed || typeof parsed !== 'object') {
        return null;
    }
    return parsed;
}

/**
 * Normalizes a raw `getDataDirectory()` payload across Desktop, Android, and iOS shells.
 * @param {unknown} raw Raw payload (object or JSON string) from the native bridge.
 * @param {'android'|'ios'|'desktop'} kind Bridge platform kind.
 * @param {object} bridge Native bridge object.
 * @returns {{ path: string, displayPath: string, usesLocalRuntime: boolean, locked: boolean, canChoose: boolean, canOpen: boolean, error?: string|boolean } | null}
 */
export function normalizeDataDirectoryInfo(raw, kind, bridge) {
    const parsed = parseBridgePayload(raw);
    if (!parsed) {
        return null;
    }

    const path = typeof parsed.path === 'string' ? parsed.path : '';
    const displayPath = typeof parsed.displayPath === 'string' && parsed.displayPath ? parsed.displayPath : path;
    const usesLocalRuntime = parsed.usesLocalRuntime === undefined ? true : Boolean(parsed.usesLocalRuntime);
    const locked = Boolean(parsed.locked);
    const hasChoose = typeof bridge?.chooseDataDirectory === 'function';
    const hasOpen = typeof bridge?.openDataDirectory === 'function';

    const canChoose = usesLocalRuntime && hasChoose && (parsed.canChoose === undefined ? kind !== 'ios' : Boolean(parsed.canChoose));
    const canOpen = usesLocalRuntime && hasOpen && (parsed.canOpen === undefined ? true : Boolean(parsed.canOpen));

    const info = {
        path,
        displayPath,
        usesLocalRuntime,
        locked,
        canChoose,
        canOpen,
    };
    if (typeof parsed.error === 'string' && parsed.error) {
        info.error = parsed.error;
    } else if (parsed.error) {
        info.error = true;
    }

    return info;
}

/**
 * Normalizes a selection result from `chooseDataDirectory()` or `luker:data-directory-result`.
 * @param {unknown} raw Raw result object or JSON string.
 * @returns {{ canceled?: boolean, restarting?: boolean, error?: string } | null}
 */
function normalizeChooseResult(raw) {
    const parsed = parseBridgePayload(raw);
    if (!parsed) {
        return null;
    }
    const result = {};
    if ('canceled' in parsed) {
        result.canceled = Boolean(parsed.canceled);
    }
    if ('restarting' in parsed) {
        result.restarting = Boolean(parsed.restarting);
    }
    if (typeof parsed.error === 'string' && parsed.error) {
        result.error = parsed.error;
    }
    return result;
}

/**
 * Reads and normalizes the current data directory metadata from the native shell.
 * @param {Window|object} win Window-like object to inspect.
 * @returns {Promise<{ path: string, displayPath: string, usesLocalRuntime: boolean, locked: boolean, canChoose: boolean, canOpen: boolean, error?: string|boolean } | null>}
 */
export async function readNativeDataDirectory(win = window) {
    const detected = getNativeDataDirectoryBridge(win);
    if (!detected) {
        return null;
    }
    const { kind, bridge } = detected;
    const raw = await bridge.getDataDirectory();
    return normalizeDataDirectoryInfo(raw, kind, bridge);
}

/**
 * Launches the native directory picker and resolves with its outcome.
 * Awaits thenables directly (Desktop) or a one-shot CustomEvent (Android).
 * @param {Window|object} win Window-like object to inspect.
 * @returns {Promise<{ canceled?: boolean, restarting?: boolean, error?: string } | null>}
 */
export async function chooseNativeDataDirectory(win = window) {
    const detected = getNativeDataDirectoryBridge(win);
    if (!detected || typeof detected.bridge.chooseDataDirectory !== 'function') {
        return null;
    }
    const { bridge } = detected;
    const canListen = typeof win?.addEventListener === 'function' && typeof win?.removeEventListener === 'function';

    let resolveEvent;
    let rejectEvent;
    const eventPromise = new Promise((resolve, reject) => {
        resolveEvent = resolve;
        rejectEvent = reject;
    });
    const onResult = (event) => {
        try {
            resolveEvent(normalizeChooseResult(event?.detail));
        } catch (error) {
            rejectEvent(error);
        }
    };

    if (canListen) {
        win.addEventListener(DATA_DIRECTORY_RESULT_EVENT, onResult, { once: true });
    }

    let raw;
    try {
        raw = bridge.chooseDataDirectory();
    } catch (error) {
        if (canListen) {
            win.removeEventListener(DATA_DIRECTORY_RESULT_EVENT, onResult);
        }
        throw error;
    }

    if (raw && typeof raw.then === 'function') {
        if (canListen) {
            win.removeEventListener(DATA_DIRECTORY_RESULT_EVENT, onResult);
        }
        return await raw;
    }

    if (raw && typeof raw === 'object') {
        if (canListen) {
            win.removeEventListener(DATA_DIRECTORY_RESULT_EVENT, onResult);
        }
        return normalizeChooseResult(raw);
    }

    if (!canListen) {
        throw new Error('Cannot await native data directory result without addEventListener/removeEventListener.');
    }

    return await eventPromise;
}

/**
 * Opens the local data directory in the native file manager when supported (iOS).
 * @param {Window|object} win Window-like object to inspect.
 * @returns {Promise<{ ok: boolean, error?: string } | null>}
 */
export async function openNativeDataDirectory(win = window) {
    const detected = getNativeDataDirectoryBridge(win);
    if (!detected || typeof detected.bridge.openDataDirectory !== 'function') {
        return null;
    }
    const raw = await detected.bridge.openDataDirectory();
    const res = typeof raw === 'string' ? parseBridgePayload(raw) : raw;
    const error = res?.error;
    const ok = error ? false : Boolean(res?.ok ?? true);
    return error !== undefined ? { ok, error } : { ok };
}
