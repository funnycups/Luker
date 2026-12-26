// SPDX-License-Identifier: AGPL-3.0-or-later
import { beforeAll, describe, expect, test } from '@jest/globals';
import './_mocks/main-module-stack.js';
import { normalizeAdvancedSettings } from '../../public/scripts/extensions/memory-graph/advanced-settings.js';

describe('persistent-injection-recency-horizon', () => {
    /**
     * Tests for memory-graph persistent-injection recency horizon.
     *
     * A `persistentInjectionMaxSeqDistance` (K, default 0 = unlimited) setting
     * defines how many trailing assistant turns' worth of always-inject nodes
     * flow into the main-context lorebook projection. Nodes older than the
     * horizon (seqTo < latestSeq − K + 1) fall back to recall-only.
     *
     * All assertions invoke real exports from `advanced-settings.js` and `main.js`
     * (no duplicated reference helpers or source-regex checks).
     */


    function makeNode({ id, seqTo, type = 'event', level = 'semantic', archived = false }) {
        return {
            id,
            type,
            level,
            seqTo,
            archived,
            title: id,
            fields: {},
            parentId: '',
            childrenIds: [],
            semanticRollup: false,
            semanticDepth: 0,
        };
    }

    function buildHorizonStore(appliedSeqTo = 15, seqList = [1, 5, 13, 14]) {
        const nodes = {};
        for (const s of seqList) {
            nodes[`evt_${s}`] = makeNode({ id: `evt_${s}`, seqTo: s });
        }
        return {
            nodes,
            edges: [],
            appliedSeqTo,
            loggedSeqTo: 0,
        };
    }

    function horizonSettings(persistentInjectionMaxSeqDistance, extraSchema = []) {
        return {
            persistentInjectionMaxSeqDistance,
            nodeTypeSchema: [
                {
                    id: 'event',
                    tableName: 'event_table',
                    alwaysInject: true,
                    latestOnly: false,
                    compression: { mode: 'none' },
                },
                ...extraSchema,
            ],
        };
    }

    describe('normalizeAdvancedSettings persistentInjectionMaxSeqDistance', () => {
        test('defaults to 0, clamps negatives to 0, floors fractions, and rejects non-finite values', () => {
            expect(normalizeAdvancedSettings({}, {}).persistentInjectionMaxSeqDistance).toBe(0);
            expect(normalizeAdvancedSettings({ persistentInjectionMaxSeqDistance: -4 }, {}).persistentInjectionMaxSeqDistance).toBe(0);
            expect(normalizeAdvancedSettings({ persistentInjectionMaxSeqDistance: 'abc' }, {}).persistentInjectionMaxSeqDistance).toBe(0);
            expect(normalizeAdvancedSettings({ persistentInjectionMaxSeqDistance: null }, {}).persistentInjectionMaxSeqDistance).toBe(0);
            expect(normalizeAdvancedSettings({ persistentInjectionMaxSeqDistance: 2.9 }, {}).persistentInjectionMaxSeqDistance).toBe(2);
            expect(normalizeAdvancedSettings({ persistentInjectionMaxSeqDistance: 'xyz' }, { persistentInjectionMaxSeqDistance: 5 }).persistentInjectionMaxSeqDistance).toBe(5);
        });
    });

    describe('persistent-injection recency horizon and recall parity', () => {
        let collectAlwaysInjectNodes;
        let computePersistentInjectionSeqCutoff;
        let computeRecallAlwaysInjectOptions;
        let getLatestSeqIndex;

        beforeAll(async () => {
            const mainMod = await import('../../public/scripts/extensions/memory-graph/main.js');
            collectAlwaysInjectNodes = mainMod.collectAlwaysInjectNodes;
            computePersistentInjectionSeqCutoff = mainMod.computePersistentInjectionSeqCutoff;
            computeRecallAlwaysInjectOptions = mainMod.computeRecallAlwaysInjectOptions;
            getLatestSeqIndex = mainMod.getLatestSeqIndex;
        });

        test('K = 0 keeps all always-inject nodes and returns empty cutoff options', () => {
            const store = buildHorizonStore();
            const settings = horizonSettings(0);
            expect(computePersistentInjectionSeqCutoff(store, settings)).toBeUndefined();
            expect(computeRecallAlwaysInjectOptions(store, settings)).toEqual({});
            expect(collectAlwaysInjectNodes(store, settings, null, computeRecallAlwaysInjectOptions(store, settings)).map(n => n.id))
                .toEqual(['evt_1', 'evt_5', 'evt_13', 'evt_14']);
        });

        test('K > 0 computes cutoff = latestSeq - K + 1 and filters horizon-aged nodes consistently across types', () => {
            const store = buildHorizonStore(15, [1, 5, 13, 14]);
            store.nodes.char_old = makeNode({ id: 'char_old', type: 'character_sheet', seqTo: 4 });
            store.nodes.char_recent = makeNode({ id: 'char_recent', type: 'character_sheet', seqTo: 13 });
            const settings = horizonSettings(3, [
                {
                    id: 'character_sheet',
                    tableName: 'character_table',
                    alwaysInject: true,
                    latestOnly: true,
                    compression: { mode: 'none' },
                },
            ]);

            expect(getLatestSeqIndex(store)).toBe(15);
            expect(computePersistentInjectionSeqCutoff(store, settings)).toBe(13);
            const options = computeRecallAlwaysInjectOptions(store, settings);
            expect(options).toEqual({ seqCutoffFrom: 13 });

            const collected = collectAlwaysInjectNodes(store, settings, null, options);
            expect(collected.map(n => n.id).sort()).toEqual(['char_recent', 'evt_13', 'evt_14']);
        });

        test('always respects context character schemaOverride when passed in the 3rd parameter slot', () => {
            const store = buildHorizonStore(15, [14]);
            store.nodes.clue_1 = makeNode({ id: 'clue_1', type: 'clue', seqTo: 14 });
            const globalSettings = horizonSettings(0);
            const ctx = {
                characterId: 0,
                characters: [{
                    name: 'Detective',
                    avatar: 'det.png',
                    data: {
                        extensions: {
                            memory_graph: {
                                schemaOverride: [
                                    { id: 'clue', tableName: 'clue_table', alwaysInject: true, latestOnly: false, compression: { mode: 'none' } },
                                ],
                            },
                        },
                    },
                }],
            };

            const out = collectAlwaysInjectNodes(store, globalSettings, ctx, computeRecallAlwaysInjectOptions(store, globalSettings));
            expect(out.map(n => n.id)).toEqual(['clue_1']);
        });
    });
});

describe('injection-window', () => {
    /**
     * Behavior tests confirming `collectAlwaysInjectNodes` enforces `seqCutoffFrom`
     * (recency horizon) and `collectRootCandidates` retains freshly updated
     * latestOnly entity nodes.
     */


    function makeNode({ id, seqTo, type = 'event', level = 'semantic', archived = false }) {
        return {
            id,
            type,
            level,
            seqTo,
            archived,
            title: id,
            fields: {},
            parentId: '',
            childrenIds: [],
            semanticRollup: false,
            semanticDepth: 0,
        };
    }

    describe('collectAlwaysInjectNodes and collectRootCandidates', () => {
        let collectAlwaysInjectNodes;
        let collectRootCandidates;

        beforeAll(async () => {
            const mainMod = await import('../../public/scripts/extensions/memory-graph/main.js');
            collectAlwaysInjectNodes = mainMod.collectAlwaysInjectNodes;
            collectRootCandidates = mainMod.collectRootCandidates;
        });

        test('enforces seqCutoffFrom (persistentInjectionMaxSeqDistance horizon)', () => {
            const store = {
                nodes: {
                    evt_old: makeNode({ id: 'evt_old', seqTo: 1 }),
                    evt_recent: makeNode({ id: 'evt_recent', seqTo: 14 }),
                },
                edges: [],
                appliedSeqTo: 15,
                loggedSeqTo: 0,
            };
            const settings = {
                nodeTypeSchema: [
                    {
                        id: 'event',
                        tableName: 'event_table',
                        alwaysInject: true,
                        latestOnly: false,
                        compression: { mode: 'none' },
                    },
                ],
            };

            const out = collectAlwaysInjectNodes(store, settings, null, { seqCutoffFrom: 10 });
            expect(out.map((n) => n.id)).toEqual(['evt_recent']);
        });

        test('collectRootCandidates retains freshly updated character_sheet nodes', () => {
            const store = {
                nodes: {
                    char_alice: makeNode({ id: 'char_alice', type: 'character_sheet', seqTo: 15 }),
                    evt_old: makeNode({ id: 'evt_old', type: 'event', seqTo: 1 }),
                },
                edges: [],
                appliedSeqTo: 15,
                loggedSeqTo: 0,
            };
            const settings = {
                nodeTypeSchema: [
                    { id: 'character_sheet', tableName: 'character_table', alwaysInject: false, latestOnly: true, compression: { mode: 'none' } },
                    { id: 'event', tableName: 'event_table', alwaysInject: true, latestOnly: false, compression: { mode: 'none' } },
                ],
            };

            const out = collectRootCandidates(store, settings, { fullText: '' }, []);
            expect(out.map((n) => n.id)).toContain('char_alice');
        });
    });
});

describe('recall-drill-seeds', () => {
    /**
     * Route-stage candidate pool contract.
     *
     * Always-inject nodes are injected at rollup granularity by the persistent
     * projection. The route LLM still has to see the always-inject rollups that
     * have active children so it can drill them and pull the more specific
     * descendants into the next pass. Nodes without active children stay out of
     * the pool: they are already injected and have nothing to drill.
     */
    describe('buildRecallRouteCandidatePool', () => {
        let buildRecallRouteCandidatePool;

        beforeAll(async () => {
            const mainMod = await import('../../public/scripts/extensions/memory-graph/main.js');
            buildRecallRouteCandidatePool = mainMod.buildRecallRouteCandidatePool;
        });

        function makeStore() {
            return {
                nodes: {
                    rollup: { id: 'rollup', type: 'event', childrenIds: ['leaf_a', 'leaf_b'], archived: false },
                    leaf_a: { id: 'leaf_a', type: 'event', childrenIds: [], archived: false },
                    leaf_b: { id: 'leaf_b', type: 'event', childrenIds: [], archived: false },
                    archived_child_rollup: { id: 'archived_child_rollup', type: 'event', childrenIds: ['gone'], archived: false },
                    gone: { id: 'gone', type: 'event', childrenIds: [], archived: true },
                    injected_leaf: { id: 'injected_leaf', type: 'event', childrenIds: [], archived: false },
                    selectable: { id: 'selectable', type: 'character_sheet', childrenIds: [], archived: false },
                },
            };
        }

        const store = makeStore();

        test('keeps selectable candidates in order', () => {
            const pool = buildRecallRouteCandidatePool(
                [store.nodes.selectable],
                new Set(),
                store,
            );
            expect(pool.map(node => node.id)).toEqual(['selectable']);
        });

        test('re-admits an always-inject rollup that has active children', () => {
            const pool = buildRecallRouteCandidatePool(
                [store.nodes.rollup],
                new Set(['rollup']),
                store,
            );
            expect(pool.map(node => node.id)).toEqual(['rollup']);
        });

        test('drops an always-inject node without active children', () => {
            const pool = buildRecallRouteCandidatePool(
                [store.nodes.injected_leaf],
                new Set(['injected_leaf']),
                store,
            );
            expect(pool).toEqual([]);
        });

        test('drops an always-inject rollup whose children are all archived', () => {
            const pool = buildRecallRouteCandidatePool(
                [store.nodes.archived_child_rollup],
                new Set(['archived_child_rollup']),
                store,
            );
            expect(pool).toEqual([]);
        });

        test('deduplicates repeated node ids', () => {
            const pool = buildRecallRouteCandidatePool(
                [store.nodes.selectable, store.nodes.selectable],
                new Set(),
                store,
            );
            expect(pool.map(node => node.id)).toEqual(['selectable']);
        });
    });
});
