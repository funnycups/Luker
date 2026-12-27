// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Markdown + KaTeX renderer for Workbench AI answers backed by markdown-it,
// KaTeX, highlight.js, and DOMPurify (`html: false` — raw HTML tags in model
// output are escaped as text rather than executed or silently stripped).

import { h } from '../../../lens-shared/util.js';
import { createAssistantMarkdownRenderer } from '../../../lib/markdown-renderer.js';

const workbenchMarkdown = createAssistantMarkdownRenderer({
    wrapTables: true,
    tableWrapperClass: 'wb-md-table',
});

/**
 * Renders an AI assistant answer string into a sanitized `.wb-md` DOM element.
 *
 * @param {string} source
 * @returns {HTMLElement}
 */
export function renderMarkdown(source) {
    const root = h('div', { class: 'wb-md' });
    const html = workbenchMarkdown.renderHtml(source);
    if (html) {
        root.innerHTML = html;
    }
    return root;
}
