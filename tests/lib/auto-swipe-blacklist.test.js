import { describe, expect, test } from '@jest/globals';

import { containsBlacklistedWords } from '../../public/scripts/lib/auto-swipe-blacklist.js';

describe('containsBlacklistedWords', () => {
    test.each([
        ['ASCII word', ['shivers'], 'It sent Shivers down her spine.', 1, true],
        ['ASCII word below threshold', ['shivers'], 'It sent Shivers down her spine.', 2, false],
        ['ASCII word inside a longer word', ['shiver'], 'It sent shivers and snake_shiver, shiver2 down.', 1, false],
        ['ASCII phrase', ['down her spine'], 'Shivers ran down her spine.', 1, true],
        ['ASCII word next to a script without spaces', ['OK'], '他说OK了', 1, true],
        ['ASCII word at the end of an accented word', ['clair'], 'An éclair, please.', 1, false],
        ['hyphenated word', ['well-known'], 'A well-known, well-knownish fact.', 1, true],
        ['regex metacharacters repeated', ['*smirks*'], '*smirks* Hello *smirks*', 2, true],
        ['regex metacharacters next to words', ['*smirks*'], 'She*smirks*again', 1, true],
        ['unbalanced bracket', ['(OOC'], 'Sure (OOC: done)', 1, true],
        ['regex wildcard treated literally', ['a.b'], 'axb', 1, false],
        ['trailing punctuation', ['well...'], 'Well... I guess so', 1, true],
        ['word next to emoji and keycap', ['shiver'], '❤️shiver, 1️⃣shiver❤️', 2, true],
        ['accented ending and NFC/NFD equivalence', ['café'], 'They met at the CAFÉ and cafe\u0301, not the cafés.', 2, true],
        ['Cyrillic whole word', ['мир'], 'мировой мир', 1, true],
        ['Chinese substring', ['不由自主'], '她不由自主地笑了。', 1, true],
        ['Japanese katakana with prolonged sound mark', ['スーパー'], '昨日スーパーに行った。', 1, true],
        ['Korean stem with attached particle', ['소름'], '소름이 돋았다.', 1, true],
        ['Thai substring', ['ยิ้ม'], 'เธอยิ้มให้เขา', 1, true],
    ])('matches %s', (_label, blacklist, text, threshold, expected) => {
        expect(containsBlacklistedWords(text, blacklist, threshold)).toBe(expected);
    });

    test('counts overlapping entries longest-first without splitting a single phrase into multiple hits', () => {
        expect(containsBlacklistedWords('Well... I guess', ['well', '...', 'well...'], 2)).toBe(false);
        expect(containsBlacklistedWords('Well... I guess', ['well', '...', 'well...'], 1)).toBe(true);
        expect(containsBlacklistedWords('A well-known fact', ['well-', 'well-known'], 2)).toBe(false);
        expect(containsBlacklistedWords('shiver down her spine', ['shiver', 'down', 'shiver down'], 2)).toBe(false);
    });

    test('sums hits across distinct entries and ignores blank or non-string entries', () => {
        const blacklist = ['', '  ', null, 'she', 'shepherdess', '(OOC', '嘴角'];
        const text = 'The shepherd and the shepherdess said she was done (OOC). 她嘴角上扬';

        expect(containsBlacklistedWords(text, blacklist, 4)).toBe(true);
        expect(containsBlacklistedWords(text, blacklist, 5)).toBe(false);
    });

    test.each([[[]], [['   ', '']]])('returns false when blacklist has no usable entries: %j', (blacklist) => {
        expect(containsBlacklistedWords('any text', blacklist, 1)).toBe(false);
    });
});
