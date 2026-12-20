// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { describe, expect, jest, test } from '@jest/globals';

import {
    ensureLegacySelect2Loaded,
    installLazySelect2Hook,
} from '../../public/scripts/lib/legacy-select2-loader.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

const JQUERY_SOURCE = fs.readFileSync(path.join(REPO_ROOT, 'public/lib/jquery-3.5.1.min.js'), 'utf8');
const SELECT2_SOURCE = fs.readFileSync(path.join(REPO_ROOT, 'public/lib/select2.min.js'), 'utf8');
const SELECT2_PLACEHOLDER_SOURCE = fs.readFileSync(
    path.join(REPO_ROOT, 'public/lib/select2-search-placeholder.js'),
    'utf8',
);

function createIsolatedBrowserEnv({ assetBase = '' } = {}) {
    const dom = new JSDOM('<!doctype html><html><head><link id="theme-overrides-style" rel="stylesheet" href="css/theme-overrides.css"></head><body></body></html>', {
        url: 'http://localhost/',
        runScripts: 'outside-only',
    });
    const { window: win } = dom;
    const { document: doc } = win;
    if (assetBase) {
        win.__LUKER_ASSET_BASE__ = assetBase;
    }
    win.eval(JQUERY_SOURCE);

    const loadedScriptSrcs = [];
    const origBodyAppend = doc.body.appendChild.bind(doc.body);
    const origHeadAppend = doc.head.appendChild.bind(doc.head);

    const handleScriptMount = (el) => {
        if (el.tagName === 'SCRIPT' && el.src) {
            loadedScriptSrcs.push(el.getAttribute('src'));
            queueMicrotask(() => {
                try {
                    if (el.src.includes('lib/select2.min.js')) {
                        win.eval(SELECT2_SOURCE);
                    } else if (el.src.includes('lib/select2-search-placeholder.js')) {
                        win.eval(SELECT2_PLACEHOLDER_SOURCE);
                    }
                    el.dispatchEvent(new win.Event('load'));
                } catch (err) {
                    el.dispatchEvent(new win.ErrorEvent('error', { error: err, message: err.message }));
                }
            });
        }
    };

    doc.body.appendChild = (el) => {
        const res = origBodyAppend(el);
        handleScriptMount(el);
        return res;
    };
    doc.head.appendChild = (el) => {
        const res = origHeadAppend(el);
        handleScriptMount(el);
        return res;
    };

    return { dom, win, doc, loadedScriptSrcs };
}

describe('Select2 first-paint removal and legacy-select2-loader', () => {
    test('public/index.html no longer includes blocking first-paint Select2 CSS or JS tags', () => {
        const indexHtml = fs.readFileSync(path.join(REPO_ROOT, 'public/index.html'), 'utf8');
        expect(indexHtml).not.toContain('css/select2.min.css');
        expect(indexHtml).not.toContain('css/select2-overrides.css');
        expect(indexHtml).not.toContain('lib/select2.min.js');
        expect(indexHtml).not.toContain('lib/select2-search-placeholder.js');
    });

    test('ensureLegacySelect2Loaded is single-flight idempotent, resolves versioned URLs in order, and auto-injects dropdownParent inside open <dialog>', async () => {
        const prevAssetBase = globalThis.__LUKER_ASSET_BASE__;
        globalThis.__LUKER_ASSET_BASE__ = '/_v/deadbeef1234';
        const { win, doc, loadedScriptSrcs } = createIsolatedBrowserEnv({ assetBase: '/_v/deadbeef1234' });

        try {
            installLazySelect2Hook({ doc, jq: win.jQuery });

            const [first, second] = await Promise.all([
                ensureLegacySelect2Loaded({ doc, jq: win.jQuery }),
                ensureLegacySelect2Loaded({ doc, jq: win.jQuery }),
            ]);
            expect(first).toBeUndefined();
            expect(second).toBeUndefined();

            // Stylesheets injected once in order before #theme-overrides-style
            const headLinks = Array.from(doc.head.querySelectorAll('link[rel="stylesheet"]'), (l) => l.getAttribute('href'));
            expect(headLinks).toEqual([
                '/_v/deadbeef1234/css/select2.min.css',
                '/_v/deadbeef1234/css/select2-overrides.css',
                'css/theme-overrides.css',
            ]);

            // Scripts loaded once in strict order: select2.min.js -> select2-search-placeholder.js
            expect(loadedScriptSrcs).toEqual([
                '/_v/deadbeef1234/lib/select2.min.js',
                '/_v/deadbeef1234/lib/select2-search-placeholder.js',
            ]);

            // Real Select2 + AMD registry are live
            expect(typeof win.jQuery.fn.select2).toBe('function');
            expect(typeof win.jQuery.fn.select2.amd?.require).toBe('function');

            // Select inside dialog[open] receives automatic dropdownParent = $(dialog)
            const dlg = doc.createElement('dialog');
            dlg.setAttribute('open', '');
            const selInDialog = doc.createElement('select');
            const opt = doc.createElement('option');
            opt.value = 'one';
            opt.textContent = 'One';
            selInDialog.appendChild(opt);
            dlg.appendChild(selInDialog);
            doc.body.appendChild(dlg);

            win.jQuery(selInDialog).select2({ searchInputPlaceholder: 'Find item...' });
            expect(selInDialog.classList.contains('select2-hidden-accessible')).toBe(true);
            const s2Instance = win.jQuery(selInDialog).data('select2');
            expect(s2Instance).toBeTruthy();
            expect(s2Instance.options.get('dropdownParent')?.[0]).toBe(dlg);

            // Explicit dropdownParent is preserved without override
            const customParent = doc.createElement('div');
            dlg.appendChild(customParent);
            const selExplicit = doc.createElement('select');
            dlg.appendChild(selExplicit);
            win.jQuery(selExplicit).select2({ dropdownParent: win.jQuery(customParent) });
            expect(win.jQuery(selExplicit).data('select2').options.get('dropdownParent')?.[0]).toBe(customParent);
        } finally {
            if (prevAssetBase === undefined) {
                delete globalThis.__LUKER_ASSET_BASE__;
            } else {
                globalThis.__LUKER_ASSET_BASE__ = prevAssetBase;
            }
        }
    });

    test('installLazySelect2Hook queues consecutive synchronous $(el).select2(opts) calls and replays them after loading real Select2', async () => {
        const { win, doc, loadedScriptSrcs } = createIsolatedBrowserEnv();
        installLazySelect2Hook({ doc, jq: win.jQuery });

        const selA = doc.createElement('select');
        selA.innerHTML = '<option value="a">Alpha</option>';
        const selB = doc.createElement('select');
        selB.innerHTML = '<option value="b">Beta</option>';
        doc.body.append(selA, selB);

        // Two consecutive synchronous calls before real Select2 has loaded
        const chainA = win.jQuery(selA).select2({ width: '100%' });
        const chainB = win.jQuery(selB).select2({ searchInputPlaceholder: 'Type...' });
        expect(chainA[0]).toBe(selA);
        expect(chainB[0]).toBe(selB);

        await ensureLegacySelect2Loaded({ doc, jq: win.jQuery });

        expect(loadedScriptSrcs).toHaveLength(2);
        expect(selA.classList.contains('select2-hidden-accessible')).toBe(true);
        expect(selB.classList.contains('select2-hidden-accessible')).toBe(true);
        expect(win.jQuery(selB).data('select2').options.get('searchInputPlaceholder')).toBe('Type...');
    });

    test('never exposes undefined $.fn.select2 while scripts are in flight and skips disconnected queued elements on replay', async () => {
        const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
            url: 'http://localhost/',
            runScripts: 'outside-only',
        });
        const { window: win } = dom;
        const { document: doc } = win;
        win.eval(JQUERY_SOURCE);

        const origAppend = doc.body.appendChild.bind(doc.body);
        const pendingScripts = [];
        doc.body.appendChild = (el) => {
            const res = origAppend(el);
            if (el.tagName === 'SCRIPT' && el.src) {
                pendingScripts.push(el);
            }
            return res;
        };

        installLazySelect2Hook({ doc, jq: win.jQuery });

        const connectedSel = doc.createElement('select');
        connectedSel.innerHTML = '<option value="1">One</option>';
        const removedSel = doc.createElement('select');
        removedSel.innerHTML = '<option value="2">Two</option>';
        doc.body.append(connectedSel, removedSel);

        const loadPromise = ensureLegacySelect2Loaded({ doc, jq: win.jQuery });
        // Yield past the internal microtask so script 1 is actively in flight
        await Promise.resolve();
        await Promise.resolve();

        expect(pendingScripts).toHaveLength(1);
        // Zero vacuum window: $.fn.select2 is still callable while select2.min.js is downloading
        expect(typeof win.jQuery.fn.select2).toBe('function');
        win.jQuery(connectedSel).select2({ width: '100%' });
        win.jQuery(removedSel).select2({ width: '100%' });
        removedSel.remove();

        // Complete select2.min.js
        win.eval(SELECT2_SOURCE);
        pendingScripts[0].dispatchEvent(new win.Event('load'));
        await Promise.resolve();
        await Promise.resolve();

        // Still callable while select2-search-placeholder.js is downloading
        expect(pendingScripts).toHaveLength(2);
        expect(typeof win.jQuery.fn.select2).toBe('function');
        win.eval(SELECT2_PLACEHOLDER_SOURCE);
        pendingScripts[1].dispatchEvent(new win.Event('load'));

        await loadPromise;

        expect(connectedSel.classList.contains('select2-hidden-accessible')).toBe(true);
        expect(removedSel.classList.contains('select2-hidden-accessible')).toBe(false);
    });

    test('retries only unfinished scripts after partial failure without losing queued pendingCalls', async () => {
        const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
            url: 'http://localhost/',
            runScripts: 'outside-only',
        });
        const { window: win } = dom;
        const { document: doc } = win;
        win.eval(JQUERY_SOURCE);

        let placeholderAttempts = 0;
        const loadedScriptSrcs = [];
        const origAppend = doc.body.appendChild.bind(doc.body);
        doc.body.appendChild = (el) => {
            const res = origAppend(el);
            if (el.tagName === 'SCRIPT' && el.src) {
                loadedScriptSrcs.push(el.getAttribute('src'));
                queueMicrotask(() => {
                    if (el.src.includes('lib/select2.min.js')) {
                        win.eval(SELECT2_SOURCE);
                        el.dispatchEvent(new win.Event('load'));
                    } else if (el.src.includes('lib/select2-search-placeholder.js')) {
                        placeholderAttempts += 1;
                        if (placeholderAttempts === 1) {
                            el.dispatchEvent(new win.ErrorEvent('error', { message: 'transient network error' }));
                            return;
                        }
                        win.eval(SELECT2_PLACEHOLDER_SOURCE);
                        el.dispatchEvent(new win.Event('load'));
                    }
                });
            }
            return res;
        };

        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            installLazySelect2Hook({ doc, jq: win.jQuery });
            const sel = doc.createElement('select');
            sel.innerHTML = '<option value="x">X</option>';
            doc.body.appendChild(sel);

            win.jQuery(sel).select2({ searchInputPlaceholder: 'Retry works' });
            await expect(ensureLegacySelect2Loaded({ doc, jq: win.jQuery })).rejects.toThrow(/select2-search-placeholder/);

            // Retry must skip already-loaded select2.min.js, load only placeholder script, and replay queued call
            await ensureLegacySelect2Loaded({ doc, jq: win.jQuery });
            expect(loadedScriptSrcs).toEqual([
                '/lib/select2.min.js',
                '/lib/select2-search-placeholder.js',
                '/lib/select2-search-placeholder.js',
            ]);
            expect(sel.classList.contains('select2-hidden-accessible')).toBe(true);
            expect(win.jQuery(sel).data('select2').options.get('searchInputPlaceholder')).toBe('Retry works');
        } finally {
            errSpy.mockRestore();
        }
    });

    test('rebinds dropdownParent to ancestor <dialog> on select2:opening when initialized while detached, while respecting explicit dropdownParent', async () => {
        const { win, doc } = createIsolatedBrowserEnv();
        await ensureLegacySelect2Loaded({ doc, jq: win.jQuery });

        // 1. Select initialized inside a closed <dialog> still gets dropdownParent = $(dialog)
        const closedDlg = doc.createElement('dialog');
        const selInClosedDlg = doc.createElement('select');
        selInClosedDlg.innerHTML = '<option value="1">One</option>';
        closedDlg.appendChild(selInClosedDlg);
        doc.body.appendChild(closedDlg);
        win.jQuery(selInClosedDlg).select2({});
        expect(win.jQuery(selInClosedDlg).data('select2').options.get('dropdownParent')?.[0]).toBe(closedDlg);

        // 2. Select initialized while detached, then mounted into <dialog>, rebinds on select2:opening
        const detachedSel = doc.createElement('select');
        detachedSel.innerHTML = '<option value="a">A</option>';
        win.jQuery(detachedSel).select2({});
        expect(win.jQuery(detachedSel).data('select2').dropdown.$dropdownParent[0]).toBe(doc.body);

        const laterDlg = doc.createElement('dialog');
        laterDlg.setAttribute('open', '');
        laterDlg.appendChild(detachedSel);
        doc.body.appendChild(laterDlg);

        win.jQuery(detachedSel).select2('open');
        const s2 = win.jQuery(detachedSel).data('select2');
        expect(s2.options.get('dropdownParent')?.[0]).toBe(laterDlg);
        expect(s2.dropdown.$dropdownParent[0]).toBe(laterDlg);
        win.jQuery(detachedSel).select2('close');

        // 3. Explicit dropdownParent initialized while detached stays untouched on select2:opening
        const customHost = doc.createElement('div');
        doc.body.appendChild(customHost);
        const explicitSel = doc.createElement('select');
        explicitSel.innerHTML = '<option value="b">B</option>';
        win.jQuery(explicitSel).select2({ dropdownParent: win.jQuery(customHost) });
        laterDlg.appendChild(explicitSel);

        win.jQuery(explicitSel).select2('open');
        const s2Explicit = win.jQuery(explicitSel).data('select2');
        expect(s2Explicit.options.get('dropdownParent')?.[0]).toBe(customHost);
        expect(s2Explicit.dropdown.$dropdownParent[0]).toBe(customHost);
        win.jQuery(explicitSel).select2('close');
    });
});
