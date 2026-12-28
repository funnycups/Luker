/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect } from '@jest/globals';
import DOMPurifyFactory from 'dompurify';
import showdown from 'showdown';
import {
    createAssistantMarkdownRenderer,
    extractMathPlaceholders,
    hydratePendingKatexElements,
    isKatexSanitizeExemptElement,
    restoreMathPlaceholders,
} from '../../public/scripts/lib/markdown-renderer.js';
import katex from 'katex';

function createRealDomPurify() {
    return DOMPurifyFactory(window);
}

function createChatDomPurifyWithPrefixHook() {
    const purify = createRealDomPurify();
    purify.addHook('uponSanitizeAttribute', (node, data, config) => {
        if (!config.MESSAGE_SANITIZE) return;
        if (data.attrName === 'class' && data.attrValue) {
            if (isKatexSanitizeExemptElement(node, data.attrValue)) {
                return;
            }
            data.attrValue = data.attrValue
                .split(' ')
                .map(v => ((v.startsWith('fa-') || v.startsWith('note-') || v === 'monospace') ? v : `custom-${v}`))
                .join(' ');
        }
    });
    return purify;
}

describe('markdown-renderer (Workbench markdown-it + KaTeX)', () => {
    const renderer = createAssistantMarkdownRenderer({
        DOMPurifyLib: createRealDomPurify(),
        wrapTables: true,
        tableWrapperClass: 'wb-md-table',
    });

    test('renders bold containing inline code, nested lists, fenced code, blockquotes, and tables', () => {
        const md = [
            '1. **方案 A（推荐）：关闭角色卡设置中的 `character_sheet` 和 `location_state` 常驻（或移除覆盖）**',
            '   - 修改项：勾选关闭',
            '   - 效果：退出常驻池',
            '2. **方案 B：设置回溯层数为最近 $K$ 层**',
            '',
            '> 引用说明',
            '',
            '```json',
            '{"enabled": true, "cost": "$5"}',
            '```',
            '',
            '| 列1 | 列2 |',
            '| --- | --- |',
            '| `a\\|b` | **粗体 `c`** |',
        ].join('\n');

        const html = renderer.renderHtml(md);
        const host = document.createElement('div');
        host.innerHTML = html;

        // Bold wrapping inline code parses cleanly without leaking raw backticks
        const strongs = [...host.querySelectorAll('strong')];
        expect(strongs.length).toBeGreaterThanOrEqual(2);
        expect(strongs[0].querySelectorAll('code').length).toBe(2);
        expect(strongs[0].textContent).not.toContain('`');

        // Nested bullet list stays inside the first ordered list item
        const ol = host.querySelector('ol');
        expect(ol?.querySelectorAll(':scope > li')).toHaveLength(2);
        expect(ol?.querySelector(':scope > li > ul')?.querySelectorAll('li')).toHaveLength(2);

        // Inline KaTeX rendered in list item 2
        expect(host.querySelector('.katex')).not.toBeNull();
        expect(host.querySelector('.katex-error')).toBeNull();

        // Blockquote, highlighted fenced code block (without triggering KaTeX on "$5"), and wrapped table
        expect(host.querySelector('blockquote p')?.textContent).toBe('引用说明');
        const codeEl = host.querySelector('pre code');
        expect(codeEl?.textContent).toContain('"$5"');
        expect(codeEl?.querySelector('.katex')).toBeNull();
        expect(host.querySelector('.wb-md-table table tbody td strong code')?.textContent).toBe('c');
    });

    test('renders inline and display LaTeX delimiters while leaving currency amounts untouched', () => {
        const md = [
            'Currency: $5 and $10, range $5-$10, and mixed $5 with $x + 1$.',
            '',
            'Paren inline: \\(a^2 + b^2 = c^2\\).',
            '',
            '$$',
            '\\frac{a+b}{c} + \\sqrt{x^2 + 1}',
            '$$',
            '',
            '\\[',
            'E = mc^2',
            '\\]',
            '',
            '\\begin{align*}',
            'a &= 1 \\\\',
            'b &= 2',
            '\\end{align*}',
        ].join('\n');

        const html = renderer.renderHtml(md);
        const host = document.createElement('div');
        host.innerHTML = html;

        const firstP = host.querySelector('p');
        expect(firstP?.textContent).toContain('$5 and $10, range $5-$10, and mixed $5 with ');
        expect(firstP?.querySelectorAll('.katex')).toHaveLength(1);

        expect(host.querySelectorAll('.katex-display')).toHaveLength(3);
        expect(host.querySelector('.katex-error')).toBeNull();
        // Square root emits SVG inside KaTeX and survives DOMPurify
        expect(host.querySelector('.katex svg')).not.toBeNull();
    });

    test('escapes raw HTML tags as visible text, blocks unsafe protocols, and does not linkify filenames', () => {
        const md = [
            '<script>alert(1)</script>',
            'Tags like <thought> and <available_skills> stay visible.',
            'Filenames like SKILL.md or card.json are not links, while https://luker.cups.moe is.',
            '[bad](javascript:alert(1)) [ok](https://luker.cups.moe/docs)',
        ].join('\n\n');

        const html = renderer.renderHtml(md);
        const host = document.createElement('div');
        host.innerHTML = html;

        expect(host.querySelector('script')).toBeNull();
        expect(host.textContent).toContain('<thought>');
        expect(host.textContent).toContain('<available_skills>');

        const links = [...host.querySelectorAll('a')];
        const hrefs = links.map(a => a.getAttribute('href'));
        expect(hrefs).not.toContain('http://SKILL.md');
        expect(hrefs.some(h => h && h.toLowerCase().startsWith('javascript:'))).toBe(false);
        expect(hrefs).toContain('https://luker.cups.moe');
        expect(hrefs).toContain('https://luker.cups.moe/docs');
        const externalLinks = links.filter(a => a.getAttribute('href'));
        expect(externalLinks).toHaveLength(2);
        for (const a of externalLinks) {
            expect(a.getAttribute('target')).toBe('_blank');
            expect(a.getAttribute('rel')).toBe('noopener noreferrer');
        }
    });
});

describe('markdown-renderer (Main chat Showdown + KaTeX + DOMPurify)', () => {
    const sd = new showdown.Converter({
        emoji: true,
        literalMidWordUnderscores: true,
        parseImgDimensions: true,
        tables: true,
        underline: true,
        simpleLineBreaks: true,
        strikethrough: true,
        disableForced4SpacesIndentedSublists: true,
    });

    function renderChatMessage(raw) {
        const { text, placeholders } = extractMathPlaceholders(raw);
        let html = sd.makeHtml(text);
        html = restoreMathPlaceholders(html, placeholders);
        const purify = createChatDomPurifyWithPrefixHook();
        return purify.sanitize(html, {
            RETURN_DOM: false,
            RETURN_DOM_FRAGMENT: false,
            RETURN_TRUSTED_TYPE: false,
            MESSAGE_SANITIZE: true,
            ADD_TAGS: ['custom-style'],
        });
    }

    test('renders inline and display KaTeX in chat messages without custom- prefix breaking KaTeX layout classes', () => {
        const raw = [
            'The limit is $K$ and $a_1 + a_2 = b_3$, costing $5 to $10.',
            '',
            '$$\\frac{1}{2} + \\sqrt{x}$$',
            '',
            '\\begin{align*}x &= 1 \\\\ y &= 2\\end{align*}',
        ].join('\n');

        const html = renderChatMessage(raw);
        const host = document.createElement('div');
        host.innerHTML = html;

        expect(host.textContent).toContain('costing $5 to $10.');
        expect(host.querySelectorAll('.katex')).toHaveLength(4);
        expect(host.querySelectorAll('.katex-display')).toHaveLength(2);
        expect(host.querySelector('.custom-katex')).toBeNull();
        expect(host.querySelector('.custom-katex-html')).toBeNull();
        expect(host.querySelector('.custom-katex-mathml')).toBeNull();
        expect(host.querySelector('.katex .katex-html')).not.toBeNull();
        expect(host.querySelector('.katex .katex-mathml')).not.toBeNull();
        expect(host.querySelector('.katex svg')).not.toBeNull();
    });

    test('preserves HTML frontend fenced blocks and style/HTML blocks untouched for third-party renderers', () => {
        const raw = [
            '<details><summary>Status</summary>',
            '```html',
            '<!DOCTYPE html><html><body><script>const a = "$x$"; const b = $(el);</script></body></html>',
            '```',
            '</details>',
            '',
            '<div class="card" data-price="$5" data-other="$10">',
            '  <div class="header">Title</div>',
            '',
            '    <div class="body">Content</div>',
            '</div>',
            '',
            'Inline code `$K$` stays literal, while $K$ renders.',
        ].join('\n');

        const html = renderChatMessage(raw);
        const host = document.createElement('div');
        host.innerHTML = html;

        // Fenced HTML card remains a <pre><code> containing raw HTML text untouched by KaTeX
        const preCode = host.querySelector('pre code');
        expect(preCode).not.toBeNull();
        expect(preCode?.textContent).toContain('<!DOCTYPE html><html><body>');
        expect(preCode?.textContent).toContain('const a = "$x$"');

        // Indented HTML card body after blank line stays real HTML (not turned into <pre><code>)
        expect(host.querySelector('.custom-card .custom-body')?.textContent).toBe('Content');
        expect(host.querySelector('.custom-card')?.getAttribute('data-price')).toBe('$5');
        expect(host.querySelector('.custom-card')?.getAttribute('data-other')).toBe('$10');

        // Inline code is untouched while actual inline math renders
        const inlineCode = [...host.querySelectorAll('code')].find(el => !el.closest('pre'));
        expect(inlineCode?.textContent).toBe('$K$');
        expect(host.querySelectorAll('.katex')).toHaveLength(1);
    });

    test('blocks spoofed katex wrapper classes from escaping custom- prefixing', () => {
        const html = renderChatMessage('<span class="katex menu_button">x</span><span class="katex"><div class="btn">y</div></span>');
        const host = document.createElement('div');
        host.innerHTML = html;

        const firstSpan = host.querySelector('span');
        expect(firstSpan?.getAttribute('class')).toBe('custom-katex custom-menu_button');
        expect(host.querySelector('div')?.getAttribute('class')).toBe('custom-btn');
    });

    test('preserves katex-pending placeholders across chat sanitization and hydrates them once KaTeX loads', () => {
        const purify = createChatDomPurifyWithPrefixHook();
        const sanitized = purify.sanitize(
            '<p>Energy: <span class="katex-pending" data-katex-tex="E = mc^2" data-katex-display="0">$E = mc^2$</span></p>',
            { MESSAGE_SANITIZE: true, RETURN_DOM: false },
        );
        const host = document.createElement('div');
        host.innerHTML = sanitized;

        const pending = host.querySelector('.katex-pending[data-katex-tex]');
        expect(pending).not.toBeNull();
        expect(pending?.getAttribute('class')).toBe('katex-pending');
        expect(pending?.getAttribute('data-katex-tex')).toBe('E = mc^2');

        hydratePendingKatexElements(host, katex);
        expect(host.querySelector('.katex-pending')).toBeNull();
        expect(host.querySelector('.katex')).not.toBeNull();
        expect(host.textContent).toContain('E');
    });
});
