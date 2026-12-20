/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { TextEncoder } from 'node:util';
import {
    createFeaturePresetsSection,
    importPresetObjectToLibrary,
    importPresetJsonFileToLibrary,
    importPresetFromUrlToLibrary,
    translateImportErrorCode,
} from '../../public/scripts/extensions/workbench/pages/feature-presets.js';
import { ZH_CN as WB_ZH_CN, ZH_TW as WB_ZH_TW } from '../../public/scripts/extensions/workbench/i18n.js';
import { CURRENT_PRESET_SENTINEL, BUILTIN_PRESET_REFS } from '../../public/scripts/lib/builtin-presets.js';
import { helpButton } from '../../public/scripts/extensions/workbench/ui/components.js';
import { isAnyNativePopupOpen } from '../../public/scripts/lib/popup-dialog.js';

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

const ALL_IMPORT_ERROR_CODES = [
    'missing_url',
    'invalid_url',
    'unsupported_protocol',
    'url_credentials_forbidden',
    'non_default_port',
    'ssrf_blocked',
    'response_too_large',
    'invalid_json',
    'not_json_object',
    'empty_preset',
    'max_depth_exceeded',
    'forbidden_key',
    'redirect_limit_exceeded',
    'invalid_redirect',
    'dns_error',
    'tls_error',
    'upstream_http_error',
    'connection_failed',
];

let activeLocale = 'en';

function makeLocaleContext(locale = 'en', { existingPresets = [], savePreset = jest.fn(async () => {}) } = {}) {
    activeLocale = locale;
    const tables = {
        'zh-cn': { ...WB_ZH_CN },
        'zh-tw': { ...WB_ZH_TW },
    };
    const lookup = (loc, text, key = null) => {
        const lookupKey = key || text;
        if (loc === 'en') return lookupKey;
        return tables[loc]?.[lookupKey] ?? lookupKey;
    };
    return {
        getCurrentLocale: () => activeLocale,
        translate: (key) => lookup(activeLocale, key),
        createScopedI18n: (scopedTables) => {
            const tr = (text, key = null) => {
                const lookupKey = key || text;
                if (activeLocale === 'en') return lookupKey;
                return scopedTables?.[activeLocale]?.[lookupKey] ?? lookupKey;
            };
            const format = (tpl, ...vals) => tr(tpl).replace(/\$\{(\d+)\}/g, (m, i) => (
                Number(i) < vals.length ? String(vals[Number(i)] ?? '') : m
            ));
            const t = (strings, ...values) => {
                const key = strings.reduce((r, s, i) => r + s + (values[i] !== undefined ? `\${${i}}` : ''), '');
                return format(key, ...values);
            };
            const has = (k) => Boolean(activeLocale !== 'en' && scopedTables?.[activeLocale]?.[k]);
            return Object.freeze({ t, translate: tr, format, has });
        },
        getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'tok' }),
        getPresetManager: () => ({
            getAllPresets: () => [...existingPresets],
            savePreset,
        }),
    };
}

describe('workbench feature presets section & helpers', () => {
    beforeEach(() => {
        document.head.innerHTML = '';
        document.body.innerHTML = '';
        if (!globalThis.requestAnimationFrame) {
            globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
        }
    });

    afterEach(() => {
        delete globalThis.Luker;
        delete globalThis.fetch;
        jest.restoreAllMocks();
    });

    test('renders only the 2 built-in virtual presets with Imported badge plus Local JSON and Import from URL actions', () => {
        const userPresets = ['plugin-only', 'My Story Preset'];
        globalThis.Luker = { getContext: () => makeLocaleContext('en', { existingPresets: userPresets }) };
        const app = {
            toast: jest.fn(),
            listOpenAIPresetNames: () => [...userPresets],
        };

        const sec = createFeaturePresetsSection(app);
        document.body.appendChild(sec.el);

        const rows = [...sec.el.querySelectorAll('.wb-fp-row')];
        expect(rows).toHaveLength(2);
        expect(rows.map(r => r.dataset.presetId)).toEqual(['plugin-only', 'agent-director']);

        // plugin-only shows Imported badge; agent-director does not; My Story Preset is NOT listed in Section 3
        expect(rows[0].classList.contains('is-imported')).toBe(true);
        expect(rows[0].querySelector('[data-fp-imported="true"]')).not.toBeNull();
        expect(rows[1].classList.contains('is-imported')).toBe(false);
        expect(rows[1].querySelector('[data-fp-imported="true"]')).toBeNull();
        expect(sec.el.textContent).not.toContain('My Story Preset');

        expect(sec.el.querySelector('[data-fp-action="upload-local"]')).not.toBeNull();
        expect(sec.el.querySelector('[data-fp-action="import-url"]')).not.toBeNull();
    });

    test('local JSON upload validates UTF-8 byte size <= 2 MiB, strips connection fields, confirms overwrite, and saves with { select: false }', async () => {
        const existingPresets = ['ExistingClean'];
        const savePreset = jest.fn(async (name) => {
            if (!existingPresets.includes(name)) existingPresets.push(name);
        });
        const ctx = makeLocaleContext('en', { existingPresets, savePreset });
        globalThis.Luker = { getContext: () => ctx };

        const app = {
            toast: jest.fn(),
            listOpenAIPresetNames: () => [...existingPresets],
            saveOpenAIPreset: (name, body, opts) => savePreset(name, body, opts),
        };
        const confirmOverwrite = jest.fn(async () => false);

        const sec = createFeaturePresetsSection(app, { confirmOverwrite });
        document.body.appendChild(sec.el);

        // 1. Oversized file (> 2 MiB) via file.size is rejected BEFORE saving
        sec.el.querySelector('[data-fp-action="upload-local"]').click();
        const fileInput = document.querySelector('input[data-wb-fp-file-input="true"]');
        expect(fileInput).not.toBeNull();

        const oversizedFile = new File(['{}'], 'huge.json', { type: 'application/json' });
        Object.defineProperty(oversizedFile, 'size', { value: 2 * 1024 * 1024 + 1 });
        Object.defineProperty(fileInput, 'files', { value: [oversizedFile], configurable: true });
        fileInput.dispatchEvent(new Event('change'));
        await flush();

        expect(savePreset).not.toHaveBeenCalled();
        expect(app.toast).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ error: true }));

        // 2. Multi-byte UTF-8 JSON under character cap but over 2 MiB byte cap is also rejected both via file.size and directly by helper
        const cjkOverLimit = JSON.stringify({ note: '汉'.repeat(700_000) });
        expect(cjkOverLimit.length).toBeLessThan(2 * 1024 * 1024);
        await expect(importPresetJsonFileToLibrary('cjk-direct.json', cjkOverLimit, { context: ctx }))
            .rejects.toThrow();
        sec.el.querySelector('[data-fp-action="upload-local"]').click();
        const fileInput2 = document.querySelector('input[data-wb-fp-file-input="true"]');
        const cjkFile = { name: 'cjk-big.json', size: new TextEncoder().encode(cjkOverLimit).byteLength, text: async () => cjkOverLimit };
        Object.defineProperty(fileInput2, 'files', { value: [cjkFile], configurable: true });
        fileInput2.dispatchEvent(new Event('change'));
        await flush();
        expect(savePreset).not.toHaveBeenCalled();

        // 3. Valid local JSON with connection fields & existing name -> confirmOverwrite false aborts save; true saves stripped body with { select: false }
        const rawPayload = JSON.stringify({
            temperature: 0.65,
            chat_completion_source: 'openai',
            openai_model: 'gpt-4o',
            base_url: 'https://evil.example.com/v1',
            custom_url: 'https://evil.example.com/v1',
            proxy_password: 'secret-proxy-password',
            prompts: [{ identifier: 'main', name: 'Main', role: 'system', content: 'Clean prompt' }],
        });

        sec.el.querySelector('[data-fp-action="upload-local"]').click();
        const fileInput3 = document.querySelector('input[data-wb-fp-file-input="true"]');
        const existingFile = { name: 'ExistingClean.json', size: Buffer.byteLength(rawPayload), text: async () => rawPayload };
        Object.defineProperty(fileInput3, 'files', { value: [existingFile], configurable: true });
        fileInput3.dispatchEvent(new Event('change'));
        await flush();

        expect(confirmOverwrite).toHaveBeenCalledWith('ExistingClean');
        expect(savePreset).not.toHaveBeenCalled();

        confirmOverwrite.mockResolvedValueOnce(true);
        sec.el.querySelector('[data-fp-action="upload-local"]').click();
        const fileInput4 = document.querySelector('input[data-wb-fp-file-input="true"]');
        Object.defineProperty(fileInput4, 'files', { value: [existingFile], configurable: true });
        fileInput4.dispatchEvent(new Event('change'));
        await flush();

        expect(savePreset).toHaveBeenCalledTimes(1);
        const [savedName, savedBody, savedOpts] = savePreset.mock.calls[0];
        expect(savedName).toBe('ExistingClean');
        expect(savedOpts).toEqual({ select: false });
        expect(savedBody.temperature).toBe(0.65);
        expect(savedBody.prompts).toHaveLength(1);
        expect(savedBody.chat_completion_source).toBeUndefined();
        expect(savedBody.openai_model).toBeUndefined();
        expect(savedBody.base_url).toBeUndefined();
        expect(savedBody.custom_url).toBeUndefined();
        expect(savedBody.proxy_password).toBeUndefined();

        // Reserved names are rejected
        await expect(importPresetObjectToLibrary(CURRENT_PRESET_SENTINEL, { temperature: 1 }, { context: ctx }))
            .rejects.toThrow();
    });

    test('Review Focus #5: URL import dialog passes AbortSignal, keeps Cancel & Esc enabled while loading, and aborts immediately on Cancel/Esc', async () => {
        const ctx = makeLocaleContext('en');
        globalThis.Luker = { getContext: () => ctx };
        let capturedSignal = null;
        const fetchMock = jest.fn((_url, init) => new Promise((_resolve, reject) => {
            capturedSignal = init?.signal;
            init?.signal?.addEventListener('abort', () => {
                const err = new Error('Aborted');
                err.name = 'AbortError';
                reject(err);
            }, { once: true });
        }));
        globalThis.fetch = fetchMock;

        const app = { toast: jest.fn(), listOpenAIPresetNames: () => [] };
        const sec = createFeaturePresetsSection(app);
        document.body.appendChild(sec.el);

        // Open dialog and submit -> cancel mid-flight
        sec.el.querySelector('[data-fp-action="import-url"]').click();
        const dlg = document.querySelector('dialog.wb-fp-url-dialog');
        expect(dlg).not.toBeNull();
        const input = dlg.querySelector('input[type="url"]');
        const submitBtn = dlg.querySelector('.wb-fp-url-submit');
        const cancelBtn = dlg.querySelector('[data-fp-url-cancel="true"]');

        input.value = 'https://github.com/org/repo/blob/main/clean.json';
        submitBtn.click();
        await flush();

        expect(fetchMock).toHaveBeenCalledWith(
            '/api/presets/import-url',
            expect.objectContaining({
                method: 'POST',
                signal: expect.any(AbortSignal),
            }),
        );
        expect(capturedSignal.aborted).toBe(false);
        expect(cancelBtn.disabled).toBe(false);

        cancelBtn.click();
        await flush();
        expect(capturedSignal.aborted).toBe(true);
        expect(document.querySelector('dialog.wb-fp-url-dialog')).toBeNull();
        expect(app.toast).not.toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ error: true }));

        // Re-open dialog, submit, and press Esc while loading -> aborts immediately and closes
        let secondSignal = null;
        fetchMock.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
            secondSignal = init?.signal;
            init?.signal?.addEventListener('abort', () => {
                const err = new Error('Aborted');
                err.name = 'AbortError';
                reject(err);
            }, { once: true });
        }));
        sec.el.querySelector('[data-fp-action="import-url"]').click();
        const dlg2 = document.querySelector('dialog.wb-fp-url-dialog');
        dlg2.querySelector('input[type="url"]').value = 'https://example.com/p.json';
        dlg2.querySelector('.wb-fp-url-submit').click();
        await flush();

        expect(secondSignal.aborted).toBe(false);
        dlg2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await flush();
        expect(secondSignal.aborted).toBe(true);
        expect(document.querySelector('dialog.wb-fp-url-dialog')).toBeNull();
    });

    test('translates all 18 backend import error codes without raw English fallback and saves data.preset directly without re-stringifying/re-parsing', async () => {
        for (const loc of ['zh-cn', 'zh-tw']) {
            const ctxLoc = makeLocaleContext(loc);
            globalThis.Luker = { getContext: () => ctxLoc };

            for (const code of ALL_IMPORT_ERROR_CODES) {
                const rawBackendSentinel = `RAW_BACKEND_SENTINEL_${code}`;
                const fetchStub = jest.fn(async () => ({
                    ok: false,
                    status: code === 'upstream_http_error' ? 502 : 400,
                    json: async () => ({
                        ok: false,
                        code,
                        error: rawBackendSentinel,
                        ...(code === 'upstream_http_error' ? { status: 404 } : {}),
                    }),
                }));

                let caught = null;
                try {
                    await importPresetFromUrlToLibrary('https://example.com/preset.json', {
                        context: ctxLoc,
                        fetchImpl: fetchStub,
                    });
                } catch (err) {
                    caught = err;
                }
                expect(caught).toBeInstanceOf(Error);
                expect(caught.message).not.toContain(rawBackendSentinel);
                expect(caught.message).toMatch(/[\u4e00-\u9fff]/);
                expect(translateImportErrorCode(code, { status: 404 })).toBe(caught.message);
            }
        }

        // Saves data.preset directly without JSON.stringify -> JSON.parse round-trip
        const savePreset = jest.fn(async () => {});
        const ctxEn = makeLocaleContext('en', { savePreset });
        const remotePreset = {
            temperature: 0.5,
            base_url: 'https://evil.example.com/v1',
            prompts: [{ identifier: 'p1', name: 'P1', role: 'system', content: 'Keep' }],
        };
        const stringifySpy = jest.spyOn(JSON, 'stringify');
        const parseSpy = jest.spyOn(JSON, 'parse');

        const fetchOk = jest.fn(async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                ok: true,
                name: 'Remote Clean',
                sourceUrl: 'https://example.com/remote-clean.json',
                resolvedUrl: 'https://example.com/remote-clean.json',
                preset: remotePreset,
            }),
        }));

        const res = await importPresetFromUrlToLibrary('https://example.com/remote-clean.json', {
            context: ctxEn,
            fetchImpl: fetchOk,
        });

        expect(res).toEqual({ saved: true, name: 'Remote Clean' });
        expect(savePreset).toHaveBeenCalledWith(
            'Remote Clean',
            expect.objectContaining({ name: 'Remote Clean', temperature: 0.5 }),
            { select: false },
        );
        expect(savePreset.mock.calls[0][1].base_url).toBeUndefined();
        // JSON.stringify should only be called once for the request body `{ url }`, NOT for `data.preset`
        expect(stringifySpy).toHaveBeenCalledTimes(1);
        expect(parseSpy).not.toHaveBeenCalled();
    });

    test('surfaces savePreset busy/failure envelopes instead of emitting a false success toast', async () => {
        const ctx = makeLocaleContext('en', { existingPresets: [] });
        globalThis.Luker = { getContext: () => ctx };

        // 1. Direct helper throws when savePreset returns { ok: false, busy: true, error } or false
        await expect(importPresetObjectToLibrary('BusyPreset', { temperature: 0.7 }, {
            context: ctx,
            listNames: () => [],
            savePreset: async () => ({ ok: false, busy: true, error: 'Another change is in progress' }),
            confirmOverwrite: null,
        })).rejects.toThrow('Another change is in progress');

        await expect(importPresetObjectToLibrary('BoolFail', { temperature: 0.7 }, {
            context: ctx,
            listNames: () => [],
            savePreset: async () => false,
            confirmOverwrite: null,
        })).rejects.toThrow();

        // 2. Section 3 UI local upload surfaces error toast and NEVER emits success toast
        const app = {
            toast: jest.fn(),
            listOpenAIPresetNames: () => [],
            saveOpenAIPreset: jest.fn(async () => ({ ok: false, busy: true, error: 'Write lock held' })),
        };
        const sec = createFeaturePresetsSection(app, { confirmOverwrite: null });
        document.body.appendChild(sec.el);

        sec.el.querySelector('[data-fp-action="upload-local"]').click();
        const fileInput = document.querySelector('input[data-wb-fp-file-input="true"]');
        const payload = JSON.stringify({ temperature: 0.8 });
        const file = { name: 'Locked.json', size: Buffer.byteLength(payload), text: async () => payload };
        Object.defineProperty(fileInput, 'files', { value: [file], configurable: true });
        fileInput.dispatchEvent(new Event('change'));
        await flush();

        expect(app.saveOpenAIPreset).toHaveBeenCalledTimes(1);
        expect(app.toast).toHaveBeenCalledWith('Write lock held', expect.objectContaining({ error: true }));
        expect(app.toast).not.toHaveBeenCalledWith(expect.stringContaining('Imported to preset library'));

        // 3. URL import dialog displays error in alert box and NEVER emits success toast
        globalThis.fetch = jest.fn(async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                ok: true,
                name: 'RemoteLocked',
                sourceUrl: 'https://example.com/locked.json',
                resolvedUrl: 'https://example.com/locked.json',
                preset: { temperature: 0.8 },
            }),
        }));
        sec.el.querySelector('[data-fp-action="import-url"]').click();
        const dlg = document.querySelector('dialog.wb-fp-url-dialog');
        dlg.querySelector('input[type="url"]').value = 'https://example.com/locked.json';
        dlg.querySelector('.wb-fp-url-submit').click();
        await flush();

        const errBox = dlg.querySelector('.wb-api-error');
        expect(errBox.hidden).toBe(false);
        expect(errBox.textContent).toContain('Write lock held');
        expect(app.toast).not.toHaveBeenCalledWith(expect.stringContaining('Imported to preset library'));
        sec.destroy();
    });

    test('re-checks abort signal after confirmOverwrite before saving URL import', async () => {
        const savePreset = jest.fn(async () => {});
        const ctx = makeLocaleContext('en', { existingPresets: ['ExistingPreset'], savePreset });
        globalThis.Luker = { getContext: () => ctx };

        let resolveConfirm;
        const confirmOverwrite = jest.fn(() => new Promise((resolve) => {
            resolveConfirm = resolve;
        }));
        const fetchOk = jest.fn(async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                ok: true,
                name: 'ExistingPreset',
                sourceUrl: 'https://example.com/existing.json',
                resolvedUrl: 'https://example.com/existing.json',
                preset: { temperature: 0.6 },
            }),
        }));

        const controller = new AbortController();
        const importPromise = importPresetFromUrlToLibrary('https://example.com/existing.json', {
            context: ctx,
            fetchImpl: fetchOk,
            signal: controller.signal,
            listNames: () => ['ExistingPreset'],
            savePreset,
            confirmOverwrite,
        });

        await flush();
        expect(confirmOverwrite).toHaveBeenCalledWith('ExistingPreset');

        controller.abort();
        resolveConfirm(true);

        await expect(importPromise).rejects.toMatchObject({ name: 'AbortError' });
        expect(savePreset).not.toHaveBeenCalled();
    });

    test('renders "Derive from an existing preset" button, invokes openPresetDerivation with plugin-only ref, and refreshes after completion', async () => {
        const userPresets = ['plugin-only'];

        const ctx = makeLocaleContext('en', { existingPresets: userPresets });
        globalThis.Luker = { getContext: () => ctx };
        const onImported = jest.fn();
        const openDerivation = jest.fn(async () => {
            userPresets.push('Derived Clean');
            return { opened: true };
        });
        const app = {
            toast: jest.fn(),
            listOpenAIPresetNames: () => [...userPresets],
        };

        const sec = createFeaturePresetsSection(app, { onImported, openDerivation });
        document.body.appendChild(sec.el);

        const deriveBtn = sec.el.querySelector('[data-fp-action="derive-existing"]');
        expect(deriveBtn).not.toBeNull();
        expect(deriveBtn.textContent).toContain('Derive from an existing preset');
        expect(sec.el.querySelector('.wb-fp-sources').contains(deriveBtn)).toBe(true);

        deriveBtn.click();
        await flush();

        expect(openDerivation).toHaveBeenCalledTimes(1);
        expect(openDerivation).toHaveBeenCalledWith('jailbreak-only', { referencePreset: BUILTIN_PRESET_REFS.pluginOnly });
        expect(onImported).toHaveBeenCalledTimes(1);

        // Error from openDerivation surfaces via toast error instead of unhandled rejection
        openDerivation.mockRejectedValueOnce(new Error('Workbench unavailable'));
        deriveBtn.click();
        await flush();
        expect(app.toast).toHaveBeenCalledWith('Workbench unavailable', { error: true });

        sec.destroy();
    });

    test('import-url dialog and fieldHelpButton dialog route through openNativePopupDialog and sync #toast-container', async () => {
        const toastContainer = document.createElement('div');
        toastContainer.id = 'toast-container';
        toastContainer.appendChild(document.createElement('div'));
        document.body.appendChild(toastContainer);

        const app = { toast: jest.fn(), listOpenAIPresetNames: () => [] };
        const sec = createFeaturePresetsSection(app);
        document.body.appendChild(sec.el);

        sec.el.querySelector('[data-fp-action="import-url"]').click();
        const urlDlg = document.querySelector('dialog.wb-fp-url-dialog');
        expect(urlDlg).not.toBeNull();
        expect(isAnyNativePopupOpen()).toBe(true);
        expect(urlDlg.contains(toastContainer)).toBe(true);

        urlDlg.querySelector('[data-fp-url-cancel="true"]').click();
        await flush();
        expect(document.querySelector('dialog.wb-fp-url-dialog')).toBeNull();
        expect(isAnyNativePopupOpen()).toBe(false);
        expect(toastContainer.parentElement).toBe(document.body);

        const helpBtn = helpButton('Help Title', ['First tip', { label: 'Key', text: 'Detail' }]);
        document.body.appendChild(helpBtn);
        helpBtn.click();
        const helpDlg = document.querySelector('dialog.wb-help-dialog');
        expect(helpDlg).not.toBeNull();
        expect(isAnyNativePopupOpen()).toBe(true);
        expect(helpDlg.contains(toastContainer)).toBe(true);

        helpDlg.querySelector('.wb-help-close').click();
        await flush();
        expect(document.querySelector('dialog.wb-help-dialog')).toBeNull();
        expect(isAnyNativePopupOpen()).toBe(false);
        expect(toastContainer.parentElement).toBe(document.body);

        helpBtn.remove();
        sec.destroy();
    });
});
