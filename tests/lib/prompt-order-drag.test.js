import { describe, expect, test } from '@jest/globals';
import { applyFilteredPromptDrag } from '../../public/scripts/lib/prompt-order-drag.js';

function makeOrder(entries) {
    return entries.map(([identifier, enabled = true]) => ({ identifier, enabled }));
}

describe('applyFilteredPromptDrag', () => {
    test('moves dragged entry before its new successor while keeping all hidden entries and enabled flags intact', () => {
        const promptOrder = makeOrder([
            ['a', true],
            ['x1', true],
            ['x2', false],
            ['b', true],
            ['y1', false],
            ['c', true],
        ]);

        const result = applyFilteredPromptDrag({
            promptOrder,
            groups: [],
            visibleIdsAfterDrag: ['a', 'c', 'b'],
            draggedId: 'c',
        });

        expect(result.changed).toBe(true);
        expect(result.promptOrder).toEqual(makeOrder([
            ['a', true],
            ['x1', true],
            ['x2', false],
            ['c', true],
            ['b', true],
            ['y1', false],
        ]));
    });

    test('moves dragged entry after its new predecessor when dragging downward', () => {
        const promptOrder = makeOrder([
            ['a', true],
            ['x1', true],
            ['x2', false],
            ['b', true],
            ['y1', true],
            ['c', false],
        ]);

        const result = applyFilteredPromptDrag({
            promptOrder,
            groups: [],
            visibleIdsAfterDrag: ['b', 'a', 'c'],
            draggedId: 'a',
        });

        expect(result.changed).toBe(true);
        expect(result.promptOrder).toEqual(makeOrder([
            ['x1', true],
            ['x2', false],
            ['b', true],
            ['a', true],
            ['y1', true],
            ['c', false],
        ]));
    });

    test('supports dragging to the first and last filtered positions', () => {
        const promptOrder = makeOrder([
            ['a', true],
            ['x1', true],
            ['b', true],
            ['y1', true],
            ['c', true],
        ]);

        const toTop = applyFilteredPromptDrag({
            promptOrder,
            groups: [],
            visibleIdsAfterDrag: ['c', 'a', 'b'],
            draggedId: 'c',
        });
        expect(toTop.changed).toBe(true);
        expect(toTop.promptOrder.map(e => e.identifier)).toEqual(['c', 'a', 'x1', 'b', 'y1']);

        const toBottom = applyFilteredPromptDrag({
            promptOrder,
            groups: [],
            visibleIdsAfterDrag: ['b', 'c', 'a'],
            draggedId: 'a',
        });
        expect(toBottom.changed).toBe(true);
        expect(toBottom.promptOrder.map(e => e.identifier)).toEqual(['x1', 'b', 'y1', 'c', 'a']);
    });

    test('distinguishes which of two visible entries was dragged so the anchor stays in place', () => {
        const promptOrder = makeOrder([
            ['a', true],
            ['x1', true],
            ['x2', true],
            ['b', true],
        ]);

        const dragBUp = applyFilteredPromptDrag({
            promptOrder,
            groups: [],
            visibleIdsAfterDrag: ['b', 'a'],
            draggedId: 'b',
        });
        expect(dragBUp.promptOrder.map(e => e.identifier)).toEqual(['b', 'a', 'x1', 'x2']);

        const dragADown = applyFilteredPromptDrag({
            promptOrder,
            groups: [],
            visibleIdsAfterDrag: ['b', 'a'],
            draggedId: 'a',
        });
        expect(dragADown.promptOrder.map(e => e.identifier)).toEqual(['x1', 'x2', 'b', 'a']);
    });

    test('reorders within a group while preserving hidden members and unrelated groups', () => {
        const promptOrder = makeOrder([
            ['a', true],
            ['x', true],
            ['b', true],
            ['h1', true],
            ['h2', false],
        ]);
        const groups = [
            { id: 'g1', parentId: null, identifiers: ['a', 'x', 'b'] },
            { id: 'g2', parentId: null, identifiers: ['h1', 'h2'] },
        ];

        const result = applyFilteredPromptDrag({
            promptOrder,
            groups,
            visibleIdsAfterDrag: ['b', 'a'],
            draggedId: 'b',
        });

        expect(result.changed).toBe(true);
        expect(result.promptOrder.map(e => e.identifier)).toEqual(['b', 'a', 'x', 'h1', 'h2']);
        expect(result.groupIdentifiersById.get('g1')).toEqual(['b', 'a', 'x']);
        expect(result.groupIdentifiersById.get('g2')).toEqual(['h1', 'h2']);
    });

    test('updates group membership to match target anchor on cross-group drag while leaving unrelated groups intact', () => {
        const promptOrder = makeOrder([
            ['a', true],
            ['b', true],
            ['u1', true],
            ['c', true],
            ['d', true],
            ['h1', true],
            ['h2', true],
        ]);
        const groups = [
            { id: 'g1', parentId: null, identifiers: ['a', 'b'] },
            { id: 'g2', parentId: null, identifiers: ['c', 'd'] },
            { id: 'g3', parentId: null, identifiers: ['h1', 'h2'] },
        ];

        // Ungrouped dragged before member of g1 -> joins g1
        const intoGroup = applyFilteredPromptDrag({
            promptOrder,
            groups,
            visibleIdsAfterDrag: ['u1', 'b', 'd'],
            draggedId: 'u1',
        });
        expect(intoGroup.promptOrder.map(e => e.identifier)).toEqual(['a', 'u1', 'b', 'c', 'd', 'h1', 'h2']);
        expect(intoGroup.groupIdentifiersById.get('g1')).toEqual(['a', 'u1', 'b']);
        expect(intoGroup.groupIdentifiersById.get('g2')).toEqual(['c', 'd']);
        expect(intoGroup.groupIdentifiersById.get('g3')).toEqual(['h1', 'h2']);

        // Member of g1 dragged after ungrouped u1 -> leaves g1
        const outOfGroup = applyFilteredPromptDrag({
            promptOrder,
            groups,
            visibleIdsAfterDrag: ['u1', 'b', 'd'],
            draggedId: 'b',
        });
        expect(outOfGroup.promptOrder.map(e => e.identifier)).toEqual(['a', 'u1', 'b', 'c', 'd', 'h1', 'h2']);
        expect(outOfGroup.groupIdentifiersById.get('g1')).toEqual(['a']);
        expect(outOfGroup.groupIdentifiersById.get('g2')).toEqual(['c', 'd']);
        expect(outOfGroup.groupIdentifiersById.get('g3')).toEqual(['h1', 'h2']);

        // Member of g2 dragged upward before ungrouped u1 (between g1 and u1) -> lands ungrouped without mutating g1
        const betweenGroupAndUngrouped = applyFilteredPromptDrag({
            promptOrder,
            groups,
            visibleIdsAfterDrag: ['b', 'd', 'u1'],
            draggedId: 'd',
        });
        expect(betweenGroupAndUngrouped.promptOrder.map(e => e.identifier)).toEqual(['a', 'b', 'd', 'u1', 'c', 'h1', 'h2']);
        expect(betweenGroupAndUngrouped.groupIdentifiersById.get('g1')).toEqual(['a', 'b']);
        expect(betweenGroupAndUngrouped.groupIdentifiersById.get('g2')).toEqual(['c']);
        expect(betweenGroupAndUngrouped.groupIdentifiersById.get('g3')).toEqual(['h1', 'h2']);

        // Member of g2 dragged upward before member of g1 -> moves from g2 into g1 to preserve g1 contiguity
        const betweenGroups = applyFilteredPromptDrag({
            promptOrder,
            groups,
            visibleIdsAfterDrag: ['d', 'b', 'u1'],
            draggedId: 'd',
        });
        expect(betweenGroups.promptOrder.map(e => e.identifier)).toEqual(['a', 'd', 'b', 'u1', 'c', 'h1', 'h2']);
        expect(betweenGroups.groupIdentifiersById.get('g1')).toEqual(['a', 'd', 'b']);
        expect(betweenGroups.groupIdentifiersById.get('g2')).toEqual(['c']);
        expect(betweenGroups.groupIdentifiersById.get('g3')).toEqual(['h1', 'h2']);
    });

    test('maintains nested parent and child group contiguity', () => {
        const promptOrder = makeOrder([
            ['p1', true],
            ['c1', true],
            ['c2', true],
            ['p2', true],
            ['u1', true],
        ]);
        const groups = [
            { id: 'parent', parentId: null, identifiers: ['p1', 'p2'] },
            { id: 'child', parentId: 'parent', identifiers: ['c1', 'c2'] },
        ];

        const intoChild = applyFilteredPromptDrag({
            promptOrder,
            groups,
            visibleIdsAfterDrag: ['u1', 'c1'],
            draggedId: 'u1',
        });
        expect(intoChild.promptOrder.map(e => e.identifier)).toEqual(['p1', 'u1', 'c1', 'c2', 'p2']);
        expect(intoChild.groupIdentifiersById.get('parent')).toEqual(['p1', 'p2']);
        expect(intoChild.groupIdentifiersById.get('child')).toEqual(['u1', 'c1', 'c2']);

        const intoParentDirect = applyFilteredPromptDrag({
            promptOrder,
            groups,
            visibleIdsAfterDrag: ['u1', 'p2'],
            draggedId: 'u1',
        });
        expect(intoParentDirect.promptOrder.map(e => e.identifier)).toEqual(['p1', 'c1', 'c2', 'u1', 'p2']);
        expect(intoParentDirect.groupIdentifiersById.get('parent')).toEqual(['p1', 'u1', 'p2']);
        expect(intoParentDirect.groupIdentifiersById.get('child')).toEqual(['c1', 'c2']);
    });

    test('preserves all groups even when a search query matches every entry in prompt_order', () => {
        const promptOrder = makeOrder([
            ['a', true],
            ['b', true],
            ['c', true],
            ['d', true],
        ]);
        const groups = [
            { id: 'g1', parentId: null, identifiers: ['a', 'b'] },
            { id: 'g2', parentId: null, identifiers: ['c', 'd'] },
        ];

        const result = applyFilteredPromptDrag({
            promptOrder,
            groups,
            visibleIdsAfterDrag: ['b', 'a', 'c', 'd'],
            draggedId: 'b',
        });

        expect(result.changed).toBe(true);
        expect(result.promptOrder.map(e => e.identifier)).toEqual(['b', 'a', 'c', 'd']);
        expect(result.groupIdentifiersById.get('g1')).toEqual(['b', 'a']);
        expect(result.groupIdentifiersById.get('g2')).toEqual(['c', 'd']);
    });

    test('returns changed: false when dragged position does not change or inputs are insufficient', () => {
        const promptOrder = makeOrder([
            ['a', true],
            ['b', true],
            ['c', true],
        ]);
        const groups = [{ id: 'g1', parentId: null, identifiers: ['a', 'b'] }];

        expect(applyFilteredPromptDrag({
            promptOrder,
            groups,
            visibleIdsAfterDrag: ['a', 'c'],
            draggedId: 'a',
        }).changed).toBe(false);

        expect(applyFilteredPromptDrag({
            promptOrder,
            groups,
            visibleIdsAfterDrag: ['a'],
            draggedId: 'a',
        }).changed).toBe(false);

        expect(applyFilteredPromptDrag({
            promptOrder,
            groups,
            visibleIdsAfterDrag: ['a', 'c'],
            draggedId: 'missing',
        }).changed).toBe(false);
    });
});
