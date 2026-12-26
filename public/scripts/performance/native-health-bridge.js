// SPDX-License-Identifier: AGPL-3.0-or-later

const NATIVE_BRIDGE_TABLE = Object.freeze([
    { platform: 'android', key: 'LukerAndroid' },
    { platform: 'desktop', key: 'LukerDesktop' },
    { platform: 'harmony', key: 'LukerHarmony' },
    { platform: 'ios', key: 'LukerIOS' },
]);

const NATIVE_HEALTH_EVENT = 'luker:native-health';

function formatError(error) {
    if (error instanceof Error && error.message) {
        return error.message;
    }
    return String(error);
}

function emptySnapshot(platform, error = null) {
    const snapshot = {
        platform,
        current: null,
        recentPressureEvents: [],
        pendingOrLastRendererExit: null,
        cdpMetricsSeries: [],
    };
    if (error) {
        snapshot.error = error;
    }
    return snapshot;
}

function findBridgeEntry(win) {
    if (!win || typeof win !== 'object') {
        return null;
    }
    for (const entry of NATIVE_BRIDGE_TABLE) {
        const candidate = win[entry.key];
        if (candidate && typeof candidate === 'object') {
            return { ...entry, bridge: candidate };
        }
    }
    return null;
}

async function readBridgeObject(bridge, methodLabel) {
    const raw = await bridge();
    if (raw === null || raw === undefined || raw === '') {
        return null;
    }
    if (typeof raw === 'string') {
        let parsed;
        try {
            parsed = JSON.parse(raw);
        } catch (error) {
            throw new Error(`${methodLabel} returned invalid JSON: ${formatError(error)}`);
        }
        if (parsed === null) {
            return null;
        }
        if (typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error(`${methodLabel} returned unexpected JSON payload type: ${Array.isArray(parsed) ? 'array' : typeof parsed}`);
        }
        return parsed;
    }
    if (typeof raw === 'object' && !Array.isArray(raw)) {
        return raw;
    }
    throw new Error(`${methodLabel} returned unexpected payload type: ${typeof raw}`);
}

/**
 * Unified frontend adapter for platform native-health bridges across Android,
 * Desktop, HarmonyOS, and iOS. Surfaces missing bridge methods, invalid JSON,
 * and RPC failures explicitly in `{ error }` instead of swallowing them.
 *
 * @param {{
 *   windowRef?: Window | null,
 *   onHealthEvent?: (detail: object) => void,
 * }} [options]
 */
export function createNativeHealthBridge(options = {}) {
    const windowRef = options.windowRef !== undefined
        ? options.windowRef
        : (typeof window !== 'undefined' ? window : null);
    const onHealthEvent = typeof options.onHealthEvent === 'function' ? options.onHealthEvent : null;

    let running = false;
    let desktopUnsubscribe = null;

    function detectPlatform() {
        return findBridgeEntry(windowRef)?.platform ?? 'web';
    }

    function dispatchHealthEvent(detail) {
        if (!running || !detail || typeof detail !== 'object' || Array.isArray(detail)) {
            return;
        }
        if (!onHealthEvent) {
            return;
        }
        onHealthEvent({
            ...detail,
            platform: detail.platform || detectPlatform(),
        });
    }

    function handleCustomEvent(event) {
        dispatchHealthEvent(event?.detail);
    }

    function start() {
        if (running) {
            return;
        }
        running = true;
        if (windowRef && typeof windowRef.addEventListener === 'function') {
            windowRef.addEventListener(NATIVE_HEALTH_EVENT, handleCustomEvent);
        }
        if (typeof windowRef?.LukerDesktop?.onNativeHealth === 'function') {
            const unsubscribe = windowRef.LukerDesktop.onNativeHealth((detail) => {
                dispatchHealthEvent(detail);
            });
            desktopUnsubscribe = typeof unsubscribe === 'function' ? unsubscribe : null;
        }
    }

    function stop() {
        if (!running) {
            return;
        }
        running = false;
        if (windowRef && typeof windowRef.removeEventListener === 'function') {
            windowRef.removeEventListener(NATIVE_HEALTH_EVENT, handleCustomEvent);
        }
        if (desktopUnsubscribe) {
            try {
                desktopUnsubscribe();
            } finally {
                desktopUnsubscribe = null;
            }
        }
    }

    async function getSnapshot() {
        const entry = findBridgeEntry(windowRef);
        if (!entry) {
            return emptySnapshot('web');
        }
        const methodLabel = `${entry.key}.getNativeHealthSnapshot`;
        if (typeof entry.bridge.getNativeHealthSnapshot !== 'function') {
            return emptySnapshot(entry.platform, `${methodLabel} is unavailable`);
        }
        try {
            const parsed = await readBridgeObject(() => entry.bridge.getNativeHealthSnapshot(), methodLabel);
            if (!parsed) {
                return emptySnapshot(entry.platform);
            }
            return {
                platform: parsed.platform || entry.platform,
                current: parsed.current ?? null,
                recentPressureEvents: Array.isArray(parsed.recentPressureEvents) ? [...parsed.recentPressureEvents] : [],
                pendingOrLastRendererExit: parsed.pendingOrLastRendererExit ?? null,
                cdpMetricsSeries: Array.isArray(parsed.cdpMetricsSeries) ? [...parsed.cdpMetricsSeries] : [],
                ...(Array.isArray(parsed.memorySeries) ? { memorySeries: [...parsed.memorySeries] } : {}),
                ...(Array.isArray(parsed.recentChildExits) ? { recentChildExits: [...parsed.recentChildExits] } : {}),
                ...(parsed.error ? { error: String(parsed.error) } : {}),
            };
        } catch (error) {
            return emptySnapshot(entry.platform, `${methodLabel} failed: ${formatError(error)}`);
        }
    }

    async function consumePendingRendererExit() {
        const entry = findBridgeEntry(windowRef);
        if (!entry) {
            return null;
        }
        const methodLabel = `${entry.key}.consumePendingRendererExit`;
        if (typeof entry.bridge.consumePendingRendererExit !== 'function') {
            return { platform: entry.platform, error: `${methodLabel} is unavailable` };
        }
        try {
            const parsed = await readBridgeObject(() => entry.bridge.consumePendingRendererExit(), methodLabel);
            if (!parsed) {
                return null;
            }
            return {
                ...parsed,
                platform: parsed.platform || entry.platform,
            };
        } catch (error) {
            return {
                platform: entry.platform,
                error: `${methodLabel} failed: ${formatError(error)}`,
            };
        }
    }

    return {
        start,
        stop,
        detectPlatform,
        getSnapshot,
        consumePendingRendererExit,
    };
}
