// Scripts written without spaces between words, plus Hangul, where particles are attached to the word.
// A listed word in these scripts is found anywhere in the text.
const UNSPACED_CHAR = '[\\p{scx=Hani}\\p{scx=Hira}\\p{scx=Kana}\\p{scx=Hang}\\p{scx=Thai}\\p{scx=Laoo}\\p{scx=Khmr}\\p{scx=Mymr}]';
// Variation selectors and the keycap mark belong to an emoji, not to a word.
const WORD_CHAR = `(?!${UNSPACED_CHAR}|[\\uFE00-\\uFE0F\\u20E3])[\\p{L}\\p{M}\\p{N}_]`;
const ENDS_WITH_WORD_CHAR = new RegExp(`${WORD_CHAR}$`, 'u');

/**
 * Checks if the text contains enough of the blacklisted words or phrases.
 * Entries are plain text. They match whole words, regardless of case.
 * @param {string} text The text to check
 * @param {string[]} blacklist The list of blacklisted words and phrases. Blank entries are ignored.
 * @param {number} threshold The number of hits that are needed
 * @returns {boolean} Whether the text contains at least that many hits
 */
export function containsBlacklistedWords(text, blacklist, threshold) {
    const entries = [...new Set(
        blacklist
            .filter(entry => typeof entry === 'string' && entry.trim())
            .map(entry => entry.trim().normalize().toLowerCase()),
    )].sort((a, b) => b.length - a.length);
    if (!entries.length) {
        return false;
    }

    const escapeEntry = entry => entry.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
    // Group adjacent word-ending entries so longest-first precedence holds across all entries
    // while sharing a single trailing word-boundary check per run.
    const alternatives = [];
    let wordRun = [];
    const flushWordRun = () => {
        if (wordRun.length) {
            alternatives.push(`(?:${wordRun.join('|')})(?!${WORD_CHAR})`);
            wordRun = [];
        }
    };
    for (const entry of entries) {
        const escaped = escapeEntry(entry);
        if (ENDS_WITH_WORD_CHAR.test(entry)) {
            wordRun.push(escaped);
        } else {
            flushWordRun();
            alternatives.push(escaped);
        }
    }
    flushWordRun();

    // Unlisted words are consumed as whole tokens on the right branch so listed entries never
    // match mid-word while keeping WORD_CHAR expansion minimal.
    const regex = new RegExp(`(${alternatives.join('|')})|(?:${WORD_CHAR})+`, 'giu');
    const hits = [...text.normalize().matchAll(regex)].filter(match => match[1]);
    return hits.length >= threshold;
}
