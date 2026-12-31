export const ILLUSTRATION_ATTRIBUTE = 'data-illustration-id';
export const ILLUSTRATION_FAILED_CLASS = 'luker-illustration-failed';

export const ILLUSTRATION_STRIP_FIND_REGEX = '/(?:<img\\b[^>]*\\bdata-illustration-id=(?:"[^"]*"|\'[^\']*\')[^>]*>[ \\t]?|<span\\b[^>]*\\bdata-illustration-id=(?:"[^"]*"|\'[^\']*\')[^>]*>[\\s\\S]*?<\\/span>[ \\t]?)/gi';

const HTML_ESCAPES = Object.freeze({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    '\'': '&#39;',
});

export function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, character => HTML_ESCAPES[character]);
}

export function isAllowedImagePath(url) {
    const value = String(url || '');
    return value.startsWith('/user/images/') || value.startsWith('user/images/');
}

function escapeRegex(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function anchorPattern(anchor) {
    const tokens = String(anchor || '').trim().split(/\s+/).filter(Boolean);
    return tokens.map(escapeRegex).join('\\s+');
}

/**
 * Find the first ordered pair of anchors and return the offset where a tag
 * should be inserted. The offset sits after the first whitespace character
 * following the trailing anchor, so a tag placed there keeps the surrounding
 * text separated by single spaces.
 * @param {string} messageText
 * @param {string} insertAfter
 * @param {string} insertBefore
 * @returns {number|null}
 */
export function findInsertionPoint(messageText, insertAfter, insertBefore) {
    const text = String(messageText ?? '');
    const afterPattern = anchorPattern(insertAfter);
    const beforePattern = anchorPattern(insertBefore);
    if (!afterPattern || !beforePattern) {
        return null;
    }

    const afterRegex = new RegExp(afterPattern, 'gi');
    let afterMatch;
    while ((afterMatch = afterRegex.exec(text)) !== null) {
        const afterEnd = afterMatch.index + afterMatch[0].length;
        const beforeRegex = new RegExp(beforePattern, 'gi');
        beforeRegex.lastIndex = afterEnd;
        const beforeMatch = beforeRegex.exec(text);
        if (!beforeMatch) {
            return null;
        }
        if (!/^\s*$/.test(text.slice(afterEnd, beforeMatch.index))) {
            continue;
        }
        return afterEnd + (/\s/.test(text[afterEnd] || '') ? 1 : 0);
    }
    return null;
}

/**
 * Insert HTML placements at anchor positions, left to right.
 * @param {string} messageText
 * @param {Array<{id: string, html: string, insertAfter: string, insertBefore: string}>} placements
 * @param {{ appendMissing?: boolean }} [options]
 * @returns {{ text: string, inserted: string[], missing: string[] }}
 */
export function insertTagsAtAnchors(messageText, placements, { appendMissing = true } = {}) {
    const text = String(messageText ?? '');
    const found = [];
    const missing = [];
    const missingPlacements = [];

    (Array.isArray(placements) ? placements : []).forEach((placement, order) => {
        const position = findInsertionPoint(text, placement.insertAfter, placement.insertBefore);
        if (position === null) {
            missing.push(placement.id);
            missingPlacements.push(placement);
            return;
        }
        found.push({ placement, position, order });
    });

    found.sort((left, right) => left.position - right.position || left.order - right.order);

    let output = '';
    let cursor = 0;
    for (const { placement, position } of found) {
        output += text.slice(cursor, position);
        output += placement.html;
        cursor = position;
        if (cursor < text.length) {
            output += ' ';
        }
    }
    output += text.slice(cursor);

    if (appendMissing) {
        for (const placement of missingPlacements) {
            output += placement.html;
        }
    }

    return {
        text: output,
        inserted: found.map(({ placement }) => placement.id),
        missing,
    };
}

export function buildImageTag({ id, imageUrl, prompt, width }) {
    if (!isAllowedImagePath(imageUrl)) {
        throw new Error(`Illustration image path is not local: ${imageUrl}`);
    }
    const numericWidth = Number(width);
    if (!Number.isFinite(numericWidth) || numericWidth < 10 || numericWidth > 100) {
        throw new Error(`Illustration display width is out of range: ${width}`);
    }
    const safePrompt = escapeHtml(prompt);
    return `<img src="${escapeHtml(imageUrl)}" alt="${safePrompt}" `
        + `${ILLUSTRATION_ATTRIBUTE}="${escapeHtml(id)}" `
        + `style="width: ${numericWidth}%;">`;
}

export function buildFailedTag({ id, prompt, error, label = 'Image generation failed' }) {
    const text = `${label}: ${String(prompt || '')}`;
    return `<span class="${ILLUSTRATION_FAILED_CLASS}" ${ILLUSTRATION_ATTRIBUTE}="${escapeHtml(id)}" `
        + `title="${escapeHtml(error)}">${escapeHtml(text)}</span>`;
}

export function buildIllustrationStripRegexScript({ placement } = {}) {
    const userInput = placement?.USER_INPUT ?? 1;
    const aiOutput = placement?.AI_OUTPUT ?? 2;
    return {
        id: 'sd-illustration-prompt-strip',
        scriptName: 'AI Illustration · Strip inline image markup from main prompt',
        findRegex: ILLUSTRATION_STRIP_FIND_REGEX,
        replaceString: '',
        trimStrings: [],
        placement: [userInput, aiOutput],
        disabled: false,
        markdownOnly: false,
        promptOnly: true,
        pluginLanes: [],
        runOnEdit: false,
        substituteRegex: 0,
        minDepth: null,
        maxDepth: null,
    };
}

const HTML_ENTITY_DECODES = Object.freeze({
    '&amp;': '&',
    '&lt;': '<',
    '&gt;': '>',
    '&quot;': '"',
    '&#39;': '\'',
    '&apos;': '\'',
});

function decodeHtmlAttribute(value) {
    return String(value ?? '').replace(/&(?:amp|lt|gt|quot|#39|apos);/gi, (match) => {
        const key = match.toLowerCase();
        return HTML_ENTITY_DECODES[key] ?? match;
    });
}

function findTagCloseOffset(source, openOffset) {
    let quote = '';
    for (let index = openOffset + 1; index < source.length; index += 1) {
        const ch = source[index];
        if (quote) {
            if (ch === quote) {
                quote = '';
            }
            continue;
        }
        if (ch === '"' || ch === '\'') {
            quote = ch;
            continue;
        }
        if (ch === '>') {
            return index;
        }
    }
    return -1;
}

function extractIllustrationIdAttribute(openTagText) {
    const attrPattern = /(?:^|[\s/])data-illustration-id\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;
    const match = attrPattern.exec(openTagText);
    if (!match) {
        return null;
    }
    const rawValue = match[1] ?? match[2] ?? match[3] ?? '';
    return decodeHtmlAttribute(rawValue);
}

function isSelfClosingOpenTag(openTagText) {
    return /\/\s*>$/.test(openTagText);
}

function findMatchingSpanCloseEnd(source, afterOpenOffset) {
    let depth = 1;
    let cursor = afterOpenOffset;
    while (cursor < source.length) {
        const lt = source.indexOf('<', cursor);
        if (lt === -1) {
            return -1;
        }
        const closeMatch = /^<\/span\s*>/i.exec(source.slice(lt));
        if (closeMatch) {
            depth -= 1;
            const endOffset = lt + closeMatch[0].length;
            if (depth === 0) {
                return endOffset;
            }
            cursor = endOffset;
            continue;
        }
        if (/^<span(?=[\s/>])/i.test(source.slice(lt))) {
            const gt = findTagCloseOffset(source, lt);
            if (gt === -1) {
                return -1;
            }
            const innerTag = source.slice(lt, gt + 1);
            if (!isSelfClosingOpenTag(innerTag)) {
                depth += 1;
            }
            cursor = gt + 1;
            continue;
        }
        cursor = lt + 1;
    }
    return -1;
}

function scanIllustrationTagRanges(source) {
    const ranges = [];
    let cursor = 0;
    while (cursor < source.length) {
        const lt = source.indexOf('<', cursor);
        if (lt === -1) {
            break;
        }
        const nameMatch = /^<(img|span)(?=[\s/>])/i.exec(source.slice(lt));
        if (!nameMatch) {
            cursor = lt + 1;
            continue;
        }
        const gt = findTagCloseOffset(source, lt);
        if (gt === -1) {
            break;
        }
        const openTagText = source.slice(lt, gt + 1);
        const tagName = nameMatch[1].toLowerCase();
        const illustrationId = extractIllustrationIdAttribute(openTagText);
        if (illustrationId === null) {
            cursor = gt + 1;
            continue;
        }
        if (tagName === 'img' || isSelfClosingOpenTag(openTagText)) {
            ranges.push({ start: lt, end: gt + 1, id: illustrationId });
            cursor = gt + 1;
            continue;
        }
        const spanEnd = findMatchingSpanCloseEnd(source, gt + 1);
        if (spanEnd === -1) {
            cursor = gt + 1;
            continue;
        }
        ranges.push({ start: lt, end: spanEnd, id: illustrationId });
        cursor = spanEnd;
    }
    return ranges;
}

/**
 * Remove illustration image tags and failed placeholders from message text.
 * Note: preserves exact non-whitespace concatenation when adjacent text nodes have no padding,
 * and collapses the extra single space inserted by insertTagsAtAnchors when surrounded by spaces.
 * @param {string} text
 * @returns {string}
 */
export function stripIllustrationMarkup(text) {
    return stripUnlockedIllustrationMarkup(text, new Set());
}

/**
 * Remove unlocked illustration tags while keeping locked `<img data-illustration-id>` elements intact.
 * @param {string} text
 * @param {Set<string>} [lockedIds]
 * @returns {string}
 */
export function stripUnlockedIllustrationMarkup(text, lockedIds = new Set()) {
    const source = String(text ?? '');
    if (!source.toLowerCase().includes(ILLUSTRATION_ATTRIBUTE)) {
        return source;
    }
    const keepSet = lockedIds instanceof Set ? lockedIds : new Set(lockedIds || []);
    const ranges = scanIllustrationTagRanges(source).filter(range => !keepSet.has(range.id));
    if (ranges.length === 0) {
        return source;
    }

    let output = '';
    let cursor = 0;
    let endsAfterTextSpace = false;
    for (const range of ranges) {
        const beforeSlice = source.slice(cursor, range.start);
        if (beforeSlice.length > 0) {
            output += beforeSlice;
            endsAfterTextSpace = !beforeSlice.endsWith('>') && /[ \t]$/.test(beforeSlice);
        }
        cursor = range.end;
        if (endsAfterTextSpace && /^[ \t]/.test(source.slice(cursor, cursor + 1))) {
            cursor += 1;
        }
    }
    output += source.slice(cursor);
    return output;
}

/**
 * Replace the element carrying the given illustration id with new markup.
 * @param {string} text
 * @param {string} id
 * @param {string} html
 * @returns {string}
 */
export function replaceIllustrationMarkup(text, id, html) {
    const source = String(text ?? '');
    const target = String(id || '');
    if (!source.toLowerCase().includes(ILLUSTRATION_ATTRIBUTE) || !target) {
        return source;
    }
    const range = scanIllustrationTagRanges(source).find(entry => entry.id === target);
    if (!range) {
        return source;
    }
    const htmlText = String(html ?? '');
    if (!htmlText) {
        const hasLeadingTextSpace = range.start > 0
            && source[range.start - 1] !== '>'
            && /[ \t]/.test(source[range.start - 1]);
        const hasTrailingSpace = range.end < source.length && /[ \t]/.test(source[range.end]);
        const afterStart = hasLeadingTextSpace && hasTrailingSpace ? range.end + 1 : range.end;
        return source.slice(0, range.start) + source.slice(afterStart);
    }
    return source.slice(0, range.start) + htmlText + source.slice(range.end);
}

/**
 * Checks whether a chat message is a non-empty assistant message eligible for illustration.
 * @param {object | null | undefined} message
 * @returns {boolean}
 */
export function isAssistantIllustrationMessage(message) {
    return Boolean(message)
        && !message.is_user
        && !message.is_system
        && !message.extra?.isSmallSys
        && String(message.mes || '').trim().length > 0;
}

/**
 * Finds the last assistant message in `chat` eligible for illustration.
 * @param {Array<object> | null | undefined} chat
 * @returns {{ message: object, index: number } | null}
 */
export function findLastAssistantIllustrationMessage(chat) {
    for (let index = (Array.isArray(chat) ? chat.length : 0) - 1; index >= 0; index -= 1) {
        if (isAssistantIllustrationMessage(chat[index])) {
            return { message: chat[index], index };
        }
    }
    return null;
}
