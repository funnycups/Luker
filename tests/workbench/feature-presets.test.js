// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, afterEach, jest } from '@jest/globals';
import {
    importPresetObjectToLibrary,
    importPresetJsonFileToLibrary,
    importPresetFromUrlToLibrary,
    translateImportErrorCode,
} from '../../public/scripts/extensions/workbench/pages/feature-presets.js';
import { ZH_CN as WB_ZH_CN, ZH_TW as WB_ZH_TW } from '../../public/scripts/extensions/workbench/i18n.js';
import { CURRENT_PRESET_SENTINEL } from '../../public/scripts/lib/builtin-presets.js';

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

const ALL_IMPORT_ERROR_CODES = [
    'missing_url',
    'invalid_url',
    'unsupported_protocol',
    'url_credentials_forbidden',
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

describe('workbench feature presets helpers', () => {
    afterEach(() => {
        delete globalThis.Luker;
        delete globalThis.fetch;
        jest.restoreAllMocks();
    });

    test('local JSON import validates UTF-8 byte size <= 2 MiB, strips connection fields, confirms overwrite, and saves with { select: false }', async () => {
        const existingPresets = ['ExistingClean'];
        const savePreset = jest.fn(async (name) => {
            if (!existingPresets.includes(name)) existingPresets.push(name);
        });
        const ctx = makeLocaleContext('en', { existingPresets, savePreset });
        globalThis.Luker = { getContext: () => ctx };

        const confirmOverwrite = jest.fn(async () => false);
        const listNames = () => [...existingPresets];

        // 1. Oversized file (> 2 MiB) via byteLength is rejected BEFORE saving
        await expect(importPresetJsonFileToLibrary('huge.json', '{}', {
            context: ctx,
            byteLength: 2 * 1024 * 1024 + 1,
            listNames,
            savePreset,
            confirmOverwrite,
        })).rejects.toThrow();
        expect(savePreset).not.toHaveBeenCalled();

        // 2. Multi-byte UTF-8 JSON under character cap but over 2 MiB byte cap is also rejected
        const cjkOverLimit = JSON.stringify({ note: '汉'.repeat(700_000) });
        expect(cjkOverLimit.length).toBeLessThan(2 * 1024 * 1024);
        await expect(importPresetJsonFileToLibrary('cjk-direct.json', cjkOverLimit, {
            context: ctx,
            listNames,
            savePreset,
            confirmOverwrite,
        })).rejects.toThrow();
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

        const aborted = await importPresetJsonFileToLibrary('ExistingClean.json', rawPayload, {
            context: ctx,
            listNames,
            savePreset,
            confirmOverwrite,
        });
        expect(aborted).toEqual({ saved: false, name: 'ExistingClean' });
        expect(confirmOverwrite).toHaveBeenCalledWith('ExistingClean');
        expect(savePreset).not.toHaveBeenCalled();

        confirmOverwrite.mockResolvedValueOnce(true);
        const imported = await importPresetJsonFileToLibrary('ExistingClean.json', rawPayload, {
            context: ctx,
            listNames,
            savePreset,
            confirmOverwrite,
        });
        expect(imported).toEqual({ saved: true, name: 'ExistingClean' });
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

    test('translates all backend import error codes without raw English fallback and saves data.preset directly without re-stringifying/re-parsing', async () => {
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

        const res = await importPresetFromUrlToLibrary('https://example.com:8443/remote-clean.json', {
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

    test('surfaces savePreset busy/failure envelopes directly from importPresetObjectToLibrary', async () => {
        const ctx = makeLocaleContext('en', { existingPresets: [] });
        globalThis.Luker = { getContext: () => ctx };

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

});
