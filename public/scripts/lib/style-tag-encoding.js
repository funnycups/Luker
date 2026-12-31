// SPDX-License-Identifier: AGPL-3.0-or-later

const STYLE_TAG_CHAR_GT = 62; // '>'
const STYLE_TAG_CHAR_DOUBLE_QUOTE = 34; // '"'
const STYLE_TAG_CHAR_SINGLE_QUOTE = 39; // "'"

function matchStyleOpenTag(text, index) {
    const len = text.length;
    if (index + 6 >= len) {
        return { end: -1, eof: false };
    }
    if (text.slice(index + 1, index + 6).toLowerCase() !== 'style') {
        return { end: -1, eof: false };
    }
    const delimiter = text[index + 6];
    if (delimiter === '>') {
        return { end: index + 7, eof: false };
    }
    if (delimiter !== '/' && !/\s/.test(delimiter)) {
        return { end: -1, eof: false };
    }

    let quote = 0;
    for (let pos = index + 6; pos < len; pos++) {
        const ch = text.charCodeAt(pos);
        if (quote !== 0) {
            if (ch === quote) {
                quote = 0;
            }
        } else if (ch === STYLE_TAG_CHAR_DOUBLE_QUOTE || ch === STYLE_TAG_CHAR_SINGLE_QUOTE) {
            quote = ch;
        } else if (ch === STYLE_TAG_CHAR_GT) {
            return { end: pos + 1, eof: false };
        }
    }
    return { end: -1, eof: true };
}

/**
 * Replaces style tags in the message text with custom tags with encoded content.
 * Linearly scans `<style ...>` opening tags while skipping `>` inside single- or
 * double-quoted attribute values.
 *
 * @param {string} text
 * @returns {string} Encoded message text
 * @copyright https://github.com/kwaroran/risuAI
 */
export function encodeStyleTags(text) {
    if (typeof text !== 'string' || text.length < 15) {
        return text;
    }

    const len = text.length;
    const styleCloseRe = /<\/style\s*>/gi;
    let nextCloseStart = -2;
    let nextCloseEnd = -2;

    function findNextStyleClose(fromPos) {
        if (nextCloseStart === -1) {
            return null;
        }
        if (nextCloseStart >= fromPos) {
            return { start: nextCloseStart, end: nextCloseEnd };
        }
        styleCloseRe.lastIndex = fromPos;
        const match = styleCloseRe.exec(text);
        if (!match) {
            nextCloseStart = -1;
            nextCloseEnd = -1;
            return null;
        }
        nextCloseStart = match.index;
        nextCloseEnd = match.index + match[0].length;
        return { start: nextCloseStart, end: nextCloseEnd };
    }

    /** @type {string[] | null} */
    let parts = null;
    let chunkStart = 0;
    let i = 0;

    while (i < len) {
        const ltIndex = text.indexOf('<', i);
        if (ltIndex === -1) {
            break;
        }
        const openTag = matchStyleOpenTag(text, ltIndex);
        if (openTag.eof) {
            break;
        }
        if (openTag.end === -1) {
            i = ltIndex + 1;
            continue;
        }
        const closeTag = findNextStyleClose(openTag.end);
        if (!closeTag) {
            break;
        }
        if (parts === null) {
            parts = [];
        }
        if (ltIndex > chunkStart) {
            parts.push(text.slice(chunkStart, ltIndex));
        }
        parts.push(`<custom-style>${encodeURIComponent(text.slice(openTag.end, closeTag.start))}</custom-style>`);
        i = closeTag.end;
        chunkStart = i;
    }

    if (parts === null) {
        return text;
    }
    if (chunkStart < len) {
        parts.push(text.slice(chunkStart));
    }
    return parts.join('');
}
