// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from '@jest/globals';
import { runMigrationPipeline } from '../../../public/scripts/extensions/memory-graph/migrations/index.js';
import { v2FloorState } from '../../../public/scripts/extensions/memory-graph/migrations/shapes/v2-floor-state.js';
import { v5Raw } from '../../../public/scripts/extensions/memory-graph/migrations/shapes/v5-raw.js';
import { v8Oplog } from '../../../public/scripts/extensions/memory-graph/migrations/shapes/v8-oplog.js';
import { applyMemoryLogEntryToStore, buildMemoryLogOpsFromStore, getFloorFromAssistantSeq, getStoreCoveredSeqTo } from '../../../public/scripts/extensions/memory-graph/persistence.js';
import { compare } from '../../../public/scripts/util/fast-json-patch.js';

describe('migrations/pipeline', () => {
    describe('runMigrationPipeline driver basics', () => {
        test('returns input unchanged when registry has no matching detect', async () => {
            const input = { data: null, meta: null, log: null };
            const ctx = makeMinimalCtx();
            const result = await runMigrationPipeline(input, ctx);
            expect(result.changed).toBe(false);
            expect(result.migrations).toEqual([]);
            expect(result.data).toBeNull();
            expect(result.meta).toBeNull();
            expect(result.log).toBeNull();
        });
    });

    function makeMinimalCtx() {
        return {
            chat: [],
            isExtractableAssistantMessage: () => false,
            applyMemoryLogEntryToStore: () => {},
            buildObjectPatchOperationsAsync: async () => [],
            FLOOR_STATE_LOG_VERSION: 1,
            SCHEMA_VERSION: 2,
        };
    }

    describe('runMigrationPipeline with v2-floor-state', () => {
        test('returns terminal v2 input as changed=false, migrations=[]', async () => {
            const input = {
                data: { nodes: {}, edges: [] },
                meta: { schemaVersion: 2 },
                log: { version: 1, commits: [] },
            };
            const result = await runMigrationPipeline(input, makeMinimalCtx());
            expect(result.changed).toBe(false);
            expect(result.migrations).toEqual([]);
            expect(result.data).toEqual(input.data);
        });
    });

    describe('runMigrationPipeline v8 → v2 chain', () => {
        test('v8 input goes through v8-oplog then terminates at v2-floor-state', async () => {
            const chat = [{ swipe_id: 0, mes: 'a', is_user: false, is_system: false }];
            const input = {
                data: {
                    version: 8,
                    opLog: [
                        { seq: 1, ops: [{ type: 'upsert_node', node: { id: 'n_1', type: 'event', level: 'semantic', seqTo: 1, fields: {} } }] },
                    ],
                    sourceMessageCount: 1,
                    lastRecallTrace: [],
                    lastRecallProjection: null,
                },
                meta: null,
                log: null,
            };
            const ctx = await makeRichCtx(chat);
            const result = await runMigrationPipeline(input, ctx);
            expect(result.migrations).toEqual(['v8-oplog']);
            expect(result.changed).toBe(true);
            expect(result.meta.schemaVersion).toBe(2);
            expect(result.log.commits).toHaveLength(1);
            expect(Object.keys(result.data.nodes)).toEqual(['n_1']);
        });
    });

    async function makeRichCtx(chat) {
        const { compare } = await import('../../../public/scripts/util/fast-json-patch.js');
        const { applyMemoryLogEntryToStore, getFloorFromAssistantSeq, buildMemoryLogOpsFromStore, getStoreCoveredSeqTo } = await import('../../../public/scripts/extensions/memory-graph/persistence.js');
        return {
            chat,
            isExtractableAssistantMessage: (m) => Boolean(m && !m.is_user && !m.is_system && m.mes),
            applyMemoryLogEntryToStore,
            getFloorFromAssistantSeq,
            buildMemoryLogOpsFromStore,
            getStoreCoveredSeqTo,
            buildObjectPatchOperationsAsync: async (prev, next) => compare(prev ?? {}, next ?? {}),
            FLOOR_STATE_LOG_VERSION: 1,
            SCHEMA_VERSION: 2,
        };
    }

    describe('runMigrationPipeline v5 → v8 → v2 chain', () => {
        test('v5 raw input goes through both translators to v2', async () => {
            const chat = [{ swipe_id: 0, mes: 'a', is_user: false, is_system: false }];
            const input = {
                data: {
                    version: 5,
                    nodes: {
                        n_1: { id: 'n_1', type: 'event', level: 'semantic', seqTo: 1, fields: {}, parentId: '', childrenIds: [], semanticDepth: 0, semanticRollup: false, archived: false, title: 'a' },
                    },
                    edges: [],
                    nodeSeq: 1,
                    seqCounter: 1,
                    appliedSeqTo: 1,
                    loggedSeqTo: 1,
                    sourceMessageCount: 1,
                    lastRecallTrace: [{ step: 'pre-v8' }],
                    lastRecallProjection: null,
                },
                meta: null,
                log: null,
            };
            const ctx = await makeRichCtx(chat);
            const result = await runMigrationPipeline(input, ctx);
            expect(result.migrations).toEqual(['v5-raw', 'v8-oplog']);
            expect(result.changed).toBe(true);
            expect(result.meta.schemaVersion).toBe(2);
            expect(result.meta.sourceMessageCount).toBe(1);
            expect(result.meta.lastRecallTrace).toEqual([{ step: 'pre-v8' }]);
            expect(Object.keys(result.data.nodes)).toEqual(['n_1']);
            expect(result.log.commits).toHaveLength(1);
        });
    });

    describe('runMigrationPipeline robustness', () => {
        test('throws when shape registry has a self-cycle exceeding MAX_HOPS', async () => {
            const cycleShapes = [{
                id: 'cycle',
                detect: () => true,
                migrate: async (input) => input,
                nextId: 'cycle',
            }];
            const ctx = await makeRichCtx([]);
            await expect(
                runMigrationPipeline({ data: { foo: 1 }, meta: null, log: null }, ctx, cycleShapes),
            ).rejects.toThrow(/MAX_HOPS/);
        });

        test('migrate throw is caught: returns input unchanged with <id>:error in migrations', async () => {
            const brokenShapes = [{
                id: 'broken',
                detect: () => true,
                migrate: async () => { throw new Error('synthetic test failure'); },
                nextId: 'next',
            }];
            const ctx = await makeRichCtx([]);
            const input = { data: { foo: 1 }, meta: null, log: null };
            const result = await runMigrationPipeline(input, ctx, brokenShapes);
            expect(result.changed).toBe(false);
            expect(result.migrations).toEqual(['broken:error']);
            expect(result.data).toEqual({ foo: 1 });
        });
    });
});

describe('migrations/shapes/v2-floor-state', () => {
    describe('v2-floor-state shape', () => {
        test('id is v2-floor-state and migrate is null (terminal)', () => {
            expect(v2FloorState.id).toBe('v2-floor-state');
            expect(v2FloorState.migrate).toBeNull();
            expect(v2FloorState.nextId).toBeNull();
        });

        test('detect returns true when meta.schemaVersion >= 2 and data has no opLog', () => {
            const input = {
                data: { nodes: { n_1: {} }, edges: [] },
                meta: { schemaVersion: 2 },
                log: { version: 1, commits: [] },
            };
            expect(v2FloorState.detect(input)).toBe(true);
        });

        test('detect returns true when log has commits and data has no opLog', () => {
            const input = {
                data: { nodes: {} },
                meta: null,
                log: { version: 1, commits: [{ floor: 0, swipeId: 0, patches: [] }] },
            };
            expect(v2FloorState.detect(input)).toBe(true);
        });

        test('detect returns false when data still has opLog (interrupted migration)', () => {
            const input = {
                data: { opLog: [], nodes: {} },
                meta: { schemaVersion: 2 },
                log: null,
            };
            expect(v2FloorState.detect(input)).toBe(false);
        });

        test('detect returns false on empty/null inputs', () => {
            expect(v2FloorState.detect({ data: null, meta: null, log: null })).toBe(false);
            expect(v2FloorState.detect({ data: {}, meta: null, log: null })).toBe(false);
        });
    });
});

describe('migrations/shapes/v5-raw', () => {
    const ctx = { buildMemoryLogOpsFromStore, getStoreCoveredSeqTo };

    describe('v5-raw shape', () => {
        test('detect: matches when data has nodes but no opLog and meta not stamped', () => {
            expect(v5Raw.detect({
                data: { version: 5, nodes: { n_1: { id: 'n_1', type: 'event', level: 'semantic', seqTo: 1, fields: {} } }, edges: [] },
                meta: null,
                log: null,
            })).toBe(true);
        });

        test('detect: rejects when data has opLog (let v8-oplog handle)', () => {
            expect(v5Raw.detect({
                data: { nodes: { n_1: {} }, opLog: [] },
                meta: null,
                log: null,
            })).toBe(false);
        });

        test('detect: rejects when meta.schemaVersion >= 2 (already migrated)', () => {
            expect(v5Raw.detect({
                data: { nodes: { n_1: {} } },
                meta: { schemaVersion: 2 },
                log: null,
            })).toBe(false);
        });

        test('detect: rejects on empty / no nodes / no edges', () => {
            expect(v5Raw.detect({ data: null, meta: null, log: null })).toBe(false);
            expect(v5Raw.detect({ data: {}, meta: null, log: null })).toBe(false);
            expect(v5Raw.detect({ data: { nodes: {}, edges: [] }, meta: null, log: null })).toBe(false);
        });

        test('migrate: wraps raw store into a single opLog entry that v8-oplog can consume', async () => {
            const input = {
                data: {
                    version: 5,
                    nodes: {
                        n_1: { id: 'n_1', type: 'event', level: 'semantic', seqTo: 1, fields: {}, parentId: '', childrenIds: [], semanticDepth: 0, semanticRollup: false, archived: false, title: 'a' },
                    },
                    edges: [],
                    nodeSeq: 1,
                    seqCounter: 1,
                    appliedSeqTo: 1,
                    loggedSeqTo: 1,
                    sourceMessageCount: 1,
                    lastRecallTrace: [{ step: 'historic' }],
                    lastRecallProjection: null,
                },
                meta: null,
                log: null,
            };
            const out = await v5Raw.migrate(input, ctx);
            expect(Array.isArray(out.data.opLog)).toBe(true);
            expect(out.data.opLog).toHaveLength(1);
            expect(out.data.opLog[0].seq).toBe(1);
            expect(out.data.opLog[0].ops.some(op => op.type === 'upsert_node' && op.node.id === 'n_1')).toBe(true);
            // input.data 上的 lastRecallTrace 等保留,等 v8-oplog 提取
            expect(out.data.lastRecallTrace).toEqual([{ step: 'historic' }]);
            expect(out.data.sourceMessageCount).toBe(1);
            // v8-oplog detect 现在应该 true
            expect(v8Oplog.detect(out)).toBe(true);
        });

        test('migrate: empty raw store still produces output v8-oplog can detect', async () => {
            const input = {
                data: { version: 5, nodes: {}, edges: [], nodeSeq: 0, seqCounter: 0, appliedSeqTo: 0, loggedSeqTo: 0 },
                meta: null,
                log: null,
            };
            const out = await v5Raw.migrate(input, ctx);
            expect(Array.isArray(out.data.opLog)).toBe(true);
            expect(out.data.opLog).toEqual([]);
            expect(v8Oplog.detect(out)).toBe(true);
        });
    });
});

describe('migrations/shapes/v8-oplog', () => {
    function isExtractableAssistantMessage(message) {
        if (!message || message.is_system || message.is_user) return false;
        return Boolean(typeof message.mes === 'string' ? message.mes.trim() : message.mes);
    }

    function assistantMsg({ swipe_id = 0, mes = 'hi' } = {}) {
        return { swipe_id, mes, is_user: false, is_system: false };
    }

    function makeCtx(chat) {
        return {
            chat,
            isExtractableAssistantMessage,
            applyMemoryLogEntryToStore,
            getFloorFromAssistantSeq,
            buildObjectPatchOperationsAsync: async (prev, next) => compare(prev ?? {}, next ?? {}),
            FLOOR_STATE_LOG_VERSION: 1,
            SCHEMA_VERSION: 2,
        };
    }

    describe('v8-oplog shape', () => {
        test('detect matches when data.opLog is array', () => {
            expect(v8Oplog.detect({ data: { opLog: [] }, meta: null, log: null })).toBe(true);
            expect(v8Oplog.detect({ data: { nodes: {} }, meta: null, log: null })).toBe(false);
            expect(v8Oplog.detect({ data: null, meta: null, log: null })).toBe(false);
        });

        test('migrate produces one commit per opLog entry with correct floor + swipeId', async () => {
            const chat = [assistantMsg(), assistantMsg(), assistantMsg()];
            const input = {
                data: {
                    version: 8,
                    opLog: [
                        { seq: 1, ops: [{ type: 'upsert_node', node: { id: 'n_1', type: 'event', level: 'semantic', seqTo: 1, fields: {} } }] },
                        { seq: 2, ops: [{ type: 'upsert_node', node: { id: 'n_2', type: 'event', level: 'semantic', seqTo: 2, fields: {} } }] },
                    ],
                    sourceMessageCount: 2,
                    lastRecallTrace: [{ step: 'historic' }],
                    lastRecallProjection: { at: 100, blocks: { corePacket: 'p' } },
                    swipeTailCache: { 0: { swipeId: 0 } },  // dropped
                },
                meta: null,
                log: null,
            };

            const out = await v8Oplog.migrate(input, makeCtx(chat));

            expect(out.log.version).toBe(1);
            expect(out.log.commits).toHaveLength(2);
            expect(out.log.commits[0]).toMatchObject({ floor: 0, swipeId: 0 });
            expect(out.log.commits[1]).toMatchObject({ floor: 1, swipeId: 0 });

            // Incremental semantics: commit[0] seeds the structure (adds /nodes
            // with n_1, plus the default scaffolding), commit[1] only contains
            // the diff for the second entry — adding n_2 to the existing /nodes.
            // A regression to snapshot-from-empty would balloon commit[1] to a
            // full state copy and re-add /nodes wholesale.
            const commit0 = out.log.commits[0];
            const addNodes0 = commit0.patches.find(p => p.op === 'add' && p.path === '/nodes');
            expect(addNodes0 && Object.keys(addNodes0.value).sort()).toEqual(['n_1']);

            const commit1 = out.log.commits[1];
            // commit[1] should NOT re-add /nodes; instead it adds the single new entry.
            expect(commit1.patches.find(p => p.op === 'add' && p.path === '/nodes')).toBeUndefined();
            expect(commit1.patches.some(p => p.op === 'add' && p.path === '/nodes/n_2')).toBe(true);

            expect(Object.keys(out.data.nodes).sort()).toEqual(['n_1', 'n_2']);
            expect(out.data.coveredAssistantSeq).toBe(2);

            expect(out.meta).toEqual({
                schemaVersion: 2,
                sourceMessageCount: 2,
                lastRecallTrace: [{ step: 'historic' }],
                lastRecallProjection: { at: 100, blocks: { corePacket: 'p' } },
            });
            expect(out.data.swipeTailCache).toBeUndefined();
            expect(out.data.opLog).toBeUndefined();
        });

        test('migrate skips entries whose seq has no corresponding chat floor', async () => {
            const chat = [assistantMsg(), assistantMsg()];
            const input = {
                data: {
                    opLog: [
                        { seq: 1, ops: [{ type: 'upsert_node', node: { id: 'n_1', type: 'event', level: 'semantic', seqTo: 1, fields: {} } }] },
                        { seq: 5, ops: [{ type: 'upsert_node', node: { id: 'n_5', type: 'event', level: 'semantic', seqTo: 5, fields: {} } }] },
                    ],
                },
                meta: null,
                log: null,
            };
            const out = await v8Oplog.migrate(input, makeCtx(chat));
            expect(out.log.commits).toHaveLength(1);
            expect(out.log.commits[0].floor).toBe(0);
            expect(Object.keys(out.data.nodes)).toEqual(['n_1']);
        });

        test('migrate yields empty log when input has empty opLog', async () => {
            const chat = [];
            const out = await v8Oplog.migrate(
                { data: { opLog: [] }, meta: null, log: null },
                makeCtx(chat),
            );
            expect(out.log.commits).toEqual([]);
            expect(out.meta.schemaVersion).toBe(2);
            // No commits ⇒ no scaffolding seeded; replay produces {}, so the
            // pipeline output's data is {} too. Subsequent commit writers
            // overlay GRAPH_PAYLOAD_DEFAULTS on the empty namespace.
            expect(out.data).toEqual({});
        });
    });
});
