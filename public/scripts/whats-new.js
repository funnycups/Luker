// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Post-update "What's New" modal rendered in the native <dialog class="popup"> shell.
// Builds every DOM node through h() and textContent — never innerHTML.

import { h } from './lens-shared/util.js';
import { sharedIcon } from './lens-shared/ui.js';
import { openNativePopupDialog, popupButton, popupIconButton } from './lib/popup-dialog.js';
import { formatCompactVersion } from './util/version-display.js';
import { resolvePublicAssetUrl } from './util/asset-url.js';

const WHATS_NEW_CSS_ID = 'luker-whats-new-css';
const DOCS_ORIGIN = 'https://luker.cups.moe';

function makeTranslator(translateFn) {
    const fn = typeof translateFn === 'function'
        ? translateFn
        : (key) => globalThis.Luker?.getContext?.()?.translate?.(key) ?? String(key ?? '');
    return (key, ...values) => String(fn(key) ?? key).replace(/\$\{(\d+)\}/g, (_, idx) => String(values[Number(idx)] ?? ''));
}

/**
 * Lazy-loads What's New modal styles once per document.
 * @param {Document} [doc]
 * @returns {HTMLLinkElement[]}
 */
export function ensureWhatsNewStyles(doc = globalThis.document) {
    const links = [];
    if (!doc?.head) return links;

    let wnLink = doc.getElementById(WHATS_NEW_CSS_ID) || doc.querySelector('link[href*="css/whats-new.css"]');
    if (!wnLink) {
        wnLink = doc.createElement('link');
        wnLink.id = WHATS_NEW_CSS_ID;
        wnLink.rel = 'stylesheet';
        wnLink.href = resolvePublicAssetUrl('css/whats-new.css');
        doc.head.appendChild(wnLink);
    }
    links.push(/** @type {HTMLLinkElement} */ (wnLink));
    return links;
}

/**
 * Validates and resolves a changelog URL. Root-relative `/...` paths point to
 * Luker's documentation host; any protocol other than `http:` / `https:` is rejected.
 * @param {string} rawHref
 * @returns {string | null}
 */
function resolveSafeHref(rawHref) {
    const trimmed = String(rawHref || '').trim();
    if (!trimmed) return null;
    try {
        const url = trimmed.startsWith('/') && !trimmed.startsWith('//')
            ? new URL(trimmed, DOCS_ORIGIN)
            : new URL(trimmed);
        if (url.protocol !== 'https:' && url.protocol !== 'http:') {
            return null;
        }
        return url.href;
    } catch {
        return null;
    }
}

/**
 * Renders inline Markdown tokens (**bold**, `code`, [label](href), and bare https:// URLs)
 * into safe DOM nodes / strings without ever invoking innerHTML.
 * @param {string} text
 * @param {{ allowBold?: boolean }} [options]
 * @returns {Array<string | Node>}
 */
function renderInline(text, { allowBold = true } = {}) {
    const out = [];
    const tokenRe = allowBold
        ? /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\((?:[^()\s]+|\([^()\s]*\))+\)|https?:\/\/[^\s<>]+)/g
        : /(`[^`]+`|\[[^\]]+\]\((?:[^()\s]+|\([^()\s]*\))+\)|https?:\/\/[^\s<>]+)/g;
    let last = 0;
    let match;

    while ((match = tokenRe.exec(text)) !== null) {
        if (match.index > last) {
            out.push(text.slice(last, match.index));
        }
        const token = match[0];
        if (allowBold && token.startsWith('**') && token.endsWith('**')) {
            out.push(h('strong', null, renderInline(token.slice(2, -2), { allowBold: false })));
        } else if (token.startsWith('`') && token.endsWith('`')) {
            out.push(h('code', { text: token.slice(1, -1) }));
        } else if (token.startsWith('[')) {
            const splitIdx = token.indexOf('](');
            const label = token.slice(1, splitIdx);
            const rawHref = token.slice(splitIdx + 2, -1);
            const safeHref = resolveSafeHref(rawHref);
            if (safeHref) {
                out.push(h('a', {
                    class: 'popup-link',
                    href: safeHref,
                    target: '_blank',
                    rel: 'noopener noreferrer',
                    text: label,
                }));
            } else {
                out.push(label);
            }
        } else {
            // Trim trailing sentence punctuation (and unmatched closing parens) from bare URLs.
            let clean = token.replace(/[.,;:!?。，；：！？]+$/, '');
            while (clean.endsWith(')') && (clean.match(/\(/g)?.length || 0) < (clean.match(/\)/g)?.length || 0)) {
                clean = clean.slice(0, -1);
            }
            const trailing = token.slice(clean.length);
            const safeHref = resolveSafeHref(clean);
            if (safeHref) {
                out.push(h('a', {
                    class: 'popup-link',
                    href: safeHref,
                    target: '_blank',
                    rel: 'noopener noreferrer',
                    text: clean,
                }));
            } else {
                out.push(clean);
            }
            if (trailing) out.push(trailing);
        }
        last = match.index + token.length;
    }

    if (last < text.length) {
        out.push(text.slice(last));
    }
    return out;
}

const INLINE_OR_VPRE_RE = /`[^`]+`|<span\s+v-pre\s*>|<span(?:\s[^>]*)?>|<\/span\s*>/gi;
const VPRE_OPEN_RE = /^<span\s+v-pre\s*>$/i;

/**
 * Unwraps VitePress `<span v-pre>...</span >` wrappers used to shield `{{...}}`
 * macro literals from Vue template compilation, while preserving inline code
 * spans and all other HTML tags verbatim.
 * @param {string} line
 * @returns {string}
 */
function stripVitePressVPre(line) {
    const str = String(line || '');
    let out = '';
    let last = 0;
    let openTag = null;
    let inner = '';
    let innerSpanDepth = 0;

    for (const match of str.matchAll(INLINE_OR_VPRE_RE)) {
        const token = match[0];
        const idx = match.index ?? 0;
        const between = str.slice(last, idx);

        if (openTag !== null) {
            inner += between;
        } else {
            out += between;
        }

        if (token.startsWith('`')) {
            if (openTag !== null) {
                inner += token;
            } else {
                out += token;
            }
        } else if (token.startsWith('</')) {
            if (openTag !== null) {
                if (innerSpanDepth > 0) {
                    innerSpanDepth -= 1;
                    inner += token;
                } else {
                    out += inner;
                    openTag = null;
                    inner = '';
                }
            } else {
                out += token;
            }
        } else if (VPRE_OPEN_RE.test(token)) {
            if (openTag !== null) {
                out += openTag + inner;
            }
            openTag = token;
            inner = '';
            innerSpanDepth = 0;
        } else if (openTag !== null) {
            innerSpanDepth += 1;
            inner += token;
        } else {
            out += token;
        }

        last = idx + token.length;
    }

    const tail = str.slice(last);
    return openTag !== null ? out + openTag + inner + tail : out + tail;
}

const LIST_RE = /^\s*([-*•]|\d+[.)、])\s+/;
const HEADING_RE = /^#{1,4}\s+/;
const DETAILS_OPEN_RE = /^\s*<details>\s*$/i;
const DETAILS_CLOSE_RE = /^\s*<\/details>\s*$/i;
const SUMMARY_SINGLE_RE = /^\s*<summary>([\s\S]*?)<\/summary>\s*$/i;
const SUMMARY_OPEN_RE = /^\s*<summary>\s*$/i;
const SUMMARY_CLOSE_RE = /^\s*<\/summary>\s*$/i;

/**
 * Finds the matching `</details>` line index for a `<details>` block starting at `startIdx`.
 * Returns `-1` when no balanced closing tag exists.
 * @param {string[]} lines
 * @param {number} startIdx
 * @returns {number}
 */
function findDetailsClose(lines, startIdx) {
    let depth = 0;
    for (let idx = startIdx; idx < lines.length; idx++) {
        if (DETAILS_OPEN_RE.test(lines[idx])) {
            depth += 1;
        } else if (DETAILS_CLOSE_RE.test(lines[idx])) {
            depth -= 1;
            if (depth === 0) return idx;
        }
    }
    return -1;
}

/**
 * Renders normalized changelog Markdown lines into `container` using DOM nodes only.
 * Supports headings, lists, paragraphs, and attribute-free `<details>` / `<summary>` blocks.
 * @param {string[]} lines
 * @param {HTMLElement} container
 */
function renderMarkdownLines(lines, container) {
    let i = 0;
    while (i < lines.length) {
        const line = lines[i];
        if (!line.trim()) {
            i++;
            continue;
        }
        if (DETAILS_OPEN_RE.test(line)) {
            const closeIdx = findDetailsClose(lines, i);
            if (closeIdx !== -1) {
                const innerLines = lines.slice(i + 1, closeIdx);
                let cursor = 0;
                while (cursor < innerLines.length && !innerLines[cursor].trim()) {
                    cursor++;
                }

                let summaryText = null;
                if (cursor < innerLines.length) {
                    const singleSummary = innerLines[cursor].match(SUMMARY_SINGLE_RE);
                    if (singleSummary) {
                        summaryText = singleSummary[1].trim();
                        cursor++;
                    } else if (SUMMARY_OPEN_RE.test(innerLines[cursor])) {
                        let summaryEnd = cursor + 1;
                        while (summaryEnd < innerLines.length && !SUMMARY_CLOSE_RE.test(innerLines[summaryEnd])) {
                            summaryEnd++;
                        }
                        if (summaryEnd < innerLines.length) {
                            summaryText = innerLines
                                .slice(cursor + 1, summaryEnd)
                                .map(part => part.trim())
                                .filter(Boolean)
                                .join(' ');
                            cursor = summaryEnd + 1;
                        }
                    }
                }

                const detailsEl = h('details', { class: 'wn-details' });
                if (summaryText !== null) {
                    detailsEl.appendChild(h('summary', { class: 'wn-details-summary' }, renderInline(summaryText)));
                }
                const bodyEl = h('div', { class: 'wn-details-body' });
                renderMarkdownLines(innerLines.slice(cursor), bodyEl);
                detailsEl.appendChild(bodyEl);
                container.appendChild(detailsEl);
                i = closeIdx + 1;
                continue;
            }
        }
        if (HEADING_RE.test(line)) {
            container.appendChild(h('h4', null, renderInline(line.replace(HEADING_RE, '').trim())));
            i++;
            continue;
        }
        if (LIST_RE.test(line)) {
            const ordered = /^\s*\d/.test(line);
            const items = [];
            while (i < lines.length && LIST_RE.test(lines[i])) {
                items.push(lines[i++].replace(LIST_RE, ''));
            }
            container.appendChild(h(ordered ? 'ol' : 'ul', null, items.map(item => h('li', null, renderInline(item)))));
            continue;
        }
        const para = [];
        while (
            i < lines.length
            && lines[i].trim()
            && !HEADING_RE.test(lines[i])
            && !LIST_RE.test(lines[i])
            && !(DETAILS_OPEN_RE.test(lines[i]) && findDetailsClose(lines, i) !== -1)
        ) {
            para.push(lines[i++].trim());
        }
        container.appendChild(h('p', null, renderInline(para.join(' '))));
    }
}

/**
 * Renders a changelog section's Markdown safely into DOM nodes.
 * @param {string} source
 * @returns {HTMLElement}
 */
export function renderChangelogMarkdown(source) {
    const lines = String(source || '').replace(/\r\n?/g, '\n').split('\n').map(stripVitePressVPre);
    const root = h('div', { class: 'wn-md' });
    renderMarkdownLines(lines, root);
    return root;
}

/**
 * Mounts and displays the post-update modal in the unified native `<dialog class="popup">` shell.
 * Resolves after dismissal and any `onAck` callback finish.
 * @param {Record<string, any>} payload
 * @param {{ onAck?: () => Promise<void> | void, host?: HTMLElement, translate?: (key: string) => string }} [options]
 * @returns {Promise<void>}
 */
export function showWhatsNewModal(payload, { onAck = null, host = document.body, translate = null } = {}) {
    const doc = host?.ownerDocument || document;
    ensureWhatsNewStyles(doc);
    const tr = makeTranslator(translate);
    const isDev = payload?.kind === 'dev';

    const formattedCurrentVersion = formatCompactVersion(payload?.currentVersion);
    const formattedPreviousVersion = formatCompactVersion(payload?.previousVersion);

    const titleText = isDev
        ? tr('Updated to Luker dev build ${0}', payload.currentRevision || formattedCurrentVersion)
        : tr('Updated to Luker v${0}', formattedCurrentVersion);

    const pills = [];
    if (isDev && payload.previousRevision && payload.currentRevision) {
        pills.push(h('span', {
            class: 'popup-pill wn-range-pill',
            text: `${payload.previousRevision} → ${payload.currentRevision}`,
        }));
        if (formattedCurrentVersion) {
            pills.push(h('span', { class: 'popup-pill', text: `v${formattedCurrentVersion}` }));
        }
    } else if (formattedPreviousVersion && formattedCurrentVersion) {
        pills.push(h('span', {
            class: 'popup-pill wn-range-pill',
            text: `v${formattedPreviousVersion} → v${formattedCurrentVersion}`,
        }));
    }

    const sections = Array.isArray(payload?.sections) ? payload.sections : [];
    const bodyChildren = sections.length > 0
        ? sections.map((section) => {
            const headChildren = section.unreleased
                ? [h('span', { class: 'popup-pill is-warn', text: tr('Unreleased') })]
                : [
                    h('span', { class: 'wn-version-label', text: `v${section.version}` }),
                    section.date ? h('span', { class: 'wn-version-date', text: section.date }) : null,
                ];
            return h('section', { class: 'wn-version' },
                h('div', { class: 'wn-version-head' }, headChildren),
                renderChangelogMarkdown(section.markdown));
        })
        : [
            h('p', {
                class: 'wn-empty-note',
                text: isDev
                    ? tr('Your Luker installation has been updated to the latest dev build.')
                    : tr('Your Luker installation has been updated to v${0}.', payload.currentVersion),
            }),
        ];

    const footerLinks = [];
    const safeChangelogUrl = resolveSafeHref(payload?.changelogUrl);
    if (safeChangelogUrl) {
        footerLinks.push(h('a', {
            class: 'popup-link wn-changelog-link',
            href: safeChangelogUrl,
            target: '_blank',
            rel: 'noopener noreferrer',
            text: `${tr('View full changelog')} ↗`,
        }));
    }
    const safeCompareUrl = resolveSafeHref(payload?.compareUrl);
    if (safeCompareUrl) {
        footerLinks.push(h('a', {
            class: 'popup-link wn-compare-link',
            href: safeCompareUrl,
            target: '_blank',
            rel: 'noopener noreferrer',
            text: `${tr('View commit diff')} ↗`,
        }));
    }

    let settled = false;

    return new Promise((resolve) => {
        let dialogHandle = null;

        const dismiss = async () => {
            if (settled) return;
            settled = true;
            dialogHandle?.close();
            if (typeof onAck === 'function') {
                try {
                    await onAck();
                } catch (error) {
                    console.error('[whats-new] Failed to acknowledge update notice:', error);
                    if (globalThis.toastr?.error) {
                        globalThis.toastr.error(tr('Failed to save update notice state'), tr('Update Notice'));
                    }
                }
            }
            resolve();
        };

        const closeBtn = popupIconButton(sharedIcon('x', { size: 16 }), tr('Close'), () => { void dismiss(); });
        const gotItBtn = popupButton(tr('Got it'), () => { void dismiss(); }, { primary: true });

        const headerEl = h('header', { class: 'popup-head wn-head' },
            h('span', { class: 'wn-head-badge', 'aria-hidden': 'true' }, sharedIcon('check', { size: 15 })),
            h('div', { class: 'wn-head-main' },
                h('h3', { class: 'popup-title wn-title', text: titleText }),
                pills.length > 0 ? h('div', { class: 'wn-meta-pills' }, pills) : null),
            closeBtn);

        const bodyEl = h('div', { class: 'popup-scroll-body wn-body' }, bodyChildren);

        const footerEl = h('footer', { class: 'popup-foot wn-foot' },
            h('div', { class: 'wn-foot-links' }, footerLinks),
            gotItBtn);

        dialogHandle = openNativePopupDialog({
            content: [headerEl, bodyEl, footerEl],
            className: 'wn-dialog',
            ariaLabel: titleText,
            host,
            closeOnBackdropClick: true,
            onDismiss: () => { void dismiss(); },
        });
    });
}

/**
 * Creates a one-shot initializer for the post-update "What's New" modal.
 * @returns {(options: { getRequestHeaders: () => Record<string, string>, getLocale: () => string, translate?: (key: string) => string, waitForAnnouncements?: () => Promise<void>, fetchImpl?: typeof fetch }) => Promise<void>}
 */
export function createWhatsNewInitializer() {
    let initialized = false;
    return function initWhatsNewInstance({
        getRequestHeaders,
        getLocale,
        translate = null,
        waitForAnnouncements = null,
        fetchImpl = globalThis.fetch,
    }) {
        if (initialized) return Promise.resolve();
        initialized = true;

        return (async () => {
            try {
                if (typeof waitForAnnouncements === 'function') {
                    try {
                        await waitForAnnouncements();
                    } catch (gateError) {
                        console.error('[whats-new] announcements gate failed:', gateError);
                    }
                }
                const response = await fetchImpl('/api/users/whats-new', {
                    method: 'POST',
                    headers: getRequestHeaders(),
                    body: JSON.stringify({ locale: getLocale() }),
                });
                if (!response.ok) {
                    throw new Error(`/api/users/whats-new -> ${response.status}`);
                }
                const payload = await response.json();
                if (!payload?.show) {
                    return;
                }
                await showWhatsNewModal(payload, {
                    translate,
                    onAck: async () => {
                        const ackResponse = await fetchImpl('/api/users/whats-new/ack', {
                            method: 'POST',
                            headers: getRequestHeaders(),
                            body: JSON.stringify({
                                version: payload.currentVersion,
                                revision: payload.currentRevision ?? null,
                            }),
                        });
                        if (!ackResponse.ok) {
                            throw new Error(`/api/users/whats-new/ack -> ${ackResponse.status}`);
                        }
                    },
                });
            } catch (error) {
                console.error('[whats-new] init failed:', error);
            }
        })();
    };
}

/**
 * Checks whether the running Luker version/revision updated since the user's
 * last visit and displays the post-update modal after critical announcements settle.
 */
export const initWhatsNew = createWhatsNewInitializer();
