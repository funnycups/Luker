// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect } from '@jest/globals';
import {
    ensureSortableHandleClassBatching,
    resolveSortableAppendTarget,
    formatLogitBiasDragTitle,
} from '../../public/scripts/lib/sortable-helpers.js';

describe('sortable-helpers', () => {
    describe('ensureSortableHandleClassBatching', () => {
        test('patches ui.sortable.prototype once and batches handle class updates', () => {
            const addCalls = [];
            const removeCalls = [];

            const makeJQuery = () => {
                const $fn = (nodes) => ({
                    length: nodes.length,
                    nodes,
                });
                $fn.ui = {
                    sortable: {
                        prototype: {
                            _setHandleClassName() {
                                throw new Error('original unbatched method must be replaced');
                            },
                        },
                    },
                };
                return $fn;
            };

            const $fn = makeJQuery();
            expect(ensureSortableHandleClassBatching($fn)).toBe(true);
            const patched = $fn.ui.sortable.prototype._setHandleClassName;
            // Second call is idempotent and keeps the patched function.
            expect(ensureSortableHandleClassBatching($fn)).toBe(true);
            expect($fn.ui.sortable.prototype._setHandleClassName).toBe(patched);

            const handleA = { id: 'a' };
            const handleB = { id: 'b' };
            const staleHandle = { id: 'stale' };

            const fakeInstance = {
                items: [
                    {
                        instance: { options: { handle: '.drag-handle' } },
                        item: { find: () => [handleA] },
                    },
                    {
                        instance: { options: { handle: '.drag-handle' } },
                        item: { find: () => [handleA, handleB] },
                    },
                ],
                element: {
                    find: () => [staleHandle],
                },
                _removeClass(nodes, cls) {
                    removeCalls.push({ nodes, cls });
                },
                _addClass(wrapped, cls) {
                    addCalls.push({ nodes: wrapped.nodes, cls });
                },
            };

            patched.call(fakeInstance);

            expect(removeCalls).toEqual([{ nodes: [staleHandle], cls: 'ui-sortable-handle' }]);
            expect(addCalls).toEqual([{ nodes: [handleA, handleB], cls: 'ui-sortable-handle' }]);

            // No-op when existing handles already match in order.
            fakeInstance.element.find = () => [handleA, handleB];
            patched.call(fakeInstance);
            expect(removeCalls).toHaveLength(1);
            expect(addCalls).toHaveLength(1);
        });

        test('returns false cleanly when jQuery UI sortable is unavailable', () => {
            expect(ensureSortableHandleClassBatching({})).toBe(false);
        });
    });

    describe('resolveSortableAppendTarget', () => {
        test('prefers enclosing dialog over document.body so helpers stay in top layer', () => {
            const fakeDialog = { tagName: 'DIALOG' };
            const listInDialog = { closest: (sel) => (sel === 'dialog' ? fakeDialog : null) };
            expect(resolveSortableAppendTarget(listInDialog)).toBe(fakeDialog);

            const plainList = { closest: () => null };
            expect(resolveSortableAppendTarget(plainList)).toBeUndefined();
        });
    });

    describe('formatLogitBiasDragTitle', () => {
        test('formats text and bias value cleanly with sensible fallbacks', () => {
            expect(formatLogitBiasDragTitle('dragon', -10)).toBe('dragon (-10)');
            expect(formatLogitBiasDragTitle('  [123, 456]  ', '5')).toBe('[123, 456] (5)');
            expect(formatLogitBiasDragTitle('ember', '')).toBe('ember');
            expect(formatLogitBiasDragTitle('', -25)).toBe('Logit Bias (-25)');
            expect(formatLogitBiasDragTitle('   ', '')).toBe('Logit Bias');
        });
    });
});
