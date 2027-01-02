// tests/lib/name-mentions.test.js
import { describe, test, expect } from '@jest/globals';
import { extractAllWords, findMentionedNames } from '../../public/scripts/lib/name-mentions.js';

describe('lib/name-mentions', () => {
    test.each([
        ['Hello, world! snake_case x2', ['hello', 'world', 'snake_case', 'x2']],
        ['Mary-Jane O\'Brien', ['mary', 'jane', 'o', 'brien']],
        ['Zoë E\u0301ric', ['zoë', 'éric']],
        ['Анна-Мария', ['анна', 'мария']],
        ['爱丽丝·卡罗尔', ['爱丽丝', '卡罗尔']],
        ['小明和Alice酱', ['小明和', 'alice', '酱']],
        ['  ...  ', []],
        ['', []],
        [null, []],
        [undefined, []],
        [42, ['42']],
    ])('extractAllWords(%j)', (text, words) => {
        expect(extractAllWords(text)).toEqual(words);
    });

    test.each([
        // ASCII names match whole words, whatever script is next to them
        ['Hey ALICE, what now?', ['Bob', 'Alice'], ['Alice']],
        ['Bob, then alice and Bob', ['Alice', 'Bob'], ['Bob', 'Alice']],
        ['Malice, Alices, Alice_2', ['Alice'], []],
        ['Where is John?', ['John Smith', 'John Doe'], ['John Smith']],
        ['Mary said so', ['Mary-Jane', 'Jane'], ['Mary-Jane']],
        ['让Alice说', ['Alice'], ['Alice']],
        ['ואלה Alice וBob', ['Alice', 'Bob'], ['Alice', 'Bob']],
        // letters outside ASCII are a part of the word
        ['Hey Éric!', ['Ric', 'Éric'], ['Éric']],
        ['No, I\'m fine, I\'ve eaten', ['Noël', 'Måns', 'Ève'], []],
        ['noël et JOSE\u0301', ['José García', 'Noël'], ['Noël', 'José García']],
        ['Привет, АННА!', ['Борис', 'Анна'], ['Анна']],
        ['Это Аннамария', ['Анна'], []],
        // scripts without spaces, and Hangul with its particles
        ['爱丽丝你怎么看？鲍勃呢', ['鲍勃', '爱丽丝', '卡罗尔'], ['爱丽丝', '鲍勃']],
        ['昨日アリスに会った', ['アリス'], ['アリス']],
        ['민수야, 안녕', ['지은', '민수'], ['민수']],
        ['ถามนิดาสิ', ['นิดา'], ['นิดา']],
        ['安娜贝尔来了', ['安娜', '安娜贝尔'], ['安娜贝尔']],
        ['安娜贝尔和安娜', ['安娜', '安娜贝尔'], ['安娜贝尔', '安娜']],
        // a single character is a mention only when it stands alone
        ['丹，你怎么看？', ['丹'], ['丹']],
        ['问问 丹', ['丹'], ['丹']],
        ['他在炼丹', ['丹'], []],
        ['ปูนแห้ง', ['ปู'], []],
        // the invisible part of an emoji is not a word
        ['Thanks everyone ❤️ 1️⃣', ['Luna ❤️', 'Dice 2️⃣'], []],
        ['❤️Noël!', ['Noël'], ['Noël']],
        // nothing to find
        ['', ['Alice', '爱丽丝'], []],
        ['Alice', ['', null, '...'], []],
    ])('findMentionedNames(%j, %j)', (text, names, expected) => {
        expect(findMentionedNames(text, names).map(index => names[index])).toEqual(expected);
    });

    test.each([
        ['安娜贝尔笑了笑。', ['安娜', '安娜贝尔'], '安娜贝尔', []],
        ['安娜贝尔看着安娜。', ['安娜', '安娜贝尔'], '安娜贝尔', ['安娜']],
        ['John, Smith and Alice', ['John Smith', 'John Doe', 'Alice'], 'John Smith', ['John Doe', 'Alice']],
        ['Alice', ['Alice'], false, ['Alice']],
    ])('findMentionedNames(%j, %j) without %j', (text, names, excludedName, expected) => {
        expect(findMentionedNames(text, names, excludedName).map(index => names[index])).toEqual(expected);
    });
});
