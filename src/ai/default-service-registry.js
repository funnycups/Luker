// SPDX-License-Identifier: AGPL-3.0-or-later

/** @type {any} */
let registeredDefaultAiService = null;
/** @type {(() => Record<string, any>) | null} */
let registeredServerDiagnosticsProvider = null;

/**
 * Registers the singleton `defaultAiService` instance once `./service.js` has
 * been evaluated, so lazy callers, eviction, and shutdown hooks share it
 * without introducing a circular import edge back into `./service.js`.
 * @param {any} service
 */
export function registerDefaultAiService(service) {
    registeredDefaultAiService = service;
}

/**
 * Returns the already-instantiated `defaultAiService`, or `null` if
 * `./service.js` has not been loaded yet.
 * @returns {any}
 */
export function getRegisteredDefaultAiService() {
    return registeredDefaultAiService;
}

/**
 * Registers a read-only server diagnostics snapshot callback (e.g. active HTTP
 * in-flight requests from `createServerApp`) for admin-gated runtime views.
 * @param {(() => Record<string, any>) | null} provider
 */
export function registerServerDiagnosticsProvider(provider) {
    registeredServerDiagnosticsProvider = typeof provider === 'function' ? provider : null;
}

/**
 * Returns the latest read-only server diagnostics snapshot, or `null` when
 * no provider is registered.
 * @returns {Record<string, any> | null}
 */
export function getServerDiagnosticsSnapshot() {
    if (typeof registeredServerDiagnosticsProvider !== 'function') {
        return null;
    }
    return registeredServerDiagnosticsProvider();
}
