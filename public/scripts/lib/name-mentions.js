// Variation selectors and the keycap mark belong to an emoji, not to a word.
const WORD_CHAR = '(?![\\uFE00-\\uFE0F\\u20E3])[\\p{L}\\p{M}\\p{N}_]';
// Scripts written without spaces between words, plus Hangul, where particles are attached to the name.
const UNSPACED_SCRIPT = '[\\p{scx=Hani}\\p{scx=Hira}\\p{scx=Kana}\\p{scx=Hang}\\p{scx=Thai}\\p{scx=Laoo}\\p{scx=Khmr}\\p{scx=Mymr}]';
const UNSPACED_CHAR = `(?=${WORD_CHAR})${UNSPACED_SCRIPT}`;
const SPACED_CHAR = `(?!${UNSPACED_SCRIPT})${WORD_CHAR}`;

const WORDS_REGEX = new RegExp(`(?:${UNSPACED_CHAR})+|(?:${SPACED_CHAR})+`, 'gu');
const UNSPACED_REGEX = new RegExp(UNSPACED_CHAR, 'u');
const SPACED_REGEX = new RegExp(SPACED_CHAR, 'u');

/**
 * Extracts words from a string. Text in a script without spaces is one word up to the next space,
 * punctuation mark or letter of another script.
 * @param {string} value The string to extract words from.
 * @returns {string[]} The extracted words in lower case.
 * @example
 * extractAllWords('Hello, world!'); // ['hello', 'world']
 */
export function extractAllWords(value) {
    return value ? String(value).normalize().toLowerCase().match(WORDS_REGEX) ?? [] : [];
}

/**
 * Checks that a word of a name is not just a part of a longer word in the text.
 * @param {string} text Text that contains the word
 * @param {string} word Word found in the text
 * @param {number} start Index of the word in the text
 * @returns {boolean} Whether the word counts as a mention
 */
function isMention(text, word, start) {
    let partOfWord = SPACED_REGEX;
    if (/^\w+$/.test(word)) {
        partOfWord = /\w/;
    } else if (UNSPACED_REGEX.test(word)) {
        // These scripts do not show where a word ends. Longer names are distinct enough to be found anywhere,
        // but a single character is a part of many ordinary words, so it has to stand alone.
        if (!/^.\p{M}*$/u.test(word)) {
            return true;
        }
        partOfWord = UNSPACED_REGEX;
    }
    return !partOfWord.test(text[start - 1] ?? '') && !partOfWord.test(text[start + word.length] ?? '');
}

/**
 * Finds the names that are mentioned in a text. Any word of a name is enough.
 * If several names have the same word, it stands for the first of them.
 * @param {string} text Text to search
 * @param {string[]} names Names to look for
 * @param {string} [excludedName] Name that is not returned. It still counts when names overlap.
 * @returns {number[]} Indexes of the mentioned names, in the order of their first mention
 */
export function findMentionedNames(text, names, excludedName) {
    const owners = new Map();
    const addWords = (name, index) => {
        for (const word of extractAllWords(name)) {
            if (!owners.has(word)) {
                owners.set(word, index);
            }
        }
    };
    names.forEach((name, index) => {
        if (name !== excludedName) {
            addWords(name, index);
        }
    });
    addWords(excludedName, -1);

    const haystack = text.normalize().toLowerCase();
    const mentions = [];
    // Longest first, because a mention of 安娜贝尔 is not a mention of 安娜.
    for (const word of [...owners.keys()].sort((a, b) => b.length - a.length)) {
        for (let start = haystack.indexOf(word); start !== -1; start = haystack.indexOf(word, start + 1)) {
            const end = start + word.length;
            if (isMention(haystack, word, start) && !mentions.some(other => other.start <= start && end <= other.end)) {
                mentions.push({ start, end, index: owners.get(word) });
            }
        }
    }
    mentions.sort((a, b) => a.start - b.start);
    return [...new Set(mentions.map(mention => mention.index))].filter(index => index !== -1);
}
