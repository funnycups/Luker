// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, test } from '@jest/globals';
import { evictInactiveMemoryCaches } from '../public/scripts/extensions/memory-graph/cache-eviction.js';

describe('evictInactiveMemoryCaches', () => {
    test('drops idle inactive chat entries and keeps active or busy chats', () => {
        const memoryStoreCache = new Map([
            ['chat_active', { nodes: { a: 1 } }],
            ['chat_idle', { nodes: { b: 2 } }],
            ['chat_loading', { nodes: { c: 3 } }],
            ['chat_extracting', { nodes: { d: 4 } }],
            ['chat_singleflight', { nodes: { e: 5 } }],
        ]);
        const memoryStoreTargets = new Map([
            ['chat_active', { id: 1 }],
            ['chat_idle', { id: 2 }],
            ['chat_loading', { id: 3 }],
            ['chat_extracting', { id: 4 }],
            ['chat_singleflight', { id: 5 }],
        ]);
        const rollbackHistoryCache = new Map([
            ['chat_active', []],
            ['chat_idle', [{ id: 'r1' }]],
        ]);
        const memoryLoadTasks = new Map([['chat_loading', Promise.resolve()]]);
        const extractionTimers = new Map([['chat_extracting', 123]]);
        const scheduledExtractionSingleFlightStates = new Map([['chat_singleflight', { running: true }]]);
        const clearedMeta = [];

        evictInactiveMemoryCaches({
            activeChatKey: 'chat_active',
            memoryStoreCache,
            memoryStoreTargets,
            rollbackHistoryCache,
            memoryLoadTasks,
            extractionTimers,
            scheduledExtractionSingleFlightStates,
            clearCachedMeta: (k) => clearedMeta.push(k),
        });

        expect([...memoryStoreCache.keys()].sort()).toEqual([
            'chat_active',
            'chat_extracting',
            'chat_loading',
            'chat_singleflight',
        ]);
        expect(memoryStoreTargets.has('chat_idle')).toBe(false);
        expect(rollbackHistoryCache.has('chat_idle')).toBe(false);
        expect(clearedMeta).toEqual(['chat_idle']);
    });
});
