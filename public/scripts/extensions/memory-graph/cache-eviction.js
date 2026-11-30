// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Evicts cached per-chat memory stores and auxiliary metadata for inactive
 * chats that have no in-flight load, pending extraction timer, or running
 * single-flight extraction pass.
 *
 * @param {{
 *   activeChatKey: string,
 *   memoryStoreCache: Map<string, any>,
 *   memoryStoreTargets: Map<string, any>,
 *   rollbackHistoryCache: Map<string, any>,
 *   memoryLoadTasks: Map<string, any>,
 *   extractionTimers: Map<string, any>,
 *   scheduledExtractionSingleFlightStates: Map<string, any>,
 *   clearCachedMeta?: (chatKey: string) => void,
 * }} params
 */
export function evictInactiveMemoryCaches({
    activeChatKey,
    memoryStoreCache,
    memoryStoreTargets,
    rollbackHistoryCache,
    memoryLoadTasks,
    extractionTimers,
    scheduledExtractionSingleFlightStates,
    clearCachedMeta,
}) {
    const candidateKeys = new Set([
        ...memoryStoreCache.keys(),
        ...memoryStoreTargets.keys(),
        ...rollbackHistoryCache.keys(),
    ]);

    for (const key of candidateKeys) {
        if (!key || key === activeChatKey) {
            continue;
        }
        if (memoryLoadTasks.has(key) || extractionTimers.has(key)) {
            continue;
        }
        const singleFlight = scheduledExtractionSingleFlightStates.get(key);
        if (singleFlight?.running) {
            continue;
        }
        memoryStoreCache.delete(key);
        memoryStoreTargets.delete(key);
        rollbackHistoryCache.delete(key);
        clearCachedMeta?.(key);
    }
}
