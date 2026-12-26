/**
 * @jest-environment jsdom
 */
import './_mocks/luker-zh.js';
import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { withMissing, withMissingProfiles } from '../../../public/scripts/extensions/memory-graph/lens/settings/settings-model.js';
import { createSettingsView } from '../../../public/scripts/extensions/memory-graph/lens/settings/settings-view.js';
import { createMemoryAskProvider, createMemorySuggestRuleProvider } from '../../../public/scripts/extensions/memory-graph/lens/providers.js';

const clone = (v) => JSON.parse(JSON.stringify(v));

function flushMicrotasks() {
    return new Promise(resolve => setTimeout(resolve, 0));
}

function makeSettingsSnapshot(overrides = {}) {
    return {
        values: {
            enabled: true,
            autoExtractionEnabled: true,
            autoCompressionEnabled: true,
            recallEnabled: true,
            recallMethod: 'rag',
            embeddingProfileId: 'deleted-emb-id',
            rerankProfileId: 'deleted-rerank-id',
            ragUseRerank: true,
            ragUseQueryRewrite: false,
            vectorTopK: 20,
            hybridMaxResults: 15,
            ragDefaultPerTypeK: 0,
            ragRewriteApiPresetName: '',
            ragRewriteLlmPresetName: '',
            recallInjectPosition: 1,
            recallInjectDepth: 4,
            recallInjectRole: 0,
            recallApiPresetName: '',
            recallPresetName: '',
            extractApiPresetName: '',
            extractPresetName: '',
            ...(overrides.values || {}),
        },
        options: {
            connections: ['MainAPI'],
            presets: ['DefaultPreset'],
            embeddingProfiles: [{ id: 'emb-1', name: 'Embed 1' }],
            rerankProfiles: [{ id: 'rr-1', name: 'Rerank 1' }],
            positions: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
            roles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
            compressibleTypes: [{ id: 'event', label: 'Event' }],
            ...(overrides.options || {}),
        },
        advanced: {
            values: {
                updateEvery: 2,
                extractBatchTurns: 2,
                extractContextTurns: 2,
                extractExcludeRecentTurns: 0,
                extractMode: 'oneshot',
                extractCrawlMaxRounds: 3,
                extractCrawlCandidateLimit: 40,
                extractCrawlMaxReads: 12,
                persistentInjectionMaxSeqDistance: 0,
                extractIncludeWorldInfo: true,
                recallIncludeWorldInfo: false,
                recallMaxIterations: 3,
                extractMaxContinuations: 3,
                toolCallRetryMax: 2,
                rpmLimit: 0,
                recallQueryMessages: 4,
                llmVisibleRecentMessages: 5,
                extractConcurrent: false,
                extractCrawlSystemPrompt: 'crawl',
                extractTemplate: 'tmpl',
                extractEdgeRules: 'edge',
                recallRouteSystemPrompt: 'route',
                recallFinalizeSystemPrompt: 'fin',
                ragRewriteSystemPrompt: 'rw',
                configIterSystemPrompt: 'cfg',
                graphIterSystemPrompt: 'grp',
                ...(overrides.advancedValues || {}),
            },
            defaults: {
                updateEvery: 2,
                extractBatchTurns: 2,
                extractContextTurns: 2,
                extractExcludeRecentTurns: 0,
                extractMode: 'oneshot',
                llmVisibleRecentMessages: 5,
            },
            scope: 'global',
            hasAvatar: true,
            hasOverride: false,
            avatar: 'alice.png',
            characterName: 'Alice',
        },
    };
}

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

describe('settings-view UX reorganization & bug fixes', () => {
    const mountedViews = [];
    beforeEach(() => {
        for (const v of mountedViews.splice(0)) v.destroy?.();
        document.body.innerHTML = '';
        globalThis.requestAnimationFrame = (cb) => { cb(); return 1; };
    });
    afterEach(() => {
        for (const v of mountedViews.splice(0)) v.destroy?.();
    });

    function mountSettingsView(overrides = {}) {
        const snap = makeSettingsSnapshot(overrides.snap);
        const app = {
            root: document.createElement('div'),
            showToast: jest.fn(),
            notify: jest.fn(),
            refresh: jest.fn(),
            openStatus: jest.fn(),
            showInjection: jest.fn(),
        };
        const listeners = [];
        const source = {
            settings: {
                read: jest.fn(() => clone(snap)),
                set: jest.fn((k, v) => {
                    snap.values[k] = v;
                    return v;
                }),
                saveAdvanced: jest.fn(async () => {}),
                clearAdvanced: jest.fn(async () => {}),
                subscribe: jest.fn((cb) => {
                    listeners.push(cb);
                    return () => {};
                }),
            },
            ops: {
                status: () => 'Idle',
                onStatus: () => () => {},
                stats: () => ({ nodeCount: 10, edgeCount: 4, messageCount: 8, sourceMessageCount: 8, levelCount: { semantic: 10 } }),
                latestSeq: () => 3,
                rebuildRange: overrides.rebuildRange || (() => ({ latestSeq: 3, minFloor: 0, maxFloor: 4, assistantFloors: [0, 2, 4] })),
                stop: jest.fn(),
                fill: overrides.fill || jest.fn(async () => {}),
                rebuild: jest.fn(async () => {}),
                rebuildRecent: overrides.rebuildRecent || jest.fn(async () => {}),
                rebuildFromFloor: overrides.rebuildFromFloor || jest.fn(async () => {}),
                compress: jest.fn(async () => {}),
                reset: jest.fn(async () => {}),
                vectors: jest.fn(async () => {}),
                exportGraph: jest.fn(async () => {}),
                importGraph: jest.fn(async () => {}),
                recallDebug: jest.fn(async () => ({ selectedNodes: [], trace: [] })),
                rawJson: overrides.rawJson || jest.fn(async () => '{}'),
                readRawEdit: jest.fn(async () => ({ chatKey: 'c1', text: '{}' })),
                applyRawJson: jest.fn(async () => true),
                openConfigStudio: jest.fn(async () => {}),
                openGraphStudio: jest.fn(async () => {}),
            },
        };
        const onDirtyChange = overrides.onDirtyChange || jest.fn();
        const view = createSettingsView(app, source, { onDirtyChange });
        mountedViews.push(view);
        app.root.appendChild(view.el);
        document.body.appendChild(app.root);
        view.render();
        return { app, source, view, snap, listeners, onDirtyChange };
    }


    test('surfaces async run errors and rawJson rejections via toast and persistent error banner without paint() wiping them', async () => {
        const fill = jest.fn(async () => { throw new Error('fill boom'); });
        const rawJson = jest.fn(async () => { throw new Error('rawJson boom'); });
        const { app, view } = mountSettingsView({ fill, rawJson });

        const fillBtn = [...view.el.querySelectorAll('button')].find(b => b.textContent.includes('生成图') || b.textContent.includes('Fill Graph'));
        fillBtn.click();
        await flushMicrotasks();

        expect(app.showToast).toHaveBeenCalledWith(expect.stringContaining('fill boom'), expect.objectContaining({ error: true }));
        const errBanner = view.el.querySelector('.ml-settings-error');
        expect(errBanner).toBeTruthy();
        expect(errBanner.textContent).toContain('fill boom');

        const rawBtn = [...view.el.querySelectorAll('button')].find(b => b.textContent.includes('查看图谱 JSON') || b.textContent.includes('View graph JSON'));
        rawBtn.click();
        await flushMicrotasks();

        expect(app.showToast).toHaveBeenCalledWith(expect.stringContaining('rawJson boom'), expect.objectContaining({ error: true }));
        expect(view.el.querySelector('.ml-settings-error').textContent).toContain('rawJson boom');
    });

    test('Discard changes reloads fresh settings when an external update arrived while dirty', () => {
        const { view, snap, listeners } = mountSettingsView();
        view.el.querySelector('[data-cadence-preset="saver"]').click();
        expect(view.dirtyCount()).toBe(3);

        // External commit updates saved settings while the view is dirty
        snap.advanced.values.rpmLimit = 42;
        listeners.forEach(fn => fn());

        // Still preserves local draft until Discard
        expect(view.dirtyCount()).toBe(3);

        // Clicking Discard must load the fresh saved rpmLimit (42), not stale 0
        view.el.querySelector('[data-settings-action="discard"]').click();
        expect(view.dirtyCount()).toBe(0);
        expect(view.el.querySelector('[data-field-key="rpmLimit"] input').value).toBe('42');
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
