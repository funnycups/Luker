import { describe, expect, test } from '@jest/globals';

import {
    addMessageCounts,
    calculateTotalStats,
    ensureCharacterStats,
    getCharacterStatsKey,
    getMessageCounts,
    LEGACY_NO_CHAT_TIMESTAMP,
    mergeCharacterStats,
    normalizeStats,
} from '../../public/scripts/lib/character-stats.js';

describe('character statistics', () => {
    test.each([
        ['Alice.png', 'Alice'],
        ['Alice.PNG', 'Alice'],
        ['Dr. Alice', 'Dr. Alice'],
        ['timestamp.png', 'timestamp.png'],
        ['Alice.png.png', 'Alice.png.png'],
    ])('the key of %s is %s', (avatar, key) => {
        expect(getCharacterStatsKey(avatar)).toBe(key);
    });

    test('normalizing merges avatar keys into the character entry, whichever comes first', () => {
        const real = { user_msg_count: 7, user_word_count: 30, date_first_chat: 500, date_last_chat: 900 };
        const zeroed = { user_msg_count: 0, user_word_count: 40, date_first_chat: 0, date_last_chat: 950 };
        const merged = { user_msg_count: 7, user_word_count: 40, date_first_chat: 500, date_last_chat: 950 };
        for (const stats of [{ Alice: real, 'Alice.png': zeroed }, { 'Alice.png': zeroed, Alice: real }, { 'Alice.png': real, Alice: null, 'Alice.PNG': zeroed }]) {
            expect(normalizeStats({ timestamp: 123, ...stats })).toEqual({ timestamp: 123, Alice: merged });
        }
    });

    test('normalizing keeps colliding names apart and can run again', () => {
        const stats = { timestamp: 123, 'timestamp.png': { user_msg_count: 1 }, 'Bob.png': { user_msg_count: 2 }, 'Eve.png.png': { user_msg_count: 3 } };
        const normalized = { timestamp: 123, 'timestamp.png': { user_msg_count: 1 }, Bob: { user_msg_count: 2 }, 'Eve.png.png': { user_msg_count: 3 } };
        expect(normalizeStats(stats)).toEqual(normalized);
        expect(normalizeStats(normalized)).toEqual(normalized);
        expect(normalizeStats(null)).toEqual({});
    });

    test('the date that used to mean "no chat yet" becomes 0 wherever it is read', () => {
        expect(LEGACY_NO_CHAT_TIMESTAMP).toBe(new Date('9999-12-31T23:59:59.999Z').getTime());
        const legacy = Object.freeze({ user_msg_count: 0, date_first_chat: LEGACY_NO_CHAT_TIMESTAMP });
        const empty = { user_msg_count: 0, date_first_chat: 0 };
        const chatted = { user_msg_count: 1, date_first_chat: 1000 };

        expect(normalizeStats({ Alice: legacy, Bob: chatted, Eve: { user_msg_count: 2 } })).toEqual({ Alice: empty, Bob: chatted, Eve: { user_msg_count: 2 } });
        for (const [other, merged] of [[legacy, empty], [empty, empty], [chatted, chatted]]) {
            expect(mergeCharacterStats(legacy, other)).toEqual(merged);
            expect(mergeCharacterStats(other, legacy)).toEqual(merged);
            expect(normalizeStats({ 'Alice.png': legacy, Alice: other })).toEqual({ Alice: merged });
        }
        expect(calculateTotalStats({ Alice: legacy, Bob: legacy }).date_first_chat).toBe(0);
        expect(calculateTotalStats({ Alice: legacy, Bob: chatted, Eve: legacy }).date_first_chat).toBe(1000);
    });

    test('a new entry is attached to the document and counts the first message', () => {
        const stats = { timestamp: 123 };
        const { entry, created } = ensureCharacterStats(stats, 'Alice.png', 'Hello there');
        expect(created).toBe(true);
        expect(stats).toEqual({ timestamp: 123, Alice: entry });
        expect(entry).toMatchObject({ user_msg_count: 0, non_user_msg_count: 0, non_user_word_count: 2, date_first_chat: 0 });
        expect(ensureCharacterStats(stats, 'Alice.png', 'Hello there')).toEqual({ entry, created: false });

        // Names found on Object.prototype are ordinary character names.
        for (const name of ['constructor', '__proto__']) {
            expect(ensureCharacterStats(stats, `${name}.png`, '')).toMatchObject({ created: true, entry: { user_msg_count: 0 } });
            expect(ensureCharacterStats(stats, `${name}.png`, '').created).toBe(false);
            expect(Object.keys(JSON.parse(JSON.stringify(stats)))).toContain(name);
        }
    });

    test.each([[0], [-1], [null], [undefined], [LEGACY_NO_CHAT_TIMESTAMP]])('a first chat date of %s is unset until the first message', date => {
        const entry = { user_msg_count: 0, date_first_chat: date };
        addMessageCounts(entry, getMessageCounts({ is_user: true, mes: 'Hello there' }, 'user', ''), 1000);
        // Counters missing from older entries start at zero.
        expect(entry).toEqual({ total_gen_time: 0, user_msg_count: 1, user_word_count: 2, total_swipe_count: 0, date_first_chat: 1000, date_last_chat: 1000 });
        addMessageCounts(entry, getMessageCounts({ is_user: true, mes: 'Again' }, 'user', ''), 2000);
        expect(entry).toMatchObject({ user_msg_count: 2, user_word_count: 3, date_first_chat: 1000, date_last_chat: 2000 });
    });

    test('message counts separate authors, swipes and continued messages', () => {
        const reply = { is_user: false, mes: 'one two three', gen_started: '2026-01-01T00:00:00.000Z', gen_finished: '2026-01-01T00:00:02.000Z' };
        expect(getMessageCounts(reply, 'normal', '')).toEqual({ total_gen_time: 2000, non_user_msg_count: 1, non_user_word_count: 3, total_swipe_count: 0 });
        expect(getMessageCounts(reply, 'swipe', '')).toMatchObject({ non_user_msg_count: 1, total_swipe_count: 1 });
        for (const type of ['append', 'continue', 'appendFinal']) {
            const addedWords = (oldMessage, mes) => getMessageCounts({ ...reply, mes }, type, oldMessage).non_user_word_count;
            expect(getMessageCounts(reply, type, 'one')).toMatchObject({ non_user_msg_count: 0, non_user_word_count: 2, total_swipe_count: 0 });
            // Text before the continuation counts the same way as after it, even without any words.
            expect(addedWords('', 'one two')).toBe(2);
            expect(addedWords('one,  two...', 'one,  two... three')).toBe(1);
            expect(addedWords('...', '... !?')).toBe(0);
            expect(addedWords('你好', '你好，世界')).toBe(0);
            expect(addedWords('你好', '你好 hello')).toBe(1);
            expect(addedWords(undefined, 'one')).toBe(1);
            expect(addedWords('', undefined)).toBe(0);
        }
    });

    test('totals skip fields that are not entries and dates that are not set', () => {
        expect(calculateTotalStats({
            timestamp: 123,
            broken: null,
            list: [{ user_msg_count: 50 }],
            Alice: { user_msg_count: 2, user_word_count: 5, date_first_chat: 400, date_last_chat: 600 },
            Bob: { user_msg_count: 3, total_gen_time: 'bad', date_first_chat: 0, date_last_chat: 0 },
        })).toEqual({
            total_gen_time: 0,
            user_msg_count: 5,
            non_user_msg_count: 0,
            user_word_count: 5,
            non_user_word_count: 0,
            total_swipe_count: 0,
            date_last_chat: 600,
            date_first_chat: 400,
        });
        expect(calculateTotalStats({ timestamp: 123 })).toMatchObject({ date_first_chat: 0, date_last_chat: 0 });
    });
});
