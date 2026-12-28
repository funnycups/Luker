// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups

/**
 * Sampled language-detection guard and on-demand extra-grammar loader for
 * highlight.js `highlightElement`.
 *
 * 1. Sampled auto-detection: highlight.js's built-in `highlightAuto(code)`
 *    runs `.map()` across every registered grammar and retains all rendered
 *    HTML strings simultaneously before sorting (`O(languages * code.length)`).
 *    On large untagged fenced code blocks, classifying from a leading window
 *    avoids huge synchronous heap spikes while still highlighting the full text
 *    with the single winning grammar.
 * 2. On-demand rare languages: the core vendor bundle registers only common
 *    languages; when a code block explicitly declares an unregistered
 *    `language-<name>` (not `nohighlight`), the guard triggers the optional
 *    full grammar catalog once and re-highlights queued blocks in place.
 */

/**
 * Leading classification window for untagged code blocks (algorithmic sampling
 * parameter for language detection, not a content truncation cap).
 */
export const HLJS_AUTO_DETECT_SAMPLE_CHARS = 4096;

const LANGUAGE_DETECT_RE = /\blang(?:uage)?-([\w-]+)\b/i;
const NO_HIGHLIGHT_RE = /^(no-?highlight)$/i;
const GUARD_INSTALLED = Symbol('luker.hljsAutoDetectGuard');

/**
 * Extracts an explicitly declared `language-<name>` / `lang-<name>` token from
 * an element or its parent `<pre>`.
 * @param {Element} element
 * @returns {string | null}
 */
function getExplicitDeclaredLanguage(element) {
    const ownClass = typeof element?.className === 'string' ? element.className : '';
    const parentClass = typeof element?.parentNode?.className === 'string' ? element.parentNode.className : '';
    const classes = `${ownClass} ${parentClass}`;
    const match = LANGUAGE_DETECT_RE.exec(classes);
    return match ? match[1].toLowerCase() : null;
}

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
 * their language from a leading sample window and blocks declaring rare
 * languages lazily load the full grammar catalog and re-highlight in place.
 * Idempotent.
 *
 * @param {object} hljs highlight.js instance.
 * @param {{ loadExtraLanguages?: (() => Promise<void>) | null }} [options]
 * @returns {object} The same `hljs` instance.
 */
export function installHljsAutoDetectGuard(hljs, { loadExtraLanguages = null } = {}) {
    if (!hljs || typeof hljs.highlightElement !== 'function' || typeof hljs.highlightAuto !== 'function') {
        return hljs;
    }

    if (hljs[GUARD_INSTALLED]) {
        return hljs;
    }

    const originalHighlightElement = hljs.highlightElement.bind(hljs);
    let extraLanguagesLoaded = false;
    let extraLanguagesLoading = null;
    /** @type {Set<Element>} */
    const pendingElements = new Set();

    function scheduleExtraLanguages(element) {
        if (typeof loadExtraLanguages !== 'function' || extraLanguagesLoaded) {
            return;
        }
        pendingElements.add(element);
        if (extraLanguagesLoading) {
            return;
        }
        extraLanguagesLoading = Promise.resolve()
            .then(() => loadExtraLanguages())
            .then(() => {
                extraLanguagesLoaded = true;
                const queued = [...pendingElements];
                pendingElements.clear();
                for (const el of queued) {
                    if (!el || el.isConnected === false) continue;
                    const lang = getExplicitDeclaredLanguage(el);
                    if (!lang || !hljs.getLanguage(lang)) continue;
                    if (el.dataset) {
                        delete el.dataset.highlighted;
                    }
                    originalHighlightElement(el);
                }
            })
            .catch((error) => {
                pendingElements.clear();
                console.error('[hljs] Failed to load extra language grammars:', error);
            })
            .finally(() => {
                extraLanguagesLoading = null;
            });
    }

    hljs.highlightElement = function guardedHighlightElement(element) {
        if (element && !element.dataset?.highlighted) {
            const explicitLang = getExplicitDeclaredLanguage(element);
            if (
                explicitLang
                && !NO_HIGHLIGHT_RE.test(explicitLang)
                && typeof hljs.getLanguage === 'function'
                && !hljs.getLanguage(explicitLang)
                && typeof loadExtraLanguages === 'function'
                && !extraLanguagesLoaded
            ) {
                scheduleExtraLanguages(element);
            } else if (!hasDeclaredLanguage(element, hljs)) {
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
