import { describe, expect, test } from '@jest/globals';

import { containsBlacklistedWords } from '../../public/scripts/lib/auto-swipe-blacklist.js';

describe('containsBlacklistedWords', () => {
    const countHits = (text, blacklist) => [1, 2, 3, 4, 5].filter(threshold => containsBlacklistedWords(text, blacklist, threshold)).length;

    test.each([
        ['ASCII word', 'shivers', 'It sent Shivers down her spine.', 1],
        ['ASCII word inside a longer word', 'shiver', 'It sent shivers and snake_shiver, shiver2 down.', 0],
        ['ASCII phrase', 'down her spine', 'Shivers ran down her spine.', 1],
        ['ASCII word next to a script without spaces', 'OK', '他说OK了', 1],
        ['ASCII word at the end of an accented word', 'clair', 'An éclair, please.', 0],
        ['hyphen', 'well-known', 'A well-known, well-knownish fact.', 1],
        ['regex characters', '*smirks*', '*smirks* Hello *smirks*', 2],
        ['regex characters next to words', '*smirks*', 'She*smirks*again', 1],
        ['unbalanced bracket', '(OOC', 'Sure (OOC: done)', 1],
        ['unbalanced bracket that is absent', '(OOC', 'plain text', 0],
        ['regex wildcard', 'a.b', 'axb', 0],
        ['trailing punctuation', 'well...', 'Well... I guess so', 1],
        ['word next to an emoji', 'shiver', '❤️shiver, 1️⃣shiver❤️', 2],
        ['accent at the end', 'café', 'They met at the CAFÉ, not the cafés.', 1],
        ['accent sent as a combining mark', 'café', 'They met at the cafe\u0301.', 1],
        ['accent listed as a combining mark', 'cafe\u0301', 'They met at the café.', 1],
        ['Cyrillic word', 'мурашки', 'По спине пробежали Мурашки.', 1],
        ['Cyrillic word inside a longer word', 'мир', 'мировой мир', 1],
        ['Chinese word', '不由自主', '她不由自主地笑了。', 1],
        ['Japanese word', 'スーパー', '昨日スーパーに行った。', 1],
        ['Korean word with a particle', '소름', '소름이 돋았다.', 1],
        ['Thai word', 'ยิ้ม', 'เธอยิ้มให้เขา', 1],
    ])('counts a listed word: %s', (_label, entry, text, count) => {
        expect(countHits(text, [entry])).toBe(count);
    });

    test('adds up the hits of all entries and ignores entries that are not text', () => {
        const blacklist = ['', '  ', null, 7, 'she', 'shepherdess', '(OOC', '嘴角'];
        const text = 'The shepherd and the shepherdess said she was done (OOC). 她嘴角上扬';

        expect(countHits(text, blacklist)).toBe(4);
    });

    test.each([[[]], [['']], [['   ', null, undefined]]])('never matches when the list has no words: %j', (blacklist) => {
        expect(countHits('any text', blacklist)).toBe(0);
    });
});
