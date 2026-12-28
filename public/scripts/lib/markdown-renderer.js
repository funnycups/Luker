// SPDX-License-Identifier: AGPL-3.0-or-later

import { DOMPurify, MarkdownIt, getKatex, getLoadedKatex, hljs } from '../../lib.js';

const KATEX_TOP_LEVEL_ENVS = new Set([
    'align',
    'align*',
    'alignat',
    'alignat*',
    'equation',
    'equation*',
    'gather',
    'gather*',
    'CD',
]);

/**
 * Element tag names legitimately emitted inside a KaTeX HTML+MathML subtree
 * (with `trust: false`). Used by the chat DOMPurify hook so KaTeX layout
 * classes are preserved without letting arbitrary user HTML inside a spoofed
 * `.katex` wrapper bypass `custom-` class scoping.
 */
export const KATEX_SAFE_CLASS_TAGS = new Set([
    'span',
    'svg',
    'path',
    'line',
    'rect',
    'g',
    'math',
    'semantics',
    'mrow',
    'mi',
    'mo',
    'mn',
    'msup',
    'msub',
    'msubsup',
    'mfrac',
    'msqrt',
    'mroot',
    'mtable',
    'mtr',
    'mtd',
    'mtext',
    'mspace',
    'mstyle',
    'mover',
    'munder',
    'munderover',
    'mpadded',
    'menclose',
    'mglyph',
    'mphantom',
    'merror',
    'annotation',
]);

const KATEX_ROOT_CLASSES = new Set([
    'katex',
    'katex-display',
    'katex-error',
    'katex-pending',
]);

function escapeMathHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

let katexHydrationScheduled = false;

/**
 * Replaces any `.katex-pending` placeholders in `root` with rendered KaTeX HTML
 * once the lazy KaTeX chunk is loaded.
 * @param {ParentNode} [root=globalThis.document]
 * @param {any} [katexLib=getLoadedKatex()]
 */
export function hydratePendingKatexElements(root = globalThis.document, katexLib = getLoadedKatex()) {
    if (!root || typeof root.querySelectorAll !== 'function' || !katexLib || typeof katexLib.renderToString !== 'function') {
        return;
    }
    const nodes = root.querySelectorAll('.katex-pending[data-katex-tex]');
    for (const node of nodes) {
        const tex = node.getAttribute('data-katex-tex') ?? '';
        const displayMode = node.getAttribute('data-katex-display') === '1';
        const rendered = katexLib.renderToString(tex, {
            displayMode,
            throwOnError: false,
            strict: 'ignore',
            trust: false,
            output: 'htmlAndMathml',
        });
        const clean = DOMPurify && typeof DOMPurify.sanitize === 'function'
            ? DOMPurify.sanitize(rendered, { USE_PROFILES: { html: true, svg: true, mathMl: true } })
            : rendered;
        const tpl = (root.ownerDocument || globalThis.document)?.createElement?.('template');
        if (!tpl) continue;
        tpl.innerHTML = clean;
        node.replaceWith(tpl.content);
    }
}

function scheduleKatexHydration() {
    if (katexHydrationScheduled || typeof getKatex !== 'function' || typeof globalThis.document === 'undefined') {
        return;
    }
    katexHydrationScheduled = true;
    getKatex()
        .then((mod) => {
            hydratePendingKatexElements(globalThis.document, mod);
            // Catch placeholders rendered into microtasks/same frame right after load.
            if (typeof globalThis.requestAnimationFrame === 'function') {
                globalThis.requestAnimationFrame(() => hydratePendingKatexElements(globalThis.document, mod));
            }
        })
        .catch((error) => {
            katexHydrationScheduled = false;
            console.error('[markdown-renderer] Failed to load KaTeX chunk:', error);
        });
}

/**
 * Returns true when `node` is a legitimate KaTeX output element whose class
 * names must not be prefixed with `custom-` during chat message sanitization.
 *
 * When invoked from DOMPurify's `uponSanitizeAttribute` hook, pass `data.attrValue`
 * as `rawClassValue` because DOMPurify strips the attribute from `node` before
 * running the hook.
 *
 * @param {Element | null | undefined} node
 * @param {string} [rawClassValue='']
 * @returns {boolean}
 */
export function isKatexSanitizeExemptElement(node, rawClassValue = '') {
    if (!node || typeof node.tagName !== 'string') return false;
    const tag = node.tagName.toLowerCase();
    if (!KATEX_SAFE_CLASS_TAGS.has(tag)) return false;

    if (node.parentElement?.closest?.('.katex, .katex-display')) {
        return true;
    }

    if (tag !== 'span') return false;
    const classStr = String(rawClassValue || node.getAttribute?.('class') || '').trim();
    if (!classStr) return false;
    const tokens = classStr.split(/\s+/);
    return tokens.every(tok => KATEX_ROOT_CLASSES.has(tok));
}

/**
 * Renders a LaTeX expression to KaTeX HTML+MathML synchronously when KaTeX is
 * loaded, or emits a `.katex-pending` placeholder and schedules lazy KaTeX
 * hydration on first math encounter in the browser.
 *
 * @param {string} tex
 * @param {{ displayMode?: boolean, katexLib?: any }} [options]
 * @returns {string}
 */
export function renderKatexMath(tex, { displayMode = false, katexLib = null } = {}) {
    const activeKatex = katexLib || (typeof getLoadedKatex === 'function' ? getLoadedKatex() : null);
    const rawTex = String(tex ?? '');
    if (!activeKatex || typeof activeKatex.renderToString !== 'function') {
        scheduleKatexHydration();
        const escaped = escapeMathHtml(rawTex);
        const delim = displayMode ? '$$' : '$';
        return `<span class="katex-pending" data-katex-tex="${escaped}" data-katex-display="${displayMode ? '1' : '0'}">${delim}${escaped}${delim}</span>`;
    }
    return activeKatex.renderToString(rawTex, {
        displayMode: Boolean(displayMode),
        throwOnError: false,
        strict: 'ignore',
        trust: false,
        output: 'htmlAndMathml',
    });
}

function isEscaped(src, pos) {
    let backslashes = 0;
    let i = pos - 1;
    while (i >= 0 && src.charCodeAt(i) === 0x5C /* \ */) {
        backslashes += 1;
        i -= 1;
    }
    return (backslashes & 1) === 1;
}

function isWhitespaceChar(code) {
    return code === 0x20 || code === 0x09 || code === 0x0A || code === 0x0D;
}

function isAsciiDigit(code) {
    return code >= 0x30 && code <= 0x39;
}

/**
 * Scans from an opening single `$` at `openPos` to find its matching closing
 * single `$` within `[openPos + 1, maxPos)`.
 *
 * Applies Pandoc/GitHub currency-safe delimiter rules:
 * - Opening `$` cannot be followed by whitespace or another `$`.
 * - Closing `$` cannot be preceded by whitespace, followed by an ASCII digit,
 *   or part of `$$`.
 * - Does not cross a blank line (`\n\n`) or an unescaped intermediate `$`.
 *
 * @param {string} src
 * @param {number} openPos
 * @param {number} [maxPos=src.length]
 * @returns {number} Index of closing `$`, or -1 when not a valid inline math span.
 */
export function findInlineDollarClose(src, openPos, maxPos = src.length) {
    if (openPos < 0 || openPos + 1 >= maxPos) return -1;
    if (src.charCodeAt(openPos) !== 0x24 /* $ */) return -1;
    if (isEscaped(src, openPos)) return -1;

    const first = src.charCodeAt(openPos + 1);
    if (first === 0x24 /* $ */ || isWhitespaceChar(first)) return -1;

    for (let i = openPos + 1; i < maxPos; i += 1) {
        const ch = src.charCodeAt(i);
        if (ch === 0x0A /* \n */) {
            if (i + 1 < maxPos && (src.charCodeAt(i + 1) === 0x0A || (src.charCodeAt(i + 1) === 0x0D && src.charCodeAt(i + 2) === 0x0A))) {
                return -1;
            }
            continue;
        }
        if (ch !== 0x24 /* $ */) continue;
        if (isEscaped(src, i)) continue;

        const prev = src.charCodeAt(i - 1);
        const next = i + 1 < maxPos ? src.charCodeAt(i + 1) : -1;
        // Any unescaped `$` inside a candidate span either closes it or invalidates
        // the span (currency amounts like "$5 and $10" must not swallow prose).
        if (next === 0x24 /* $ */ || isWhitespaceChar(prev) || isAsciiDigit(next)) {
            return -1;
        }
        return i;
    }

    return -1;
}

/**
 * Scans from `openPos` (pointing at `\` of `\(` or `\[`) to find the matching
 * unescaped closing `\)` or `\]` within `maxPos`.
 *
 * @param {string} src
 * @param {number} openPos
 * @param {number} closeCharCode 0x29 `)` or 0x5D `]`
 * @param {number} [maxPos=src.length]
 * @param {{ allowBlankLines?: boolean }} [options]
 * @returns {number} Index of the `\` of the closing delimiter, or -1.
 */
function findDelimitedBackslashClose(src, openPos, closeCharCode, maxPos = src.length, { allowBlankLines = false } = {}) {
    for (let i = openPos + 2; i < maxPos - 1; i += 1) {
        const ch = src.charCodeAt(i);
        if (!allowBlankLines && ch === 0x0A /* \n */) {
            if (i + 1 < maxPos && (src.charCodeAt(i + 1) === 0x0A || (src.charCodeAt(i + 1) === 0x0D && src.charCodeAt(i + 2) === 0x0A))) {
                return -1;
            }
        }
        if (ch === 0x5C /* \ */ && src.charCodeAt(i + 1) === closeCharCode && !isEscaped(src, i)) {
            return i;
        }
    }
    return -1;
}

/**
 * Scans from `openPos` (pointing at the first `$` of `$$`) to find the matching
 * unescaped closing `$$`.
 *
 * @param {string} src
 * @param {number} openPos
 * @param {number} [maxPos=src.length]
 * @returns {number} Index of the first `$` of closing `$$`, or -1.
 */
function findDoubleDollarClose(src, openPos, maxPos = src.length) {
    for (let i = openPos + 2; i < maxPos - 1; i += 1) {
        if (src.charCodeAt(i) === 0x24 && src.charCodeAt(i + 1) === 0x24 && !isEscaped(src, i)) {
            return i;
        }
    }
    return -1;
}

/**
 * Matches a top-level KaTeX math environment `\begin{env}...\end{env}` starting at `pos`.
 *
 * @param {string} src
 * @param {number} pos
 * @param {number} [maxPos=src.length]
 * @returns {{ endPos: number, tex: string } | null}
 */
function matchTopLevelLatexEnv(src, pos, maxPos = src.length) {
    if (!src.startsWith('\\begin{', pos) || isEscaped(src, pos)) return null;
    const braceClose = src.indexOf('}', pos + 7);
    if (braceClose === -1 || braceClose >= maxPos) return null;
    const envName = src.slice(pos + 7, braceClose);
    if (!KATEX_TOP_LEVEL_ENVS.has(envName)) return null;
    const endTag = `\\end{${envName}}`;
    const endIdx = src.indexOf(endTag, braceClose + 1);
    if (endIdx === -1 || endIdx + endTag.length > maxPos) return null;
    const endPos = endIdx + endTag.length;
    return {
        endPos,
        tex: src.slice(pos, endPos),
    };
}

// ---------------------------------------------------------------------------
// markdown-it KaTeX plugin (block + inline)
// ---------------------------------------------------------------------------

function registerMarkdownItKatex(md, katexLib) {
    const mathBlock = (state, startLine, endLine, silent) => {
        const startPos = state.bMarks[startLine] + state.tShift[startLine];
        const lineMax = state.eMarks[startLine];

        // Standard CommonMark rule: 4+ spaces is an indented code block, not math.
        if (state.sCount[startLine] - state.blkIndent >= 4) return false;
        if (startPos + 2 > lineMax) return false;

        const firstLine = state.src.slice(startPos, lineMax);

        let kind = '';
        let closeSeq = '';
        let envName = '';

        if (firstLine.startsWith('$$')) {
            kind = 'dollar';
            closeSeq = '$$';
        } else if (firstLine.startsWith('\\[')) {
            kind = 'bracket';
            closeSeq = '\\]';
        } else if (firstLine.startsWith('\\begin{')) {
            const braceClose = firstLine.indexOf('}', 7);
            if (braceClose === -1) return false;
            const candidate = firstLine.slice(7, braceClose);
            if (!KATEX_TOP_LEVEL_ENVS.has(candidate)) return false;
            kind = 'env';
            envName = candidate;
            closeSeq = `\\end{${envName}}`;
        } else {
            return false;
        }

        // Single-line form
        if (kind === 'dollar' || kind === 'bracket') {
            const rest = firstLine.slice(2);
            const closeIdx = rest.lastIndexOf(closeSeq);
            if (closeIdx !== -1 && !isEscaped(rest, closeIdx) && rest.slice(closeIdx + 2).trim().length === 0) {
                const content = rest.slice(0, closeIdx).trim();
                if (!content) return false;
                if (silent) return true;
                state.line = startLine + 1;
                const token = state.push('math_block', 'math', 0);
                token.block = true;
                token.content = content;
                token.map = [startLine, state.line];
                token.markup = closeSeq;
                return true;
            }
        } else if (kind === 'env') {
            const closeIdx = firstLine.indexOf(closeSeq);
            if (closeIdx !== -1 && firstLine.slice(closeIdx + closeSeq.length).trim().length === 0) {
                if (silent) return true;
                state.line = startLine + 1;
                const token = state.push('math_block', 'math', 0);
                token.block = true;
                token.content = firstLine.trim();
                token.map = [startLine, state.line];
                token.markup = envName;
                return true;
            }
        }

        // Multi-line form
        let nextLine = startLine;
        let foundClosing = false;
        let closingLineTail = '';
        while (nextLine + 1 < endLine) {
            nextLine += 1;
            const pos = state.bMarks[nextLine] + state.tShift[nextLine];
            const max = state.eMarks[nextLine];
            if (pos < max && state.tShift[nextLine] < state.blkIndent) {
                break;
            }
            const lineText = state.src.slice(pos, max);
            if (kind === 'env') {
                const closeIdx = lineText.indexOf(closeSeq);
                if (closeIdx !== -1 && lineText.slice(closeIdx + closeSeq.length).trim().length === 0) {
                    foundClosing = true;
                    closingLineTail = lineText.slice(0, closeIdx + closeSeq.length);
                    break;
                }
            } else {
                const trimmedEnd = lineText.trimEnd();
                if (trimmedEnd.endsWith(closeSeq) && !isEscaped(trimmedEnd, trimmedEnd.length - closeSeq.length)) {
                    foundClosing = true;
                    closingLineTail = trimmedEnd.slice(0, -closeSeq.length);
                    break;
                }
            }
        }

        if (!foundClosing) return false;
        if (silent) return true;

        const bodyLines = [];
        if (kind === 'env') {
            bodyLines.push(firstLine);
        } else {
            const firstTail = firstLine.slice(2);
            if (firstTail.trim().length > 0) bodyLines.push(firstTail);
        }
        for (let line = startLine + 1; line < nextLine; line += 1) {
            bodyLines.push(state.src.slice(state.bMarks[line], state.eMarks[line]));
        }
        if (closingLineTail.trim().length > 0) {
            bodyLines.push(closingLineTail);
        }

        const content = bodyLines.join('\n').trim();
        if (!content) return false;

        state.line = nextLine + 1;
        const token = state.push('math_block', 'math', 0);
        token.block = true;
        token.content = content;
        token.map = [startLine, state.line];
        token.markup = kind === 'env' ? envName : closeSeq;
        return true;
    };

    const mathInline = (state, silent) => {
        const src = state.src;
        const start = state.pos;
        const max = state.posMax;
        const ch = src.charCodeAt(start);

        if (ch === 0x24 /* $ */) {
            if (isEscaped(src, start)) return false;

            // Inline display math `$$ ... $$`
            if (start + 1 < max && src.charCodeAt(start + 1) === 0x24) {
                const closePos = findDoubleDollarClose(src, start, max);
                if (closePos === -1) return false;
                const content = src.slice(start + 2, closePos).trim();
                if (!content) return false;
                if (!silent) {
                    const token = state.push('math_inline_display', 'math', 0);
                    token.markup = '$$';
                    token.content = content;
                }
                state.pos = closePos + 2;
                return true;
            }

            // Inline math `$ ... $`
            const closePos = findInlineDollarClose(src, start, max);
            if (closePos === -1) return false;
            const content = src.slice(start + 1, closePos);
            if (!content.trim()) return false;
            if (!silent) {
                const token = state.push('math_inline', 'math', 0);
                token.markup = '$';
                token.content = content;
            }
            state.pos = closePos + 1;
            return true;
        }

        if (ch === 0x5C /* \ */ && start + 1 < max && !isEscaped(src, start)) {
            const next = src.charCodeAt(start + 1);
            if (next === 0x28 /* ( */) {
                const closePos = findDelimitedBackslashClose(src, start, 0x29 /* ) */, max, { allowBlankLines: false });
                if (closePos === -1) return false;
                const content = src.slice(start + 2, closePos).trim();
                if (!content) return false;
                if (!silent) {
                    const token = state.push('math_inline', 'math', 0);
                    token.markup = '\\(';
                    token.content = content;
                }
                state.pos = closePos + 2;
                return true;
            }
            if (next === 0x5B /* [ */) {
                const closePos = findDelimitedBackslashClose(src, start, 0x5D /* ] */, max, { allowBlankLines: true });
                if (closePos === -1) return false;
                const content = src.slice(start + 2, closePos).trim();
                if (!content) return false;
                if (!silent) {
                    const token = state.push('math_inline_display', 'math', 0);
                    token.markup = '\\[';
                    token.content = content;
                }
                state.pos = closePos + 2;
                return true;
            }
        }

        return false;
    };

    md.block.ruler.after('fence', 'math_block', mathBlock, {
        alt: ['paragraph', 'reference', 'blockquote', 'list'],
    });
    md.inline.ruler.before('escape', 'math_inline', mathInline);

    md.renderer.rules.math_inline = (tokens, idx) => renderKatexMath(tokens[idx].content, { displayMode: false, katexLib });
    md.renderer.rules.math_inline_display = (tokens, idx) => renderKatexMath(tokens[idx].content, { displayMode: true, katexLib });
    md.renderer.rules.math_block = (tokens, idx) => `${renderKatexMath(tokens[idx].content, { displayMode: true, katexLib })}\n`;
}

// ---------------------------------------------------------------------------
// Safe Markdown-It + KaTeX renderer for Workbench AI Assistant
// ---------------------------------------------------------------------------

const SAFE_LINK_PROTOCOL_RE = /^(?:https?:|mailto:)/i;

const WORKBENCH_PURIFY_CONFIG = Object.freeze({
    USE_PROFILES: { html: true, svg: true, mathMl: true },
    ADD_ATTR: ['target', 'rel'],
    FORBID_TAGS: ['style', 'script', 'iframe', 'object', 'embed', 'form', 'input', 'textarea', 'select', 'button'],
});

/**
 * Builds a configured Markdown-It + KaTeX + highlight.js + DOMPurify HTML
 * renderer suitable for assistant answers (`html: false`).
 *
 * @param {{
 *   MarkdownItLib?: typeof MarkdownIt,
 *   katexLib?: typeof katex,
 *   hljsLib?: typeof hljs,
 *   DOMPurifyLib?: typeof DOMPurify,
 *   wrapTables?: boolean,
 *   tableWrapperClass?: string,
 * }} [options]
 * @returns {{ renderHtml: (source: string) => string, md: any }}
 */
export function createAssistantMarkdownRenderer({
    MarkdownItLib = MarkdownIt,
    katexLib = null,
    hljsLib = hljs,
    DOMPurifyLib = DOMPurify,
    wrapTables = true,
    tableWrapperClass = 'wb-md-table',
} = {}) {
    const md = new MarkdownItLib({
        html: false,
        breaks: true,
        linkify: true,
        typographer: false,
        highlight(code, lang) {
            const cleanLang = String(lang || '').trim().split(/\s+/)[0];
            if (cleanLang && hljsLib && typeof hljsLib.getLanguage === 'function' && hljsLib.getLanguage(cleanLang)) {
                try {
                    const highlighted = hljsLib.highlight(code, { language: cleanLang, ignoreIllegals: true }).value;
                    return `<pre><code class="hljs language-${md.utils.escapeHtml(cleanLang)}">${highlighted}</code></pre>`;
                } catch {
                    // Fall through to escaped plain code block when highlighting fails.
                }
            }
            return '';
        },
    });

    // Only auto-link explicit http(s) URLs so filenames like `SKILL.md` or
    // `memory_graph.json` are never turned into clickable domain links.
    md.linkify.set({ fuzzyLink: false, fuzzyEmail: false });

    registerMarkdownItKatex(md, katexLib);

    const defaultLinkOpen = md.renderer.rules.link_open || ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
    md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
        const token = tokens[idx];
        const href = String(token.attrGet('href') || '').trim();
        if (!SAFE_LINK_PROTOCOL_RE.test(href)) {
            token.attrSet('href', '');
        } else {
            token.attrSet('target', '_blank');
            token.attrSet('rel', 'noopener noreferrer');
        }
        return defaultLinkOpen(tokens, idx, options, env, self);
    };

    if (wrapTables) {
        const defaultTableOpen = md.renderer.rules.table_open || ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
        const defaultTableClose = md.renderer.rules.table_close || ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
        md.renderer.rules.table_open = (tokens, idx, options, env, self) => `<div class="${tableWrapperClass}">${defaultTableOpen(tokens, idx, options, env, self)}`;
        md.renderer.rules.table_close = (tokens, idx, options, env, self) => `${defaultTableClose(tokens, idx, options, env, self)}</div>`;
    }

    const renderHtml = (source) => {
        const raw = String(source ?? '');
        if (!raw) return '';
        const rendered = md.render(raw);
        if (DOMPurifyLib && typeof DOMPurifyLib.sanitize === 'function') {
            return DOMPurifyLib.sanitize(rendered, WORKBENCH_PURIFY_CONFIG);
        }
        return rendered;
    };

    return { renderHtml, md };
}

// ---------------------------------------------------------------------------
// Showdown-compatible math placeholder extractor for main chat messages
// ---------------------------------------------------------------------------

const PROTECTED_BLOCK_TAG_RE = /^<(style|script|pre|code|textarea)(?=[\s/>])/i;

function scanProtectedHtmlBlockEnd(src, start, tagName) {
    const openEnd = scanHtmlTagEnd(src, start);
    if (openEnd === -1) return -1;
    // Self-closing tag such as `<code/>`
    if (src.charCodeAt(openEnd - 2) === 0x2F /* / */) return openEnd;
    const closeRe = new RegExp(`</${tagName}\\s*>`, 'ig');
    closeRe.lastIndex = openEnd;
    const m = closeRe.exec(src);
    return m ? m.index + m[0].length : src.length;
}

function scanHtmlTagEnd(src, start) {
    if (src.startsWith('<!--', start)) {
        const end = src.indexOf('-->', start + 4);
        return end === -1 ? src.length : end + 3;
    }
    const next = src.charCodeAt(start + 1);
    const isClose = next === 0x2F;
    const nameIdx = isClose ? start + 2 : start + 1;
    if (nameIdx >= src.length) return -1;
    const first = src.charCodeAt(nameIdx);
    const isAlpha = (first >= 0x41 && first <= 0x5A) || (first >= 0x61 && first <= 0x7A);
    if (!isAlpha) return -1;

    let i = nameIdx + 1;
    while (i < src.length) {
        const ch = src.charCodeAt(i);
        const isNameChar = (ch >= 0x41 && ch <= 0x5A)
            || (ch >= 0x61 && ch <= 0x7A)
            || (ch >= 0x30 && ch <= 0x39)
            || ch === 0x2D /* - */
            || ch === 0x3A /* : */
            || ch === 0x5F /* _ */;
        if (!isNameChar) break;
        i += 1;
    }

    if (isClose) {
        while (i < src.length && isWhitespaceChar(src.charCodeAt(i))) i += 1;
        return src.charCodeAt(i) === 0x3E /* > */ ? i + 1 : -1;
    }

    if (i < src.length) {
        const boundary = src.charCodeAt(i);
        if (boundary === 0x3E /* > */) return i + 1;
        if (boundary !== 0x2F /* / */ && !isWhitespaceChar(boundary)) return -1;
    }

    let quote = 0;
    for (; i < src.length; i += 1) {
        const ch = src.charCodeAt(i);
        if (quote) {
            if (ch === quote) quote = 0;
            continue;
        }
        if (ch === 0x22 /* " */ || ch === 0x27 /* ' */) {
            quote = ch;
            continue;
        }
        if (ch === 0x3E /* > */) {
            return i + 1;
        }
        if (ch === 0x3C /* < */) {
            return -1;
        }
        if (ch === 0x0A && i + 1 < src.length && src.charCodeAt(i + 1) === 0x0A) {
            return -1;
        }
        if (ch === 0x24 /* $ */ && src.charCodeAt(i - 1) !== 0x3D /* = */) {
            return -1;
        }
    }
    return -1;
}

function scanFencedCodeEnd(src, lineStart) {
    let i = lineStart;
    let spaces = 0;
    while (i < src.length && src.charCodeAt(i) === 0x20 && spaces < 3) {
        i += 1;
        spaces += 1;
    }
    const fenceChar = src.charCodeAt(i);
    if (fenceChar !== 0x60 /* ` */ && fenceChar !== 0x7E /* ~ */) return -1;
    let fenceLen = 0;
    while (i + fenceLen < src.length && src.charCodeAt(i + fenceLen) === fenceChar) {
        fenceLen += 1;
    }
    if (fenceLen < 3) return -1;

    let lineEnd = src.indexOf('\n', i + fenceLen);
    if (lineEnd === -1) return src.length;

    // Info string on backtick fence cannot contain backticks (CommonMark).
    if (fenceChar === 0x60 && src.slice(i + fenceLen, lineEnd).includes('`')) {
        return -1;
    }

    let cursor = lineEnd + 1;
    while (cursor < src.length) {
        const nextNl = src.indexOf('\n', cursor);
        const endOfLine = nextNl === -1 ? src.length : nextNl;
        let k = cursor;
        let closeSpaces = 0;
        while (k < endOfLine && src.charCodeAt(k) === 0x20 && closeSpaces < 3) {
            k += 1;
            closeSpaces += 1;
        }
        let closeLen = 0;
        while (k + closeLen < endOfLine && src.charCodeAt(k + closeLen) === fenceChar) {
            closeLen += 1;
        }
        if (closeLen >= fenceLen && src.slice(k + closeLen, endOfLine).trim().length === 0) {
            return nextNl === -1 ? src.length : nextNl + 1;
        }
        if (nextNl === -1) break;
        cursor = nextNl + 1;
    }
    return src.length;
}

function scanInlineCodeEnd(src, start) {
    let ticks = 0;
    while (start + ticks < src.length && src.charCodeAt(start + ticks) === 0x60) {
        ticks += 1;
    }
    let i = start + ticks;
    while (i < src.length) {
        if (src.charCodeAt(i) === 0x60) {
            let run = 0;
            while (i + run < src.length && src.charCodeAt(i + run) === 0x60) {
                run += 1;
            }
            if (run === ticks) {
                return i + run;
            }
            i += run;
            continue;
        }
        i += 1;
    }
    return -1;
}

function pickPlaceholderPrefix(src) {
    let suffix = 0;
    let prefix = 'LUKERMATHPH';
    while (src.includes(prefix)) {
        suffix += 1;
        prefix = `LUKERMATHPH${suffix}X`;
    }
    return prefix;
}

/**
 * Extracts LaTeX math expressions (`$$...$$`, `\[...\]`, `\begin{align*}...`,
 * `\(...\)`, and currency-safe `$...$`) from raw chat message text before
 * Showdown/fixMarkdown/quote-wrapping runs, while strictly skipping fenced code
 * blocks, inline code spans, `<style>`/`<script>`/`<pre>`/`<code>` blocks, and
 * HTML tags so third-party HTML cards and frontend code blocks stay untouched.
 *
 * @param {string} source
 * @param {{ katexLib?: typeof katex }} [options]
 * @returns {{ text: string, placeholders: Array<{ token: string, html: string, displayMode: boolean }> }}
 */
export function extractMathPlaceholders(source, { katexLib = null } = {}) {
    const src = String(source ?? '');
    if (!src || (!src.includes('$') && !src.includes('\\'))) {
        return { text: src, placeholders: [] };
    }

    const prefix = pickPlaceholderPrefix(src);
    const placeholders = [];
    const out = [];
    let lastEmit = 0;
    let i = 0;

    const pushPlaceholder = (matchStart, matchEnd, tex, displayMode) => {
        const html = renderKatexMath(tex, { displayMode, katexLib });
        const token = `${prefix}I${placeholders.length}END`;
        placeholders.push({ token, html, displayMode });
        if (matchStart > lastEmit) {
            out.push(src.slice(lastEmit, matchStart));
        }
        out.push(token);
        lastEmit = matchEnd;
        i = matchEnd;
    };

    while (i < src.length) {
        const atLineStart = i === 0 || src.charCodeAt(i - 1) === 0x0A;

        // 1. Protect fenced code blocks (including HTML frontend cards in ```html)
        if (atLineStart) {
            const fenceEnd = scanFencedCodeEnd(src, i);
            if (fenceEnd !== -1) {
                i = fenceEnd;
                continue;
            }
        }

        const ch = src.charCodeAt(i);

        // 2. Protect inline code spans
        if (ch === 0x60 /* ` */) {
            const codeEnd = scanInlineCodeEnd(src, i);
            if (codeEnd !== -1) {
                i = codeEnd;
                continue;
            }
            i += 1;
            continue;
        }

        // 3. Protect HTML blocks (`<style>`, `<script>`, `<pre>`, `<code>`, `<textarea>`) and HTML tags/comments
        if (ch === 0x3C /* < */) {
            const blockMatch = PROTECTED_BLOCK_TAG_RE.exec(src.slice(i, i + 16));
            if (blockMatch) {
                const blockEnd = scanProtectedHtmlBlockEnd(src, i, blockMatch[1]);
                if (blockEnd !== -1) {
                    i = blockEnd;
                    continue;
                }
            }
            const tagEnd = scanHtmlTagEnd(src, i);
            if (tagEnd !== -1) {
                i = tagEnd;
                continue;
            }
            i += 1;
            continue;
        }

        // 4. Dollar math: `$$...$$` or currency-safe `$...$`
        if (ch === 0x24 /* $ */ && !isEscaped(src, i)) {
            if (i + 1 < src.length && src.charCodeAt(i + 1) === 0x24) {
                const closePos = findDoubleDollarClose(src, i);
                if (closePos !== -1) {
                    const tex = src.slice(i + 2, closePos).trim();
                    if (tex) {
                        pushPlaceholder(i, closePos + 2, tex, true);
                        continue;
                    }
                }
                i += 2;
                continue;
            }

            const closePos = findInlineDollarClose(src, i);
            if (closePos !== -1) {
                const tex = src.slice(i + 1, closePos);
                if (tex.trim()) {
                    pushPlaceholder(i, closePos + 1, tex, false);
                    continue;
                }
            }
            i += 1;
            continue;
        }

        // 5. Backslash math: `\[...\]`, `\(...\)`, or `\begin{align*}...\end{align*}`
        if (ch === 0x5C /* \ */ && i + 1 < src.length && !isEscaped(src, i)) {
            const next = src.charCodeAt(i + 1);
            if (next === 0x5B /* [ */) {
                const closePos = findDelimitedBackslashClose(src, i, 0x5D /* ] */, src.length, { allowBlankLines: true });
                if (closePos !== -1) {
                    const tex = src.slice(i + 2, closePos).trim();
                    if (tex) {
                        pushPlaceholder(i, closePos + 2, tex, true);
                        continue;
                    }
                }
            } else if (next === 0x28 /* ( */) {
                const closePos = findDelimitedBackslashClose(src, i, 0x29 /* ) */, src.length, { allowBlankLines: false });
                if (closePos !== -1) {
                    const tex = src.slice(i + 2, closePos).trim();
                    if (tex) {
                        pushPlaceholder(i, closePos + 2, tex, false);
                        continue;
                    }
                }
            } else if (next === 0x62 /* b */) {
                const envMatch = matchTopLevelLatexEnv(src, i);
                if (envMatch) {
                    pushPlaceholder(i, envMatch.endPos, envMatch.tex, true);
                    continue;
                }
            }
        }

        i += 1;
    }

    if (placeholders.length === 0) {
        return { text: src, placeholders };
    }

    if (lastEmit < src.length) {
        out.push(src.slice(lastEmit));
    }
    return { text: out.join(''), placeholders };
}

/**
 * Restores KaTeX HTML placeholders emitted by {@link extractMathPlaceholders}
 * after Showdown conversion. Unwraps lone `<p>TOKEN</p>` wrappers around
 * display-mode math so block formulas do not sit inside extra paragraphs.
 *
 * @param {string} html
 * @param {Array<{ token: string, html: string, displayMode: boolean }>} placeholders
 * @returns {string}
 */
export function restoreMathPlaceholders(html, placeholders) {
    if (!html || !Array.isArray(placeholders) || placeholders.length === 0) {
        return html;
    }
    let result = String(html);
    for (const entry of placeholders) {
        if (entry.displayMode) {
            const pWrappedRe = new RegExp(`<p>\\s*${entry.token}\\s*</p>`, 'g');
            result = result.replace(pWrappedRe, () => entry.html);
        }
        if (result.includes(entry.token)) {
            result = result.replaceAll(entry.token, () => entry.html);
        }
    }
    return result;
}
