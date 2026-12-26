/** @jest-environment jsdom */

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

import {
    USER_FONTS_STYLE_ID,
    buildUserFontsStylesheetCss,
    deleteUserFont,
    extractUserFontId,
    getUserFontById,
    getUserFontCssStack,
    getUserFonts,
    importRemoteFont,
    initFontLibrary,
    isUserFontPresetId,
    isUserFontsLoaded,
    loadUserFonts,
    onUserFontsChanged,
    renameUserFont,
    resetFontLibraryForTests,
    uploadUserFont,
} from '../public/scripts/font-library.js';

describe('Frontend font-library module', () => {
    beforeEach(() => {
        document.head.innerHTML = '<link id="theme-overrides-style" rel="stylesheet" href="css/theme-overrides.css">';
        resetFontLibraryForTests();
    });

    afterEach(() => {
        resetFontLibraryForTests();
        document.head.innerHTML = '';
    });

    test('validates user-font preset IDs and builds sanitized @font-face CSS only for valid entries', () => {
        expect(isUserFontPresetId('user-font:f_0123456789ab')).toBe(true);
        expect(extractUserFontId('user-font:f_0123456789ab')).toBe('f_0123456789ab');
        expect(isUserFontPresetId('user-font:../evil')).toBe(false);
        expect(isUserFontPresetId('sys-sans')).toBe(false);

        const css = buildUserFontsStylesheetCss([
            {
                valid: true,
                id: 'f_000000000001',
                name: 'Local Kai',
                family: 'LukerFont_f_000000000001',
                source: 'local',
                url: '/user/fonts/f_000000000001.woff2',
                cssFormat: 'woff2',
            },
            {
                valid: true,
                id: 'f_000000000002',
                name: 'Online Serif',
                family: 'LukerFont_f_000000000002',
                source: 'remote-css',
                faces: [
                    {
                        src: [{ url: 'https://cdn.example.com/0.woff2', format: 'woff2' }],
                        weight: '400',
                        style: 'normal',
                        display: 'swap',
                        unicodeRange: 'U+4E00-4FFF',
                    },
                ],
            },
            {
                valid: false,
                id: 'f_000000000003',
                name: 'Broken Font',
                source: 'local',
                error: 'Missing font binary file',
            },
        ]);

        expect(css).toContain('font-family: "LukerFont_f_000000000001";');
        expect(css).toContain('src: url("/user/fonts/f_000000000001.woff2") format("woff2");');
        expect(css).toContain('font-family: "LukerFont_f_000000000002";');
        expect(css).toContain('unicode-range: U+4E00-4FFF;');
        expect(css).not.toContain('f_000000000003');
    });

    test('loads, uploads, imports, renames, deletes fonts, mounts stylesheet before #theme-overrides-style, and notifies subscribers', async () => {
        const remoteState = [
            {
                valid: true,
                id: 'f_aaaaaaaaaaaa',
                name: 'Initial Font',
                family: 'LukerFont_f_aaaaaaaaaaaa',
                source: 'local',
                url: '/user/fonts/f_aaaaaaaaaaaa.woff2',
                cssFormat: 'woff2',
                format: 'woff2',
                sizeBytes: 1024,
            },
        ];

        const fetchMock = jest.fn(async (url, init) => {
            if (url === '/api/fonts/list') {
                return { ok: true, status: 200, json: async () => ({ fonts: [...remoteState] }) };
            }
            if (url === '/api/fonts/upload') {
                expect(init.body).toBeInstanceOf(FormData);
                const added = {
                    valid: true,
                    id: 'f_bbbbbbbbbbbb',
                    name: 'Uploaded Kai',
                    family: 'LukerFont_f_bbbbbbbbbbbb',
                    source: 'local',
                    url: '/user/fonts/f_bbbbbbbbbbbb.woff2',
                    cssFormat: 'woff2',
                    format: 'woff2',
                    sizeBytes: 2048,
                };
                remoteState.push(added);
                return { ok: true, status: 201, json: async () => ({ font: added }) };
            }
            if (url === '/api/fonts/import-url') {
                const added = {
                    valid: true,
                    id: 'f_cccccccccccc',
                    name: 'Cloud Serif',
                    family: 'LukerFont_f_cccccccccccc',
                    source: 'remote-css',
                    faces: [{ src: [{ url: 'https://cdn.example.com/a.woff2', format: 'woff2' }], display: 'swap' }],
                };
                remoteState.push(added);
                return { ok: true, status: 201, json: async () => ({ fonts: [added] }) };
            }
            if (url === '/api/fonts/rename') {
                const body = JSON.parse(init.body);
                const entry = remoteState.find(f => f.id === body.id);
                entry.name = body.name;
                return { ok: true, status: 200, json: async () => ({ font: entry }) };
            }
            if (url === '/api/fonts/delete') {
                const body = JSON.parse(init.body);
                const idx = remoteState.findIndex(f => f.id === body.id);
                remoteState.splice(idx, 1);
                return { ok: true, status: 200, json: async () => ({ deleted: true, id: body.id }) };
            }
            return { ok: false, status: 404, json: async () => ({ message: 'Not found' }) };
        });

        initFontLibrary({
            getRequestHeaders: ({ omitContentType = false } = {}) => (
                omitContentType ? { 'X-CSRF-Token': 'tok' } : { 'Content-Type': 'application/json', 'X-CSRF-Token': 'tok' }
            ),
            fetchImpl: fetchMock,
        });

        const listener = jest.fn();
        const unsub = onUserFontsChanged(listener);

        expect(isUserFontsLoaded()).toBe(false);
        await loadUserFonts();
        expect(isUserFontsLoaded()).toBe(true);
        expect(getUserFonts()).toHaveLength(1);
        expect(getUserFontById('f_aaaaaaaaaaaa')?.name).toBe('Initial Font');
        expect(getUserFontCssStack('f_aaaaaaaaaaaa')).toContain('"LukerFont_f_aaaaaaaaaaaa"');

        // Verify <style id="luker-user-fonts-style"> sits immediately before #theme-overrides-style
        const styleEl = document.getElementById(USER_FONTS_STYLE_ID);
        const overridesEl = document.getElementById('theme-overrides-style');
        expect(styleEl).not.toBeNull();
        expect(styleEl.nextSibling).toBe(overridesEl);
        expect(listener).toHaveBeenCalledTimes(1);

        const uploaded = await uploadUserFont(new Blob(['wOF2'], { type: 'font/woff2' }), { name: 'Uploaded Kai', filename: 'kai.woff2' });
        expect(uploaded.id).toBe('f_bbbbbbbbbbbb');
        expect(getUserFonts()).toHaveLength(2);

        const imported = await importRemoteFont('https://cdn.example.com/result.css');
        expect(imported.fonts[0].id).toBe('f_cccccccccccc');
        expect(getUserFonts()).toHaveLength(3);

        const renamed = await renameUserFont('f_bbbbbbbbbbbb', 'Renamed Kai');
        expect(renamed.name).toBe('Renamed Kai');

        await deleteUserFont('f_aaaaaaaaaaaa');
        expect(getUserFontById('f_aaaaaaaaaaaa')).toBeNull();
        expect(getUserFontCssStack('f_aaaaaaaaaaaa')).toBeNull();

        unsub();
    });
});
