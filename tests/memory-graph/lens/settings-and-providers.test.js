import './_mocks/luker-zh.js';
import { describe, test, expect, jest } from '@jest/globals';
import { withMissing, withMissingProfiles } from '../../../public/scripts/extensions/memory-graph/lens/settings/settings-model.js';
import { createMemoryAskProvider, createMemorySuggestRuleProvider } from '../../../public/scripts/extensions/memory-graph/lens/providers.js';

describe('settings-model helpers', () => {
    test('withMissingProfiles preserves deleted profile IDs with (missing) suffix', () => {
        const opts = withMissingProfiles(
            [{ id: 'emb-1', name: 'Embed 1' }],
            'deleted-id',
            '(unset)',
            '(missing)',
        );
        expect(opts).toEqual([
            { value: '', label: '(unset)' },
            { value: 'emb-1', label: 'Embed 1' },
            { value: 'deleted-id', label: 'deleted-id (missing)' },
        ]);
    });

    test('withMissing keeps string options and marks missing value', () => {
        expect(withMissing(['A'], 'B', '(none)', '(missing)')).toEqual([
            { value: '', label: '(none)' },
            { value: 'A', label: 'A' },
            { value: 'B', label: 'B (missing)' },
        ]);
    });
});

describe('Workbench providers for memory-graph', () => {
    test('AskProvider and SuggestRuleProvider produce expected snapshots, tools, and rules', async () => {
        const fakeCtx = {
            chat: [{ is_user: true }, ...Array.from({ length: 205 }, () => ({ is_user: false, mes: 'hi' }))],
            getCurrentChatId: () => 'chat_1',
            getTokenCountAsync: async (t) => String(t || '').length,
            chatMetadata: { memory_lens_tokens: { entries: [{ core: 200 }, { core: 200 }, { core: 200 }, { core: 200 }, { core: 200 }] } },
            getExtensionApi: (name) => name === 'memory-graph' ? {
                getSchemaScopeInfo: () => ({ schema: [{ id: 'event', compression: { mode: 'hierarchical', threshold: 6 } }], scope: 'global' }),
                getAdvancedScopeInfo: () => ({ settings: { persistentInjectionMaxSeqDistance: 0 }, scope: 'global' }),
                getLastRecallProjection: async () => ({ at: 1234, blocks: { corePacket: 'x'.repeat(1000), focusPacket: 'y'.repeat(50) } }),
            } : null,
        };
        const askProvider = createMemoryAskProvider(() => fakeCtx, {
            getSettings: () => ({ enabled: true }),
            ensureMemoryStoreLoaded: async () => ({ nodes: {} }),
            getMemoryGraphReadApi: () => ({
                listNodes: () => [
                    ...Array.from({ length: 55 }, (_, i) => ({ id: `e${i}`, type: 'event', archived: false, semantic_depth: 0, parent_id: '' })),
                    { id: 'e_merged', type: 'event', archived: false, semantic_depth: 0, parent_id: 'r_1' },
                    { id: 'r_1', type: 'event', archived: false, semantic_depth: 1, parent_id: '' },
                ],
            }),
        });

        const pSnap = await askProvider.getSnapshot(fakeCtx);
        expect(pSnap.installed).toBe(true);
        expect(pSnap.unmerged).toBe(55);
        expect(pSnap.core).toBe(1000);
        expect(askProvider.overviewKey).toBe('记忆图');
        expect(await askProvider.getOverview(fakeCtx)).toEqual({
            节点: 57,
            常驻: 1000,
            本次召回: 50,
        });

        const suggestProvider = createMemorySuggestRuleProvider();
        expect(suggestProvider.rules.map(r => r.id)).toEqual(['memory.coreHigh', 'memory.unmerged', 'memory.horizon']);
        const snap = { memory: pSnap, budget: { max: 4000 } };
        for (const rule of suggestProvider.rules) {
            expect(rule.check(snap)).toBeTruthy();
        }
    });

    test('AskProvider skips ensureMemoryStoreLoaded when memory graph is disabled', async () => {
        const fakeCtx = {
            chat: [{ is_user: true }, { is_user: false, mes: 'hi' }],
            getCurrentChatId: () => 'chat_disabled',
            getExtensionApi: (name) => name === 'memory-graph' ? {
                getSchemaScopeInfo: () => ({ schema: [], scope: 'global' }),
                getAdvancedScopeInfo: () => ({ settings: {}, scope: 'global' }),
                getLastRecallProjection: jest.fn(async () => null),
            } : null,
        };
        const ensureMemoryStoreLoaded = jest.fn(async () => ({ nodes: {} }));
        const askProvider = createMemoryAskProvider(() => fakeCtx, {
            getSettings: () => ({ enabled: false }),
            ensureMemoryStoreLoaded,
            getMemoryGraphReadApi: () => ({ listNodes: () => [] }),
        });

        const snap = await askProvider.getSnapshot(fakeCtx);
        expect(snap.enabled).toBe(false);
        expect(snap.nodes).toBe(0);
        expect(ensureMemoryStoreLoaded).not.toHaveBeenCalled();
    });
});
