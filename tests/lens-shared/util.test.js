/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, test, expect, beforeAll, beforeEach } from '@jest/globals';

import {
    clear,
    copyText,
    formatDuration,
    formatTime,
    formatTokens,
    getTopmostOpenDialog,
    hashString,
    h,
    initialOf,
    put,
    relativeTime,
    truncate,
} from '../../public/scripts/lens-shared/util.js';
import { registerLensSharedLocaleData } from '../../public/scripts/lens-shared/locale-data.js';
import {
    button,
    checkRow,
    confirmDialog,
    emptyState,
    formField,
    iconButton,
    promptDialog,
    sectionTitle,
    segmented,
    selectInput,
    switchControl,
} from '../../public/scripts/lens-shared/ui.js';

const table = {};

beforeAll(() => {
    globalThis.Luker = { getContext: () => ({ translate: (text) => table[text] ?? text }) };
});

beforeEach(() => {
    document.body.innerHTML = '';
    for (const key of Object.keys(table)) delete table[key];
});

describe('lens-shared util', () => {
    test('h() renders HTML tags passed as text or children as text nodes, never parsed HTML', () => {
        const xss = '<img src=x onerror="alert(1)"><script>boom()</script>';
        const viaText = h('div', { class: 'box', text: xss });
        expect(viaText.querySelector('img')).toBeNull();
        expect(viaText.querySelector('script')).toBeNull();
        expect(viaText.textContent).toBe(xss);

        const viaChildren = h('div', null, xss, ['<b>bold</b>']);
        expect(viaChildren.querySelector('img')).toBeNull();
        expect(viaChildren.querySelector('script')).toBeNull();
        expect(viaChildren.querySelector('b')).toBeNull();
        expect(viaChildren.textContent).toBe(`${xss}<b>bold</b>`);
    });

    test('put() skips nullish/false children and clear() empties the element', () => {
        const el = h('div');
        put(el, null, undefined, false, 'hello', [' ', h('span', { text: 'world' })]);
        expect(el.textContent).toBe('hello world');
        expect(el.querySelector('span')?.textContent).toBe('world');
        clear(el);
        expect(el.childNodes.length).toBe(0);
    });

    test('formatTime includes seconds unless told otherwise', () => {
        const date = new Date(2026, 0, 2, 3, 4, 5);
        expect(formatTime(date)).toBe('03:04:05');
        expect(formatTime(date, { seconds: false })).toBe('03:04');
        expect(formatTime('not a date')).toBe('');
    });

    test('formatTokens scales', () => {
        expect(formatTokens(950)).toBe('950');
        expect(formatTokens(1234)).toBe('1.2k');
        expect(formatTokens(15300)).toBe('15k');
        expect(formatTokens(2400000)).toBe('2.4M');
    });

    test('formatDuration', () => {
        expect(formatDuration(250)).toBe('250ms');
        expect(formatDuration(1500)).toBe('1.5s');
        expect(formatDuration(-1)).toBe('—');
    });

    test('hashString is stable and initialOf upper-cases', () => {
        expect(hashString('abc')).toBe(hashString('abc'));
        expect(hashString('abc')).not.toBe(hashString('abd'));
        expect(initialOf('  zoe')).toBe('Z');
        expect(initialOf('')).toBe('?');
        expect(truncate('abcdef', 4)).toBe('abc…');
    });

    test('relativeTime translates through active locale table and substitutes numeric placeholders', () => {
        const now = new Date(2026, 5, 15, 12, 0, 0).getTime();
        expect(relativeTime(0, now)).toBe('');
        expect(relativeTime(now - 1000, now).length).toBeGreaterThan(0);
        expect(relativeTime(now - 5 * 60e3, now)).toContain('5');
        table['${0} days ago'] = 'LOCALIZED_${0}_DAYS';
        expect(relativeTime(now - 3 * 86400e3, now)).toBe('LOCALIZED_3_DAYS');
    });

    test('getTopmostOpenDialog, copyText fallback, and confirmDialog find open dialog even when closed or closing sibling dialogs follow', async () => {
        const openDlg = document.createElement('dialog');
        openDlg.setAttribute('open', '');
        const closingDlg = document.createElement('dialog');
        closingDlg.setAttribute('open', '');
        closingDlg.setAttribute('closing', '');
        const closedDlg = document.createElement('dialog');
        document.body.append(openDlg, closingDlg, closedDlg);

        // :last-of-type would wrongly return null here because closedDlg is last-of-type
        expect(getTopmostOpenDialog(document)).toBe(openDlg);

        // confirmDialog without explicit host mounts into openDlg, not document.body
        const confirmPromise = confirmDialog({ title: 'Trailing sibling test' });
        expect(openDlg.querySelector('.lw-dialog-backdrop')).not.toBeNull();
        expect(document.body.querySelector(':scope > .lw-dialog-backdrop')).toBeNull();
        openDlg.querySelector('.lw-btn.is-ghost').click();
        await expect(confirmPromise).resolves.toBe(false);

        // copyText fallback mounts its temporary textarea inside openDlg
        const origClipboard = navigator.clipboard;
        const origExecCommand = document.execCommand;
        let mountedParent = null;
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText: async () => { throw new Error('blocked'); } },
        });
        document.execCommand = () => {
            mountedParent = document.querySelector('textarea[readonly]')?.parentElement ?? null;
            return true;
        };
        try {
            await expect(copyText('copied-value')).resolves.toBe(true);
            expect(mountedParent).toBe(openDlg);
        } finally {
            Object.defineProperty(navigator, 'clipboard', { configurable: true, value: origClipboard });
            document.execCommand = origExecCommand;
        }
    });
});

describe('lens-shared locale-data contract', () => {
    test('registers matching zh-cn and zh-tw keys without unescaped semicolons', () => {
        const captured = {};
        registerLensSharedLocaleData((locale, data) => {
            captured[locale] = data;
        });

        expect(Object.keys(captured)).toEqual(['zh-cn', 'zh-tw']);
        const cnKeys = Object.keys(captured['zh-cn']).sort();
        const twKeys = Object.keys(captured['zh-tw']).sort();
        expect(cnKeys).toEqual(twKeys);

        for (const key of cnKeys) {
            expect(key.replace(/\\;/g, '')).not.toContain(';');
        }
    });
});

describe('lens-shared ui primitives', () => {
    test('renders shared controls safely without innerHTML', () => {
        let clicked = 0;
        const btn = button('<script>x</script>', () => { clicked += 1; }, { iconName: 'plus', primary: true });
        expect(btn.tagName).toBe('BUTTON');
        expect(btn.querySelector('script')).toBeNull();
        expect(btn.textContent).toBe('<script>x</script>');
        btn.click();
        expect(clicked).toBe(1);

        const ibtn = iconButton('x', 'Close', () => { clicked += 1; }, { pressed: true });
        expect(ibtn.getAttribute('aria-pressed')).toBe('true');
        expect(ibtn.getAttribute('aria-label')).toBe('Close');
        ibtn.click();
        expect(clicked).toBe(2);

        let switched = false;
        const sw = switchControl('Enable', false, (next) => { switched = next; });
        expect(sw.getAttribute('role')).toBe('switch');
        expect(sw.getAttribute('aria-checked')).toBe('false');
        sw.click();
        expect(switched).toBe(true);
        expect(sw.getAttribute('aria-checked')).toBe('true');

        let segVal = 'a';
        const seg = segmented(
            [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }],
            segVal,
            (next) => { segVal = next; },
            { ariaLabel: 'Mode' },
        );
        seg.querySelectorAll('button')[1].click();
        expect(segVal).toBe('b');

        let checked = false;
        const chk = checkRow({ checked, label: 'Confirm', note: 'Details', onChange: (v) => { checked = v; } });
        expect(chk.getAttribute('role')).toBe('checkbox');
        chk.click();
        expect(checked).toBe(true);
        expect(chk.getAttribute('aria-checked')).toBe('true');

        const sec = sectionTitle('Header', h('span', { text: 'Extra' }));
        expect(sec.textContent).toContain('Header');
        expect(sec.textContent).toContain('Extra');

        const emp = emptyState('info', 'Nothing here', 'Try again');
        expect(emp.textContent).toContain('Nothing here');
        expect(emp.textContent).toContain('Try again');

        let selected = 'one';
        const sel = selectInput(
            [{ value: 'one', label: 'One' }, { value: 'two', label: 'Two' }],
            selected,
            (v) => { selected = v; },
            { follow: true, dataset: { testPart: 'sample' }, ariaLabel: 'Pick item' },
        );
        expect(sel.classList.contains('luker-select')).toBe(true);
        expect(sel.select.tagName).toBe('SELECT');
        expect(sel.select.dataset.testPart).toBe('sample');
        expect(sel.trigger.classList.contains('is-follow')).toBe(true);
        expect(sel.select.classList.contains('is-follow')).toBe(true);
        expect(sel.value).toBe('one');
        expect(sel.options).toHaveLength(2);
        sel.value = 'two';
        sel.select.dispatchEvent(new Event('change'));
        expect(selected).toBe('two');
        expect(sel.trigger.classList.contains('is-follow')).toBe(false);
        sel.disabled = true;
        expect(sel.select.disabled).toBe(true);
        expect(sel.trigger.disabled).toBe(true);
        sel.disabled = false;

        const fld = formField('Name', sel);
        expect(fld.tagName).toBe('LABEL');
        expect(fld.querySelector('select')).toBe(sel.select);
        sel.destroy();
    });

    test('confirmDialog mounts safely and resolves boolean on confirm/cancel', async () => {
        const host = h('div');
        document.body.appendChild(host);

        const promiseTrue = confirmDialog(host, {
            title: 'Delete <b>item</b>?',
            lines: ['Line 1'],
            okLabel: 'Delete',
            danger: true,
        });
        const okBtn = host.querySelector('.lw-btn.is-danger');
        expect(okBtn).not.toBeNull();
        expect(host.querySelector('b')).toBeNull();
        okBtn.click();
        await expect(promiseTrue).resolves.toBe(true);
        expect(host.querySelector('.lw-dialog-backdrop')).toBeNull();

        const promiseFalse = confirmDialog(host, {
            title: 'Cancel test',
            lines: ['Line 1'],
        });
        const cancelBtn = host.querySelector('.lw-btn.is-ghost');
        expect(cancelBtn).not.toBeNull();
        cancelBtn.click();
        await expect(promiseFalse).resolves.toBe(false);
    });

    test('confirmDialog mounted on document.body adds .lw-surface and skips redundant .lw-surface inside surface hosts', async () => {
        const bodyPromise = confirmDialog({
            title: '',
            lines: ['Body mounted'],
            theme: 'light',
        });
        const bodyBackdrop = document.body.querySelector(':scope > .lw-dialog-backdrop');
        expect(bodyBackdrop).not.toBeNull();
        expect(bodyBackdrop.classList.contains('lw-surface')).toBe(true);
        expect(bodyBackdrop.dataset.theme).toBe('light');
        const bodyPanel = bodyBackdrop.querySelector('.lw-dialog');
        expect(bodyPanel.hasAttribute('aria-label')).toBe(false);
        expect(bodyBackdrop.style.width).toBe(`${Math.round(window.innerWidth)}px`);
        expect(bodyBackdrop.style.height).toBe(`${Math.round(window.innerHeight)}px`);

        bodyBackdrop.querySelector('.lw-btn.is-primary').click();
        await expect(bodyPromise).resolves.toBe(true);

        const surfaceHost = h('div', { class: 'wbench' });
        document.body.appendChild(surfaceHost);
        const surfacePromise = confirmDialog(surfaceHost, { title: 'Inside surface' });
        const innerBackdrop = surfaceHost.querySelector('.lw-dialog-backdrop');
        expect(innerBackdrop.classList.contains('lw-surface')).toBe(false);
        expect(innerBackdrop.querySelector('.lw-dialog').getAttribute('aria-label')).toBe('Inside surface');
        innerBackdrop.querySelector('.lw-btn.is-ghost').click();
        await expect(surfacePromise).resolves.toBe(false);
    });

    test('confirmDialog and promptDialog toggle body.lw-dialog-open for body-mounted dialogs and raise #toast-container z-index', async () => {
        const cssText = readFileSync(fileURLToPath(new URL('../../public/scripts/lens-shared/tokens.css', import.meta.url)), 'utf8');
        const styleEl = document.createElement('style');
        styleEl.textContent = cssText;
        document.head.appendChild(styleEl);

        const toast = h('div', { id: 'toast-container' });
        document.body.appendChild(toast);

        try {
            expect(document.body.classList.contains('lw-dialog-open')).toBe(false);
            expect(getComputedStyle(toast).zIndex).not.toBe('2147483000');

            // Non-body host must not toggle body.lw-dialog-open
            const localHost = h('div');
            document.body.appendChild(localHost);
            const localPromise = confirmDialog(localHost, { title: 'Scoped' });
            expect(document.body.classList.contains('lw-dialog-open')).toBe(false);
            localHost.querySelector('.lw-btn.is-ghost').click();
            await expect(localPromise).resolves.toBe(false);

            // Body-mounted nested dialogs keep body.lw-dialog-open until the last one closes
            const firstPromise = confirmDialog({ title: 'First' });
            expect(document.body.classList.contains('lw-dialog-open')).toBe(true);
            expect(getComputedStyle(toast).zIndex).toBe('2147483000');

            const secondPromise = promptDialog({ title: 'Second', defaultValue: 'abc' });
            expect(document.body.classList.contains('lw-dialog-open')).toBe(true);

            const backdrops = [...document.body.querySelectorAll(':scope > .lw-dialog-backdrop')];
            expect(backdrops).toHaveLength(2);
            backdrops[1].querySelector('.lw-btn.is-primary').click();
            await expect(secondPromise).resolves.toBe('abc');
            expect(document.body.classList.contains('lw-dialog-open')).toBe(true);
            expect(getComputedStyle(toast).zIndex).toBe('2147483000');

            backdrops[0].querySelector('.lw-btn.is-ghost').click();
            await expect(firstPromise).resolves.toBe(false);
            expect(document.body.classList.contains('lw-dialog-open')).toBe(false);
            expect(getComputedStyle(toast).zIndex).not.toBe('2147483000');

            // Native <dialog>-hosted confirmDialog also toggles body.lw-dialog-open so reparented #toast-container stays above dialog > .lw-dialog-backdrop
            const nativeDialog = document.createElement('dialog');
            document.body.appendChild(nativeDialog);
            nativeDialog.appendChild(toast);
            const dlgConfirm = confirmDialog(nativeDialog, { title: 'Dialog Host' });
            expect(document.body.classList.contains('lw-dialog-open')).toBe(true);
            expect(getComputedStyle(toast).zIndex).toBe('2147483000');
            nativeDialog.querySelector('.lw-btn.is-ghost').click();
            await expect(dlgConfirm).resolves.toBe(false);
            expect(document.body.classList.contains('lw-dialog-open')).toBe(false);
            document.body.appendChild(toast);
            nativeDialog.remove();
        } finally {
            styleEl.remove();
            document.body.classList.remove('lw-dialog-open');
        }
    });
});
