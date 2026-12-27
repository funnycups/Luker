// SPDX-License-Identifier: AGPL-3.0-or-later

/** @type {any} */
let registeredDefaultAiService = null;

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
