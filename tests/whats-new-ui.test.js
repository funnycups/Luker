/**
 * @jest-environment jsdom
 */

import { afterEach, describe, expect, jest, test } from '@jest/globals';

import {
    createWhatsNewInitializer,
    renderChangelogMarkdown,
    showWhatsNewModal,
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
});

describe('showWhatsNewModal', () => {
    const releasePayload = {
        show: true,
        kind: 'release',
        currentVersion: '2.9.0-rc.4',
        previousVersion: '2.9.0-rc.2',
        currentRevision: 'a8bd55a9e',
        previousRevision: '111111111',
        branch: 'release',
        sections: [
            { version: null, date: null, unreleased: true, markdown: '### Fixes\n\n- Fixed session naming.' },
            { version: '2.9.0-rc.4', date: '2026-11-23', unreleased: false, markdown: '### Workbench\n\n- Added floating window.' },
            { version: '2.9.0-rc.3', date: '2026-11-21', unreleased: false, markdown: '### Docs\n\n- Added [Guide](/guide/getting-started).' },
        ],
        changelogUrl: 'https://luker.cups.moe/changelog',
        compareUrl: null,
    };

    test('renders native popup modal with multi-version sections and calls onAck once on Got it', async () => {
        const onAck = jest.fn(async () => {});
        const modalPromise = showWhatsNewModal(releasePayload, { onAck });

        const dialog = document.querySelector('dialog.popup.popup--flush.wn-dialog');
        expect(dialog).not.toBeNull();
        expect(dialog.querySelector('.popup-title')?.textContent).toContain('v2.9.0-rc.4');
        expect(dialog.querySelector('.wn-range-pill')?.textContent).toContain('v2.9.0-rc.2');
        expect(dialog.querySelector('.wn-range-pill')?.textContent).toContain('v2.9.0-rc.4');

        const versionCards = dialog.querySelectorAll('.wn-version');
        expect(versionCards).toHaveLength(3);
        expect(versionCards[0].textContent).toContain('Fixed session naming.');
        expect(versionCards[1].textContent).toContain('v2.9.0-rc.4');
        expect(versionCards[2].textContent).toContain('v2.9.0-rc.3');

        const fullLink = dialog.querySelector('a.wn-changelog-link');
        expect(fullLink?.getAttribute('href')).toBe('https://luker.cups.moe/changelog');

        const gotItBtn = /** @type {HTMLButtonElement} */ (dialog.querySelector('button.popup-btn.is-primary'));
        gotItBtn.click();
        await modalPromise;

        expect(document.querySelector('dialog.popup.wn-dialog')).toBeNull();
        expect(onAck).toHaveBeenCalledTimes(1);
    });

    test('renders dev update title, revision range, and compare link', async () => {
        const devPayload = {
            show: true,
            kind: 'dev',
            currentVersion: '2.9.0-rc.4',
            previousVersion: '2.9.0-rc.4',
            currentRevision: 'a8bd55a9e',
            previousRevision: '9d17a9735',
            branch: 'release',
            sections: [],
            changelogUrl: 'https://luker.cups.moe/changelog',
            compareUrl: 'https://github.com/funnycups/Luker/compare/9d17a9735...a8bd55a9e',
        };
        const onAck = jest.fn(async () => {});
        const modalPromise = showWhatsNewModal(devPayload, { onAck });

        const dialog = document.querySelector('dialog.popup.wn-dialog');
        expect(dialog.querySelector('.popup-title')?.textContent).toContain('a8bd55a9e');
        expect(dialog.querySelector('.wn-range-pill')?.textContent).toContain('9d17a9735');
        expect(dialog.querySelector('.wn-range-pill')?.textContent).toContain('a8bd55a9e');
        expect(dialog.querySelector('.wn-empty-note')?.textContent?.trim().length).toBeGreaterThan(0);
        expect(dialog.querySelector('a.wn-compare-link')?.getAttribute('href')).toBe(devPayload.compareUrl);

        // Dismiss via Escape key
        dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await modalPromise;
        expect(onAck).toHaveBeenCalledTimes(1);
    });

    test('dismisses via close button and backdrop click, and surfaces ack errors via toastr', async () => {
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const toastrError = jest.fn();
        window.toastr = { error: toastrError };

        const failingAck = jest.fn(async () => {
            throw new Error('network down');
        });
        const p1 = showWhatsNewModal({ ...releasePayload, sections: [] }, { onAck: failingAck });
        const closeBtn = /** @type {HTMLButtonElement} */ (document.querySelector('dialog.popup.wn-dialog .popup-ibtn'));
        closeBtn.click();
        await p1;

        expect(failingAck).toHaveBeenCalledTimes(1);
        expect(errorSpy).toHaveBeenCalled();
        expect(toastrError).toHaveBeenCalled();

        const okAck = jest.fn(async () => {});
        const p2 = showWhatsNewModal({ ...releasePayload, sections: [] }, { onAck: okAck });
        const dialog = document.querySelector('dialog.popup.wn-dialog');
        dialog.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        dialog.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await p2;
        expect(okAck).toHaveBeenCalledTimes(1);

        errorSpy.mockRestore();
    });

    test('traps Tab focus inside dialog and dismisses on document-level Escape even when focus is outside', async () => {
        const outsideBtn = document.createElement('button');
        outsideBtn.textContent = 'Outside';
        document.body.appendChild(outsideBtn);
        outsideBtn.focus();

        const onAck = jest.fn(async () => {});
        const modalPromise = showWhatsNewModal({ ...releasePayload, sections: [] }, { onAck });

        const dialog = document.querySelector('dialog.popup.wn-dialog');
        const closeBtn = /** @type {HTMLButtonElement} */ (dialog.querySelector('.popup-ibtn'));
        const gotItBtn = /** @type {HTMLButtonElement} */ (dialog.querySelector('button.popup-btn.is-primary'));

        // Tab from last focusable wraps to first focusable inside dialog.
        gotItBtn.focus();
        const tabForward = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
        document.dispatchEvent(tabForward);
        expect(tabForward.defaultPrevented).toBe(true);
        expect(document.activeElement).toBe(closeBtn);

        // Shift+Tab from first focusable wraps to last focusable inside dialog.
        const tabBackward = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
        document.dispatchEvent(tabBackward);
        expect(tabBackward.defaultPrevented).toBe(true);
        expect(document.activeElement).toBe(gotItBtn);

        // Escape dispatched on document while focus is outside still dismisses modal.
        outsideBtn.focus();
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await modalPromise;

        expect(document.querySelector('dialog.popup.wn-dialog')).toBeNull();
        expect(onAck).toHaveBeenCalledTimes(1);
    });

    test('focuses dialog container without stray focus ring on Got it and restores prior focus on dismiss', async () => {
        const origRAF = globalThis.requestAnimationFrame;
        const origCAF = globalThis.cancelAnimationFrame;
        globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
        globalThis.cancelAnimationFrame = (id) => clearTimeout(id);

        const trigger = document.createElement('button');
        trigger.textContent = 'Trigger';
        document.body.appendChild(trigger);
        trigger.focus();

        try {
            const modalPromise = showWhatsNewModal({ ...releasePayload, sections: [] });
            const dialog = /** @type {HTMLDialogElement} */ (document.querySelector('dialog.popup.wn-dialog'));
            const closeBtn = /** @type {HTMLButtonElement} */ (dialog.querySelector('.wn-head .popup-ibtn'));
            const gotItBtn = /** @type {HTMLButtonElement} */ (dialog.querySelector('button.popup-btn.is-primary'));

            // Initial focus lands on dialog (no stray focus-visible ring on Got it), and Tab enters controls cleanly.
            await new Promise(r => setTimeout(r, 10));
            expect(document.activeElement).toBe(dialog);
            expect(document.activeElement).not.toBe(gotItBtn);

            const tabFromDialog = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
            document.dispatchEvent(tabFromDialog);
            expect(tabFromDialog.defaultPrevented).toBe(true);
            expect(document.activeElement).toBe(closeBtn);

            gotItBtn.click();
            await modalPromise;
            expect(document.activeElement).toBe(trigger);
        } finally {
            globalThis.requestAnimationFrame = origRAF;
            globalThis.cancelAnimationFrame = origCAF;
        }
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
