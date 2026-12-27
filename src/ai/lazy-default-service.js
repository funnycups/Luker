// SPDX-License-Identifier: AGPL-3.0-or-later

import { InvalidArgumentError } from '../storage/errors.js';
import { defaultAiPageBridgeHub } from './page-bridge.js';

/** @type {ReturnType<import('./service.js').createAiService> | null} */
let loadedDefaultAiService = null;
/** @type {Promise<ReturnType<import('./service.js').createAiService>> | null} */
let defaultAiServicePromise = null;

function assertOwner(owner) {
    if (!owner || typeof owner.handle !== 'string' || !owner.handle.trim()) {
        throw new InvalidArgumentError('ai-service: owner.handle must be a non-empty string');
    }
    return owner;
}

/**
 * Registers the singleton `defaultAiService` instance once `./service.js` has
 * been evaluated, so eviction and shutdown hooks observe direct imports too.
 * @param {ReturnType<import('./service.js').createAiService>} service
 */
export function registerDefaultAiService(service) {
    loadedDefaultAiService = service;
}

/**
 * Lazily imports and returns the singleton `defaultAiService` without pulling
 * its sandbox shell dependencies into server startup.
 * @returns {Promise<ReturnType<import('./service.js').createAiService>>}
 */
export async function getDefaultAiService() {
    if (loadedDefaultAiService) {
        return loadedDefaultAiService;
    }
    if (!defaultAiServicePromise) {
        defaultAiServicePromise = import('./service.js').then((mod) => {
            loadedDefaultAiService = mod.defaultAiService;
            return loadedDefaultAiService;
        }).catch((error) => {
            defaultAiServicePromise = null;
            throw error;
        });
    }
    return defaultAiServicePromise;
}

/**
 * Evicts any AI session state for `handle`. If `./service.js` has not been
 * loaded yet, no sessions or turns exist and only page-bridge sockets need
 * disconnecting.
 * @param {string} handle
 * @returns {{ evictedScratches: number, evictedTurns: number, disconnectedSockets: number }}
 */
export function evictDefaultAiUser(handle) {
    if (loadedDefaultAiService) {
        return loadedDefaultAiService.evictUser(handle);
    }
    if (typeof handle !== 'string' || !handle) {
        return { evictedScratches: 0, evictedTurns: 0, disconnectedSockets: 0 };
    }
    const disconnectedSockets = typeof defaultAiPageBridgeHub?.disconnectUser === 'function'
        ? defaultAiPageBridgeHub.disconnectUser(handle)
        : 0;
    return { evictedScratches: 0, evictedTurns: 0, disconnectedSockets };
}

/**
 * Disposes the singleton AI service during shutdown if it was loaded.
 */
export function disposeDefaultAiService() {
    loadedDefaultAiService?.dispose?.();
}

/**
 * Returns the active page-bridge context for `owner` without loading `./service.js`.
 * @param {{ handle?: string }} owner
 * @param {{ tabId?: string | null }} [params]
 */
export function getDefaultAiActivePageContext(owner, { tabId = null } = {}) {
    assertOwner(owner);
    return defaultAiPageBridgeHub.getTabContext(owner.handle, tabId);
}

/**
 * Deletes an AI session synchronously. When `./service.js` has not been loaded
 * yet, validates arguments identically and reports no session deleted.
 * @param {{ handle?: string }} owner
 * @param {{ sessionId?: string }} [params]
 * @returns {{ ok: true, deleted: boolean }}
 */
export function deleteDefaultAiSession(owner, params = {}) {
    if (loadedDefaultAiService) {
        return loadedDefaultAiService.deleteSession(owner, params);
    }
    assertOwner(owner);
    const sid = typeof params?.sessionId === 'string' ? params.sessionId.trim() : '';
    if (!sid) {
        throw new InvalidArgumentError('ai-service: sessionId must be a non-empty string');
    }
    return { ok: true, deleted: false };
}
