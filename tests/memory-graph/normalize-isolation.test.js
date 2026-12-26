// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from '@jest/globals';
import { buildRuntimeStoreFromGraphPayloadAndMeta, createEmptyStore, getStoreCoveredSeqTo, metaFieldsFromStore, normalizeStoreForRuntime, normalizeVectorIndexState, resolveInFlightAnchor, resolveStoreCommitSeq, seqToFloor } from '../../public/scripts/extensions/memory-graph/persistence.js';

describe('normalize-isolation', () => {
    /**
     * Regression coverage for the ce2594723 tag-shortcut bug.
     *
     * `normalizeStoreForRuntime` used to short-circuit and return the same
     * object reference when given an already-tagged input (perf optimization
     * for large mobile imports). That broke every "before snapshot" pattern in
     * the codebase: `commitMemoryStoreDiffByChatKey` reads `beforeStore` and
     * `afterStore`, normalizes both, and diffs them — if the caller passed the
     * same cached store reference (which `runScheduledExtractionPass`,
     * manual-rebuild popups, and the editor save paths all did), the short-
     * circuit made `normalizedBefore === normalizedAfter`, the diff went
     * empty, and the commit became a silent no-op. Cache kept advancing in
     * memory, disk stayed put, and the next rematerialize wiped cache back to
     * log state — the user-visible "regenerate rolls back N layers" symptom.
     *
     * This suite locks in the invariant: every call to normalize MUST return a
     * fresh independent object. Future perf optimizations may revisit how
     * normalization is gated, but not by aliasing the cache.
     */


    describe('normalizeStoreForRuntime isolation invariants', () => {
        function makeStoreWithOneNode() {
            return {
                nodes: {
                    n_1: {
                        id: 'n_1',
                        type: 'event',
                        level: 'semantic',
                        title: 'orig',
                        fields: { what: 'something' },
                        seqTo: 1,
                        parentId: '',
                        childrenIds: [],
                        archived: false,
                        semanticDepth: 0,
                        semanticRollup: false,
                    },
                },
                edges: [],
                nodeSeq: 1,
                seqCounter: 1,
                appliedSeqTo: 1,
                loggedSeqTo: 1,
            };
        }

        test('two normalize calls on the same input return DIFFERENT object references', () => {
            const source = makeStoreWithOneNode();
            const a = normalizeStoreForRuntime(source);
            const b = normalizeStoreForRuntime(source);
            expect(a).not.toBe(b);
        });

        test('normalize result is independent of its input — mutating the input does not leak into the normalized copy', () => {
            const source = makeStoreWithOneNode();
            const normalized = normalizeStoreForRuntime(source);
            source.nodes.n_1.title = 'mutated after normalize';
            source.nodes.n_99 = { id: 'n_99', type: 'event', level: 'semantic', fields: {}, seqTo: 99 };
            expect(normalized.nodes.n_1.title).toBe('orig');
            expect(normalized.nodes.n_99).toBeUndefined();
        });

        test('feeding normalize back into normalize still produces a fresh independent object', () => {
            const source = makeStoreWithOneNode();
            const a = normalizeStoreForRuntime(source);
            const b = normalizeStoreForRuntime(a);
            expect(a).not.toBe(b);
            b.nodes.n_1.title = 'mutated b';
            expect(a.nodes.n_1.title).toBe('orig');
        });

        test('regression: commit-diff "before snapshot" pattern stays isolated', () => {
            // Reproduces the runScheduledExtractionPass / editor / rebuild pattern:
            //   const workingStore = normalizeStoreForRuntime(cached);
            //   const committedStore = normalizeStoreForRuntime(cached);
            // Under the old tag-shortcut, both ended up === cached and the
            // working-side mutations also reflected in committedStore, making
            // the diff empty and the commit a no-op.
            const cached = normalizeStoreForRuntime(makeStoreWithOneNode());
            const workingStore = normalizeStoreForRuntime(cached);
            const committedStore = normalizeStoreForRuntime(cached);

            expect(workingStore).not.toBe(committedStore);
            expect(workingStore).not.toBe(cached);
            expect(committedStore).not.toBe(cached);

            workingStore.nodes.n_2 = {
                id: 'n_2',
                type: 'event',
                level: 'semantic',
                title: 'added on working side',
                fields: {},
                seqTo: 2,
                parentId: '',
                childrenIds: [],
                archived: false,
                semanticDepth: 0,
                semanticRollup: false,
            };
            workingStore.appliedSeqTo = 2;

            expect(committedStore.nodes.n_2).toBeUndefined();
            expect(committedStore.appliedSeqTo).toBe(1);
            expect(cached.nodes.n_2).toBeUndefined();
            expect(cached.appliedSeqTo).toBe(1);
        });

        test('non-object inputs still return an empty store (preserved behavior)', () => {
            const empty = createEmptyStore();
            expect(normalizeStoreForRuntime(null)).toEqual(empty);
            expect(normalizeStoreForRuntime(undefined)).toEqual(empty);
            expect(normalizeStoreForRuntime(42)).toEqual(empty);
            expect(normalizeStoreForRuntime('not a store')).toEqual(empty);
        });
    });
});

describe('editor-save-seq', () => {
    /**
     * Graph-view editor save anchoring.
     *
     * persistLatest (main.js) commits graph edits without an explicit seq —
     * callers pass `seq = null`. The commit layer stamps the store-covered seq
     * onto the log entry, so the seq used for floor derivation and the seq
     * stamped on the entry MUST be the same number. When they diverge
     * (null coerced to 0 on one side, to covered on the other), floor
     * derivation yields null and commit-diff throws
     * "caller did not supply a valid floor".
     *
     * resolveStoreCommitSeq is the single normalizer both sides share:
     * absent seq (null / undefined / 0) resolves to the store's covered
     * watermark; a present finite seq is preserved.
     */



    function makeStore(covered) {
        return {
            nodes: {},
            edges: [],
            seqCounter: covered,
            appliedSeqTo: covered,
            loggedSeqTo: covered,
        };
    }

    // Repro shape from the bug report: chatLen=41, covered seq=20.
    function makeReproChat() {
        const chat = [];
        for (let i = 0; i < 20; i++) {
            chat.push({ is_user: true, mes: `u${i + 1}` });
            chat.push({ is_user: false, mes: `a${i + 1}` });
        }
        chat.push({ is_user: true, mes: 'tail' });
        return chat;
    }

    describe('resolveStoreCommitSeq', () => {
        test('absent seq (null) resolves to the store covered watermark', () => {
            expect(resolveStoreCommitSeq(null, makeStore(20))).toBe(20);
            expect(resolveStoreCommitSeq(null, makeStore(20)))
                .toBe(getStoreCoveredSeqTo(makeStore(20)));
        });

        test('absent seq (undefined) resolves to the store covered watermark', () => {
            expect(resolveStoreCommitSeq(undefined, makeStore(20))).toBe(20);
        });

        test('explicit zero resolves to the store covered watermark (seq 0 has no floor)', () => {
            expect(resolveStoreCommitSeq(0, makeStore(20))).toBe(20);
        });

        test('a present finite seq is preserved', () => {
            expect(resolveStoreCommitSeq(7, makeStore(20))).toBe(7);
            expect(resolveStoreCommitSeq('7', makeStore(20))).toBe(7);
        });

        test('editor-save repro: null seq yields a real floor, not null', () => {
            const store = makeStore(20);
            const context = { chat: makeReproChat() };
            expect(context.chat).toHaveLength(41);

            const effectiveSeq = resolveStoreCommitSeq(null, store);
            const floor = seqToFloor(context, effectiveSeq);

            expect(effectiveSeq).toBe(20);
            expect(Number.isInteger(floor)).toBe(true);
            expect(floor).toBe(39);
        });

        test('empty store with absent seq stays at 0', () => {
            expect(resolveStoreCommitSeq(null, makeStore(0))).toBe(0);
        });
    });
});

describe('in-flight-anchor', () => {
    describe('resolveInFlightAnchor', () => {
        test('returns null when chat is missing or empty', () => {
            expect(resolveInFlightAnchor({})).toBeNull();
            expect(resolveInFlightAnchor({ chat: [] })).toBeNull();
            expect(resolveInFlightAnchor(null)).toBeNull();
        });

        test('returns null when chat tail is a user message', () => {
            const chat = [
                { is_user: false, mes: 'a1' },
                { is_user: true, mes: 'u1' },
            ];
            expect(resolveInFlightAnchor({ chat })).toBeNull();
        });

        test('returns { floor, turnSeq } when chat tail is a non-empty assistant message', () => {
            const chat = [
                { is_user: true, mes: 'u1' },
                { is_user: false, mes: 'a1' },
                { is_user: true, mes: 'u2' },
                { is_user: false, mes: 'a2 in flight' },
            ];
            expect(resolveInFlightAnchor({ chat })).toEqual({ floor: 3, turnSeq: 2 });
        });

        test('treats an empty placeholder assistant tail as in-flight (turnSeq = priorCount + 1)', () => {
            const chat = [
                { is_user: true, mes: 'u1' },
                { is_user: false, mes: 'a1' },
                { is_user: true, mes: 'u2' },
                { is_user: false, mes: '' }, // empty placeholder pre-streaming
            ];
            expect(resolveInFlightAnchor({ chat })).toEqual({ floor: 3, turnSeq: 2 });
        });

        test('regenerate case: tail is assistant slot being rewritten, turnSeq counts it', () => {
            // chat[2] is the slot being regenerated; its existing content does not change
            // the in-flight seq calculation — priorCount over chat[0..1] = 1, +1 = 2
            const chat = [
                { is_user: true, mes: 'u1' },
                { is_user: false, mes: 'a1' },
                { is_user: false, mes: 'a2 prior attempt' },
            ];
            expect(resolveInFlightAnchor({ chat })).toEqual({ floor: 2, turnSeq: 2 });
        });

        test('skips non-extractable assistant messages in the prior-count walk', () => {
            // mes='' on chat[1] is non-extractable; it does NOT count toward priorSeq
            const chat = [
                { is_user: true, mes: 'u1' },
                { is_user: false, mes: '' }, // non-extractable empty assistant earlier
                { is_user: true, mes: 'u2' },
                { is_user: false, mes: 'a2 in flight' },
            ];
            expect(resolveInFlightAnchor({ chat })).toEqual({ floor: 3, turnSeq: 1 });
        });
    });
});

describe('vector-index-persistence', () => {
    /**
     * Round-trip tests for vectorIndexState through the meta-sidecar persist
     * boundary. Regression coverage for the bug where every cache refresh
     * (CHAT_CHANGED, mutation invalidation) wiped the hash map and forced
     * users to re-embed all nodes from scratch on the next sync.
     */


    describe('vectorIndexState persistence', () => {
        function makeSampleVectorIndexState() {
            return {
                source: 'openai',
                model: 'text-embedding-3-small',
                collectionId: 'memory-graph-chat-1',
                nodeToHash: { n1: 1234, n2: 5678 },
                hashToNodeId: { 1234: 'n1', 5678: 'n2' },
                dirty: false,
                lastWarning: '',
            };
        }

        test('metaFieldsFromStore captures vectorIndexState', () => {
            const store = {
                sourceMessageCount: 10,
                lastRecallTrace: [],
                lastRecallProjection: null,
                vectorIndexState: makeSampleVectorIndexState(),
            };
            const meta = metaFieldsFromStore(store);
            expect(meta.vectorIndexState).toEqual(makeSampleVectorIndexState());
            expect(meta.vectorIndexState).not.toBe(store.vectorIndexState);
        });

        test('metaFieldsFromStore emits null when the store has no vectorIndexState', () => {
            const meta = metaFieldsFromStore({ sourceMessageCount: 0 });
            expect(meta.vectorIndexState).toBeNull();
        });

        test('buildRuntimeStoreFromGraphPayloadAndMeta restores vectorIndexState from meta', () => {
            const meta = { vectorIndexState: makeSampleVectorIndexState() };
            const runtime = buildRuntimeStoreFromGraphPayloadAndMeta({}, meta);
            expect(runtime.vectorIndexState).toEqual(makeSampleVectorIndexState());
        });

        test('buildRuntimeStoreFromGraphPayloadAndMeta leaves vectorIndexState absent when meta lacks the field (backward compat with pre-fix sidecars)', () => {
            const runtime = buildRuntimeStoreFromGraphPayloadAndMeta({}, { sourceMessageCount: 5 });
            expect(runtime.vectorIndexState).toBeUndefined();
        });

        test('full round-trip: store → meta → restored store preserves nodeToHash / hashToNodeId exactly', () => {
            const original = {
                sourceMessageCount: 3,
                lastRecallTrace: [],
                lastRecallProjection: null,
                vectorIndexState: makeSampleVectorIndexState(),
            };
            const meta = metaFieldsFromStore(original);
            const restored = buildRuntimeStoreFromGraphPayloadAndMeta({}, meta);
            expect(restored.vectorIndexState.nodeToHash).toEqual({ n1: 1234, n2: 5678 });
            expect(restored.vectorIndexState.hashToNodeId).toEqual({ 1234: 'n1', 5678: 'n2' });
            expect(restored.vectorIndexState.source).toBe('openai');
            expect(restored.vectorIndexState.model).toBe('text-embedding-3-small');
            expect(restored.vectorIndexState.collectionId).toBe('memory-graph-chat-1');
        });

        test('normalizeVectorIndexState coerces partial / malformed input to the expected shape', () => {
            expect(normalizeVectorIndexState(null)).toBeNull();
            expect(normalizeVectorIndexState(undefined)).toBeNull();
            expect(normalizeVectorIndexState('broken')).toBeNull();
            expect(normalizeVectorIndexState([])).toBeNull();

            const partial = normalizeVectorIndexState({ source: 'cohere', nodeToHash: { n1: 99 } });
            expect(partial).toEqual({
                source: 'cohere',
                model: '',
                collectionId: '',
                nodeToHash: { n1: 99 },
                hashToNodeId: {},
                dirty: false,
                lastWarning: '',
            });

            const arrayMap = normalizeVectorIndexState({ nodeToHash: ['not', 'an', 'object'] });
            expect(arrayMap.nodeToHash).toEqual({});
        });
    });
});
