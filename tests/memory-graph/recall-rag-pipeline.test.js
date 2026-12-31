// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterAll, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { installBrowserModuleContext } from '../util/browser-module-context.js';

describe('recall-rag-pipeline', () => {
    /**
     * Tests for `runRagRecall` in `public/scripts/extensions/memory-graph/retriever.js`
     * composed with the real `vector-index.js` and `vector-index-core.js` modules.
     *
     * Only the external `Luker.getContext()` host boundaries (`connectionProfiles`
     * and `embeddingService`) are stubbed so no HTTP embedding/rerank requests fire.
     */

    const getEmbeddingProfileMock = jest.fn();
    const queryEmbeddingMock = jest.fn();
    const rerankEmbeddingMock = jest.fn();

    let browserEnv;
    let runRagRecall;
    let normalizeQueryText;

    const STUB_EMBED_PROFILE = { id: 'embed-id', source: 'openai', model: 'fake' };
    const DEFAULT_SETTINGS = { embeddingProfileId: 'embed-id' };

    function mockVectorHits(hits) {
        queryEmbeddingMock.mockResolvedValue({ metadata: hits });
    }

    function makeStore() {
        return {
            nodes: {
                n_a: { id: 'n_a', type: 'event', title: 'A', fields: { summary: 'alpha event' } },
                n_b: { id: 'n_b', type: 'event', title: 'B', fields: { summary: 'beta event' } },
                n_c: { id: 'n_c', type: 'event', title: 'C', fields: { summary: 'gamma event' } },
                n_d: { id: 'n_d', type: 'event', title: 'D', fields: { summary: 'delta event' } },
            },
        };
    }

    beforeAll(async () => {
        browserEnv = installBrowserModuleContext({
            connectionProfiles: {
                embedding: { getById: getEmbeddingProfileMock },
                rerank: { getById: () => null },
            },
            embeddingService: {
                query: queryEmbeddingMock,
                rerank: rerankEmbeddingMock,
            },
        });
        ({ runRagRecall, normalizeQueryText } = await import('../../public/scripts/extensions/memory-graph/retriever.js'));
    });

    afterAll(() => {
        browserEnv?.restore();
    });

    beforeEach(() => {
        getEmbeddingProfileMock.mockReset();
        queryEmbeddingMock.mockReset();
        rerankEmbeddingMock.mockReset();

        getEmbeddingProfileMock.mockImplementation((id) => (id === 'embed-id' ? STUB_EMBED_PROFILE : null));
    });

    describe('runRagRecall — vector only', () => {
        test('returns nodes in vector score order with no rerank or rewrite', async () => {
            mockVectorHits([
                { nodeId: 'n_c', score: 0.9 },
                { nodeId: 'n_a', score: 0.7 },
                { nodeId: 'n_b', score: 0.5 },
            ]);
            const { candidates, meta } = await runRagRecall(makeStore(), 'find alpha', 'chat-1', DEFAULT_SETTINGS, {
                vectorTopK: 10,
                maxResults: 10,
            });
            expect(queryEmbeddingMock).toHaveBeenCalledTimes(1);
            expect(queryEmbeddingMock.mock.calls[0][0].searchText).toBe('find alpha');
            expect(candidates.map(c => c.nodeId)).toEqual(['n_c', 'n_a', 'n_b']);
            expect(candidates.every(c => c.rerankScore === null)).toBe(true);
            expect(meta.vectorHits).toBe(3);
            expect(meta.rerankApplied).toBe(false);
            expect(meta.rewriteApplied).toBe(false);
            expect(meta.finalCount).toBe(3);
        });

        test('honours maxResults trim', async () => {
            mockVectorHits([
                { nodeId: 'n_a', score: 0.9 },
                { nodeId: 'n_b', score: 0.7 },
                { nodeId: 'n_c', score: 0.5 },
                { nodeId: 'n_d', score: 0.3 },
            ]);
            const { candidates } = await runRagRecall(makeStore(), 'q', 'chat-1', DEFAULT_SETTINGS, { maxResults: 2 });
            expect(candidates.map(c => c.nodeId)).toEqual(['n_a', 'n_b']);
        });
    });

    describe('runRagRecall — query rewrite', () => {
        test('uses rewrittenQuery for vector search, marks meta', async () => {
            mockVectorHits([{ nodeId: 'n_a', score: 0.8 }]);
            const { candidates, meta } = await runRagRecall(makeStore(), 'raw long sloppy query', 'chat-1', DEFAULT_SETTINGS, {
                rewrittenQuery: 'alpha event found',
            });
            expect(queryEmbeddingMock.mock.calls[0][0].searchText).toBe('alpha event found');
            expect(meta.rewriteApplied).toBe(true);
            expect(meta.rewrittenQuery).toBe('alpha event found');
            expect(candidates).toHaveLength(1);
        });

        test('empty rewrittenQuery falls through to raw query', async () => {
            mockVectorHits([{ nodeId: 'n_a', score: 0.8 }]);
            const { meta } = await runRagRecall(makeStore(), 'raw query', 'chat-1', DEFAULT_SETTINGS, {
                rewrittenQuery: '   ',
            });
            expect(queryEmbeddingMock.mock.calls[0][0].searchText).toBe('raw query');
            expect(meta.rewriteApplied).toBe(false);
        });
    });

    describe('runRagRecall — rerank', () => {
        test('rerank reorders by rerank score, vector score retained per row', async () => {
            mockVectorHits([
                { nodeId: 'n_a', score: 0.9 },
                { nodeId: 'n_b', score: 0.7 },
                { nodeId: 'n_c', score: 0.5 },
            ]);
            // Rerank inverts the order
            rerankEmbeddingMock.mockResolvedValue([
                { index: 2, score: 0.95 },
                { index: 1, score: 0.5 },
                { index: 0, score: 0.05 },
            ]);
            const { candidates, meta } = await runRagRecall(makeStore(), 'q', 'chat-1', DEFAULT_SETTINGS, {
                useRerank: true,
                rerankProfile: { id: 'rk' },
            });
            expect(rerankEmbeddingMock).toHaveBeenCalledTimes(1);
            expect(candidates.map(c => c.nodeId)).toEqual(['n_c', 'n_b', 'n_a']);
            expect(candidates.map(c => c.rerankScore)).toEqual([0.95, 0.5, 0.05]);
            expect(candidates.map(c => c.vectorScore)).toEqual([0.5, 0.7, 0.9]);
            expect(meta.rerankApplied).toBe(true);
        });

        test('rerank failure falls back to vector order with skipReason recorded', async () => {
            mockVectorHits([
                { nodeId: 'n_a', score: 0.9 },
                { nodeId: 'n_b', score: 0.7 },
            ]);
            rerankEmbeddingMock.mockRejectedValue(new Error('rerank backend down'));
            const { candidates, meta } = await runRagRecall(makeStore(), 'q', 'chat-1', DEFAULT_SETTINGS, {
                useRerank: true,
                rerankProfile: { id: 'rk' },
            });
            expect(candidates.map(c => c.nodeId)).toEqual(['n_a', 'n_b']);
            expect(meta.rerankApplied).toBe(false);
            expect(meta.skipReasons.some(r => r.includes('Rerank failed'))).toBe(true);
        });

        test('useRerank=true without rerankProfile is a no-op (no call, no mark)', async () => {
            mockVectorHits([{ nodeId: 'n_a', score: 0.9 }]);
            const { meta } = await runRagRecall(makeStore(), 'q', 'chat-1', DEFAULT_SETTINGS, {
                useRerank: true,
                rerankProfile: null,
            });
            expect(rerankEmbeddingMock).not.toHaveBeenCalled();
            expect(meta.rerankApplied).toBe(false);
        });
    });

    describe('runRagRecall — rewrite + rerank compose', () => {
        test('both apply in the same call', async () => {
            mockVectorHits([
                { nodeId: 'n_a', score: 0.9 },
                { nodeId: 'n_b', score: 0.7 },
            ]);
            rerankEmbeddingMock.mockResolvedValue([
                { index: 1, score: 0.8 },
                { index: 0, score: 0.2 },
            ]);
            const { candidates, meta } = await runRagRecall(makeStore(), 'raw', 'chat-1', DEFAULT_SETTINGS, {
                rewrittenQuery: 'cleaned up',
                useRerank: true,
                rerankProfile: { id: 'rk' },
            });
            expect(queryEmbeddingMock.mock.calls[0][0].searchText).toBe('cleaned up');
            expect(rerankEmbeddingMock.mock.calls[0][0].query).toBe('cleaned up');
            expect(candidates.map(c => c.nodeId)).toEqual(['n_b', 'n_a']);
            expect(meta.rewriteApplied).toBe(true);
            expect(meta.rerankApplied).toBe(true);
        });
    });

    describe('runRagRecall — early exits', () => {
        test('empty embedding profile rejects instead of returning a cacheable empty result', async () => {
            await expect(runRagRecall(makeStore(), 'q', 'chat-1', {}, {}))
                .rejects.toThrow('No embedding profile selected');
            expect(queryEmbeddingMock).not.toHaveBeenCalled();
        });

        test('vector search throws → rejects instead of returning a cacheable empty result', async () => {
            queryEmbeddingMock.mockRejectedValue(new Error('embed 500'));
            await expect(runRagRecall(makeStore(), 'q', 'chat-1', DEFAULT_SETTINGS, {}))
                .rejects.toThrow('embed 500');
        });

        test('empty query is a deterministic skip with a machine-readable code', async () => {
            const { candidates, meta } = await runRagRecall(makeStore(), '   ', 'chat-1', DEFAULT_SETTINGS, {});
            expect(queryEmbeddingMock).not.toHaveBeenCalled();
            expect(candidates).toEqual([]);
            expect(meta.skipCode).toBe('empty_query');
        });

        test('store with no nodes is a deterministic skip before embedding the query', async () => {
            const { candidates, meta } = await runRagRecall({ nodes: {} }, 'q', 'chat-1', DEFAULT_SETTINGS, {});
            expect(queryEmbeddingMock).not.toHaveBeenCalled();
            expect(candidates).toEqual([]);
            expect(meta.skipCode).toBe('no_graph_nodes');
        });

        test('store with only archived nodes is a deterministic skip before embedding the query', async () => {
            const store = makeStore();
            for (const node of Object.values(store.nodes)) {
                node.archived = true;
            }
            const { candidates, meta } = await runRagRecall(store, 'q', 'chat-1', DEFAULT_SETTINGS, {});
            expect(queryEmbeddingMock).not.toHaveBeenCalled();
            expect(candidates).toEqual([]);
            expect(meta.skipCode).toBe('no_graph_nodes');
        });

        test('zero vector hits is a successful empty selection, not a skip', async () => {
            mockVectorHits([]);
            const { candidates, meta } = await runRagRecall(makeStore(), 'q', 'chat-1', DEFAULT_SETTINGS, {});
            expect(candidates).toEqual([]);
            expect(meta.skipCode).toBeUndefined();
            expect(meta.skipReasons).toEqual([]);
        });

        test('one live node keeps the recall path running', async () => {
            mockVectorHits([{ nodeId: 'n_a', score: 0.8 }]);
            const { candidates, meta } = await runRagRecall({ nodes: { n_a: makeStore().nodes.n_a } }, 'q', 'chat-1', DEFAULT_SETTINGS, {});
            expect(queryEmbeddingMock).toHaveBeenCalledTimes(1);
            expect(candidates.map(c => c.nodeId)).toEqual(['n_a']);
            expect(meta.skipReasons).toEqual([]);
            expect(meta.skipCode).toBeUndefined();
        });

        test('abort signal mid-call propagates AbortError', async () => {
            const ctrl = new AbortController();
            ctrl.abort();
            mockVectorHits([]);
            await expect(runRagRecall(makeStore(), 'q', 'chat-1', DEFAULT_SETTINGS, { signal: ctrl.signal }))
                .rejects.toMatchObject({ name: 'AbortError' });
        });
    });

    describe('normalizeQueryText', () => {
        test('collapses whitespace and trims', () => {
            expect(normalizeQueryText('  a   b\n\nc  ')).toBe('a b c');
        });

        test('does not truncate long input', () => {
            expect(normalizeQueryText('x'.repeat(10000))).toHaveLength(10000);
        });

        test('handles null/undefined input safely', () => {
            expect(normalizeQueryText(null)).toBe('');
            expect(normalizeQueryText(undefined)).toBe('');
        });
    });

    // Per-type quota tests. The retriever must bucket vector hits by
    // store.nodes[nodeId].type, take the top K per bucket, and never let one
    // dominant type starve the others out of the final selection.
    function makeMixedStore() {
        return {
            nodes: {
                // 6 events with high vector scores
                e1: { id: 'e1', type: 'event', title: 'E1', fields: { summary: 's1' } },
                e2: { id: 'e2', type: 'event', title: 'E2', fields: { summary: 's2' } },
                e3: { id: 'e3', type: 'event', title: 'E3', fields: { summary: 's3' } },
                e4: { id: 'e4', type: 'event', title: 'E4', fields: { summary: 's4' } },
                e5: { id: 'e5', type: 'event', title: 'E5', fields: { summary: 's5' } },
                e6: { id: 'e6', type: 'event', title: 'E6', fields: { summary: 's6' } },
                // 3 character_sheet with mid scores
                c1: { id: 'c1', type: 'character_sheet', title: 'C1', fields: {} },
                c2: { id: 'c2', type: 'character_sheet', title: 'C2', fields: {} },
                c3: { id: 'c3', type: 'character_sheet', title: 'C3', fields: {} },
                // 2 location_state with low scores
                l1: { id: 'l1', type: 'location_state', title: 'L1', fields: {} },
                l2: { id: 'l2', type: 'location_state', title: 'L2', fields: {} },
            },
        };
    }

    describe('runRagRecall — per-type bucketing', () => {
        test('per-type quota takes top K within each type bucket, not from shared pool', async () => {
            mockVectorHits([
                { nodeId: 'e1', score: 0.99 },
                { nodeId: 'e2', score: 0.98 },
                { nodeId: 'e3', score: 0.97 },
                { nodeId: 'e4', score: 0.96 },
                { nodeId: 'e5', score: 0.95 },
                { nodeId: 'e6', score: 0.94 },
                { nodeId: 'c1', score: 0.70 },
                { nodeId: 'c2', score: 0.60 },
                { nodeId: 'c3', score: 0.55 },
                { nodeId: 'l1', score: 0.40 },
                { nodeId: 'l2', score: 0.30 },
            ]);
            const { candidates, meta } = await runRagRecall(makeMixedStore(), 'q', 'chat', DEFAULT_SETTINGS, {
                perTypeK: { event: 3, character_sheet: 2, location_state: 2 },
                maxResults: 20,
            });
            const byType = candidates.reduce((acc, c) => {
                const t = c.nodeType || '';
                acc[t] = (acc[t] || 0) + 1;
                return acc;
            }, {});
            expect(byType.event).toBe(3);
            expect(byType.character_sheet).toBe(2);
            expect(byType.location_state).toBe(2);
            expect(candidates).toHaveLength(7);
            expect(meta.perBucket).toBeTruthy();
            expect(meta.perBucket.event.finalCount).toBe(3);
            expect(meta.perBucket.character_sheet.finalCount).toBe(2);
            expect(meta.perBucket.location_state.finalCount).toBe(2);
        });

        test('excludeNodeIds filters before per-type quota, so lower-ranked selectable hits fill the bucket', async () => {
            mockVectorHits([
                { nodeId: 'e1', score: 0.99 },
                { nodeId: 'e2', score: 0.98 },
                { nodeId: 'e3', score: 0.97 },
                { nodeId: 'e4', score: 0.96 },
                { nodeId: 'e5', score: 0.95 },
                { nodeId: 'e6', score: 0.94 },
            ]);
            const { candidates, meta } = await runRagRecall(makeMixedStore(), 'q', 'chat', DEFAULT_SETTINGS, {
                perTypeK: { event: 3 },
                maxResults: 20,
                excludeNodeIds: new Set(['e1', 'e2', 'e3']),
            });
            expect(candidates.map(c => c.nodeId)).toEqual(['e4', 'e5', 'e6']);
            expect(meta.excludedHits).toBe(3);
        });

        test('vectorTopK auto-lifts to at least sum(perTypeK) so all buckets can fill', async () => {
            mockVectorHits([]);
            await runRagRecall(makeMixedStore(), 'q', 'chat', DEFAULT_SETTINGS, {
                perTypeK: { event: 10, character_sheet: 5, location_state: 5 },
                vectorTopK: 8, // Deliberately too small — must be auto-lifted.
                maxResults: 20,
            });
            expect(queryEmbeddingMock).toHaveBeenCalledTimes(1);
            expect(queryEmbeddingMock.mock.calls[0][0].topK).toBeGreaterThanOrEqual(20);
        });

        test('defaultPerTypeK covers types not listed in perTypeK', async () => {
            mockVectorHits([
                { nodeId: 'e1', score: 0.99 },
                { nodeId: 'e2', score: 0.98 },
                { nodeId: 'e3', score: 0.97 },
                { nodeId: 'c1', score: 0.70 },
                { nodeId: 'c2', score: 0.60 },
            ]);
            const { candidates } = await runRagRecall(makeMixedStore(), 'q', 'chat', DEFAULT_SETTINGS, {
                perTypeK: { character_sheet: 2 },
                defaultPerTypeK: 2, // event has no explicit quota → falls back to 2
                maxResults: 20,
            });
            const events = candidates.filter(c => c.nodeType === 'event');
            const chars = candidates.filter(c => c.nodeType === 'character_sheet');
            expect(events).toHaveLength(2);
            expect(chars).toHaveLength(2);
        });

        test('no per-type config → single bucket, honours maxResults (legacy-equivalent)', async () => {
            mockVectorHits([
                { nodeId: 'e1', score: 0.99 },
                { nodeId: 'e2', score: 0.98 },
                { nodeId: 'c1', score: 0.70 },
            ]);
            const { candidates } = await runRagRecall(makeMixedStore(), 'q', 'chat', DEFAULT_SETTINGS, {
                maxResults: 2,
            });
            expect(candidates.map(c => c.nodeId)).toEqual(['e1', 'e2']);
        });

        test('maxResults still caps final total across buckets', async () => {
            mockVectorHits([
                { nodeId: 'e1', score: 0.99 },
                { nodeId: 'e2', score: 0.98 },
                { nodeId: 'e3', score: 0.97 },
                { nodeId: 'c1', score: 0.70 },
                { nodeId: 'c2', score: 0.60 },
            ]);
            const { candidates } = await runRagRecall(makeMixedStore(), 'q', 'chat', DEFAULT_SETTINGS, {
                perTypeK: { event: 3, character_sheet: 2 },
                maxResults: 3,
            });
            expect(candidates).toHaveLength(3);
        });

        test('unknown node ids in vector hits are dropped', async () => {
            mockVectorHits([
                { nodeId: 'e1', score: 0.99 },
                { nodeId: 'ghost', score: 0.98 },
                { nodeId: 'c1', score: 0.70 },
            ]);
            const { candidates } = await runRagRecall(makeMixedStore(), 'q', 'chat', DEFAULT_SETTINGS, {
                perTypeK: { event: 5, character_sheet: 5 },
            });
            expect(candidates.map(c => c.nodeId).sort()).toEqual(['c1', 'e1']);
        });

        test('perTypeK map with explicit 0 for a type respects the 0 (caller must filter zeros)', async () => {
            mockVectorHits([
                { nodeId: 'e1', score: 0.99 },
                { nodeId: 'c1', score: 0.70 },
            ]);
            const { candidates } = await runRagRecall(makeMixedStore(), 'q', 'chat', DEFAULT_SETTINGS, {
                perTypeK: { event: 0, character_sheet: 5 },
            });
            expect(candidates.map(c => c.nodeId)).toEqual(['c1']);
        });
    });

    describe('runRagRecall — per-type rerank', () => {
        test('rerank is called once per non-empty bucket, results merged', async () => {
            mockVectorHits([
                { nodeId: 'e1', score: 0.99 },
                { nodeId: 'e2', score: 0.98 },
                { nodeId: 'e3', score: 0.97 },
                { nodeId: 'c1', score: 0.70 },
                { nodeId: 'c2', score: 0.60 },
            ]);
            rerankEmbeddingMock
                .mockResolvedValueOnce([
                    { index: 2, score: 0.9 },
                    { index: 1, score: 0.5 },
                    { index: 0, score: 0.1 },
                ])
                .mockResolvedValueOnce([
                    { index: 0, score: 0.8 },
                    { index: 1, score: 0.4 },
                ]);
            const { candidates, meta } = await runRagRecall(makeMixedStore(), 'q', 'chat', DEFAULT_SETTINGS, {
                perTypeK: { event: 3, character_sheet: 2 },
                useRerank: true,
                rerankProfile: { id: 'rk' },
            });
            expect(rerankEmbeddingMock).toHaveBeenCalledTimes(2);
            const events = candidates.filter(c => c.nodeType === 'event');
            const chars = candidates.filter(c => c.nodeType === 'character_sheet');
            expect(events.map(c => c.nodeId)).toEqual(['e3', 'e2', 'e1']);
            expect(chars.map(c => c.nodeId)).toEqual(['c1', 'c2']);
            expect(meta.perBucket.event.rerankApplied).toBe(true);
            expect(meta.perBucket.character_sheet.rerankApplied).toBe(true);
        });

        test('one bucket rerank failure does not affect other buckets', async () => {
            mockVectorHits([
                { nodeId: 'e1', score: 0.99 },
                { nodeId: 'e2', score: 0.98 },
                { nodeId: 'c1', score: 0.70 },
                { nodeId: 'c2', score: 0.60 },
            ]);
            rerankEmbeddingMock
                .mockRejectedValueOnce(new Error('rerank event boom'))
                .mockResolvedValueOnce([
                    { index: 1, score: 0.9 }, // c2 wins
                    { index: 0, score: 0.3 },
                ]);
            const { candidates, meta } = await runRagRecall(makeMixedStore(), 'q', 'chat', DEFAULT_SETTINGS, {
                perTypeK: { event: 2, character_sheet: 2 },
                useRerank: true,
                rerankProfile: { id: 'rk' },
            });
            const events = candidates.filter(c => c.nodeType === 'event');
            const chars = candidates.filter(c => c.nodeType === 'character_sheet');
            expect(events.map(c => c.nodeId)).toEqual(['e1', 'e2']);
            expect(chars.map(c => c.nodeId)).toEqual(['c2', 'c1']);
            expect(meta.perBucket.event.rerankApplied).toBe(false);
            expect(meta.perBucket.event.skipReasons.some(r => /Rerank failed/.test(r))).toBe(true);
            expect(meta.perBucket.character_sheet.rerankApplied).toBe(true);
        });

        test('useRerank=true without rerankProfile → no bucket rerank calls', async () => {
            mockVectorHits([
                { nodeId: 'e1', score: 0.99 },
                { nodeId: 'c1', score: 0.70 },
            ]);
            await runRagRecall(makeMixedStore(), 'q', 'chat', DEFAULT_SETTINGS, {
                perTypeK: { event: 5, character_sheet: 5 },
                useRerank: true,
                rerankProfile: null,
            });
            expect(rerankEmbeddingMock).not.toHaveBeenCalled();
        });

        test('reranks full bucket BEFORE applying per-type quota so lower-ranked vector hits can win slots', async () => {
            mockVectorHits([
                { nodeId: 'e1', score: 0.99 },
                { nodeId: 'e2', score: 0.98 },
                { nodeId: 'e3', score: 0.97 },
                { nodeId: 'e4', score: 0.96 },
                { nodeId: 'e5', score: 0.95 },
                { nodeId: 'e6', score: 0.94 },
            ]);
            rerankEmbeddingMock.mockResolvedValueOnce([
                { index: 5, score: 0.95 }, // e6
                { index: 4, score: 0.85 }, // e5
                { index: 1, score: 0.75 }, // e2
                { index: 0, score: 0.20 }, // e1
                { index: 2, score: 0.15 }, // e3
                { index: 3, score: 0.10 }, // e4
            ]);
            const { candidates, meta } = await runRagRecall(makeMixedStore(), 'q', 'chat', DEFAULT_SETTINGS, {
                perTypeK: { event: 3 },
                useRerank: true,
                rerankProfile: { id: 'rk' },
                maxResults: 15,
            });
            expect(rerankEmbeddingMock).toHaveBeenCalledTimes(1);
            expect(rerankEmbeddingMock.mock.calls[0][0].documents).toHaveLength(6);
            expect(candidates.map(c => c.nodeId)).toEqual(['e6', 'e5', 'e2']);
            expect(meta.perBucket.event.vectorHits).toBe(6);
            expect(meta.perBucket.event.finalCount).toBe(3);
            expect(meta.perBucket.event.rerankApplied).toBe(true);
        });

        test('bucket with explicit quota=0 skips rerank API call', async () => {
            mockVectorHits([
                { nodeId: 'e1', score: 0.99 },
                { nodeId: 'e2', score: 0.98 },
                { nodeId: 'c1', score: 0.70 },
                { nodeId: 'c2', score: 0.60 },
            ]);
            rerankEmbeddingMock.mockResolvedValueOnce([
                { index: 1, score: 0.9 },
                { index: 0, score: 0.2 },
            ]);
            const { candidates, meta } = await runRagRecall(makeMixedStore(), 'q', 'chat', DEFAULT_SETTINGS, {
                perTypeK: { event: 0, character_sheet: 1 },
                useRerank: true,
                rerankProfile: { id: 'rk' },
            });
            expect(rerankEmbeddingMock).toHaveBeenCalledTimes(1);
            expect(rerankEmbeddingMock.mock.calls[0][0].documents.map(d => d.text)).toEqual(['C1', 'C2']);
            expect(candidates.map(c => c.nodeId)).toEqual(['c2']);
            expect(meta.perBucket.event.finalCount).toBe(0);
            expect(meta.perBucket.event.rerankApplied).toBe(false);
        });

        test('partial rerank response ranks reranked hits ahead of unscored vector hits regardless of score scale', async () => {
            mockVectorHits([
                { nodeId: 'e1', score: 0.99 },
                { nodeId: 'e2', score: 0.95 },
                { nodeId: 'e3', score: 0.90 },
                { nodeId: 'e4', score: 0.85 },
            ]);
            rerankEmbeddingMock.mockResolvedValueOnce([
                { index: 3, score: 0.30 }, // e4
                { index: 2, score: 0.12 }, // e3
            ]);
            const { candidates } = await runRagRecall(makeMixedStore(), 'q', 'chat', DEFAULT_SETTINGS, {
                perTypeK: { event: 2 },
                useRerank: true,
                rerankProfile: { id: 'rk' },
            });
            expect(candidates.map(c => c.nodeId)).toEqual(['e4', 'e3']);
        });
    });

    describe('runRagRecall — scoreThreshold', () => {
        test('passes normalized scoreThreshold to embeddingService.query (defaults to 0, clamps to [0, 1])', async () => {
            mockVectorHits([]);

            await runRagRecall(makeStore(), 'q', 'chat-1', DEFAULT_SETTINGS);
            expect(queryEmbeddingMock.mock.calls[0][0].threshold).toBe(0);

            await runRagRecall(makeStore(), 'q', 'chat-1', DEFAULT_SETTINGS, { scoreThreshold: 0.35 });
            expect(queryEmbeddingMock.mock.calls[1][0].threshold).toBe(0.35);

            await runRagRecall(makeStore(), 'q', 'chat-1', DEFAULT_SETTINGS, { scoreThreshold: -0.5 });
            expect(queryEmbeddingMock.mock.calls[2][0].threshold).toBe(0);

            await runRagRecall(makeStore(), 'q', 'chat-1', DEFAULT_SETTINGS, { scoreThreshold: 1.8 });
            expect(queryEmbeddingMock.mock.calls[3][0].threshold).toBe(1);
        });
    });

    describe('runRagRecall abort handling', () => {
        test('an aborted signal rejects with a DOMException AbortError', async () => {
            const ctrl = new AbortController();
            ctrl.abort();
            mockVectorHits([]);
            const error = await runRagRecall(makeStore(), 'reef', 'chat-1', DEFAULT_SETTINGS, { signal: ctrl.signal }).catch((e) => e);
            expect(error).toBeInstanceOf(DOMException);
            expect(error.name).toBe('AbortError');
            expect(error.message).toBe('RAG recall aborted');
        });

        test('a vector-search error that only mentions abort is propagated as a failure', async () => {
            queryEmbeddingMock.mockRejectedValue(new Error('upstream aborted the connection'));
            await expect(runRagRecall(makeStore(), 'reef', 'chat-1', DEFAULT_SETTINGS, {})).rejects.toThrow('upstream aborted the connection');
        });
    });
});
