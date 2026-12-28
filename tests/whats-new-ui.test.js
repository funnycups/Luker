/**
 * @jest-environment jsdom
 */

import { afterEach, describe, expect, jest, test } from '@jest/globals';

import {
    createWhatsNewInitializer,
    renderChangelogMarkdown,
} from '../public/scripts/whats-new.js';

afterEach(() => {
    document.body.innerHTML = '';
    document.head.innerHTML = '';
    delete document.documentElement.dataset.theme;
    localStorage.clear();
    delete window.toastr;
});

describe('renderChangelogMarkdown', () => {
    test('renders category headings, bullet lists, inline bold, and inline code safely', () => {
        const md = [
            '### Workbench',
            '',
            '- Added **floating** window with `tokens.css` support.',
            '- Improved layout.',
        ].join('\n');

        const root = renderChangelogMarkdown(md);
        expect(root.querySelector('h4')?.textContent).toBe('Workbench');
        const items = root.querySelectorAll('ul > li');
        expect(items).toHaveLength(2);
        expect(items[0].querySelector('strong')?.textContent).toBe('floating');
        expect(items[0].querySelector('code')?.textContent).toBe('tokens.css');
    });

    test('rewrites root-relative docs links to luker.cups.moe and linkifies bare https URLs', () => {
        const md = [
            '- Added [Workbench Guide](/zh-CN/features/workbench) and [API](/development/extension-api/workbench).',
            '* @user contributed in https://github.com/funnycups/Luker/pull/64',
        ].join('\n');

        const root = renderChangelogMarkdown(md);
        const links = Array.from(root.querySelectorAll('a'));
        expect(links).toHaveLength(3);
        expect(links[0].getAttribute('href')).toBe('https://luker.cups.moe/zh-CN/features/workbench');
        expect(links[0].getAttribute('target')).toBe('_blank');
        expect(links[0].getAttribute('rel')).toBe('noopener noreferrer');
        expect(links[0].textContent).toBe('Workbench Guide');

        expect(links[1].getAttribute('href')).toBe('https://luker.cups.moe/development/extension-api/workbench');
        expect(links[2].getAttribute('href')).toBe('https://github.com/funnycups/Luker/pull/64');
    });

    test('rejects unsafe link protocols without leaving stray parens and escapes raw HTML tags as text', () => {
        const md = [
            '- [Click me](javascript:alert(1)) and [Data](data:text/html,hi)',
            '- Raw <script>window.__xss = 1</script> payload.',
        ].join('\n');

        const root = renderChangelogMarkdown(md);
        expect(root.querySelectorAll('a')).toHaveLength(0);
        expect(root.querySelectorAll('script')).toHaveLength(0);
        expect(root.textContent).toContain('Click me and Data');
        expect(root.textContent).not.toContain('Click me)');
        expect(root.textContent).toContain('<script>window.__xss = 1</script>');
    });

    test('renders inline code and links nested inside bold spans and preserves balanced parentheses in URLs', () => {
        const md = [
            '- **New API (`updateCharacterData`) with [Docs](/features/workbench).**',
            '- See [Article](https://en.wikipedia.org/wiki/Foo_(bar)) for details.',
        ].join('\n');

        const root = renderChangelogMarkdown(md);
        const items = root.querySelectorAll('ul > li');
        expect(items).toHaveLength(2);

        const strong = items[0].querySelector('strong');
        expect(strong).not.toBeNull();
        expect(strong.querySelector('code')?.textContent).toBe('updateCharacterData');
        expect(strong.querySelector('a')?.getAttribute('href')).toBe('https://luker.cups.moe/features/workbench');
        expect(strong.textContent).not.toContain('`');

        const wikiLink = items[1].querySelector('a');
        expect(wikiLink?.getAttribute('href')).toBe('https://en.wikipedia.org/wiki/Foo_(bar)');
        expect(wikiLink?.textContent).toBe('Article');
        expect(items[1].textContent).toBe('See Article for details.');
    });

    test('unwraps VitePress <span v-pre> wrappers while keeping code literals and other raw HTML escaped', () => {
        const md = [
            '- 修复了 <span v-pre>`{{each}}`</span> 遍历内联 JSON 字面量时，字面量内含 <span v-pre>`}}`</span> 的问题，例如 <span v-pre>`{{each::{"a":1,"b":2}}}`</span>。',
            '- Literal `<span v-pre>` and `</span>` in code stay intact, and <span>other</span> stays escaped.',
        ].join('\n');

        const root = renderChangelogMarkdown(md);
        const items = root.querySelectorAll('ul > li');
        expect(items).toHaveLength(2);

        const codes0 = Array.from(items[0].querySelectorAll('code')).map(el => el.textContent);
        expect(codes0).toEqual(['{{each}}', '}}', '{{each::{"a":1,"b":2}}}']);
        expect(items[0].textContent).toBe('修复了 {{each}} 遍历内联 JSON 字面量时，字面量内含 }} 的问题，例如 {{each::{"a":1,"b":2}}}。');
        expect(items[0].textContent).not.toContain('<span v-pre>');
        expect(items[0].textContent).not.toContain('</span>');

        const codes1 = Array.from(items[1].querySelectorAll('code')).map(el => el.textContent);
        expect(codes1).toEqual(['<span v-pre>', '</span>']);
        expect(items[1].querySelectorAll('span')).toHaveLength(0);
        expect(items[1].textContent).toContain('<span>other</span>');
    });

    test('renders collapsible <details>/<summary> blocks with nested headings and lists while rejecting attributed or unclosed tags', () => {
        const md = [
            '- **Performance**: Reduced memory footprint.',
            '',
            '<details>',
            '<summary>Detailed changes</summary>',
            '',
            '### Platform',
            '',
            '- Deferred heavy scripts.',
            '- Fixed `<script>alert(1)</script>` escaping.',
            '',
            '</details>',
            '',
            '<details onclick="alert(1)">',
            '<summary>Unsafe</summary>',
            '</details>',
            '',
            '<details>',
            '<summary>Unclosed</summary>',
            'Remains plain text.',
        ].join('\n');

        const root = renderChangelogMarkdown(md);
        const topLists = Array.from(root.children).filter(el => el.tagName === 'UL');
        expect(topLists).toHaveLength(1);
        expect(topLists[0].querySelector('strong')?.textContent).toBe('Performance');

        const detailsList = root.querySelectorAll('details.wn-details');
        expect(detailsList).toHaveLength(1);
        const details = detailsList[0];
        expect(details.hasAttribute('open')).toBe(false);
        expect(details.querySelector('summary.wn-details-summary')?.textContent).toBe('Detailed changes');
        expect(details.querySelector('.wn-details-body > h4')?.textContent).toBe('Platform');
        const nestedItems = details.querySelectorAll('.wn-details-body ul > li');
        expect(nestedItems).toHaveLength(2);
        expect(nestedItems[0].textContent).toBe('Deferred heavy scripts.');
        expect(nestedItems[1].querySelector('code')?.textContent).toBe('<script>alert(1)</script>');

        expect(root.querySelectorAll('script')).toHaveLength(0);
        expect(root.textContent).toContain('<details onclick="alert(1)">');
        expect(root.textContent).toContain('<details>');
        expect(root.textContent).toContain('Unclosed');
    });
});

describe('initWhatsNew coordination', () => {
    test('waits for announcements gate (even if it rejects), fetches whats-new, and posts ack on dismiss', async () => {
        let releaseGate;
        const gate = new Promise((_resolve, reject) => {
            releaseGate = () => reject(new Error('announcements failed'));
        });

        const calls = [];
        const fetchImpl = jest.fn(async (url, init) => {
            calls.push({ url, body: JSON.parse(init.body) });
            if (url === '/api/users/whats-new') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        show: true,
                        kind: 'release',
                        currentVersion: '2.9.0-rc.4',
                        previousVersion: '2.9.0-rc.3',
                        currentRevision: 'a8bd55a9e',
                        previousRevision: '9d17a9735',
                        sections: [],
                        changelogUrl: 'https://luker.cups.moe/zh-CN/changelog',
                        compareUrl: null,
                    }),
                };
            }
            return { ok: true, status: 204, json: async () => null };
        });

        const initWhatsNew = createWhatsNewInitializer();
        const runPromise = initWhatsNew({
            getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'tok' }),
            getLocale: () => 'zh-cn',
            waitForAnnouncements: () => gate,
            fetchImpl,
        });

        // Must not fetch before announcements gate settles
        await Promise.resolve();
        expect(calls).toHaveLength(0);

        releaseGate();
        // Wait for modal to mount
        for (let i = 0; i < 20 && !document.querySelector('dialog.popup.wn-dialog'); i++) {
            await new Promise(r => setTimeout(r, 5));
        }
        expect(calls).toEqual([{ url: '/api/users/whats-new', body: { locale: 'zh-cn' } }]);
        expect(document.querySelector('dialog.popup.wn-dialog')).not.toBeNull();

        /** @type {HTMLButtonElement} */ (document.querySelector('dialog.popup.wn-dialog button.popup-btn.is-primary')).click();
        await runPromise;

        expect(calls).toEqual([
            { url: '/api/users/whats-new', body: { locale: 'zh-cn' } },
            { url: '/api/users/whats-new/ack', body: { version: '2.9.0-rc.4', revision: 'a8bd55a9e' } },
        ]);
    });
});
