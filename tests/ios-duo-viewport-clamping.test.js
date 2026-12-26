// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, test } from '@jest/globals';
import { clampPill } from '../public/scripts/extensions/workbench/model/geometry.js';

describe('geometry.clampPill edge cases', () => {
    test('falls back to safe pill dimensions when size.width <= 0 or size.height <= 0', () => {
        expect(clampPill({ right: 5000, bottom: 5000 }, 390, 844, { width: 0, height: 0 })).toEqual({
            right: 186,
            bottom: 798,
        });
        expect(clampPill({ right: 5000, bottom: 5000 }, 390, 844, { width: -80, height: -40 })).toEqual({
            right: 186,
            bottom: 798,
        });
    });

    test('keeps bottom >= 4 and finite when pillH exceeds vh', () => {
        expect(clampPill({ right: 16, bottom: 300 }, 390, 260, { width: 180, height: 420 })).toEqual({
            right: 16,
            bottom: 4,
        });
    });

    test('returns finite coordinates within legal bounds for NaN and Infinity inputs', () => {
        const badCases = [
            clampPill({ right: NaN, bottom: Infinity }, 390, 844, { width: NaN, height: Infinity }),
            clampPill({ right: -Infinity, bottom: undefined }, Infinity, NaN, { width: Infinity, height: -5 }),
            clampPill(null, 0, -100, null),
        ];
        for (const res of badCases) {
            expect(Number.isFinite(res.right)).toBe(true);
            expect(Number.isFinite(res.bottom)).toBe(true);
            expect(res.right).toBeGreaterThanOrEqual(4);
            expect(res.bottom).toBeGreaterThanOrEqual(4);
        }
    });
});
