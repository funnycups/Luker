// SPDX-License-Identifier: AGPL-3.0-or-later

const CHAR_LT = 60; // '<'
const CHAR_GT = 62; // '>'
const CHAR_SLASH = 47; // '/'
const CHAR_BACKTICK = 96; // '`'
const CHAR_TILDE = 126; // '~'
const CHAR_DOUBLE_QUOTE = 34; // '"'
const CHAR_LEFT_GUILLEMET = 0x00AB; // '«'
const CHAR_LEFT_CURLY_QUOTE = 0x201C; // '“'
const CHAR_LEFT_CORNER = 0x300C; // '「'
const CHAR_LEFT_WHITE_CORNER = 0x300E; // '『'
const CHAR_FULLWIDTH_QUOTE = 0xFF02; // '＂'

const SINGLE_WHITESPACE_RE = /\s/;

/**
 * Checks whether `text` at `index` starts with an ASCII case-insensitive `<style`
 * opening tag (`<style>`, `<style ...>`, or `<style/...>`) and returns the exclusive
 * end offset right after its closing `>`, or -1 if no complete opening tag matches.
 *
 * @param {string} text
 * @param {number} index
 * @param {(fromPos: number) => number} findNextGt Monotonic cached search for `'>'`
 * @returns {number}
 */
function matchStyleOpenTagEnd(text, index, findNextGt) {
    if (index + 6 >= text.length) {
        return -1;
    }
    if (text.slice(index + 1, index + 6).toLowerCase() !== 'style') {
        return -1;
    }
    const afterTagName = text.charCodeAt(index + 6);
    if (afterTagName === CHAR_GT) {
        return index + 7;
    }
    if (afterTagName === CHAR_SLASH || SINGLE_WHITESPACE_RE.test(text[index + 6])) {
        const gtIndex = findNextGt(index + 7);
        return gtIndex === -1 ? -1 : gtIndex + 1;
    }
    return -1;
}

/**
 * Wraps single-line quoted spans in `<q>...</q>` tags while skipping `<style...>...</style>`
 * blocks and Markdown code spans/fences (```` ``` ````, `~~~`, `` `` ``, `` ` ``).
 *
 * Uses monotonically advancing delimiter caches so worst-case runtime is strictly O(n)
 * even on adversarial inputs with many unclosed tags, code fences, quotes, or large
 * whitespace runs.
 *
 * @param {string} text Message text (after HTML-tag attribute quote masking if applicable)
 * @returns {string} Text with matched quote pairs wrapped in `<q>...</q>`
 */
export function wrapQuotedText(text) {
    if (typeof text !== 'string' || text.length < 2) {
        return text;
    }

    const len = text.length;
    const styleCloseRe = /<\/style\s*>/gi;
    const lineBreakRe = /[\n\r\u2028\u2029]/g;

    /** @type {Map<string, number>} */
    const nextDelimiterPos = new Map();
    let nextStyleCloseStart = -2;
    let nextStyleCloseEnd = -2;
    let nextLineBreakPos = -2;

    /**
     * Monotonically cached `indexOf` for a fixed delimiter.
     * Callers must pass non-decreasing `fromPos` for a given `delimiter`.
     *
     * @param {string} delimiter
     * @param {number} fromPos
     * @returns {number}
     */
    function findNextDelimiter(delimiter, fromPos) {
        const cached = nextDelimiterPos.get(delimiter);
        if (cached === -1) {
            return -1;
        }
        if (cached !== undefined && cached >= fromPos) {
            return cached;
        }
        const found = text.indexOf(delimiter, fromPos);
        nextDelimiterPos.set(delimiter, found);
        return found;
    }

    /**
     * @param {number} fromPos
     * @returns {number}
     */
    function findNextGt(fromPos) {
        return findNextDelimiter('>', fromPos);
    }

    /**
     * Finds the exclusive end offset of the first `</style\s*>` at or after `fromPos`.
     * Callers must pass non-decreasing `fromPos`.
     *
     * @param {number} fromPos
     * @returns {number}
     */
    function findNextStyleCloseEnd(fromPos) {
        if (nextStyleCloseStart === -1) {
            return -1;
        }
        if (nextStyleCloseStart >= fromPos) {
            return nextStyleCloseEnd;
        }
        styleCloseRe.lastIndex = fromPos;
        const match = styleCloseRe.exec(text);
        if (!match) {
            nextStyleCloseStart = -1;
            nextStyleCloseEnd = -1;
            return -1;
        }
        nextStyleCloseStart = match.index;
        nextStyleCloseEnd = match.index + match[0].length;
        return nextStyleCloseEnd;
    }

    /**
     * Finds the index of the first ECMAScript LineTerminator at or after `fromPos`,
     * or `len` if none exists. Callers must pass non-decreasing `fromPos`.
     *
     * @param {number} fromPos
     * @returns {number}
     */
    function findNextLineBreak(fromPos) {
        if (nextLineBreakPos === -1) {
            return len;
        }
        if (nextLineBreakPos >= fromPos) {
            return nextLineBreakPos;
        }
        lineBreakRe.lastIndex = fromPos;
        const match = lineBreakRe.exec(text);
        nextLineBreakPos = match ? match.index : -1;
        return nextLineBreakPos === -1 ? len : nextLineBreakPos;
    }

    /** @type {string[] | null} */
    let parts = null;
    let chunkStart = 0;
    let i = 0;

    while (i < len) {
        const code = text.charCodeAt(i);
        let closeQuote = null;

        switch (code) {
            case CHAR_LT: {
                const styleOpenEnd = matchStyleOpenTagEnd(text, i, findNextGt);
                if (styleOpenEnd !== -1) {
                    const styleCloseEnd = findNextStyleCloseEnd(styleOpenEnd);
                    if (styleCloseEnd !== -1) {
                        i = styleCloseEnd;
                        continue;
                    }
                }
                i++;
                continue;
            }
            case CHAR_BACKTICK: {
                if (
                    i + 2 < len
                    && text.charCodeAt(i + 1) === CHAR_BACKTICK
                    && text.charCodeAt(i + 2) === CHAR_BACKTICK
                ) {
                    const closeTriple = findNextDelimiter('```', i + 3);
                    if (closeTriple !== -1) {
                        i = closeTriple + 3;
                        continue;
                    }
                }
                if (i + 1 < len && text.charCodeAt(i + 1) === CHAR_BACKTICK) {
                    const closeDouble = findNextDelimiter('``', i + 2);
                    if (closeDouble !== -1) {
                        i = closeDouble + 2;
                        continue;
                    }
                }
                const closeSingle = findNextDelimiter('`', i + 1);
                if (closeSingle !== -1) {
                    i = closeSingle + 1;
                    continue;
                }
                i++;
                continue;
            }
            case CHAR_TILDE: {
                if (
                    i + 2 < len
                    && text.charCodeAt(i + 1) === CHAR_TILDE
                    && text.charCodeAt(i + 2) === CHAR_TILDE
                ) {
                    const closeTilde = findNextDelimiter('~~~', i + 3);
                    if (closeTilde !== -1) {
                        i = closeTilde + 3;
                        continue;
                    }
                }
                i++;
                continue;
            }
            case CHAR_DOUBLE_QUOTE:
                closeQuote = '"';
                break;
            case CHAR_LEFT_CURLY_QUOTE:
                closeQuote = '\u201D';
                break;
            case CHAR_LEFT_GUILLEMET:
                closeQuote = '\u00BB';
                break;
            case CHAR_LEFT_CORNER:
                closeQuote = '\u300D';
                break;
            case CHAR_LEFT_WHITE_CORNER:
                closeQuote = '\u300F';
                break;
            case CHAR_FULLWIDTH_QUOTE:
                closeQuote = '\uFF02';
                break;
            default:
                i++;
                continue;
        }

        const closeIdx = findNextDelimiter(closeQuote, i + 1);
        if (closeIdx !== -1) {
            const lineEnd = findNextLineBreak(i + 1);
            if (closeIdx < lineEnd) {
                if (parts === null) {
                    parts = [];
                }
                if (i > chunkStart) {
                    parts.push(text.slice(chunkStart, i));
                }
                parts.push(`<q>${text.slice(i, closeIdx + 1)}</q>`);
                i = closeIdx + 1;
                chunkStart = i;
                continue;
            }
        }

        i++;
    }

    if (parts === null) {
        return text;
    }

    if (chunkStart < len) {
        parts.push(text.slice(chunkStart));
    }

    return parts.join('');
}
