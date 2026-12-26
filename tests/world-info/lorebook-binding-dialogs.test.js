// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, test } from '@jest/globals';
import { computePrimarySwap } from '../../public/scripts/world-info/lorebook-binding-dialogs.js';

describe('computePrimarySwap', () => {
    test('swaps target extra into primary and demotes existing primary without losing books', () => {
        expect(computePrimarySwap('BookA', 'BookB', ['BookB', 'BookC'])).toEqual({
            nextPrimary: 'BookB',
            nextExtras: ['BookC', 'BookA'],
        });
    });

    test('sets primary and removes target when current primary is empty', () => {
        expect(computePrimarySwap('', 'BookB', ['BookB', 'BookC'])).toEqual({
            nextPrimary: 'BookB',
            nextExtras: ['BookC'],
        });
    });

    test('deduplicates extras and avoids duplicating promoted target or demoted primary', () => {
        expect(computePrimarySwap('BookA', 'BookB', ['BookB', 'BookC', 'BookA', 'BookC'])).toEqual({
            nextPrimary: 'BookB',
            nextExtras: ['BookC', 'BookA'],
        });
    });

    test('preserves state when target extra is empty', () => {
        expect(computePrimarySwap('BookA', '   ', ['BookB', 'BookB', ''])).toEqual({
            nextPrimary: 'BookA',
            nextExtras: ['BookB'],
        });
    });
});
