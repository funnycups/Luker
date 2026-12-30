// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeAll, beforeEach } from '@jest/globals';

import {
    formatDuration,
    formatTime,
    formatTokens,
    hashString,
    initialOf,
    relativeTime,
    truncate,
} from '../../public/scripts/lens-shared/util.js';
import { registerLensSharedLocaleData } from '../../public/scripts/lens-shared/locale-data.js';

const table = {};

beforeAll(() => {
    globalThis.Luker = { getContext: () => ({ translate: (text) => table[text] ?? text }) };
});

beforeEach(() => {
    for (const key of Object.keys(table)) delete table[key];
});

describe('lens-shared util', () => {
    test('formatTime includes seconds unless told otherwise', () => {
        const date = new Date(2026, 0, 2, 3, 4, 5);
        expect(formatTime(date)).toBe('03:04:05');
        expect(formatTime(date, { seconds: false })).toBe('03:04');
        expect(formatTime('not a date')).toBe('');
    });

    test('formatTokens scales', () => {
        expect(formatTokens(950)).toBe('950');
        expect(formatTokens(1234)).toBe('1.2k');
        expect(formatTokens(15300)).toBe('15k');
        expect(formatTokens(2400000)).toBe('2.4M');
    });

    test('formatDuration', () => {
        expect(formatDuration(250)).toBe('250ms');
        expect(formatDuration(1500)).toBe('1.5s');
        expect(formatDuration(-1)).toBe('—');
    });

    test('hashString is stable and initialOf upper-cases', () => {
        expect(hashString('abc')).toBe(hashString('abc'));
        expect(hashString('abc')).not.toBe(hashString('abd'));
        expect(initialOf('  zoe')).toBe('Z');
        expect(initialOf('')).toBe('?');
        expect(truncate('abcdef', 4)).toBe('abc…');
    });

    test('relativeTime translates through active locale table and substitutes numeric placeholders', () => {
        const now = new Date(2026, 5, 15, 12, 0, 0).getTime();
        expect(relativeTime(0, now)).toBe('');
        expect(relativeTime(now - 1000, now).length).toBeGreaterThan(0);
        expect(relativeTime(now - 5 * 60e3, now)).toContain('5');
        table['${0} days ago'] = 'LOCALIZED_${0}_DAYS';
        expect(relativeTime(now - 3 * 86400e3, now)).toBe('LOCALIZED_3_DAYS');
    });
});

describe('lens-shared locale-data contract', () => {
    test('registers matching zh-cn and zh-tw keys without unescaped semicolons', () => {
        const captured = {};
        registerLensSharedLocaleData((locale, data) => {
            captured[locale] = data;
        });

        expect(Object.keys(captured)).toEqual(['zh-cn', 'zh-tw']);
        const cnKeys = Object.keys(captured['zh-cn']).sort();
        const twKeys = Object.keys(captured['zh-tw']).sort();
        expect(cnKeys).toEqual(twKeys);

        for (const key of cnKeys) {
            expect(key.replace(/\\;/g, '')).not.toContain(';');
        }
    });
});
