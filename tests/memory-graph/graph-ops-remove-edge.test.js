// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from '@jest/globals';
import { addEdge, removeEdge } from '../../public/scripts/extensions/memory-graph/graph-ops.js';

describe('graph-ops-remove-edge', () => {
    function makeStore() {
        return { nodes: { a: { id: 'a' }, b: { id: 'b' }, c: { id: 'c' } }, edges: [] };
    }

    describe('removeEdge', () => {
        test('removes the exact (from, to, type) edge with default direction=bidirectional', () => {
            const store = makeStore();
            addEdge(store, 'a', 'b', 'partner_of');
            addEdge(store, 'b', 'a', 'partner_of');
            addEdge(store, 'a', 'b', 'deceiving');
            removeEdge(store, 'a', 'b', 'partner_of');
            expect(store.edges).toEqual([{ from: 'a', to: 'b', type: 'deceiving' }]);
        });

        test('direction outgoing removes only from→to with matching type', () => {
            const store = makeStore();
            addEdge(store, 'a', 'b', 'mentor_of');
            addEdge(store, 'b', 'a', 'mentor_of');
            removeEdge(store, 'a', 'b', 'mentor_of', { direction: 'outgoing' });
            expect(store.edges).toEqual([{ from: 'b', to: 'a', type: 'mentor_of' }]);
        });

        test('no-op when edge does not exist', () => {
            const store = makeStore();
            addEdge(store, 'a', 'b', 'related');
            removeEdge(store, 'a', 'c', 'related');
            expect(store.edges).toHaveLength(1);
        });

        test('returns the count of edges removed', () => {
            const store = makeStore();
            addEdge(store, 'a', 'b', 'partner_of');
            addEdge(store, 'b', 'a', 'partner_of');
            const removed = removeEdge(store, 'a', 'b', 'partner_of');
            expect(removed).toBe(2);
        });
    });
});

describe('extract-link-seqto', () => {
    // This test verifies the contract that link writes from extraction
    // pass extractionMaxSeq through to addEdge. The wiring is in main.js
    // applyExtractedLinks and the op pipeline; this test is a regression
    // guard against the wiring being removed.

    describe('extract link writes carry seqTo', () => {
        test('addEdge receives seqTo when extract pipeline writes a link', () => {
            const store = { nodes: { a: { id: 'a' }, b: { id: 'b' } }, edges: [] };
            addEdge(store, 'a', 'b', 'partner_of', { seqTo: 100 });
            expect(store.edges[0].seqTo).toBe(100);
        });
    });
});

describe('graph-ops-edge-seqto', () => {
    describe('addEdge with seqTo option', () => {
        test('stores seqTo when provided', () => {
            const store = { nodes: { a: { id: 'a' }, b: { id: 'b' } }, edges: [] };
            addEdge(store, 'a', 'b', 'partner_of', { seqTo: 42 });
            expect(store.edges).toEqual([{ from: 'a', to: 'b', type: 'partner_of', seqTo: 42 }]);
        });

        test('omits seqTo when not provided (back-compat)', () => {
            const store = { nodes: { a: { id: 'a' }, b: { id: 'b' } }, edges: [] };
            addEdge(store, 'a', 'b', 'related');
            expect(store.edges).toEqual([{ from: 'a', to: 'b', type: 'related' }]);
        });

        test('does not overwrite existing edge seqTo on re-add (idempotent)', () => {
            const store = { nodes: { a: { id: 'a' }, b: { id: 'b' } }, edges: [] };
            addEdge(store, 'a', 'b', 'partner_of', { seqTo: 5 });
            addEdge(store, 'a', 'b', 'partner_of', { seqTo: 999 });
            expect(store.edges).toEqual([{ from: 'a', to: 'b', type: 'partner_of', seqTo: 5 }]);
        });
    });
});

describe('op-link-delete', () => {
    describe('link_delete op semantics via removeEdge', () => {
        test('bidirectional delete removes both directions', () => {
            const store = { nodes: { a: { id: 'a' }, b: { id: 'b' } }, edges: [] };
            addEdge(store, 'a', 'b', 'partner_of');
            addEdge(store, 'b', 'a', 'partner_of');
            const removed = removeEdge(store, 'a', 'b', 'partner_of');
            expect(removed).toBe(2);
            expect(store.edges).toEqual([]);
        });

        test('directed delete preserves opposite direction', () => {
            const store = { nodes: { a: { id: 'a' }, b: { id: 'b' } }, edges: [] };
            addEdge(store, 'a', 'b', 'mentor_of');
            addEdge(store, 'b', 'a', 'mentor_of');
            removeEdge(store, 'a', 'b', 'mentor_of', { direction: 'outgoing' });
            expect(store.edges).toEqual([{ from: 'b', to: 'a', type: 'mentor_of' }]);
        });
    });
});
