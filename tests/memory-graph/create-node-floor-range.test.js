// SPDX-License-Identifier: AGPL-3.0-or-later
import { beforeAll, describe, expect, test } from '@jest/globals';
import './_mocks/main-module-stack.js';

describe('create-node-floor-range', () => {
    /**
     * Verifies that the data-layer `createNode` primitive accepts an optional
     * `floorRange = { start, end }` payload and stores it on the node when valid.
     *
     * Validation rules:
     *   - Both bounds must already be typed `number` (no silent coercion of
     *     null, '', true, [5], or numeric strings).
     *   - Both bounds must be finite.
     *   - start >= 0, end >= start.
     *   - Fractional inputs are floored.
     *   - Anything else is silently omitted.
     *
     * Schema-awareness lives in callers (A3) — `createNode` mechanically records
     * what's passed and does not check the node-type schema.
     *
     * main.js transitively pulls script.js / lib.js / popup.js etc. at module
     * load. The shared mock stack at `./_mocks/main-module-stack.js` registers
     * the jest.unstable_mockModule calls at import time so main.js loads under
     * jest. That side-effect import MUST come before any SUT import.
     */


    // ---- SUT imports ----
    let createEmptyStore;
    let createNode;

    beforeAll(async () => {
        const persistence = await import('../../public/scripts/extensions/memory-graph/persistence.js');
        createEmptyStore = persistence.createEmptyStore;
        const main = await import('../../public/scripts/extensions/memory-graph/main.js');
        createNode = main.createNode;
    });

    describe('createNode: floorRange', () => {
        test('writes floorRange when passed valid {start, end}', () => {
            const store = createEmptyStore();
            const node = createNode(store, {
                type: 'event', title: 'T', seqTo: 10,
                floorRange: { start: 5, end: 10 },
            });
            expect(node.floorRange).toEqual({ start: 5, end: 10 });
        });

        test('omits floorRange when not passed', () => {
            const store = createEmptyStore();
            const node = createNode(store, { type: 'event', title: 'T', seqTo: 10 });
            expect(node.floorRange).toBeUndefined();
        });

        test('ignores floorRange with non-numeric start or end', () => {
            const store = createEmptyStore();
            const a = createNode(store, { type: 'event', title: 'A', seqTo: 10, floorRange: { start: 'x', end: 10 } });
            const b = createNode(store, { type: 'event', title: 'B', seqTo: 10, floorRange: { start: 5, end: 'y' } });
            expect(a.floorRange).toBeUndefined();
            expect(b.floorRange).toBeUndefined();
        });

        test('ignores floorRange with numeric-string bounds (no silent coercion)', () => {
            const store = createEmptyStore();
            // Number('5') === 5 is finite, but the input wasn't already typed
            // `number`, so we refuse to coerce. Same for the other shapes below.
            const numericString = createNode(store, {
                type: 'event', title: 'N', seqTo: 10,
                floorRange: { start: '5', end: '10' },
            });
            expect(numericString.floorRange).toBeUndefined();
        });

        test('ignores floorRange with null bound', () => {
            const store = createEmptyStore();
            // Number(null) === 0 silently — we must NOT accept this.
            const node = createNode(store, {
                type: 'event', title: 'T', seqTo: 10,
                floorRange: { start: null, end: 10 },
            });
            expect(node.floorRange).toBeUndefined();
        });

        test('ignores floorRange with empty-string bound', () => {
            const store = createEmptyStore();
            // Number('') === 0 silently — we must NOT accept this.
            const node = createNode(store, {
                type: 'event', title: 'T', seqTo: 10,
                floorRange: { start: '', end: 10 },
            });
            expect(node.floorRange).toBeUndefined();
        });

        test('ignores floorRange with boolean bound', () => {
            const store = createEmptyStore();
            // Number(true) === 1 silently — we must NOT accept this.
            const node = createNode(store, {
                type: 'event', title: 'T', seqTo: 10,
                floorRange: { start: true, end: 10 },
            });
            expect(node.floorRange).toBeUndefined();
        });

        test('ignores floorRange with single-element-array bound', () => {
            const store = createEmptyStore();
            // Number([5]) === 5 silently — we must NOT accept this.
            const node = createNode(store, {
                type: 'event', title: 'T', seqTo: 10,
                floorRange: { start: [5], end: 10 },
            });
            expect(node.floorRange).toBeUndefined();
        });

        test('ignores floorRange with inverted bounds (start > end)', () => {
            const store = createEmptyStore();
            const node = createNode(store, {
                type: 'event', title: 'T', seqTo: 10,
                floorRange: { start: 12, end: 10 },
            });
            expect(node.floorRange).toBeUndefined();
        });

        test('ignores floorRange with negative start', () => {
            const store = createEmptyStore();
            const node = createNode(store, {
                type: 'event', title: 'T', seqTo: 10,
                floorRange: { start: -1, end: 10 },
            });
            expect(node.floorRange).toBeUndefined();
        });

        test('accepts equal start and end (single-floor event)', () => {
            const store = createEmptyStore();
            const node = createNode(store, {
                type: 'event', title: 'T', seqTo: 7,
                floorRange: { start: 7, end: 7 },
            });
            expect(node.floorRange).toEqual({ start: 7, end: 7 });
        });

        test('floors fractional bounds', () => {
            const store = createEmptyStore();
            const node = createNode(store, {
                type: 'event', title: 'T', seqTo: 10,
                floorRange: { start: 5.7, end: 10.3 },
            });
            expect(node.floorRange).toEqual({ start: 5, end: 10 });
        });
    });
});

describe('compaction-floor-range-rollup', () => {
    /**
     * Verifies that `createRollupWithChildren` (hierarchical compaction) rolls
     * up child `floorRange` anchors into the parent.
     *
     * Contract:
     *   - When at least one child has a valid `floorRange = {start, end}`, the
     *     parent gets `floorRange = { start: min(child.start), end: max(child.end) }`.
     *   - Children without a floorRange are SKIPPED, not treated as a veto
     *     ("partial coverage" policy — legacy children pre-dating A3 must not
     *     kill the floor anchor on their rolled-up parent).
     *   - When NO child has a floorRange, the parent has no floorRange field.
     *
     * Forward note: write-api.js::compactNodes delegates to this same function,
     * so the agent-driven compaction path picks up the rollup union for free.
     */


    let createEmptyStore;
    let applyExtractionOpsImpl;
    let createRollupWithChildren;
    let getDefaultNodeTypeSchema;

    beforeAll(async () => {
        const persistence = await import('../../public/scripts/extensions/memory-graph/persistence.js');
        createEmptyStore = persistence.createEmptyStore;
        const main = await import('../../public/scripts/extensions/memory-graph/main.js');
        applyExtractionOpsImpl = main.applyExtractionOpsImpl;
        createRollupWithChildren = main.createRollupWithChildren;
        getDefaultNodeTypeSchema = main.getDefaultNodeTypeSchema;
    });

    function settingsWithDefaultSchema() {
        return { nodeTypeSchema: getDefaultNodeTypeSchema() };
    }

    function makeEvent(store, summary, minSeq, maxSeq) {
        applyExtractionOpsImpl(store, [{
            op: 'create', type: 'event', fields: { summary },
        }], { maxSeq, minSeq, settings: settingsWithDefaultSchema() });
        const all = Object.values(store.nodes).filter(n => n.type === 'event');
        return all[all.length - 1];
    }

    describe('rollup floor-range union', () => {
        test('parent.floorRange unions child ranges when all children have them', () => {
            const store = createEmptyStore();
            const c1 = makeEvent(store, 'a', 5, 10);
            const c2 = makeEvent(store, 'b', 11, 14);
            const c3 = makeEvent(store, 'c', 15, 20);
            const parent = createRollupWithChildren(store, {
                type: 'event', childIds: [c1.id, c2.id, c3.id], summary: 'rolled', label: 'event',
            });
            expect(parent.floorRange).toEqual({ start: 5, end: 20 });
        });

        test('parent.floorRange covers only children that have a range (skipping legacy)', () => {
            const store = createEmptyStore();
            const c1 = makeEvent(store, 'a', 5, 10);
            const c2 = makeEvent(store, 'b', 11, 14);
            // simulate legacy child without floorRange (the middle one)
            delete c2.floorRange;
            const c3 = makeEvent(store, 'c', 15, 20);
            const parent = createRollupWithChildren(store, {
                type: 'event', childIds: [c1.id, c2.id, c3.id], summary: 'rolled', label: 'event',
            });
            expect(parent.floorRange).toEqual({ start: 5, end: 20 });
        });

        test('parent has no floorRange when no child has one', () => {
            const store = createEmptyStore();
            const c1 = makeEvent(store, 'a', 5, 10); delete c1.floorRange;
            const c2 = makeEvent(store, 'b', 11, 14); delete c2.floorRange;
            const parent = createRollupWithChildren(store, {
                type: 'event', childIds: [c1.id, c2.id], summary: 'rolled', label: 'event',
            });
            expect(parent.floorRange).toBeUndefined();
        });

        test('out-of-order children still produce min/max correctly', () => {
            const store = createEmptyStore();
            // Pass children to rollup in non-monotonic order to make sure the
            // implementation uses min/max, not first/last.
            const c1 = makeEvent(store, 'a', 30, 35);
            const c2 = makeEvent(store, 'b', 5, 10);
            const c3 = makeEvent(store, 'c', 20, 25);
            const parent = createRollupWithChildren(store, {
                type: 'event', childIds: [c1.id, c2.id, c3.id], summary: 'rolled', label: 'event',
            });
            expect(parent.floorRange).toEqual({ start: 5, end: 35 });
        });

        test('single child range is preserved verbatim', () => {
            const store = createEmptyStore();
            const c1 = makeEvent(store, 'a', 5, 10);
            const parent = createRollupWithChildren(store, {
                type: 'event', childIds: [c1.id], summary: 'rolled', label: 'event',
            });
            expect(parent.floorRange).toEqual({ start: 5, end: 10 });
        });
    });
});

describe('extraction-floor-range', () => {
    /**
     * Verifies that the extraction pipeline writes `floorRange = {start, end}`
     * onto newly created semantic nodes whose type-schema entry opts in via
     * `recordsFloorRange: true` (event by default), and leaves it absent for
     * types that don't opt in.
     *
     * Contract:
     *   - applyExtractionOpsImpl({ maxSeq, minSeq, settings }) propagates minSeq
     *     to upsertSemanticNode via the options bag.
     *   - upsertSemanticNode looks up the type's schema entry; if
     *     `recordsFloorRange` is true and a valid minSeq <= seqTo is in scope,
     *     it asks createNode to record floorRange.
     *   - Edits never touch an existing floorRange.
     *   - Defensive guards: missing minSeq, or minSeq > maxSeq, yield no
     *     floorRange (rather than a corrupt one).
     *   - Invariant: when written, floorRange.end equals the created node's
     *     seqTo (both are pinned to the extraction window's upper bound).
     *
     * Forward note: the LLM never sees or specifies floorRange — it is derived
     * by the builder from the extraction window passed in by the batch
     * processor (Change 1 in the task), which is what calls into here.
     */


    let createEmptyStore;
    let applyExtractionOpsImpl;
    let getDefaultNodeTypeSchema;

    beforeAll(async () => {
        const persistence = await import('../../public/scripts/extensions/memory-graph/persistence.js');
        createEmptyStore = persistence.createEmptyStore;
        const main = await import('../../public/scripts/extensions/memory-graph/main.js');
        applyExtractionOpsImpl = main.applyExtractionOpsImpl;
        getDefaultNodeTypeSchema = main.getDefaultNodeTypeSchema;
    });

    // Under jest, character-overrides.js' configure() is never called (it runs
    // inside the jQuery(...) DOM-ready handler, which the test mock swallows).
    // That leaves its `normalizeNodeTypeSchema` dep as an identity stub, so the
    // schema-aware lookup pulls `settings.nodeTypeSchema` straight through —
    // providing the full default schema explicitly is the cleanest fixture.
    // The default schema sets `recordsFloorRange: true` on `event` only.
    function settingsWithDefaultSchema() {
        return { nodeTypeSchema: getDefaultNodeTypeSchema() };
    }

    describe('extraction floor-range writes', () => {
        test('event-type create writes floorRange={minSeq, maxSeq}', () => {
            const store = createEmptyStore();
            const ops = [{
                op: 'create', type: 'event',
                fields: { summary: 'something happened' },
            }];
            applyExtractionOpsImpl(store, ops, {
                maxSeq: 17, minSeq: 12, settings: settingsWithDefaultSchema(),
            });
            const created = Object.values(store.nodes).find(n => n.type === 'event');
            expect(created).toBeDefined();
            expect(created.floorRange).toEqual({ start: 12, end: 17 });
            expect(created.seqTo).toBe(17);
        });

        test('non-event type (character_sheet) does NOT get floorRange under default schema', () => {
            const store = createEmptyStore();
            const ops = [{
                op: 'create', type: 'character_sheet', title: 'Alice',
                fields: { name: 'Alice' },
            }];
            applyExtractionOpsImpl(store, ops, {
                maxSeq: 17, minSeq: 12, settings: settingsWithDefaultSchema(),
            });
            const created = Object.values(store.nodes).find(n => n.type === 'character_sheet');
            expect(created).toBeDefined();
            expect(created.floorRange).toBeUndefined();
        });

        test('omitted minSeq produces a valid event node without floorRange (legacy / fresh call path)', () => {
            const store = createEmptyStore();
            const ops = [{ op: 'create', type: 'event', fields: { summary: 'x' } }];
            applyExtractionOpsImpl(store, ops, {
                maxSeq: 17, settings: settingsWithDefaultSchema(),
            });
            const created = Object.values(store.nodes).find(n => n.type === 'event');
            expect(created).toBeDefined();
            expect(created.seqTo).toBe(17);
            expect(created.floorRange).toBeUndefined();
        });

        test('edit op does not touch an existing floorRange', () => {
            const store = createEmptyStore();
            applyExtractionOpsImpl(store, [{
                op: 'create', type: 'event', fields: { summary: 'first' },
            }], { maxSeq: 10, minSeq: 5, settings: settingsWithDefaultSchema() });
            const created = Object.values(store.nodes).find(n => n.type === 'event');
            const originalRange = { ...created.floorRange };
            applyExtractionOpsImpl(store, [{
                op: 'edit', nodeId: created.id, type: 'event',
                setFields: { summary: 'updated' },
            }], { maxSeq: 20, minSeq: 15, settings: settingsWithDefaultSchema() });
            expect(created.floorRange).toEqual(originalRange);
        });

        test('invariant: floorRange.end equals created.seqTo', () => {
            const store = createEmptyStore();
            applyExtractionOpsImpl(store, [{
                op: 'create', type: 'event', fields: { summary: 'x' },
            }], { maxSeq: 42, minSeq: 30, settings: settingsWithDefaultSchema() });
            const created = Object.values(store.nodes).find(n => n.type === 'event');
            expect(created.floorRange.end).toBe(created.seqTo);
        });

        test('minSeq > maxSeq yields no floorRange (defensive; should not happen in practice)', () => {
            const store = createEmptyStore();
            applyExtractionOpsImpl(store, [{
                op: 'create', type: 'event', fields: { summary: 'x' },
            }], { maxSeq: 10, minSeq: 99, settings: settingsWithDefaultSchema() });
            const created = Object.values(store.nodes).find(n => n.type === 'event');
            expect(created.floorRange).toBeUndefined();
        });
    });
});

describe('schema-floor-range-flag', () => {
    /**
     * Verifies the `recordsFloorRange` flag on node-type schemas:
     *   - default `event` type ships with recordsFloorRange:true
     *   - other built-in types are falsy
     *   - normalizeNodeTypeSchema preserves an explicitly-true value
     *   - normalizeNodeTypeSchema defaults a missing value to false
     *
     * main.js transitively pulls script.js / lib.js / popup.js etc. at module
     * load. The shared mock stack at `./_mocks/main-module-stack.js` registers
     * the jest.unstable_mockModule calls at import time so main.js loads under
     * jest. That side-effect import MUST come before any SUT import.
     */


    // ---- SUT import ----
    let getDefaultNodeTypeSchema;
    let normalizeNodeTypeSchema;

    beforeAll(async () => {
        const mod = await import('../../public/scripts/extensions/memory-graph/main.js');
        getDefaultNodeTypeSchema = mod.getDefaultNodeTypeSchema;
        normalizeNodeTypeSchema = mod.normalizeNodeTypeSchema;
    });

    describe('node-type schema: recordsFloorRange flag', () => {
        test('event type ships with recordsFloorRange:true', () => {
            const schema = getDefaultNodeTypeSchema();
            const event = schema.find(t => t.id === 'event');
            expect(event).toBeDefined();
            expect(event.recordsFloorRange).toBe(true);
        });

        test('other built-in types ship with recordsFloorRange falsy', () => {
            const schema = getDefaultNodeTypeSchema();
            for (const t of schema) {
                if (t.id === 'event') continue;
                expect(Boolean(t.recordsFloorRange)).toBe(false);
            }
        });

        test('normalizeNodeTypeSchema preserves recordsFloorRange:true when present', () => {
            const input = [{ id: 'custom', label: 'Custom', recordsFloorRange: true, tableName: 'custom' }];
            const out = normalizeNodeTypeSchema(input);
            const custom = out.find(t => t.id === 'custom');
            expect(custom?.recordsFloorRange).toBe(true);
        });

        test('normalizeNodeTypeSchema defaults missing recordsFloorRange to false', () => {
            const input = [{ id: 'custom', label: 'Custom', tableName: 'custom' }];
            const out = normalizeNodeTypeSchema(input);
            const custom = out.find(t => t.id === 'custom');
            expect(Boolean(custom?.recordsFloorRange)).toBe(false);
        });
    });
});
