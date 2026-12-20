// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups

/**
 * Single-line character threshold above which code blocks default to horizontal
 * scrolling instead of soft wrapping.
 *
 * Downstream constraint: on narrow mobile viewports (~320 px, ~20–40 chars per
 * visual line, ~20 px line height), soft-wrapping a single unbroken line beyond
 * 8192 characters (e.g. embedded base64 assets or minified bundles) expands to
 * 200–400+ visual lines in one element, pushing mobile WebView composited
 * layers toward the ~8192 px single-layer GPU texture limit and triggering
 * severe WebKit inline-layout stalls and memory spikes under
 * `overflow-wrap: anywhere`. Normal code, YAML, and natural-language paragraphs
 * remain well below this boundary and soft-wrap by default.
 */
export const CODE_BLOCK_SOFT_WRAP_LINE_THRESHOLD = 8192;

export const CODE_WRAP_ATTR = 'data-code-wrap';

/**
 * Checks whether any single line in `text` exceeds `threshold` characters
 * without allocating a split array.
 *
 * @param {string} text Code block text content.
 * @param {number} [threshold=CODE_BLOCK_SOFT_WRAP_LINE_THRESHOLD] Single-line length threshold.
 * @returns {boolean}
 */
export function hasLongUnwrappedLine(text, threshold = CODE_BLOCK_SOFT_WRAP_LINE_THRESHOLD) {
    if (typeof text !== 'string' || text.length <= threshold) {
        return false;
    }

    let lineStart = 0;
    for (let i = 0; i < text.length; i++) {
        const ch = text.charCodeAt(i);
        if (ch === 10 || ch === 13) {
            if (i - lineStart > threshold) {
                return true;
            }
            lineStart = i + 1;
        }
    }

    return text.length - lineStart > threshold;
}

/**
 * Determines whether a code block should default to soft wrapping.
 *
 * @param {string} text Code block text content.
 * @returns {boolean}
 */
export function shouldSoftWrapCodeBlock(text) {
    return !hasLongUnwrappedLine(text);
}

/**
 * Applies explicit soft-wrap state on a `<code>` element.
 *
 * @param {Element} codeElement Target code element.
 * @param {boolean} wrapped Whether soft wrapping is enabled.
 */
export function applyCodeBlockWrapState(codeElement, wrapped) {
    codeElement?.setAttribute?.(CODE_WRAP_ATTR, wrapped ? 'on' : 'off');
}

/**
 * Reads whether soft wrapping is currently active on a `<code>` element.
 *
 * @param {Element} codeElement Target code element.
 * @returns {boolean}
 */
export function isCodeBlockWrapped(codeElement) {
    return codeElement?.getAttribute?.(CODE_WRAP_ATTR) !== 'off';
}

/**
 * Guards live-rendered code blocks (e.g. during streaming) by disabling soft
 * wrap on blocks that contain an oversized unbroken line before layout.
 *
 * @param {Element} rootElement Container element holding rendered message HTML.
 */
export function applyCodeBlockWrapSafety(rootElement) {
    if (typeof rootElement?.querySelectorAll !== 'function') {
        return;
    }

    const codeBlocks = rootElement.querySelectorAll('pre code');
    for (let i = 0; i < codeBlocks.length; i++) {
        const codeEl = codeBlocks[i];
        if (hasLongUnwrappedLine(codeEl.textContent)) {
            applyCodeBlockWrapState(codeEl, false);
        }
    }
}
