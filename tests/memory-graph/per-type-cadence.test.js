// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from '@jest/globals';
import { DEFAULT_PER_TYPE_INSTRUCTIONS, NODES_BLOCK_HEADING, buildExtractionNodesBlock, buildRoundNodesSection, classifyExtractionMutation, computeActiveExtractionTypes } from '../../public/scripts/extensions/memory-graph/extraction-schedule.js';

describe('per-type-cadence', () => {
    describe('DEFAULT_PER_TYPE_INSTRUCTIONS', () => {
        test('seeds non-empty strings for stock types', () => {
            for (const typeId of ['event', 'character_sheet', 'location_state', 'thread']) {
                expect(typeof DEFAULT_PER_TYPE_INSTRUCTIONS[typeId]).toBe('string');
                expect(DEFAULT_PER_TYPE_INSTRUCTIONS[typeId].trim().length).toBeGreaterThan(0);
            }
        });
    });

    describe('computeActiveExtractionTypes', () => {
        const schema = [
            { id: 'event', extractEveryN: 1 },
            { id: 'character_sheet', extractEveryN: 2 },
            { id: 'location_state', extractEveryN: 3 },
        ];

        test('extractEveryN=1 always active', () => {
            for (let seq = 0; seq < 10; seq++) {
                expect(computeActiveExtractionTypes(schema, seq).has('event')).toBe(true);
            }
        });

        test('extractEveryN=2 active on even seq, inactive on odd', () => {
            expect(computeActiveExtractionTypes(schema, 0).has('character_sheet')).toBe(true);
            expect(computeActiveExtractionTypes(schema, 1).has('character_sheet')).toBe(false);
            expect(computeActiveExtractionTypes(schema, 2).has('character_sheet')).toBe(true);
            expect(computeActiveExtractionTypes(schema, 3).has('character_sheet')).toBe(false);
        });

        test('extractEveryN=3 active on multiples of 3', () => {
            expect(computeActiveExtractionTypes(schema, 0).has('location_state')).toBe(true);
            expect(computeActiveExtractionTypes(schema, 1).has('location_state')).toBe(false);
            expect(computeActiveExtractionTypes(schema, 3).has('location_state')).toBe(true);
            expect(computeActiveExtractionTypes(schema, 6).has('location_state')).toBe(true);
        });

        test('missing extractEveryN defaults to 1 (always active)', () => {
            const partialSchema = [{ id: 'event' }];
            expect(computeActiveExtractionTypes(partialSchema, 7).has('event')).toBe(true);
        });

        test('non-integer / non-positive extractEveryN clamps to 1', () => {
            const oddSchema = [
                { id: 'a', extractEveryN: 0 },
                { id: 'b', extractEveryN: -3 },
                { id: 'c', extractEveryN: 'banana' },
            ];
            for (let seq = 0; seq < 5; seq++) {
                const active = computeActiveExtractionTypes(oddSchema, seq);
                expect(active.has('a')).toBe(true);
                expect(active.has('b')).toBe(true);
                expect(active.has('c')).toBe(true);
            }
        });

        test('returns a Set with all active typeIds for given seq', () => {
            const result = computeActiveExtractionTypes(schema, 6);
            expect(result).toBeInstanceOf(Set);
            expect(result.has('event')).toBe(true);
            expect(result.has('character_sheet')).toBe(true);
            expect(result.has('location_state')).toBe(true);
        });

        test('non-array schema returns empty set', () => {
            expect(computeActiveExtractionTypes(null, 0).size).toBe(0);
            expect(computeActiveExtractionTypes(undefined, 0).size).toBe(0);
        });

        test('forceUpdate types stay active regardless of cadence', () => {
            const schema = [
                { id: 'event', forceUpdate: true, extractEveryN: 2 },
                { id: 'character_sheet', forceUpdate: false, extractEveryN: 2 },
            ];
            expect([...computeActiveExtractionTypes(schema, 1)]).toEqual(['event']);
            expect([...computeActiveExtractionTypes(schema, 2)].sort()).toEqual(['character_sheet', 'event']);
        });

        test('forceUpdate without a cadence value stays active', () => {
            const schema = [{ id: 'event', forceUpdate: true }];
            expect([...computeActiveExtractionTypes(schema, 3)]).toEqual(['event']);
        });
    });

    describe('buildExtractionNodesBlock', () => {
        test('appends active types instructions in schema order', () => {
            const schema = [
                { id: 'event', extractionInstructions: 'EVENT_RULES', extractEveryN: 1 },
                { id: 'character_sheet', extractionInstructions: 'CHAR_RULES', extractEveryN: 1 },
                { id: 'location_state', extractionInstructions: 'LOC_RULES', extractEveryN: 1 },
            ];
            const active = new Set(['event', 'location_state']);
            const out = buildExtractionNodesBlock(schema, active);
            expect(out).toContain('EVENT_RULES');
            expect(out).toContain('LOC_RULES');
            expect(out).not.toContain('CHAR_RULES');
            expect(out.indexOf('EVENT_RULES')).toBeLessThan(out.indexOf('LOC_RULES'));
            expect(out).toContain(NODES_BLOCK_HEADING);
        });

        test('skips types with empty extractionInstructions', () => {
            const schema = [
                { id: 'event', extractionInstructions: 'EVENT_RULES', extractEveryN: 1 },
                { id: 'custom', extractionInstructions: '', extractEveryN: 1 },
            ];
            const out = buildExtractionNodesBlock(schema, new Set(['event', 'custom']));
            expect(out).toContain('EVENT_RULES');
            expect(out).not.toContain('[custom]');
        });

        test('returns empty string when no active types have instructions', () => {
            expect(buildExtractionNodesBlock([], new Set())).toBe('');
            expect(buildExtractionNodesBlock([{ id: 'event', extractionInstructions: 'X' }], new Set())).toBe('');
        });

        test('labels each appended section with the typeId', () => {
            const schema = [{ id: 'event', extractionInstructions: 'X', extractEveryN: 1 }];
            const out = buildExtractionNodesBlock(schema, new Set(['event']));
            expect(out).toContain('[event]');
        });
    });
});

describe('extraction-mutation-scope', () => {
    /**
     * Mutation-invalidation classification for an in-flight scheduled extraction
     * pass.
     *
     * The pass snapshots `frames` at launch. Once a batch is dispatched to the
     * LLM pipeline, the prompt is already built from the pre-mutation snapshot,
     * so lowering the pass's upper bound cannot salvage it. A mutation that lands
     * inside the dispatched batch must abort the whole pass instead of shrinking
     * the tail.
     *
     * The regression this pins: with the default batch size of one, every
     * uncommitted floor IS the dispatched batch. Regenerating the last turn
     * deletes the floor the pass is currently extracting, and the shrink-only
     * classifier let that batch run to completion, committing stale nodes (or
     * throwing on the now-missing floor).
     */



    function scope(overrides = {}) {
        return {
            beginSeq: 1,
            latestSeq: 10,
            committedSeq: 3,
            inFlightSeqFrom: 4,
            inFlightSeqTo: 6,
            ...overrides,
        };
    }

    describe('classifyExtractionMutation', () => {
        test('no scope falls back to the conservative abort', () => {
            expect(classifyExtractionMutation(null, 5)).toBe('abort_no_metadata');
        });

        test('missing or non-positive seq falls back to the conservative abort', () => {
            expect(classifyExtractionMutation(scope(), null)).toBe('abort_no_metadata');
            expect(classifyExtractionMutation(scope(), 0)).toBe('abort_no_metadata');
            expect(classifyExtractionMutation(scope(), -2)).toBe('abort_no_metadata');
        });

        test('mutation at or below the committed watermark aborts a committed hit', () => {
            expect(classifyExtractionMutation(scope(), 3)).toBe('abort_committed_hit');
            expect(classifyExtractionMutation(scope(), 1)).toBe('abort_committed_hit');
        });

        test('mutation inside the dispatched batch aborts instead of shrinking', () => {
            expect(classifyExtractionMutation(scope(), 4)).toBe('abort_in_flight_batch');
            expect(classifyExtractionMutation(scope(), 5)).toBe('abort_in_flight_batch');
            expect(classifyExtractionMutation(scope(), 6)).toBe('abort_in_flight_batch');
        });

        test('mutation in a not-yet-dispatched tail batch shrinks the upper bound', () => {
            expect(classifyExtractionMutation(scope(), 7)).toBe('shrink');
            expect(classifyExtractionMutation(scope(), 10)).toBe('shrink');
        });

        test('mutation beyond the pass upper bound leaves the pass alone', () => {
            expect(classifyExtractionMutation(scope(), 11)).toBe('noop');
        });

        test('between batches there is no dispatched range to protect', () => {
            const between = scope({ inFlightSeqFrom: null, inFlightSeqTo: null });
            expect(classifyExtractionMutation(between, 4)).toBe('shrink');
        });

        test('a single-batch last-floor pass aborts when that floor is mutated', () => {
            const lastFloor = {
                beginSeq: 7,
                latestSeq: 7,
                committedSeq: 6,
                inFlightSeqFrom: 7,
                inFlightSeqTo: 7,
            };
            expect(classifyExtractionMutation(lastFloor, 7)).toBe('abort_in_flight_batch');
        });
    });
});

describe('round-nodes-section', () => {
    describe('buildRoundNodesSection', () => {
        test('no nodes yields no section', () => {
            expect(buildRoundNodesSection({ created: [], updated: [] })).toBe('');
            expect(buildRoundNodesSection({})).toBe('');
            expect(buildRoundNodesSection(null)).toBe('');
            expect(buildRoundNodesSection(undefined)).toBe('');
            expect(buildRoundNodesSection({ created: 'n_1', updated: 3 })).toBe('');
        });

        test('created precede updated and both carry their rows', () => {
            const out = buildRoundNodesSection({
                created: [{ id: 'n_9', type: 'event', title: 'Ambush' }],
                updated: [{ id: 'n_3', type: 'character_sheet', title: 'Eileen' }],
            });
            expect(out).toContain('<round_nodes>');
            expect(out).toContain('</round_nodes>');
            expect(out).toContain('"created"');
            expect(out).toContain('"updated"');
            expect(out.indexOf('n_9')).toBeLessThan(out.indexOf('n_3'));
        });

        test('one side empty still emits that side as an empty list', () => {
            const out = buildRoundNodesSection({ created: [{ id: 'n_1' }], updated: [] });
            expect(out).toContain('"created"');
            expect(out).toContain('"updated":[]');
        });

        test('the payload line matches the graph_data section line shape', () => {
            const out = buildRoundNodesSection({ created: [{ id: 'n_1' }], updated: [] });
            const lines = out.split('\n');
            const openIndex = lines.indexOf('  <round_nodes>');
            expect(openIndex).toBeGreaterThanOrEqual(0);
            expect(lines[openIndex + 1]).toBe(`    ${JSON.stringify({ created: [{ id: 'n_1' }], updated: [] })}`);
            expect(lines[openIndex + 2]).toBe('  </round_nodes>');
            expect(out.indexOf('<input_guide>')).toBeLessThan(out.indexOf('<round_nodes>'));
        });
    });
});
