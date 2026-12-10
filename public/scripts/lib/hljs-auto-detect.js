// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups

/**
 * Sampled language-detection guard for highlight.js `highlightElement`.
 *
 * highlight.js's built-in `highlightAuto(code)` runs `.map()` across every
 * registered grammar (~192 languages) and retains all rendered HTML strings
 * simultaneously before sorting (`O(languages * code.length)` live heap).
 * On large untagged fenced code blocks (e.g. HTML templates with embedded
 * base64 assets), that spikes >1 GB of JS heap in a single synchronous pass,
 * freezing the main thread and tripping mobile WebView memory limits, while
 * base64 noise also causes language misclassification.
 *
 * When an element has no declared language class and its text exceeds the
 * leading classification window, this guard classifies the language from the
 * leading window and assigns `language-<detected>` (or `language-plaintext`)
 * before delegating to the original `highlightElement`, which still highlights
 * the full text with the single winning grammar.
 */

/**
 * Leading classification window for untagged code blocks (algorithmic sampling
 * parameter for language detection, not a content truncation cap). Bounds
 * simultaneous `highlightAuto` scratch output across ~192 grammars to <1 MB of
 * raw chars while preserving full-document highlighting by the winning grammar.
 */
export const HLJS_AUTO_DETECT_SAMPLE_CHARS = 4096;

const LANGUAGE_DETECT_RE = /\blang(?:uage)?-([\w-]+)\b/i;
const NO_HIGHLIGHT_RE = /^(no-?highlight)$/i;
const GUARD_INSTALLED = Symbol('luker.hljsAutoDetectGuard');

/**
 * Mirrors highlight.js `blockLanguage` so blocks with an explicit language,
 * an unknown `language-*` tag (which highlight.js treats as `no-highlight`),
 * a bare registered language class, or `nohighlight` bypass auto-detection.
 *
 * @param {Element} element Code element passed to `highlightElement`.
 * @param {object} hljs highlight.js instance.
 * @returns {boolean}
 */
function hasDeclaredLanguage(element, hljs) {
    const ownClass = typeof element?.className === 'string' ? element.className : '';
    const parentClass = typeof element?.parentNode?.className === 'string' ? element.parentNode.className : '';
    const classes = `${ownClass} ${parentClass}`;

    if (LANGUAGE_DETECT_RE.test(classes)) {
        return true;
    }

    for (const cls of classes.split(/\s+/)) {
        if (!cls) {
            continue;
        }
        if (NO_HIGHLIGHT_RE.test(cls) || hljs.getLanguage(cls)) {
            return true;
        }
    }

    return false;
}

/**
 * Wraps `hljs.highlightElement` in place so large untagged code blocks classify
 * their language from a leading sample window instead of running full-document
 * `highlightAuto` across every registered grammar. Idempotent.
 *
 * @param {object} hljs highlight.js instance.
 * @returns {object} The same `hljs` instance.
 */
export function installHljsAutoDetectGuard(hljs) {
    if (!hljs || typeof hljs.highlightElement !== 'function' || typeof hljs.highlightAuto !== 'function') {
        return hljs;
    }

    if (hljs[GUARD_INSTALLED]) {
        return hljs;
    }

    const originalHighlightElement = hljs.highlightElement.bind(hljs);

    hljs.highlightElement = function guardedHighlightElement(element) {
        if (
            element
            && !element.dataset?.highlighted
            && !hasDeclaredLanguage(element, hljs)
        ) {
            const text = typeof element.textContent === 'string' ? element.textContent : '';
            if (text.length > HLJS_AUTO_DETECT_SAMPLE_CHARS) {
                const sample = text.trimStart().slice(0, HLJS_AUTO_DETECT_SAMPLE_CHARS);
                const detected = sample ? hljs.highlightAuto(sample) : null;
                if (detected?.language && hljs.getLanguage(detected.language)) {
                    element.classList?.add(`language-${detected.language}`);
                } else if (hljs.getLanguage('plaintext')) {
                    element.classList?.add('language-plaintext');
                } else {
                    element.classList?.add('nohighlight');
                }
            }
        }
        return originalHighlightElement(element);
    };

    Object.defineProperty(hljs, GUARD_INSTALLED, {
        value: true,
        enumerable: false,
        configurable: false,
    });

    return hljs;
}
